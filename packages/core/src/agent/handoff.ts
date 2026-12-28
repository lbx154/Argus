// A hand-off is a letter and its addressee. The addressee (`to`) is the one thing the host
// routes by, and the backend CLI holds the model's final answer to it (Codex --output-schema,
// Claude --json-schema), or, with no such answer, takes the hand-off as a tool whose call ends
// the turn (Copilot, Pi), so a turn cannot end in prose that only reads like a hand-off. The
// letter is free text: it reaches the addressee as written, and the operator reads every one.
// A letter that hands over a result names its files, which the page opens; a task the Planner
// opens names the tasks it waits for, which the host holds it back for.

import { isJsonObject, schemaErrors, type PayloadSchema } from '@argus/contracts';
import type { AgentRequest, Form, HandOff } from '../types.js';

/** Why a turn's hand-off is refused when none came. */
export const NO_FORM = 'The turn ended without the hand-off form.';

const STUCK = 'the work is stuck and needs the Manager';
const OPERATOR = 'a question only the operator can decide';

/** Each addressee and the work it receives. */
const TO: Record<Form, Record<string, string>> = {
  manager: {
    engineer: 'work one person can finish, including several related requests; the first line names the task',
    planner: 'work needing several Engineers; or a letter about the Planner’s work',
    operator: 'your answer, report or question',
    manager: 'nothing to change now, after a letter from the team (never after the operator’s): a note to yourself, which goes nowhere',
  },
  plan: {
    engineer: 'tasks for Engineers, one letter per task; the first line names each task',
    planner: 'nothing for anyone now: one empty letter, which no one is shown; you read on when the next letter comes',
    manager: `the operator’s goal is met, or ${STUCK}`,
    operator: OPERATOR,
  },
  engineer: {
    reviewer: 'the delivery, for an independent judgment: when someone will rely on it as a result and a second look could change it',
    engineer: 'continue working next turn',
    planner: 'the delivery, done, when it needs no second judgment (you judge which); or a task the Planner gave cannot go on as briefed',
    manager: `the delivery of the Manager’s task, done, when it needs no second judgment; or ${STUCK}`,
    operator: OPERATOR,
  },
  review: {
    engineer: 'what needs repair',
    planner: 'your judgment on the Planner’s task',
    manager: 'your judgment on the Manager’s task, or the work is stuck',
    operator: OPERATOR,
  },
};

const LETTER = 'Your letter, passed on as written. The reader sees the workspace and this letter.';
const LETTERS = 'One letter per Engineer task; one letter to any other addressee.';
const AFTER = 'Task ids this task waits for; new tasks in this hand-off take the next free ids in order. Empty to start now, or when writing to anyone else.';
const TASK = 'An open task id to send this letter to its holder. Empty to open a new task, or when writing to anyone except the Engineer.';
const WITHDRAW = 'With task: true ends that open task now, this letter its last word: for a task whose work another has done, or that is no longer wanted. Its turn under way stops; nothing it did is undone. False otherwise.';
const OPEN = 'Result file paths relative to the workspace, first to open first. Empty when handing over no files.';
const TELL = 'Letters to other open tasks (Running beside it names them), each read by whoever holds that task while they work; your own task goes on as `to` says. Empty for none.';
const LOOK = 'With to=engineer: what you want the Reviewer to look at now, while you go on working; their letter reaches you as you work, and is not the review of your delivery. Empty for none.';

export function formSchema(form: Form, giver?: AgentRequest['giver'], checks?: AgentRequest['checks']): PayloadSchema {
  const claim: Record<string, PayloadSchema> = checks ? {
    claim: {
      type: 'object', additionalProperties: false, required: ['method', 'statement', 'source', 'artifact', 'seconds', 'usd'],
      description: 'When opening a task that must establish a claim, fix its acceptance condition now. For ordinary work, exploration and all other letters use none and empty strings.',
      properties: {
        method: { type: 'string', enum: ['none', 'review', ...Object.keys(checks)],
          description: ['review for a research claim or required independent judgment', ...Object.entries(checks).map(([name, use]) => name + ' for ' + use)].join('. ') },
        statement: { type: 'string', description: 'The exact assertion to review, or the target selector specified by the checker.' },
        source: { type: 'string', description: 'Original input file to freeze before work starts, if any.' },
        seconds: { type: 'number', minimum: 0, description: 'Explicit whole-project time limit in seconds, otherwise 0.' },
        usd: { type: 'number', minimum: 0, description: 'Explicit whole-project model budget in USD, otherwise 0.' },
        artifact: { type: 'string', description: 'Result file relative to workspace. Empty only for a review of the letter itself.' },
      },
    },
  } : {};
  // The Planner hears only of the tasks it gave: it never had the Manager's.
  const to = Object.fromEntries(Object.entries(TO[form]).filter(([place]) => place !== 'planner' || giver !== 'manager'));
  const meanings = Object.entries(to).map(([place, meaning]) => `${place}, ${meaning}`).join('; ');
  // A letter can carry a whole report: an audit Reviewer, who cannot write files, hands over the campaign's
  // final report as its letter, and on a large target that passes 20,000 characters (virtiofs).
  const letter: PayloadSchema = { type: 'string', minLength: 1, maxLength: 100000 };
  const strings = (description: string): PayloadSchema => ({ type: 'array', items: { type: 'string', minLength: 1 }, description });
  // The Planner may open several tasks at once, each waiting for those it names; every other turn
  // ends in one letter, and may hand over a result.
  const fields: Record<string, PayloadSchema> = form === 'plan' ? {
    letters: {
      type: 'array', minItems: 1, description: LETTERS, items: {
        type: 'object', additionalProperties: false, required: ['letter', 'after', 'task', 'withdraw', ...Object.keys(claim)],
        // Empty only to the Planner itself: a turn with nothing to steer says nothing.
        properties: { ...claim, letter: { type: 'string', maxLength: 100000 }, after: strings(AFTER), task: { type: 'string', description: TASK }, withdraw: { type: 'boolean', description: WITHDRAW } },
      },
    },
  } : { letter: { ...letter, description: LETTER }, open: strings(OPEN),
    ...form === 'manager' ? { ...claim, task: { type: 'string', description: TASK } } : {},
    ...form === 'engineer' || form === 'review' ? { tell: {
      type: 'array', description: TELL, items: {
        type: 'object', additionalProperties: false, required: ['task', 'letter'],
        properties: { task: { type: 'string', minLength: 1 }, letter },
      },
    } } : {},
    ...form === 'engineer' ? { look: { type: 'string', maxLength: 20000, description: LOOK } } : {} };
  return {
    type: 'object', description: 'Your hand-off: the final answer of your turn.', additionalProperties: false,
    properties: { to: { type: 'string', enum: Object.keys(to), description: `Who holds the work next: ${meanings}.` }, ...fields },
    required: ['to', ...Object.keys(fields)],
  };
}

/** The form as a tool, for a backend whose turn ends with a tool call; its arguments are the form. */
export const handOffTool = (schema: PayloadSchema) => ({
  name: 'hand_off', description: `${schema.description} Call it last: the call ends your turn.`, parameters: schema,
});

/** The hand-off a turn's final answer records, or the reason Argus refuses it. */
export function judge(form: Form, schema: PayloadSchema, payload: unknown): string | HandOff {
  if (payload === undefined) return NO_FORM;
  const errors = schemaErrors(payload, schema);
  if (errors.length || !isJsonObject(payload)) return errors.join('; ');
  const items = Array.isArray(payload.letters) ? payload.letters.filter(isJsonObject) : [payload];
  const tasks = items.map(item => ({
    ...isJsonObject(item.claim) && item.claim.method !== 'none' && !String(item.task ?? '').trim() ? {
      claim: { method: String(item.claim.method),
        ...item.claim.seconds || item.claim.usd ? { limits: { seconds: Number(item.claim.seconds), usd: Number(item.claim.usd) } } : {},
        statement: String(item.claim.statement), source: String(item.claim.source), artifact: String(item.claim.artifact) },
    } : {}, task: String(item.task ?? '').trim(), after: Array.isArray(item.after) ? item.after.map(String) : [],
    ...item.withdraw === true && String(item.task ?? '').trim() ? { withdraw: true as const } : {} }));
  if (payload.to === 'engineer' && tasks.some(({ claim }) => claim && (!claim.statement.trim() || (claim.method !== 'review' && !claim.artifact.trim()))))
    return 'Give the exact target and result path for each checked task.';
  const open = Array.isArray(payload.open) ? payload.open.map(String) : [];
  const to = String(payload.to);
  const tell = Array.isArray(payload.tell) ? payload.tell.filter(isJsonObject)
    .map(item => ({ task: String(item.task).trim(), letter: String(item.letter).trim() })).filter(item => item.task && item.letter) : [];
  const look = to === 'engineer' && typeof payload.look === 'string' ? payload.look.trim() : '';
  const letters = items.map(item => String(item.letter).trim());
  if (to !== 'planner' && letters.some(letter => !letter)) return `a letter to the ${to} is empty: write what they need, or hand to yourself with one empty letter`;
  // Only letters to the Engineer are for tasks: one to anyone else opens none and is for none.
  return {
    form, to, letters: to === 'planner' ? letters.filter(Boolean) : letters,
    ...to === 'engineer' && tasks.some(({ task, after, claim }) => task || after.length || claim) ? { tasks } : {}, ...open.length ? { open } : {},
    ...tell.length ? { tell } : {}, ...look ? { look } : {},
  };
}
