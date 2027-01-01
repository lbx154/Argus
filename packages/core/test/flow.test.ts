import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRequest, CallAgent, Role } from '../src/types.js';
import { Store, type FlowEvent, type Project, type Question } from '../src/store.js';
import { commandKey, Flow, title, type FlowOptions } from '../src/flow.js';
import { conversationRows, daemon, named, progressMap, projectRecord, readEvents, readRecord, taskTrace, webEvents } from '../src/serve/views.js';
import { words } from './helpers/words.js';
import { freshSession, packsHome, refusedPrompt, reviewLetter, startedAfresh, SKILLS, skillsHome, wikiHome } from '../src/prompts.js';
import { formSchema, judge } from '../src/agent/handoff.js';
import { boxAt, lettersAt } from '../src/letters.js';
import { makeWorktree } from '../src/worktrees.js';
import * as files from '../src/serve/files.js';

/** One scripted turn: the role expected, and the letter it ends with (no `to`: none). */
interface Step {
  role: Role;
  to?: string;
  letter?: string;
  /** The Planner's letters, one task each. */
  letters?: string[];
  /** For each of the Planner's letters, the open task it is for, or the tasks its task waits for. */
  tasks?: { task: string; after: string[]; withdraw?: true }[];
  /** The files of a result the Manager hands the operator. */
  open?: string[];
  /** An Engineer's or Reviewer's letters to other open tasks. */
  tell?: { task: string; letter: string }[];
  /** What an Engineer going on asks the Reviewer to look at now. */
  look?: string;
  /** Letters the role writes as its turn goes on, before it ends; `refused` those Argus must refuse. */
  posts?: { to: string[]; cc?: string[]; text: string; refused?: RegExp }[];
  /** The turn ends after the turns already under way have. */
  later?: boolean;
  /** The turn ends once this has settled. */
  waits?: Promise<unknown>;
  /** The operator interrupts the process during this turn. */
  interrupt?: boolean;
  /** The turn's CLI is ended under it: it returns cut off, its session kept. */
  cut?: boolean;
  /** The agent layer throws this instead of returning. */
  throws?: string;
  /** The context the turn's last step read, as a backend reports it. */
  context?: number;
  says?: string;
  /** Commands the turn runs as it goes, as its steps. */
  commands?: string[];
  /** Content written by a command, without a separate edit event. */
  fileContent?: string;
  /** A file the turn leaves in the workspace. */
  writes?: string;
}

function agent(steps: Step[], controller?: AbortController): { callAgent: CallAgent; requests: AgentRequest[] } {
  const requests: AgentRequest[] = [];
  const callAgent: CallAgent = async request => {
    requests.push(request);
    // Each role takes its own next turn, so a Manager reading a copy beside the team's turns needs no fixed place.
    const at = steps.findIndex(step => step.role === request.role);
    assert.ok(at >= 0, `no turn scripted for the ${request.role}`);
    const [step] = steps.splice(at, 1) as [Step];
    if (step.later) await new Promise(resolve => setImmediate(resolve));
    if (step.says) request.onStep?.({ kind: 'message', text: step.says });
    for (const command of step.commands ?? []) request.onStep?.({ kind: 'command', text: command });
    if (step.writes) writeFileSync(join(request.cwd, step.writes), '');
    if (step.fileContent !== undefined) writeFileSync(join(request.cwd, 'candidate.txt'), step.fileContent);
    for (const { to, cc = [], text, refused } of step.posts ?? []) {
      const post = boxAt(new URL(request.letters!).pathname.split('/').pop()!)!;
      if (refused) await assert.rejects(post(to, cc, text), refused);
      else await post(to, cc, text);
    }
    await step.waits;
    if (step.interrupt) controller?.abort();
    if (step.throws) throw new Error(step.throws);
    if (step.cut) return { callId: `call-${requests.length}`, threadId: request.resume ?? `${request.role}-${requests.length}`, completed: false, error: 'The backend CLI exited with SIGTERM.', handoff: null, model: 'fake', usage: null, ms: 1,
      ...step.context !== undefined ? { context: step.context } : {} };
    const handoff = step.to === undefined ? null
      : { form: request.form, to: step.to, letters: step.letters ?? [step.letter ?? `${step.role} to ${step.to}`],
          ...step.tasks ? { tasks: step.tasks } : {}, ...step.open ? { open: step.open } : {},
          ...step.tell ? { tell: step.tell } : {}, ...step.look ? { look: step.look } : {} };
    return {
      callId: `call-${requests.length}`, threadId: request.resume ?? `${request.role}-${requests.length}`, completed: !step.interrupt,
      error: step.interrupt ? 'interrupted' : handoff ? null : 'The turn ended without the hand-off form.', handoff, model: 'fake', usage: null, ms: 1,
      ...step.context !== undefined ? { context: step.context } : {},
    };
  };
  return { callAgent, requests };
}

async function setup(t: TestContext, steps: Step[], controller?: AbortController, options: FlowOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), 'argus-flow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const { callAgent, requests } = agent(steps, controller);
  const flow = new Flow(store, callAgent, { ...options, ...controller ? { signal: controller.signal } : {} });
  const { id } = store.create({ workdir: home, request: 'the request', backend: 'codex', model: null });
  const events = (): FlowEvent[] => readFileSync(join(store.dir(id), 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as FlowEvent);
  return { home, store, flow, id, requests, events, callAgent };
}

/** The operator's message or answer, and the project once the work it set going rests. */
const say = async (flow: Flow, id: string, text: string) => { await flow.say(id, text); return flow.settled(id); };
const answer = (flow: Flow, id: string, question: Question, text: string) => { flow.answer(id, question, text); return flow.settled(id); };

const brief = 'Build the CSV summary tool.\nsummary.py prints the column totals.';
const withOperator = (brief: string, text: string) => `${brief}\n\n## Operator message\n${text}`;
const toEngineer: Step = { role: 'manager', to: 'engineer', letter: brief };
/** The turns of the team and the Manager, without the Manager's readings of tasks that closed to the Planner. */
const team = (requests: AgentRequest[]): AgentRequest[] => requests.filter(request => !(request.role === 'manager' && /^Task t\d+ \(.*\) closed with the /.test(request.prompt)));
/** The Manager reads a copy of a task that closed to the Planner, and has nothing to change. */
const noted: Step = { role: 'manager', to: 'manager', letter: 'The course holds.' };
const report: Step = { role: 'manager', to: 'operator', letter: 'summary.py prints the totals; checked against data.csv.' };

test('a repeating role pauses the project and Resume takes up the saved work', async t => {
  const repeat: Step = { role: 'engineer', to: 'engineer', letter: 'Keep checking.', commands: ['node verify.mjs'] };
  const { flow, store, id, callAgent, requests, events } = await setup(t, [
    toEngineer, repeat, repeat, repeat,
    { role: 'engineer', to: 'manager', letter: 'Verification is complete.' }, report, report,
  ]);
  flow.edit(id, project => { project.noProgressLimit = 2; project.noProgressMode = 'pause'; });

  const stopped = await say(flow, id, 'Check the results');
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.error ?? '', /Engineer.*t1.*2 consecutive turns.*Resume/i);
  assert.equal(stopped.tasks[0]?.status, 'open');
  assert.equal(requests.filter(request => request.role === 'engineer').length, 3);
  const saved = store.load(id);
  assert.equal(daemon(saved, { since: null, calls: [], requests: [] }).resumable, true);
  assert.ok(webEvents(readEvents(store, id)).some(event => event.type === 'life.status' && event.text === stopped.error));
  assert.ok(events().some(event => event.type === 'status' && event.status === 'stopped' && event.error === stopped.error));

  const restarted = new Flow(store, callAgent);
  assert.equal(await restarted.say(id, 'Check one more result after Resume'), null);
  assert.equal(requests.length, 4);
  assert.equal(store.load(id).status, 'stopped');
  restarted.resume(id);
  const done = await restarted.settled(id);
  assert.equal(done.status, 'idle');
  assert.equal(done.error, null);
  assert.equal(done.tasks[0]?.status, 'closed');
  assert.ok(requests.filter(request => request.role === 'engineer').at(-1)?.resume);
});

test('new commands keep a long read-only search going', async t => {
  const attempts = 40;
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    ...Array.from({ length: attempts }, (_, index): Step => ({
      role: 'engineer', to: 'engineer', letter: '', commands: [`node search.mjs --seed ${index}`],
    })),
    { role: 'engineer', to: 'manager', letter: 'Finished the search.' }, report,
  ]);
  const done = await say(flow, id, 'Try the seeds');
  assert.equal(done.status, 'idle');
  assert.equal(done.tasks[0]?.status, 'closed');
  assert.equal(requests.filter(request => request.role === 'engineer').length, attempts + 1);
});

test('a new review reason counts as progress before the next dispatch', async t => {
  const repeat: Step = { role: 'engineer', to: 'engineer', letter: 'Continue the search.' };
  let observed = 0;
  const { home, flow, id, requests } = await setup(t, [
    toEngineer, repeat, repeat, repeat,
    { role: 'engineer', to: 'manager', letter: 'The result addresses the review.' }, report,
  ], undefined, { onEvent: event => {
    if (event.type !== 'handoff' || event.role !== 'engineer' || ++observed !== 3) return;
    flow.edit(id, project => {
      (project.tasks[0]!.unread ??= []).push({ from: 'reviewer', text: 'The last case needs a negative input.' });
    });
  } });
  const workdir = join(home, 'workspace');
  mkdirSync(workdir);
  flow.edit(id, project => { Object.assign(project, { workdir, noProgressMode: 'pause', noProgressLimit: 2 }); });
  const done = await say(flow, id, 'Finish the search');
  assert.equal(done.status, 'idle');
  assert.equal(done.tasks[0]?.status, 'closed');
  assert.match(requests.filter(request => request.role === 'engineer').at(-1)?.prompt ?? '', /last case needs a negative input/);
});

for (const scenario of ['reasoning', 'file changes', 'off'] as const) test(`a 40-turn ${scenario} run only alerts for a quiet role in warn mode`, async t => {
  const attempts = 40;
  const warning = scenario === 'reasoning';
  const { home, flow, id, requests, events } = await setup(t, [
    toEngineer,
    ...Array.from({ length: attempts }, (_, index): Step => ({
      role: 'engineer', to: 'engineer', letter: 'Continue the search.',
      ...scenario === 'file changes' ? { commands: ['lake build'], fileContent: `Candidate ${index + 10}` } : { says: `Examining case ${index}` },
    })),
    { role: 'engineer', to: 'manager', letter: 'Finished the search.' },
    ...warning ? [noted] : [], report,
  ]);
  const workdir = join(home, 'workspace');
  mkdirSync(workdir);
  if (scenario === 'file changes') writeFileSync(join(workdir, 'candidate.txt'), 'Candidate 00');
  flow.edit(id, project => Object.assign(project, { workdir, ...scenario === 'off' ? { noProgressMode: 'off' } : {} }));

  const done = await say(flow, id, 'Finish the search');
  assert.equal(done.status, 'idle');
  assert.equal(done.tasks[0]?.status, 'closed');
  assert.equal(requests.filter(request => request.role === 'engineer').length, attempts + 1);
  assert.equal(events().filter(event => event.type === 'progress.warning').length, Number(warning));
  assert.equal(requests.filter(request => request.role === 'manager' && /made no new progress/.test(request.prompt)).length, Number(warning));
});

test('a project or task is named by the first sentence of its letter, not the paragraph it opens with', () => {
  assert.equal(title('撰写《一瞬与一地》硕士论文初稿，用户要求3万字以上。研究概要：以游客为主体；我已向用户询问材料。\n第二行'),
    '撰写《一瞬与一地》硕士论文初稿，用户要求3万字以上。');
  assert.equal(title('t1：整理文献包并建立证据库\n请读取 research 技能'), 't1：整理文献包并建立证据库');
  assert.equal(title('## Write the report. Then send it.'), 'Write the report.');
  assert.equal(title('Release v1.2 notes'), 'Release v1.2 notes');
});

test('a follow-up first handed to the team keeps the initial request as the project name', async t => {
  const record = JSON.parse(readFileSync(new URL('./fixtures/project-name/record.json', import.meta.url), 'utf8')) as {
    request: string; followup: string; task_title: string;
  };
  const { flow, store, id, callAgent } = await setup(t, [
    report,
    { ...toEngineer, letter: record.task_title },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
    { role: 'manager', to: 'engineer', letter: 'Export the totals as a PDF' },
    { role: 'engineer', to: 'reviewer', letter: 'PDF added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  // A project made on the page has no request till its first message.
  flow.edit(id, project => { project.request = ''; });
  const first = await say(flow, id, record.request);
  assert.equal(first.tasks.length, 0); // The Manager delivered it without the team.
  assert.equal(named(first), record.request);
  // Resetting the conversation opens a new backend session, not a new naming opportunity.
  flow.edit(id, project => { delete project.sessions.manager; });
  const followup = await say(flow, id, record.followup);
  assert.equal(followup.tasks[0]?.title, record.task_title);
  assert.deepEqual([named(followup), followup.name], [record.request, undefined]);
  // Reload the persisted record before further work, as on a cockpit restart.
  const later = await say(new Flow(store, callAgent), id, 'Also export a PDF');
  assert.equal(named(later), record.request);
  assert.equal(store.load(id).request, record.request);
});

test('a project first handed to the team uses its short title, and later requests keep it', async t => {
  const { flow, store, id, callAgent } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
    { role: 'manager', to: 'engineer', letter: 'Export the totals as a PDF' },
    { role: 'engineer', to: 'manager', letter: 'PDF added' },
    report,
  ]);
  flow.edit(id, project => { project.request = ''; });
  const first = await say(flow, id, 'Make me a CSV summary tool with all the details in this long request');
  assert.equal(named(first), 'Build the CSV summary tool.');
  const later = await say(new Flow(store, callAgent), id, 'Also export a PDF');
  assert.equal(named(later), 'Build the CSV summary tool.');
});

test('an existing Manager session without a saved name keeps its original request name', async t => {
  const { flow, id } = await setup(t, [toEngineer, { role: 'engineer', to: 'operator', letter: 'Which columns?' }]);
  flow.edit(id, project => { project.sessions.manager = 'earlier-direct-answer'; });
  const project = await say(flow, id, 'Make me a CSV summary tool');
  assert.equal(project.name, undefined);
  assert.equal(named(project), 'the request');
});

test('a project with work from before names were kept keeps the name its request gives it', async t => {
  const { flow, id } = await setup(t, [toEngineer]);
  flow.edit(id, project => { project.tasks.push({ id: 't1', title: 'Earlier work', from: 'manager', objective: '', status: 'closed', holder: 'engineer', note: null }); });
  assert.equal((await say(flow, id, 'Make me a CSV summary tool')).name, undefined);
});

test('a result the Manager hands the operator keeps its files in the record, beside its letter, each as it was, named by its first; one the operator cannot open goes back once', async t => {
  const open = ['summary.py', 'plot.png'];
  const { home, store, flow, id, events, requests } = await setup(t, [
    { ...report, open: [...open, 'missing.md', '.hidden/notes.md'] }, { ...report, open }, { ...report, open: ['./summary.py', 'plot.png'] }, { ...report, open },
  ]);
  writeFileSync(join(home, 'summary.py'), 'print(1)\n');
  writeFileSync(join(home, 'plot.png'), 'PNG\0');
  mkdirSync(join(home, '.hidden'));
  writeFileSync(join(home, '.hidden', 'notes.md'), '# Notes\n');
  await say(flow, id, 'Make me a CSV summary tool');
  assert.match(requests[1]!.prompt, /refused your hand-off: the operator cannot open missing\.md, \.hidden\/notes\.md/);
  await say(flow, id, 'Send it again');
  writeFileSync(join(home, 'summary.py'), 'print(2)\n');
  const project = await say(flow, id, 'Print the totals instead');
  // Each delivery names its files by their paths in the workspace, and is titled by its first.
  const handoffs = events().flatMap(event => event.type === 'handoff' ? [event] : []);
  assert.deepEqual(handoffs.map(event => [event.letter, event.open, event.title]), [[report.letter, open, 'summary.py'], [report.letter, open, 'summary.py'], [report.letter, open, 'summary.py']]);
  assert.equal(named(project), 'the request');
  // A text file is copied as delivered; a binary one is named by its size and time.
  const [first, again, changed] = handoffs.map(event => event.snapshots ?? []);
  assert.deepEqual(first?.map(({ path, size, stored }) => [path, size, stored]), [['summary.py', 9, true], ['plot.png', 4, false]]);
  // A file the same as its last copy keeps its version; a changed one has a new copy.
  assert.deepEqual(again, first);
  const versions = [first![0]!.version, changed![0]!.version];
  assert.match(versions[1]!, /^[0-9a-f]{32}$/);
  assert.notEqual(versions[1], versions[0]);
  assert.deepEqual(project.delivered, { 'summary.py': versions });
  assert.deepEqual(versions.map(version => readFileSync(join(store.dir(id), 'delivered', version), 'utf8')), ['print(1)\n', 'print(2)\n']);
});

test('the Manager answers directly', async t => {
  const { home, store, flow, id, requests, events } = await setup(t, [{ role: 'manager', to: 'operator', letter: '42' }]);
  const project = await say(flow, id, 'What is 6 times 7?');
  assert.equal(project.status, 'idle');
  assert.deepEqual(store.load(id), project);
  const [request] = requests;
  assert.deepEqual([request?.form, request?.access, request?.readDirs, request?.writeDirs],
    ['manager', 'read', [store.dir(id), SKILLS, packsHome(store.home)], [join(home, 'skills'), join(home, 'wiki'), join(home, 'tools')]]);
  // The role's standing instructions go apart from the turn's message, with every turn.
  assert.equal(request?.prompt, '## Message\nWhat is 6 times 7?');
  assert.match(request?.instructions ?? '', /^You are the Argus Manager[\s\S]*## Where things are\n/);
  const skill = join(SKILLS, 'research', 'SKILL.md');
  assert.ok(request?.instructions?.includes('\n- research: Research that ends in a result worth publishing: choosing the question, building a method and improving '
    + `it until it works, using the machine, and the few setup errors that quietly ruin a result (${skill})\n`));
  assert.doesNotMatch(request?.instructions ?? '', /## Writing for a person/);
  assert.match(request?.instructions ?? '', /\d+ logical CPUs \(load [\d.]+, about \d+ free\), \d+ GiB of memory/);
  // A project with no work rests, and an answer leaves it resting.
  assert.deepEqual(events().map(event => event.type), ['message', 'call.start', 'call.end', 'handoff']);
  assert.deepEqual(events()[3], { ...events()[3], role: 'manager', to: 'operator', letter: '42' });
});

test('a read-only role can hand a ready answer to the Engineer to save without asking the operator', async t => {
  const { store, id, requests, callAgent } = await setup(t, [
    { role: 'manager', to: 'engineer', letter: 'Save the answer in totals.txt. The total is 42.' },
    { role: 'engineer', to: 'manager', letter: 'Saved totals.txt and checked its contents.', open: ['totals.txt'] },
    { role: 'manager', to: 'operator', letter: 'The total is in totals.txt.', open: ['totals.txt'] },
  ]);
  const flow = new Flow(store, request => {
    if (request.access === 'write') writeFileSync(join(request.cwd, 'totals.txt'), '42\n');
    return callAgent(request);
  });
  const project = await say(flow, id, 'Write the total to totals.txt.');
  assert.deepEqual(requests.map(request => request.access), ['read', 'write', 'read']);
  assert.match(requests[0]?.instructions ?? '', /read-only in the workspace.*Engineer.*saving/);
  assert.doesNotMatch(requests[1]?.instructions ?? '', /read-only in the workspace/);
  assert.match(requests[1]?.prompt ?? '', /The total is 42\./);
  assert.equal(readFileSync(join(project.workdir, 'totals.txt'), 'utf8'), '42\n');
  assert.equal(project.delivered?.['totals.txt']?.length, 1);
  assert.equal(project.status, 'idle');
  assert.deepEqual(project.questions, []);
});

test("every role is shown Argus's skills and the team's beside them, without rules to write skills", async t => {
  const { home, store, flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Parse data.csv' },
    { role: 'engineer', to: 'reviewer', letter: 'parsed' },
    { role: 'reviewer', to: 'operator', letter: 'Is the first row a header?' },
  ]);
  const own = join(home, 'skills');
  // A description as it stands or in quotes, as a skill for Codex or Claude Code has it.
  for (const [name, description] of [['quant', 'Backtest a trading idea without lookahead'], ['research', '"Research as this operator wants it"']]) {
    mkdirSync(join(own, name!), { recursive: true });
    writeFileSync(join(own, name!, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nHow.\n`);
  }
  await say(flow, id, 'Summarise data.csv');
  assert.deepEqual(requests.map(({ role, access }) => [role, access]), [['manager', 'read'], ['planner', 'read'], ['engineer', 'write'], ['reviewer', 'read']]);
  for (const { instructions: prompt = '', readDirs, writeDirs } of requests) {
    // A role that only reads is given the skills to write as well; its sandbox lets it read them.
    assert.deepEqual([readDirs, writeDirs], [[store.dir(id), SKILLS, packsHome(store.home)], [own, join(home, 'wiki'), join(home, 'tools')]]);
    assert.ok(prompt.includes(`The team's wiki, what earlier work in every project learned that no script runs (facts, pitfalls, routes that failed and why): ${join(home, 'wiki', 'INDEX.md')}.`));
    assert.ok(prompt.includes(`\n- quant: Backtest a trading idea without lookahead (${join(own, 'quant', 'SKILL.md')})\n`));
    assert.ok(prompt.includes(`\n- research: Research as this operator wants it (${join(own, 'research', 'SKILL.md')})\n`));
    assert.ok(prompt.includes(`
- learning: `) && prompt.includes(join(SKILLS, 'research')));
    assert.ok(prompt.includes(`Skills (Argus's own, those installed in ${packsHome(store.home)}, then the team's in ${own}):`));
    assert.doesNotMatch(prompt, /write it there|read its SKILL.md whole|Keep in the workspace|call nothing the latest/);
  }
});

test("a letter whose first line is a heading names its task by the heading's words", async t => {
  const { flow, id } = await setup(t, [
    { role: 'manager', to: 'engineer', letter: '# Total **the** [columns](data.csv)\nOf data.csv.' },
    { role: 'engineer', to: 'manager', letter: 'Done.' },
    { role: 'manager', to: 'operator', letter: 'Done.' },
  ]);
  assert.deepEqual((await say(flow, id, 'Total the columns')).tasks.map(task => task.title), ['Total the columns']);
});

test("one Engineer gets the self-contained request and attachment paths even with a one-line brief", async t => {
  const title = 'Sum the columns.';
  const check = 'The totals match the source rows.';
  const { flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'engineer', letter: title },
    { role: 'engineer', to: 'manager', letter: check },
    report,
  ]);
  const text = 'Write the column totals to summary.py.\nKeep the input column order.';
  await flow.say(id, text, { attachments: [{
    relative_path: 'inputs/data.csv', attachment_id: 'a', original_name: 'data.csv',
    stored_name: 'data.csv', size_bytes: 2, mime: 'text/csv',
  }] });
  const project = await flow.settled(id);
  assert.deepEqual(requests.map(request => request.role), ['manager', 'engineer', 'manager']);
  const [dispatch, work, delivery] = requests;
  assert.match(dispatch?.instructions ?? '', /Argus appends the operator's message and attachment paths/);
  assert.equal(work?.prompt, `## Task t1, from the Manager\n${title}\n\n## Operator message\n${text}\n\nAttached, in the workdir:\n- inputs/data.csv`);
  assert.equal(delivery?.prompt, `From the Engineer, on task t1 (${title}):\n${check}`);
  assert.equal(events().filter(event => event.type === 'task.closed').length, 1);
  assert.equal(project.status, 'idle');
});

test("the Manager's letter opens a task, whose Reviewer writes its judgment back for the Manager to report", async t => {
  const { flow, id, requests, events } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added; run python summary.py data.csv' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted: the totals match the data.' },
    report,
  ]);
  const project = await say(flow, id, 'Make me a CSV summary tool');
  assert.equal(project.status, 'idle');
  assert.deepEqual(project.tasks.map(({ id, title, from, status, note }) => [id, title, from, status, note]), [
    ['t1', 'Build the CSV summary tool.', 'manager', 'closed', { from: 'reviewer', text: 'Accepted: the totals match the data.' }],
  ]);
  const [, engineer, reviewer, manager] = requests;
  assert.deepEqual([engineer?.form, engineer?.access], ['engineer', 'write']);
  assert.equal(engineer?.prompt, '## Task t1, from the Manager\nBuild the CSV summary tool.\nsummary.py prints the column totals.\n\n## Operator message\nMake me a CSV summary tool');
  assert.match(engineer?.instructions ?? '', /^You are the Argus Engineer[\s\S]*## Where things are\n/);
  // What each role commits is signed with the role and its task.
  assert.deepEqual([engineer?.env?.GIT_AUTHOR_NAME, engineer?.env?.GIT_AUTHOR_EMAIL, reviewer?.env?.GIT_AUTHOR_NAME, manager?.env?.GIT_AUTHOR_NAME],
    ['Engineer t1', 'engineer.t1@argus.local', 'Reviewer t1', 'Manager']);
  assert.deepEqual([reviewer?.form, reviewer?.access], ['review', 'read']);
  assert.match(reviewer?.prompt ?? '', /^## Task t1[\s\S]*## From the Engineer\nsummary\.py added; run python summary\.py data\.csv$/);
  assert.match(reviewer?.instructions ?? '', /^You are the Argus Reviewer/);
  assert.equal(manager?.resume, 'manager-1');
  assert.equal(manager?.prompt, 'From the Reviewer, on task t1 (Build the CSV summary tool.):\nAccepted: the totals match the data.');
  assert.deepEqual(events().map(event => event.type), [
    'message', 'call.start', 'call.end', 'handoff', 'task.added', 'status', 'call.start', 'call.end', 'handoff',
    'call.start', 'call.end', 'handoff', 'task.closed', 'call.start', 'call.end', 'handoff', 'status',
  ]);
});

test('PROGRESS.md says where the work stands, rebuilt from the record: each task, what it cost, and what each role last wrote', async t => {
  const { store, flow, id } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added; run python summary.py data.csv' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted: the totals match the data.' },
    report,
  ]);
  await say(flow, id, 'Make me a CSV summary tool');
  const progress = readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8');
  assert.match(progress, /^# Where the work stands\n\nRebuilt by Argus from its record at [\d-]+ [\d:]+ UTC; nobody edits it\.\n\nRequest: the request\nSpent: not known \(none of 4 calls could be priced\)\n/);
  assert.match(progress, /\n\| t1 \| Build the CSV summary tool\. \| closed \| \d+ min \| not known \(none of 2 calls could be priced\) \| Accepted: the totals match the data\. \|\n/);
  assert.match(progress, /\n- [\d-]+ [\d:]+ Manager, to operator: summary\.py prints the totals; checked against data\.csv\.\n/);
  assert.match(progress, /\n- [\d-]+ [\d:]+ Engineer t1, to Reviewer: summary\.py added; run python summary\.py data\.csv\n/);
  // A process that starts afresh rebuilds it from the record alone.
  const again = new Flow(store, agent([]).callAgent);
  (again as unknown as { record(project: Project, event: FlowEvent): void }).record(store.load(id), { type: 'status', status: 'idle' });
  assert.equal(readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8').replace(/at [\d-]+ [\d:]+ UTC/, ''), progress.replace(/at [\d-]+ [\d:]+ UTC/, ''));
});

/** The scripted agent, each call costing what `cost` says: dollars, null for a model with no price, undefined for a turn that reported nothing. */
const costing = (scripted: CallAgent, cost: (request: AgentRequest) => number | null | undefined): CallAgent => async request => {
  const result = await scripted(request);
  const cost_usd = cost(request);
  return { ...result, usage: cost_usd === undefined ? null : { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, cost_usd } };
};

for (const zh of [false, true]) test(`PROGRESS.md never counts a call it cannot price as free (${zh ? 'Chinese' : 'English'})`, async t => {
  const { store, id } = await setup(t, []);
  const { callAgent } = agent([
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'Delivered.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  // The Engineer's model has no price, the Reviewer's turn reported nothing, the Manager's two are priced.
  const flow = new Flow(store, costing(callAgent, ({ role }) => role === 'engineer' ? null : role === 'reviewer' ? undefined : 0.75));
  await say(flow, id, zh ? '写一个汇总工具' : 'Make me a CSV summary tool');
  const page = () => readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8');
  assert.match(page(), zh ? /\n已花费: 至少 \$1\.5（4 次调用中有 2 次无法定价）\n/ : /\nSpent: at least \$1\.5 \(2 of 4 calls could not be priced\)\n/);
  assert.match(page(), zh ? /\| 未知（2 次调用都无法定价） \|/ : /\| not known \(none of 2 calls could be priced\) \|/);
  // A call that never ran spent nothing, and one priced at zero is known to be free.
  const record = (event: FlowEvent) => (flow as unknown as { record(project: Project, event: FlowEvent): void }).record(store.load(id), event);
  const ended = { type: 'call.end', role: 'manager', threadId: null, completed: false, error: 'x', model: null } as const;
  record({ ...ended, callId: '', usage: null, ms: 0 });
  record({ ...ended, callId: 'free', usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 }, ms: 5 });
  assert.match(page(), zh ? /至少 \$1\.5（5 次调用中有 2 次无法定价）/ : /at least \$1\.5 \(2 of 5 calls could not be priced\)/);
});

test("the Reviewer is given the candidate as Argus froze it: the task's change, uncommitted files included", async t => {
  // The Engineer's edit lands during its turn, after the task began.
  const edit = { then(resolve: () => void) { writeFileSync(join(home, 'summary.py'), 'print(42)\n'); resolve(); } };
  const { home, flow, id, requests, store } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added', waits: edit as unknown as Promise<unknown> },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start']]) spawnSync('git', args, { cwd: home });
  await say(flow, id, 'Make me a CSV summary tool');
  const { start, last } = store.load(id).tasks[0]!.frozen!;
  const reviewer = requests.find(request => request.role === 'reviewer');
  assert.match(reviewer?.prompt ?? '', new RegExp(`## The candidate, frozen by Argus\\nCommit ${last} holds the task's files as the Engineer handed them over, uncommitted and new ones included\\. What changed since the task began: \`git diff --stat ${start} ${last}\`; read the files that matter`));
  assert.equal(spawnSync('git', ['diff', start, last!, '--', 'summary.py'], { cwd: home, encoding: 'utf8' }).stdout.split('\n').at(-2), '+print(42)');
  // The workspace's branch and index are untouched.
  assert.equal(spawnSync('git', ['status', '--porcelain', 'summary.py'], { cwd: home, encoding: 'utf8' }).stdout, '?? summary.py\n');
});

test("PROGRESS.md speaks the operator's language: the page's own words follow their latest message", async t => {
  const { store, flow, id } = await setup(t, [{ role: 'manager', to: 'operator', letter: '42' }]);
  await say(flow, id, '六乘七是多少？');
  const progress = readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8');
  assert.match(progress, /^# 工作进展\n\nArgus 根据记录于 [\d-]+ [\d:]+ UTC 重建，没有人手工编辑。\n\n请求: the request\n已花费: 未知（1 次调用都无法定价）\n\n## 任务\n\n\| 任务 \| 标题 \| 状态 \| 已跑 \| 花费 \| 最后一句 \|/);
  assert.match(progress, /\n- [\d-]+ [\d:]+ 经理, 给 操作者: 42\n/);
});

test('a review returns the work once; the Engineer and the Reviewer each go on in their own session', async t => {
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'v1' },
    { role: 'reviewer', to: 'engineer', letter: 'Totals skip the last row.' },
    { role: 'engineer', to: 'reviewer', letter: 'v2 counts the last row' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  assert.equal((await say(flow, id, 'Make me a CSV summary tool')).status, 'idle');
  const [, , , engineer, reviewer] = requests;
  assert.equal(engineer?.resume, 'engineer-2');
  assert.equal(engineer?.prompt, '## From the Reviewer\nTotals skip the last row.');
  // The Reviewer remembers what it found in v1: the second round goes on in its session.
  assert.equal(reviewer?.resume, 'reviewer-3');
  assert.equal(reviewer?.prompt, '## From the Engineer\nv2 counts the last row');
  assert.match(reviewer?.instructions ?? '', /one Reviewer from its first look to its last review/);
});

test('an accounting hold that arrives during setup prevents the queued role from starting', async t => {
  const { store, id, requests, callAgent, events } = await setup(t, [report]);
  const flow = new Flow(store, callAgent, { onEvent: event => {
    if (event.type === 'call.start') queueMicrotask(() => flow.edit(id, project => {
      project.status = 'failed';
      project.error = 'ENOSPC';
      project.failures = [{ role: 'engineer', task: 't1', error: 'ENOSPC', usageWriteFailed: true }];
    }));
  } });
  const project = await say(flow, id, 'Check progress');
  assert.equal(requests.length, 0);
  assert.equal(project.status, 'failed');
  assert.equal(project.forManager?.length, 1);
  assert.equal(events().filter(e => e.type === 'call.end' && !e.completed).length, 1);
});

test('an interruption after recording an operator message leaves it queued exactly once on restart', async t => {
  const { flow, id, store, home, events } = await setup(t, []);
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    append(key, event);
    if (event.type === 'message') throw new Error('Interrupted after append');
  });
  assert.throws(() => flow.say(id, 'Read the new data', { request_id: 'input-1' }), /Interrupted/);
  assert.equal(events().filter(e => e.type === 'message').length, 1);
  const next = agent([report]);
  const restarted = new Flow(new Store(home), next.callAgent);
  restarted.resume(id);
  const done = await restarted.settled(id);
  assert.deepEqual(next.requests.map(r => r.prompt), ['## Message\nRead the new data']);
  assert.deepEqual(done.forManager, []);
  assert.equal(events().filter(e => e.type === 'message').length, 1);
});

for (const batch of [false, true]) test(`the first saved task consumes its Manager input before a crash (${batch ? 'batch' : 'operator'})`, async t => {
  const controller = new AbortController();
  const { flow, id, store, home } = await setup(t, [toEngineer], controller);
  let snapshot!: Project;
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    append(key, event);
    if (event.type === 'task.added') { snapshot = store.load(id); controller.abort(); }
  });
  if (batch) {
    store.save({ ...store.load(id), status: 'working', forManager: [{ text: 'Report A', input_id: 'a' }, { text: 'Report B', input_id: 'b' }] });
    flow.resume(id);
  } else await flow.say(id, 'Build the table.', { request_id: 'original' });
  await flow.settled(id);
  assert.equal(snapshot.tasks.length, 1);
  assert.deepEqual(snapshot.forManager, []);
  assert.equal(snapshot.status, 'working');
  // Simulate losing everything after the first persisted task, including the later save.
  const restored = new Store(home);
  restored.save(snapshot);
  const next = agent([{ role: 'engineer', to: 'manager', letter: 'Done.' }, report]);
  const restarted = new Flow(restored, next.callAgent);
  restarted.resume(id);
  const done = await restarted.settled(id);
  assert.equal(done.status, 'idle');
  assert.equal(done.tasks.length, 1);
  assert.deepEqual(next.requests.map(request => request.role), ['engineer', 'manager']);
});

for (const to of ['manager', 'planner'] as const) test(`a task's first closed snapshot includes its letter to the ${to}`, async t => {
  const controller = new AbortController();
  const start: Step[] = to === 'manager' ? [toEngineer] : [
    { role: 'manager', to: 'planner', letter: 'Schedule it.' },
    { role: 'planner', to: 'engineer', letter: brief },
  ];
  const { flow, id, store, home } = await setup(t, [...start,
    { role: 'engineer', to, letter: 'Final calculation.' },
  ], controller);
  let closed!: Project;
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    append(key, event);
    if (event.type === 'task.closed') { closed = store.load(id); controller.abort(); }
  });
  await say(flow, id, 'Compute it.');
  assert.equal(closed.tasks[0]?.status, 'closed');
  assert.equal(closed.forManager?.length, 1);
  assert.equal(closed.inbox.length, to === 'planner' ? 1 : 0);
  const fresh = new Store(home);
  fresh.save(closed);
  const next = agent(to === 'manager' ? [report] : [noted, { role: 'planner', to: 'planner', letter: '' }]);
  const restarted = new Flow(fresh, next.callAgent);
  restarted.resume(id);
  const done = await restarted.settled(id);
  assert.equal(done.status, 'idle');
  assert.deepEqual(done.forManager, []);
  assert.deepEqual(next.requests.map(r => r.role).sort(), to === 'planner' ? ['manager', 'planner'] : ['manager']);
  for (const request of next.requests) assert.match(request.prompt, /Final calculation/);
});

for (const first of ['add', 'steer', 'withdraw'] as const) test(`the first Planner snapshot after consuming mail includes the whole batch (${first} first)`, async t => {
  const controller = new AbortController();
  const items = [
    { action: 'add', task: '', letter: 'Third task' },
    { action: 'steer', task: 't1', letter: 'Additional data' },
    { action: 'withdraw', task: 't2', letter: 'Already covered' },
  ].sort((a, b) => Number(b.action === first) - Number(a.action === first));
  const { flow, id, store, requests } = await setup(t, [{
    role: 'planner', to: 'engineer', letters: [...items.map(row => row.letter), 'Fourth task'],
    tasks: [...items.map(row => ({ task: row.task, after: [], ...row.action === 'withdraw' && { withdraw: true as const } })),
      { task: '', after: ['t3'] }],
  }], controller);
  const project = store.load(id);
  project.status = 'working';
  project.inbox = ['Plan this batch.'];
  project.tasks = ['t1', 't2'].map(key => ({ id: key, title: key, objective: key, status: 'open', from: 'planner',
    holder: 'engineer', note: null, ...key === 't2' && { after: ['t1'] } }));
  project.questions.push({ task: 't1', role: 'engineer', question: 'Which input?' });
  store.save(project);
  const save = store.save.bind(store);
  let committed: Project | undefined;
  t.mock.method(store, 'save', (next: Project) => {
    save(next);
    if (!committed && !next.inbox.length) { committed = store.load(id); controller.abort(); }
  });
  flow.resume(id);
  await flow.settled(id);
  assert.deepEqual(requests.map(r => r.role), ['planner']);
  assert.ok(committed);
  assert.deepEqual(committed.tasks.map(task => task.id), ['t1', 't2', 't3', 't4']);
  assert.deepEqual(committed.tasks[0]!.unread, [{ from: 'planner', text: 'Additional data' }]);
  assert.equal(committed.tasks[1]!.status, 'closed');
  assert.deepEqual(committed.tasks[3]!.after, ['t3']);
});

test('an interruption after recording an answer preserves the answer and wakes its task on restart', async t => {
  const { flow, id, store, home } = await setup(t, [toEngineer, { role: 'engineer', to: 'operator', letter: 'Which column?' }]);
  const asked = await say(flow, id, 'Compute a total');
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    append(key, event);
    if (event.type === 'message') throw new Error('Interrupted after append');
  });
  assert.throws(() => flow.answer(id, asked.questions[0]!, 'The third one.'), /Interrupted/);
  const saved = store.load(id);
  assert.equal(saved.status, 'working');
  assert.deepEqual(saved.questions, []);
  const next = agent([{ role: 'engineer', to: 'manager', letter: 'Totaled.' }, report]);
  const restarted = new Flow(new Store(home), next.callAgent);
  restarted.resume(id);
  assert.equal((await restarted.settled(id)).status, 'idle');
  assert.match(next.requests[0]!.prompt, /They answered: The third one\./);
});

test("the Engineer's question holds up its task until the operator answers", async t => {
  const question = 'Round the totals, or reject the bad rows?';
  const steps: Step[] = [toEngineer, { role: 'engineer', to: 'operator', letter: question }];
  const { store, flow, id, requests } = await setup(t, steps);
  const asking = await say(flow, id, 'Make me a CSV summary tool');
  assert.equal(asking.status, 'asking');
  assert.deepEqual(asking.questions, [{ role: 'engineer', task: 't1', question }]);
  // The operator may talk to the Manager meanwhile.
  steps.push({ role: 'manager', to: 'operator', letter: 'The team needs your choice first.' });
  assert.equal((await say(flow, id, 'Also export a PDF')).status, 'asking');
  assert.equal(requests.length, 3);
  steps.push({ role: 'engineer', to: 'reviewer', letter: 'rounded' }, { role: 'reviewer', to: 'manager', letter: 'ok' }, report);
  const rested = await answer(flow, id, asking.questions[0]!, 'round');
  assert.deepEqual([rested.status, rested.questions], ['idle', []]);
  assert.equal(requests[3]?.resume, 'engineer-2');
  assert.equal(requests[3]?.prompt, `## From the operator\nYou asked the operator: ${question}\nThey answered: round`);
  assert.throws(() => flow.answer(id, asking.questions[0]!, 'again'), /no such open question/);
  assert.equal(store.load(id).status, 'idle');
});

const refusal = refusedPrompt('The turn ended without the hand-off form.');

test('a turn refused for ending without its form is told its reply may have been cut off at the output limit', () => {
  // virtiofs t43: the Reviewer put a 45 KB report in its hand-off four times; each reply outgrew Gemini's
  // 32k-token output limit, lost its form, and was told only that the form was missing.
  assert.match(refusal, /^Argus refused your hand-off: The turn ended without the hand-off form\.\n/);
  assert.match(refusal, /cut off/);
  assert.match(refusal, /in parts over several turns/);
  assert.match(refusal, /End your turn with the form again, corrected\.$/);
  assert.doesNotMatch(refusedPrompt('to: must be one of engineer, planner'), /cut off/);
});

test('a refused hand-off goes back to its writer once, in its session, with why', async t => {
  const { flow, id, requests } = await setup(t, [
    toEngineer, { role: 'engineer' }, { role: 'engineer', to: 'reviewer' }, { role: 'reviewer', to: 'manager' }, report,
  ]);
  assert.equal((await say(flow, id, 'Make me a CSV summary tool')).status, 'idle');
  assert.deepEqual([requests[2]?.resume, requests[2]?.prompt], ['engineer-2', refusal]);
});

test('a refused hand-off retry tells the resumed session about a newly added skill', async t => {
  const { home, store, id, callAgent, requests } = await setup(t, [report, { role: 'manager' }, report, report]);
  let turn = 0;
  const flow = new Flow(store, async request => {
    if (++turn === 2) {
      const skill = join(skillsHome(home), 'new-team-skill');
      mkdirSync(skill);
      writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Check the result.\n---\n');
    }
    return callAgent(request);
  });
  await say(flow, id, 'first');
  await say(flow, id, 'second');
  await say(flow, id, 'third');
  assert.equal(requests[2]!.resume, requests[1]!.resume);
  assert.ok(requests[2]!.prompt.endsWith(refusal));
  assert.match(requests[2]!.prompt, /new-team-skill: Check the result\./);
  assert.doesNotMatch(requests[3]!.prompt, /new-team-skill/);
});

for (const failure of ['throws', 'cut'] as const) test(`a failed call leaves new standing instructions pending (${failure})`, async t => {
  const { home, store, flow, id, requests } = await setup(t, [
    report, { role: 'manager', ...failure === 'throws' ? { throws: 'version handshake failed' } : { cut: true } }, report, report,
  ]);
  await say(flow, id, 'Open the session');
  const before = store.load(id).instructed?.manager;
  const skill = join(skillsHome(home), 'verify-team-result');
  mkdirSync(skill);
  writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Check the result.\n---\n');

  assert.equal((await say(flow, id, 'Use the new skill')).status, 'failed');
  assert.match(requests[1]!.prompt, /verify-team-result/);
  assert.equal(store.load(id).instructed?.manager, before);
  flow.resume(id);
  assert.equal((await flow.settled(id)).status, 'idle');
  assert.equal(requests[2]!.resume, requests[1]!.resume);
  assert.match(requests[2]!.prompt, /verify-team-result/);
  await say(flow, id, 'One more request');
  assert.doesNotMatch(requests[3]!.prompt, /verify-team-result/);
});

test('a turn that keeps ending without its form goes back three times in its session, then is a failed call: recorded, and nothing runs after it', async t => {
  // Gemini on Copilot ends a turn on "I will now inspect ..." with no tool call; on virtiofs t13 the second such
  // turn held the task until the operator resumed it.
  const steps: Step[] = [toEngineer, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }];
  const { flow, id, requests, events } = await setup(t, steps);
  const failed = await say(flow, id, 'Make me a CSV summary tool');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, "The engineer's hand-off was refused: The turn ended without the hand-off form.");
  assert.equal(requests.length, 5);
  assert.ok(requests.slice(2).every(request => request.resume === 'engineer-2'));
  assert.deepEqual(events().slice(-3).map(event => event.type), ['call.start', 'call.end', 'status']);
  // The operator's next message continues the work, in the Engineer's session.
  steps.push({ role: 'manager', to: 'operator', letter: 'Trying again.' }, { role: 'engineer', to: 'reviewer' }, { role: 'reviewer', to: 'manager' }, report);
  assert.equal((await say(flow, id, 'try again')).status, 'idle');
  assert.deepEqual([requests[6]?.resume, requests[6]?.prompt], ['engineer-2', 'Continue the task.']);
});

test('a call the agent layer cannot make is a failed call too', async t => {
  const { flow, id, requests } = await setup(t, [{ role: 'manager', throws: 'spawn codex ENOENT' }]);
  const project = await say(flow, id, 'hello');
  assert.deepEqual([project.status, project.error, requests.length], ['failed', 'spawn codex ENOENT', 1]);
});

test('a new session whose turn failed before the model answered is not gone on in, and the reply says why', async t => {
  const { store, id } = await setup(t, []);
  const requests: AgentRequest[] = [];
  // As a Codex not yet signed in: the thread is made, the turn fails, nothing is spent.
  const callAgent: CallAgent = async request => {
    requests.push(request);
    return requests.length === 1
      ? { callId: 'c1', threadId: 'unsigned', completed: false, error: 'unexpected status 401 Unauthorized', handoff: null, model: null, usage: null, ms: 1 }
      : { callId: 'c2', threadId: 'signed', completed: true, error: null, handoff: { form: request.form, to: 'operator', letters: ['Hello.'] }, model: 'fake', usage: null, ms: 1 };
  };
  const flow = new Flow(store, callAgent);
  await flow.say(id, 'hello', { request_id: 'A' });
  assert.equal((await flow.settled(id)).status, 'failed');
  assert.deepEqual(store.load(id).sessions, {});
  const reply = conversationRows(readRecord(store, id), store.load(id), { since: null, calls: [], requests: [] }).find(row => row.request_id === 'A' && row.type === 'ui.argus');
  assert.deepEqual([reply?.status, reply?.text], ['failed', 'unexpected status 401 Unauthorized']);
  assert.equal((await say(flow, id, 'hello again')).status, 'idle');
  assert.deepEqual([requests[1]?.resume, store.load(id).sessions.manager], [undefined, 'signed']);
});

test('a model service that wants paying holds the work in its own words; Resume is not offered, and a message once paid goes on', async t => {
  const { store, id } = await setup(t, []);
  let paid = false;
  const callAgent: CallAgent = async request => paid
    ? { callId: 'c2', threadId: 'm', completed: true, error: null, handoff: { form: request.form, to: 'operator', letters: ['Hello.'] }, model: 'fake', usage: null, ms: 1 }
    : { callId: 'c1', threadId: 'm', completed: false, error: '试用额度已用完。', unpaid: true, handoff: null, model: null, usage: null, ms: 1 };
  const flow = new Flow(store, callAgent);
  await flow.say(id, 'hello', { request_id: 'A' });
  const failed = await flow.settled(id);
  assert.deepEqual([failed.status, failed.error, failed.failures], ['failed', '试用额度已用完。', [{ role: 'manager', task: null, error: '试用额度已用完。', unpaid: true }]]);
  assert.equal(daemon(failed, { since: null, calls: [], requests: [] }).resumable, false);
  paid = true;
  assert.equal((await say(flow, id, 'hello again')).status, 'idle');
});

test('the Planner hands out tasks as earlier ones end, and writes to the Manager when the goal is met', async t => {
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Parse data.csv\nCheck: the parser tests pass.' },
    { role: 'engineer', to: 'reviewer', letter: 'parsed' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted: the parser reads every row.' },
    noted,
    { role: 'planner', to: 'engineer', letter: 'Write the totals report' },
    { role: 'engineer', to: 'reviewer', letter: 'reported' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'The summary tool is built and checked.' },
    report,
  ]);
  const project = await say(flow, id, 'Summarise data.csv, in stages');
  assert.equal(project.status, 'idle');
  assert.deepEqual(project.tasks.map(task => [task.id, task.title, task.from, task.status]),
    [['t1', 'Parse data.csv', 'planner', 'closed'], ['t2', 'Write the totals report', 'planner', 'closed']]);
  const [, planner, parse, , copy, replan, report2, , , , manager] = requests;
  assert.equal(copy?.prompt, 'Task t1 (Parse data.csv) closed with the Reviewer\'s letter to the Planner:\nAccepted: the parser reads every row.');
  assert.deepEqual([planner?.form, planner?.access], ['plan', 'read']);
  assert.match(planner?.prompt ?? '', /## Tasks\nThe next task opened is t1\.\n\n## Since your last turn\nFrom the Manager:\nBuild the CSV summary tool\.\nsummary\.py prints the column totals\.\n\n## Operator message\nSummarise data.csv, in stages$/);
  assert.match(parse?.prompt ?? '', /## Task t1, from the Planner\nParse data\.csv\nCheck: the parser tests pass\.$/);
  assert.equal(replan?.resume, 'planner-2');
  assert.equal(replan?.prompt, '## Tasks\n- t1 [closed] Parse data.csv\nThe next task opened is t2.\n\n## Since your last turn\nFrom the Reviewer, on task t1 (Parse data.csv):\nAccepted: the parser reads every row.');
  assert.match(report2?.prompt ?? '', /## Earlier tasks\n- t1 Parse data\.csv\. Its last word, from the Reviewer: Accepted: the parser reads every row\.\n\n## Task t2, from the Planner\n/);
  assert.equal(manager?.prompt, 'From the Planner:\nThe summary tool is built and checked.');
  assert.deepEqual(project.inbox, []);
});

test("the Manager's note to itself, after a letter from the team that needs nothing, goes nowhere", async t => {
  const { flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'manager', letter: 'Copy: t1 is under way; nothing is held up.' },
    { role: 'manager', to: 'manager', letter: 'The course holds.' },
  ]);
  const project = await say(flow, id, 'Summarise data.csv');
  assert.deepEqual(project.tasks, []);
  assert.deepEqual(project.inbox, []);
  assert.deepEqual(project.questions, []);
  assert.equal(requests.at(-1)?.prompt, 'From the Planner:\nCopy: t1 is under way; nothing is held up.');
  assert.match(requests.at(-1)?.instructions ?? '', /You keep the whole in view\./);
  assert.deepEqual(events().filter(event => event.type === 'handoff').map(event => [event.role, event.to]),
    [['manager', 'planner'], ['planner', 'manager'], ['manager', 'manager']]);
});

test("tasks the Planner opens together run side by side; one's question holds up only that one", async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { role: 'engineer', to: 'operator', letter: 'Which delimiter?' },
    { role: 'engineer', waits: held, to: 'reviewer', letter: 'parsed 2' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted 2.' },
    noted,
    // The Planner reads t2's letter at once, while t1 waits for its answer; t2's hand-over to its
    // Reviewer, which changed no plan and woke no Planner turn, it reads beside it.
    { role: 'planner', to: 'planner', letter: 'Nothing to open till t1 ends.' },
  ];
  const { flow, id, requests } = await setup(t, steps);
  await flow.say(id, 'Summarise data.csv and data2.csv');
  while (!flow.store.load(id).questions.length) await new Promise(resolve => setImmediate(resolve));
  // t1 waits for the answer while t2 goes on.
  assert.equal(flow.store.load(id).status, 'working');
  release();
  const asking = await flow.settled(id);
  assert.deepEqual([asking.status, asking.tasks.map(task => task.status), asking.inbox, asking.beside], ['asking', ['open', 'closed'], [], undefined]);
  assert.match(team(requests)[3]?.prompt ?? '', /## Running beside it, in the same workspace\n- t1 Parse data\.csv\n\n## Task t2, from the Planner\nParse data2\.csv$/);
  assert.deepEqual(team(requests).map(request => request.role), ['manager', 'planner', 'engineer', 'engineer', 'reviewer', 'planner']);
  assert.equal(team(requests)[5]?.prompt, '## Tasks\n- t1 [open, with the Engineer] Parse data.csv\n- t2 [closed] Parse data2.csv\nThe next task opened is t3.\n\n'
    + '## Copies and hand-overs inside your tasks since your last turn\nFrom the Engineer to the Reviewer, on task t2 (Parse data2.csv), as the work goes:\nparsed 2\n\n'
    + '## Since your last turn\nFrom the Reviewer, on task t2 (Parse data2.csv):\nAccepted 2.');
  steps.push(
    { role: 'engineer', to: 'reviewer', letter: 'parsed 1' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted 1.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Both files are parsed.' },
    report,
  );
  assert.equal((await answer(flow, id, asking.questions[0]!, 'comma')).status, 'idle');
  assert.equal(team(requests)[8]?.prompt, '## Tasks\n- t1 [closed] Parse data.csv\n- t2 [closed] Parse data2.csv\nThe next task opened is t3.\n\n'
    + '## Since your last turn\nFrom the Reviewer, on task t1 (Parse data.csv):\nAccepted 1.');
});

test('a task the Planner opens waits for the tasks it names, and starts once they have all closed', async t => {
  const { home, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Train the baseline', 'Train the method', 'Compare the two'],
      tasks: [{ task: '', after: [] }, { task: '', after: [] }, { task: '', after: ['t1', 't2', 't9', 't3'] }] },
    { role: 'engineer', to: 'planner', letter: 'baseline trained' },
    { role: 'engineer', later: true, to: 'planner', letter: 'method trained' },
    noted, noted, noted,
    // The Planner reads the first letter while the method still trains.
    { role: 'planner', to: 'planner', letter: 'The comparison waits for the method.' },
    { role: 'engineer', to: 'planner', letter: 'The method beats the baseline.', open: ['results/compare.md'] },
    { role: 'planner', to: 'planner', letter: 'The comparison runs.' },
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  mkdirSync(join(home, 'results'));
  writeFileSync(join(home, 'results', 'compare.md'), '# Compare\n');
  const project = await say(flow, id, 'Does the method beat the baseline?');
  // Only tasks opened before it are waited for: a later or unknown one is none.
  assert.deepEqual(project.tasks.map(task => [task.id, task.after ?? []]), [['t1', []], ['t2', []], ['t3', ['t1', 't2']]]);
  const turns = team(requests).map(request => request.role === 'engineer' ? /## Task (t\d)/.exec(request.prompt)?.[1] : request.role);
  assert.deepEqual(turns, ['manager', 'planner', 't1', 't2', 'planner', 't3', 'planner', 'planner', 'manager']);
  assert.equal(team(requests)[4]?.prompt.split('\n\n## Since')[0], '## Tasks\n- t1 [closed] Train the baseline\n- t2 [open, with the Engineer] Train the method\n'
    + '- t3 [open, waits for t2] Compare the two\nThe next task opened is t4.');
  // The letter that ends a task with a result names its files, kept in the record beside it.
  assert.deepEqual(events().flatMap(event => event.type === 'handoff' && event.task === 't3' ? [event.open] : []), [['results/compare.md']]);
});

test('the tasks a Planner letter names by the ids it was told are the ones it opened, though the Manager opened one meanwhile', async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', waits: held, to: 'engineer', letters: ['Train the baseline', 'Evaluate it'], tasks: [{ task: '', after: [] }, { task: '', after: ['t1'] }] },
    { role: 'manager', to: 'engineer', letter: 'Fix the typo in the README' },
    { role: 'engineer', waits: held, to: 'engineer', letter: 'Fixing.' },
  ]);
  await flow.say(id, 'Train and evaluate a baseline');
  await flow.say(id, 'Also fix the README typo');
  while (requests.length < 4) await new Promise(resolve => setImmediate(resolve));
  flow.stop(id);
  release();
  const project = await flow.settled(id);
  assert.deepEqual(project.tasks.map(task => [task.id, task.title, task.after ?? []]),
    [['t1', 'Fix the typo in the README', []], ['t2', 'Train the baseline', []], ['t3', 'Evaluate it', ['t2']]]);
});

test("the Planner writes to a task under way, and its holder reads the letter at their next turn", async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, events, store } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Train the baseline' },
    { role: 'engineer', waits: held, to: 'engineer', letter: 'Still training.' },
    { role: 'manager', to: 'planner', letter: 'The operator wants the newer model.' },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Switch to the newer model now.'], tasks: [{ task: 't1', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Switched; the baseline runs on the newer model.' },
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  await flow.say(id, 'Train a baseline');
  while (requests.length < 3) await new Promise(resolve => setImmediate(resolve));
  await flow.say(id, 'Use the newer model');
  // The letter opens no task; it waits on t1 for its holder's next turn.
  while (!flow.store.load(id).tasks[0]?.unread?.length) await new Promise(resolve => setImmediate(resolve));
  const incoming = events().find(event => event.type === 'handoff' && event.letter === 'Switch to the newer model now.');
  assert.equal(incoming && 'task' in incoming ? incoming.task : undefined, 't1');
  assert.ok(!events().some(event => event.type === 'call.end' && event.task === 't1'));
  assert.equal(taskTrace(store, store.load(id), 't1').groups.at(-1)?.role, 'planner');
  release();
  const project = await flow.settled(id);
  assert.deepEqual([project.status, project.tasks.length, project.tasks[0]?.unread], ['idle', 1, undefined]);
  assert.equal(team(requests)[5]?.prompt, '## From the Engineer\nStill training.\n\n## From the Planner, since the task\'s last turn\nSwitch to the newer model now.');
});

test("a letter to a task under way goes into its holder's turn at once, where the turn can take one", async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Train the baseline' },
    { role: 'engineer', waits: held, to: 'planner', letter: 'Trained, on the newer model.' },
    { role: 'manager', to: 'planner', letter: 'The operator wants the newer model.' },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Switch to the newer model now.'], tasks: [{ task: 't1', after: [] }] },
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  const steered: string[][] = [];
  Object.assign(callAgent, { steer: async (session: string, text: string) => { steered.push([session, text]); return true; } });
  await flow.say(id, 'Train a baseline');
  while (requests.length < 3) await new Promise(resolve => setImmediate(resolve));
  await flow.say(id, 'Use the newer model');
  while (!steered.length) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.deepEqual(steered, [[`${id}/t1.engineer`, '## From the Planner, during your turn\nSwitch to the newer model now.']]);
  assert.deepEqual([project.status, project.tasks.length, project.tasks[0]?.unread ?? []], ['idle', 1, []]);
});

test('replay the recorded Manager supplement: an explicit task target delivers the same letter without adding t2', async t => {
  const record = readFileSync(new URL('./fixtures/manager-task-update/events.jsonl', import.meta.url), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as FlowEvent);
  const added = record.filter(event => event.type === 'task.added').map(event => event.task);
  const letters = record.filter(event => event.type === 'handoff').filter(event => event.role === 'manager' && event.to === 'engineer');
  const messages = record.filter(event => event.type === 'message');
  assert.ok(messages[0]!.request_id);
  assert.ok(messages[1]!.request_id);
  assert.deepEqual(added.map(task => [task.id, task.title]), [['t1', added[0]!.title], ['t2', added[0]!.title]]);
  assert.match(letters[1]!.letter, /继续现有任务/);
  assert.equal(letters[1]!.letter, added[1]!.objective);
  for (const target of ['', 't1']) await t.test(target ? 'target the original task' : 'reproduce the original untargeted hand-off', async t => {
    const held = gate();
    t.after(held.open);
    // The original record has no task field. Supply the new form's empty value to replay it,
    // then change only that field to t1; the recorded letters and operator messages stay verbatim.
    const handoff = judge('manager', formSchema('manager'), { to: 'engineer', letter: letters[1]!.letter, open: [], task: target });
    assert.ok(typeof handoff !== 'string', String(handoff));
    const { flow, id, requests, events, store, callAgent } = await setup(t, [
      { role: 'manager', to: 'engineer', letter: letters[0]!.letter },
      { role: 'engineer', waits: held.shut, to: 'operator', letter: 'Waiting for input.' },
      { role: 'manager', to: handoff.to, letters: handoff.letters, ...handoff.tasks ? { tasks: handoff.tasks } : {} },
      ...target ? [] : [{ role: 'engineer' as const, to: 'operator', letter: 'A second Engineer started.' }],
    ]);
    const steered: string[][] = [];
    Object.assign(callAgent, { steer: async (session: string, text: string) => { steered.push([session, text]); return true; } });
    await flow.say(id, messages[0]!.text, { request_id: messages[0]!.request_id! });
    while (requests.length < 2) await tick();
    await flow.say(id, messages[1]!.text, { request_id: messages[1]!.request_id! });
    const project = store.load(id);
    assert.deepEqual(project.tasks.map(task => [task.id, task.objective]),
      added.slice(0, target ? 1 : 2).map((task, i) => [task.id, withOperator(task.objective, messages[i]!.text)]));
    assert.deepEqual(steered, target ? [[`${id}/t1.engineer`, `## From the Manager, during your turn\n${withOperator(letters[1]!.letter, messages[1]!.text)}`]] : []);
    assert.equal(events().filter(event => event.type === 'task.added').length, target ? 1 : 2);
    if (target) {
      assert.deepEqual(project.tasks[0]!.unread, [{ from: 'manager', text: withOperator(letters[1]!.letter, messages[1]!.text) }]);
      assert.ok(events().some(event => event.type === 'handoff' && event.role === 'manager' && event.task === 't1'
        && event.letter === letters[1]!.letter && event.answers === messages[1]!.request_id));
    }
    held.open();
    const settled = await flow.settled(id);
    assert.equal(settled.status, 'asking');
    assert.equal(requests.filter(request => request.role === 'engineer').length, target ? 1 : 2);
  });
});

for (const holder of ['engineer', 'reviewer'] as const) for (const steer of [false, true]) {
  test(`the Manager writes to the task's ${holder}, read ${steer ? 'during this turn' : 'next turn'}, without opening another task`, async t => {
    const held = gate();
    t.after(held.open);
    const letter = '继续现有任务，使用新模型。';
    const { flow, id, requests, events, store, callAgent } = await setup(t, [
      toEngineer,
      ...holder === 'reviewer' ? [{ role: 'engineer' as const, to: 'reviewer', letter: 'Ready to check.' }] : [],
      { role: holder, waits: held.shut, to: 'engineer', letter: 'Carry on.' },
      { role: 'manager', to: 'engineer', letter, tasks: [{ task: 't1', after: [] }] },
      { role: 'engineer', to: 'manager', letter: 'Switched models.' },
      report,
    ]);
    const steered: string[][] = [];
    Object.assign(callAgent, { steer: async (session: string, text: string) => { steered.push([session, text]); return steer; } });
    await flow.say(id, 'Build the CSV summary tool');
    while (!requests.some(request => request.role === holder && request.session === `${id}/t1.${holder}`)) await tick();
    await flow.say(id, '使用新模型');
    assert.deepEqual(steered, [[`${id}/t1.${holder}`, `## From the Manager, during your turn\n${withOperator(letter, '使用新模型')}`]]);
    assert.deepEqual(store.load(id).tasks[0]?.unread, [{ from: 'manager', text: withOperator(letter, '使用新模型') }]);
    assert.equal(taskTrace(store, store.load(id), 't1').groups.at(-1)?.role, 'manager');
    held.open();
    const project = await flow.settled(id);
    assert.deepEqual([project.status, project.tasks.length, project.tasks[0]?.objective, project.tasks[0]?.unread], ['idle', 1, withOperator(brief, 'Build the CSV summary tool'), undefined]);
    assert.equal(events().filter(event => event.type === 'task.added').length, 1);
    assert.ok(events().some(event => event.type === 'handoff' && event.role === 'manager' && event.task === 't1' && event.letter === letter));
    const next = requests.find(request => request.role === 'engineer' && request.prompt.startsWith(`## From the ${holder === 'engineer' ? 'Engineer' : 'Reviewer'}\nCarry on.`));
    assert.ok(next);
    assert.equal(next.prompt.includes(`## From the Manager, since the task's last turn\n${withOperator(letter, '使用新模型')}`), !steer);
  });
}

test('the operator talks to the Manager while the team works, and what it hands on runs beside the work', async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, events } = await setup(t, [
    toEngineer,
    { role: 'engineer', waits: held, to: 'reviewer', letter: 'summary.py added' },
    { role: 'manager', to: 'engineer', letter: 'Export the totals as a PDF' },
    { role: 'engineer', to: 'reviewer', letter: 'PDF added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted: the PDF.' },
    { role: 'manager', to: 'operator', letter: 'The PDF is ready; the summary tool is on its way.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  await flow.say(id, 'Make me a CSV summary tool');
  // The Engineer is still on t1 when the operator writes again: the Manager answers at once.
  const reply = await flow.say(id, 'Also export the totals as a PDF');
  assert.deepEqual([reply?.to, flow.store.load(id).tasks.map(task => [task.id, task.status, task.holder])],
    ['engineer', [['t1', 'open', 'engineer'], ['t2', 'open', 'engineer']]]);
  // t2 goes through to its report while t1 is still held.
  while (requests.length < 6) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.deepEqual([project.status, project.tasks.map(task => task.status)], ['idle', ['closed', 'closed']]);
  assert.deepEqual(requests.map(request => request.role),
    ['manager', 'engineer', 'manager', 'engineer', 'reviewer', 'manager', 'reviewer', 'manager']);
  // Each message is recorded when the Manager takes it up, so the letter after it is its reply.
  const conversation = events().filter(event => event.type === 'message' || (event.type === 'handoff' && event.role === 'manager'));
  assert.deepEqual(conversation.map(event => 'letter' in event ? event.letter : 'text' in event ? event.text : ''), [
    'Make me a CSV summary tool', brief, 'Also export the totals as a PDF', 'Export the totals as a PDF',
    'The PDF is ready; the summary tool is on its way.', report.letter,
  ]);
});

test("a letter for the Manager outlasts its failed turn, and reaches it when the work resumes", async t => {
  const { home, flow, id, events } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    { role: 'manager', throws: 'the relay is down' },
  ]);
  const failed = await say(flow, id, 'Make me a CSV summary tool');
  assert.deepEqual([failed.status, failed.forManager?.map(letter => typeof letter === 'string' ? letter : letter.text)], ['failed', ['From the Reviewer, on task t1 (Build the CSV summary tool.):\nAccepted.']]);
  // The failed call is recorded as ended, so nothing shows it as under way.
  assert.deepEqual(events().filter(event => event.type === 'call.end').at(-1), { ...events().filter(event => event.type === 'call.end').at(-1),
    role: 'manager', completed: false, error: 'the relay is down' });
  const next = agent([report]);
  const again = new Flow(new Store(home), next.callAgent);
  again.resume(id);
  const project = await again.settled(id);
  assert.deepEqual([project.status, project.forManager], ['idle', []]);
  assert.equal(next.requests[0]?.prompt, 'From the Reviewer, on task t1 (Build the CSV summary tool.):\nAccepted.');
  // Taken, it is gone from the record too: a process started after this one never hands it on again.
  assert.deepEqual(new Store(home).load(id).forManager, []);
});

test("the operator's message outlasts a Manager turn the process stopped, and reaches it when the work resumes", async t => {
  const controller = new AbortController();
  const { home, flow, id, events } = await setup(t, [{ role: 'manager', interrupt: true }], controller);
  const stopped = await say(flow, id, 'What is 6 times 7?');
  // The message waits named, so the turn that takes it up later, and its letter, name it.
  assert.deepEqual(stopped.forManager?.map(letter => typeof letter === 'string' ? letter : [letter.text, typeof letter.request_id]), [['What is 6 times 7?', 'string']]);
  const next = agent([{ role: 'manager', to: 'operator', letter: '42' }]);
  const again = new Flow(new Store(home), next.callAgent);
  again.resume(id);
  const project = await again.settled(id);
  // The turn the stop cut off goes on in its session.
  assert.deepEqual([next.requests[0]?.resume, next.requests[0]?.prompt], ['manager-1', 'What is 6 times 7?']);
  assert.deepEqual(project.forManager, []);
  // Its words are in the conversation once, and the reply follows them.
  assert.deepEqual(events().filter(event => event.type === 'message' || event.type === 'handoff').map(event => event.type), ['message', 'handoff']);
});

test('a failed turn holds up only its task: the rest goes on, and the project shows it failed once nothing else does', async t => {
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { role: 'engineer', throws: 'spawn codex ENOENT' },
    { role: 'engineer', later: true, to: 'planner', letter: 'data2.csv parsed' },
    noted,
    { role: 'planner', to: 'planner', letter: 'Waiting for data.csv.' },
  ];
  const { flow, id, requests } = await setup(t, steps);
  const failed = await say(flow, id, 'Summarise data.csv and data2.csv');
  assert.deepEqual([failed.status, failed.error, failed.failures], ['failed', 'spawn codex ENOENT', [{ role: 'engineer', task: 't1', error: 'spawn codex ENOENT' }]]);
  assert.deepEqual(failed.tasks.map(task => task.status), ['open', 'closed']);
  // The operator resumes the work: the failed task goes on, and nothing else is done again.
  steps.push({ role: 'engineer', to: 'planner', letter: 'data.csv parsed' }, noted, { role: 'planner', to: 'manager', letter: 'Both parsed.' }, report);
  flow.resume(id);
  const project = await flow.settled(id);
  assert.deepEqual([project.status, project.error, project.failures], ['idle', null, []]);
  assert.deepEqual(team(requests).map(request => request.role), ['manager', 'planner', 'engineer', 'engineer', 'planner', 'engineer', 'planner', 'manager']);
});

/** An installed pack whose work is finished once `finished` is in the workspace, which here is the home. */
function stagedPack(home: string): void {
  const dir = join(packsHome(home), 'stages');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: stages\ndescription: test pack\nversion: 1\nsetup: install\nat_rest: rest.py\n---\nbody\n');
  writeFileSync(join(dir, 'install'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(dir, 'rest.py'), 'import json, os, sys\nif not os.path.exists(os.path.join(json.load(sys.stdin)["workspace"], "finished")):\n    print("No final report.")\n    sys.exit(1)\n');
}
const unfinishedLetters = (requests: AgentRequest[]): AgentRequest[] => requests.filter(request => request.prompt.includes('the work has come to rest, but it is not finished.\n'));
const done: Step = { role: 'engineer', to: 'manager', letter: 'Proved.' };
const toItself: Step = { role: 'manager', to: 'manager', letter: 'Done.' };

test('work a pack finds unfinished goes back to the Manager twice, then rests as failed; the operator\'s word gives it two more', async t => {
  const steps = [toEngineer, done, toItself, toItself, toItself];
  const { home, flow, id, requests, events } = await setup(t, steps);
  stagedPack(home);
  const project = await say(flow, id, 'Prove it.');
  assert.equal(project.status, 'failed');
  assert.match(project.error ?? '', /^The work stopped before it was finished\. The stages pack's check: No final report\.$/);
  assert.equal(unfinishedLetters(requests).length, 2);
  assert.ok(!events().some(event => event.type === 'status' && event.status === 'idle'), 'never shown as finished');
  steps.push(toItself, toItself);
  flow.resume(id);
  assert.equal((await flow.settled(id)).status, 'failed');
  assert.equal(unfinishedLetters(requests).length, 4);
});

test('work a pack finds unfinished is finished once what was missing is there', async t => {
  const steps: Step[] = [toEngineer, done, toItself];
  const { home, flow, id, requests } = await setup(t, steps);
  stagedPack(home);
  steps.push({ role: 'manager', to: 'engineer', letter: 'Write the report.' }, { ...done, writes: 'finished' }, report);
  const project = await say(flow, id, 'Prove it.');
  assert.deepEqual([project.status, project.error], ['idle', null]);
  assert.equal(unfinishedLetters(requests).length, 1);
});

test('a pack is not asked about a reply that opened no task', async t => {
  const { home, flow, id, requests } = await setup(t, [report]);
  stagedPack(home);
  assert.equal((await say(flow, id, 'What is this?')).status, 'idle');
  assert.equal(unfinishedLetters(requests).length, 0);
});

const gate = () => { let open = (): void => {}; const shut = new Promise<void>(resolve => { open = resolve; }); return { shut, open }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const timing of ['before delivery', 'after delivery']) {
  test(`an unread Manager letter returns to the Manager when its task closes ${timing}`, async t => {
    const engineer = gate(), manager = gate();
    t.after(engineer.open);
    t.after(manager.open);
    const letter = 'Also log the loss.';
    const { flow, id, store, requests, events } = await setup(t, [
      toEngineer,
      { role: 'engineer', waits: engineer.shut, to: 'manager', letter: 'Baseline trained.' },
      { role: 'manager', ...timing === 'before delivery' ? { waits: manager.shut } : {},
        to: 'engineer', letter, tasks: [{ task: 't1', after: [] }] },
      report, report,
    ]);
    await flow.say(id, 'Train a baseline');
    while (requests.length < 2) await tick();
    const supplement = flow.say(id, 'Also log the loss');
    while (requests.length < 3) await tick();
    if (timing === 'after delivery') {
      await supplement;
      assert.deepEqual(store.load(id).tasks[0]?.unread, [{ from: 'manager', text: withOperator(letter, 'Also log the loss') }]);
    }
    engineer.open();
    if (timing === 'before delivery') {
      while (store.load(id).tasks[0]?.status !== 'closed') await tick();
      manager.open();
    }
    await supplement;
    const project = await flow.settled(id);
    assert.deepEqual([project.status, project.tasks.length, project.tasks[0]?.status, project.tasks[0]?.unread, project.inbox], ['idle', 1, 'closed', undefined, []]);
    // The returned letter reaches the Manager once, read with any other team letter waiting beside it.
    assert.equal(requests.filter(request => request.role === 'manager' && request.prompt.includes(`Your letter to task t1, which is not open, was not read:\n${withOperator(letter, 'Also log the loss')}`)).length, 1);
    assert.ok(!requests.some(request => request.role === 'planner'));
    assert.equal(events().filter(event => event.type === 'task.added').length, 1);
  });
}

test("a Planner's letter to a task that closed during its turn goes back to it, and the ids its other letters name hold", async t => {
  const t1 = gate(), planner = gate();
  const { flow, id, store, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Train the baseline' },
    { role: 'engineer', waits: t1.shut, to: 'planner', letter: 'Baseline trained.' },
    { role: 'manager', to: 'planner', letter: 'Also evaluate and compare.' },
    { role: 'planner', waits: planner.shut, to: 'engineer', letters: ['Also log the loss.', 'Evaluate it', 'Compare'],
      tasks: [{ task: 't1', after: [] }, { task: '', after: [] }, { task: '', after: ['t2'] }] },
  ]);
  await flow.say(id, 'Train a baseline');
  while (requests.length < 3) await tick();
  await flow.say(id, 'Also evaluate and compare');
  t1.open();
  while (store.load(id).tasks[0]?.status !== 'closed') await tick();
  flow.stop(id);
  planner.open();
  const project = await flow.settled(id);
  assert.deepEqual(project.tasks.map(task => [task.id, task.title, task.after ?? []]),
    [['t1', 'Train the baseline', []], ['t2', 'Evaluate it', []], ['t3', 'Compare', ['t2']]]);
  assert.deepEqual(events().filter(event => event.type === 'handoff' && event.role === 'planner' && event.to === 'engineer')
    .slice(-3).map(event => 'task' in event ? event.task : undefined), ['t1', undefined, undefined]);
  assert.equal(project.inbox.at(-1), 'Your letter to task t1, which is not open, was not read:\nAlso log the loss.');
});

test('a letter that reaches a task during the turn that closes it goes back to the Planner', async t => {
  const t1 = gate();
  const { flow, id, store, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Train the baseline' },
    { role: 'engineer', waits: t1.shut, to: 'planner', letter: 'Baseline trained.' },
    { role: 'manager', to: 'planner', letter: 'Use the newer data.' },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Switch to the newer data now.'], tasks: [{ task: 't1', after: [] }] },
    { role: 'planner', to: 'planner', letter: 'The baseline must be trained again on the newer data.' },
  ]);
  await flow.say(id, 'Train a baseline');
  while (requests.length < 3) await tick();
  await flow.say(id, 'Use the newer data');
  while (!store.load(id).tasks[0]?.unread?.length) await tick();
  t1.open();
  const project = await flow.settled(id);
  assert.deepEqual([project.tasks[0]?.status, project.tasks[0]?.unread], ['closed', undefined]);
  assert.match(team(requests)[5]!.prompt, /Your letter to task t1, which is not open, was not read:\nSwitch to the newer data now\./);
});

test('a stopped project stays stopped through a failed Manager turn, a chat and an answer', async t => {
  const engineer = gate();
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'engineer', letter: brief },
    { role: 'engineer', waits: engineer.shut, to: 'operator', letter: 'Which column?' },
    { role: 'manager', throws: 'network down' },
    // The operator's next message takes the place of the one the failed turn left.
    { role: 'manager', to: 'operator', letter: 'The team is stopped.' },
  ]);
  await flow.say(id, 'Make me a CSV summary tool');
  while (requests.length < 2) await tick();
  flow.stop(id);
  engineer.open();
  assert.equal((await flow.settled(id)).status, 'stopped');
  await flow.say(id, 'How is it going?');
  await flow.say(id, 'OK');
  const [question] = (await flow.settled(id)).questions;
  flow.answer(id, question!, 'The second one.');
  const project = await flow.settled(id);
  assert.deepEqual([project.status, requests.map(request => request.role)], ['stopped', ['manager', 'engineer', 'manager', 'manager']]);
  assert.match(requests.at(-1)!.prompt, /OK\s*$/);
});

test('letters to the Manager are taken one for one: the same words twice are two letters, handed on twice', async t => {
  const first = gate(), second = gate();
  const { flow, id, store, requests } = await setup(t, [
    { role: 'manager', throws: 'boom' },
    { role: 'manager', waits: first.shut, to: 'operator', letter: 'a' },
    { role: 'manager', waits: second.shut, to: 'operator', letter: 'b' },
    { role: 'manager', to: 'operator', letter: 'c' },
  ]);
  await flow.say(id, 'continue');
  await flow.settled(id);
  const again = flow.say(id, 'continue');
  while (requests.length < 2) await tick();
  first.open();
  while (requests.length < 3) await tick();
  const other = flow.say(id, 'other');
  second.open();
  await Promise.all([again, other]);
  await flow.settled(id);
  assert.deepEqual(requests.map(request => request.prompt.trim().split('\n').at(-1)), ['continue', 'continue', 'continue', 'other']);
  assert.deepEqual(store.load(id).forManager, []);
});

test('questions wait side by side, and each answer goes to its own asker', async t => {
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { role: 'engineer', to: 'operator', letter: 'Which delimiter?' },
    { role: 'engineer', to: 'operator', letter: 'Which encoding?' },
  ];
  const { flow, id, requests } = await setup(t, steps);
  const asking = await say(flow, id, 'Summarise data.csv and data2.csv');
  assert.deepEqual([asking.status, asking.questions], ['asking', [
    { role: 'engineer', task: 't1', question: 'Which delimiter?' }, { role: 'engineer', task: 't2', question: 'Which encoding?' },
  ]]);
  // Beside t1, the Planner also reads t2's hand-over to its Reviewer, in the same turn or one of its own.
  steps.push({ role: 'engineer', to: 'reviewer', letter: 'parsed 2' }, { role: 'reviewer', to: 'planner', letter: 'Accepted 2.' }, noted,
    { role: 'planner', to: 'planner', letter: 'Waiting for t1.' }, { role: 'planner', to: 'planner', letter: 'Still waiting for t1.' });
  const one = await answer(flow, id, asking.questions[1]!, 'UTF-8');
  assert.deepEqual([one.status, one.questions.map(question => question.task)], ['asking', ['t1']]);
  assert.equal(team(requests)[4]?.prompt, '## From the operator\nYou asked the operator: Which encoding?\nThey answered: UTF-8');
});

test("a task's turns name its giver, so the Planner hears only of the tasks it gave", async t => {
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  await say(flow, id, 'Make me a CSV summary tool');
  assert.deepEqual(requests.map(request => request.giver), [undefined, 'manager', 'manager', undefined]);
});

test('a task that cannot go on as briefed goes back to the Planner, and on to the Manager', async t => {
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Parse data.csv' },
    { role: 'engineer', to: 'planner', letter: 'The data has no totals column.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Nothing to total: the operator must name a column.' },
    { role: 'manager', to: 'operator', letter: 'The data cannot give totals; tell me which column to sum.' },
  ]);
  const project = await say(flow, id, 'Summarise data.csv, in stages');
  assert.equal(project.status, 'idle');
  assert.deepEqual(project.tasks.map(task => [task.status, task.note]), [['closed', { from: 'engineer', text: 'The data has no totals column.' }]]);
  // The Manager hears of the task that could not go on as soon as it closes, before the Planner writes.
  assert.equal(requests[3]?.prompt, "Task t1 (Parse data.csv) closed with the Engineer's letter to the Planner:\nThe data has no totals column.");
  assert.match(requests[4]?.prompt ?? '', /- t1 \[closed\] Parse data\.csv\nThe next task opened is t2\.\n\n## Since your last turn\nFrom the Engineer, on task t1 \(Parse data\.csv\):\nThe data has no totals column\.$/);
  assert.equal(requests[5]?.resume, 'manager-1');
  assert.equal(requests[5]?.prompt, 'From the Planner:\nNothing to total: the operator must name a column.');
});

test('every task that closes to the Planner reaches the Manager as written, accepted or not (replays closed-unheard)', async t => {
  // A math project's record: Reviewers closed t4 and then t3 to the Planner, t3 accepting the review but not
  // the main theorem; neither copied the Manager, who heard nothing until the Planner's final report.
  const record = readFileSync(new URL('./fixtures/closed-unheard/events.jsonl', import.meta.url), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { type: string; task: string | { id: string; title: string }; letter?: string });
  const title = (id: string) => record.flatMap(event => event.type === 'task.added' && typeof event.task === 'object' && event.task.id === id ? [event.task.title] : [])[0]!;
  const closing = (id: string) => record.find(event => event.type === 'handoff' && event.task === id)!.letter!;
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: [title('t4'), title('t3')], tasks: [{ task: '', after: [] }, { task: '', after: ['t1'] }] },
    { role: 'engineer', to: 'reviewer', letter: 'Delivered.' },
    { role: 'reviewer', to: 'planner', letter: closing('t4') },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'reviewer', letter: 'Delivered.' },
    { role: 'reviewer', to: 'planner', letter: closing('t3') },
    noted,
    { role: 'planner', to: 'manager', letter: 'Both guides are delivered.' },
    report,
  ]);
  const project = await say(flow, id, 'Review family 077');
  assert.equal(project.status, 'idle');
  const managers = requests.filter(request => request.role === 'manager').map(request => request.prompt);
  // While a task is still open, Argus adds its measure of the pace; the closing letter itself comes as written.
  assert.match(managers[1]!, /\n\n## Pace, as Argus measures it\n0 of 1 open tasks have a turn under way; 0 wait for others\.\n- t2 /);
  assert.deepEqual(managers.slice(1, 3).map(prompt => prompt.replace(/\n\n## Pace, as Argus measures it[\s\S]*$/, '')), [
    `Task t1 (${title('t4')}) closed with the Reviewer's letter to the Planner:\n${closing('t4')}`,
    `Task t2 (${title('t3')}) closed with the Reviewer's letter to the Planner:\n${closing('t3')}`,
  ]);
  assert.equal(managers[3], 'From the Planner:\nBoth guides are delivered.');
});

test('an Engineer delivers work that needs no second judgment straight to the Planner, and the task closes without review', async t => {
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Fix the typo in README' },
    { role: 'engineer', to: 'planner', letter: 'Fixed: "recieve" is "receive" in README.md.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  const project = await say(flow, id, 'Fix the README typo');
  assert.deepEqual(project.tasks.map(task => [task.status, task.note]), [['closed', { from: 'engineer', text: 'Fixed: "recieve" is "receive" in README.md.' }]]);
  assert.deepEqual(requests.map(request => request.role), ['manager', 'planner', 'engineer', 'manager', 'planner', 'manager']);
  assert.match(String(formSchema('engineer').properties!.to!.description), /planner, the delivery, done, when it needs no second judgment \(you judge which\)/);
});

test('a restarted process continues from project.json', async t => {
  const controller = new AbortController();
  const { home, flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', interrupt: true },
  ], controller);
  const interrupted = await say(flow, id, 'Make me a CSV summary tool');
  assert.equal(requests.length, 3);
  assert.equal(interrupted.status, 'working');
  const store = new Store(home);
  assert.deepEqual(store.load(id).tasks[0]?.holder, 'reviewer');
  const next = agent([{ role: 'manager', to: 'operator', letter: 'Carrying on.' }, { role: 'reviewer', to: 'manager', letter: 'ok' }, report]);
  const project = await say(new Flow(store, next.callAgent), id, 'continue');
  assert.equal(project.status, 'idle');
  assert.equal(next.requests[0]?.resume, 'manager-1');
  // A restarted review goes on in the Reviewer's session, with the letter it was reading.
  assert.equal(next.requests[1]?.resume, 'reviewer-3');
  assert.match(next.requests[1]?.prompt ?? '', /## From the Engineer\nsummary\.py added$/);
});

test("the projects are what is named as one: a file the desktop leaves beside them is none", async t => {
  const { store, id } = await setup(t, []);
  writeFileSync(join(store.home, 'projects', '.DS_Store'), '');
  assert.deepEqual(store.list().map(project => project.id), [id]);
});

test('one process owns the state root; a dead owner is replaced', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-owner-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const release = store.own();
  assert.throws(() => store.own(), new RegExp(`in use by process ${process.pid}`));
  release();
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(join(home, 'owner.json'), JSON.stringify({ pid }));
  store.own()();
  assert.throws(() => readFileSync(join(home, 'owner.json')), { code: 'ENOENT' });
});

test('a save outlasts another program holding project.json a moment', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { store, id } = await setup(t, []);
  // Windows refuses to replace a file another program has open without delete sharing, as a
  // virus scanner or an indexer may.
  const holder = spawn('powershell', ['-NoProfile', '-Command', `$file = [IO.File]::Open('${join(store.dir(id), 'project.json')}', 'Open', 'Read', 'Read');`
    + ` [Console]::WriteLine('held'); Start-Sleep -Milliseconds 500; $file.Close()`]);
  await once(holder.stdout, 'data');
  store.save({ ...store.load(id), request: 'changed' });
  assert.equal(store.load(id).request, 'changed');
});

test('the first line of a task title is retained beyond 100 characters', async t => {
  const title = '检查长标题中的所有要求'.repeat(16) + '标题结束';
  const { flow, id } = await setup(t, [{ role: 'manager', to: 'engineer', letter: `${title}\n完整任务说明。` }, { role: 'engineer', to: 'operator', letter: '请确认输入。' }]);
  assert.equal((await say(flow, id, '检查完整标题')).tasks[0]?.title, title);
});

/** The card of the operator's message on the map. */
const qa = (store: Store, project: ReturnType<Store['load']>) => progressMap(store, project, 0, []).tasks.find(task => 'turn_kind' in task)!;

// Backend review reproductions: a message handed to the team was marked answered too soon.
test('a message handed to the Planner is not answered while the Planner waits for the operator', async t => {
  const { flow, id, store } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Plan the study.' },
    { role: 'planner', to: 'operator', letter: 'Which dataset?' },
  ]);
  const project = await say(flow, id, 'Study X');
  assert.deepEqual([project.status, qa(store, project).status], ['asking', 'in_progress']);
});

test('a message whose tasks wait on each other is answered once the last of them closes', async t => {
  const training = gate();
  const { flow, id, store, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Plan the study.' },
    { role: 'planner', to: 'engineer', letters: ['Collect data', 'Train on it'], tasks: [{ task: '', after: [] }, { task: '', after: ['t1'] }] },
    { role: 'engineer', to: 'planner', letter: 'Data collected.' },
    { role: 'engineer', to: 'planner', letter: 'Trained.', waits: training.shut },
    { role: 'planner', to: 'planner', letter: 'Waiting for training.' },
    noted, noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  void flow.say(id, 'Study X');
  while (team(requests).length < 4) await tick();
  assert.deepEqual([store.load(id).tasks.map(task => task.status), qa(store, store.load(id)).status], [['closed', 'open'], 'in_progress']);
  training.open();
  assert.equal(qa(store, await flow.settled(id)).status, 'done');
});

test('a new Manager question on a stopped project can still retry a busy session', async t => {
  const { flow, id, requests } = await setup(t, [report]);
  flow.stop(id);
  const done = await say(flow, id, 'Only answer me.');
  assert.equal(done.status, 'stopped');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.canRetry?.(), true);
});

test('a charged first turn keeps its session even if it sent no visible step', async t => {
  const { store, id } = await setup(t, []);
  const flow = new Flow(store, async () => ({
    callId: 'paid', threadId: 'session-with-usage', completed: false, error: 'interrupted', model: 'test', handoff: null, ms: 1,
    usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, cost_usd: 0.01 },
  }));
  assert.equal((await say(flow, id, 'Run it.')).sessions.manager, 'session-with-usage');
});

test('a new session whose turn did work before it failed is gone on in, though nothing was counted', async t => {
  const { store, id } = await setup(t, []);
  const requests: AgentRequest[] = [];
  // As Claude when its process dies mid-turn: steps were taken, no result reports usage.
  const callAgent: CallAgent = async request => {
    requests.push(request);
    if (requests.length === 1) {
      request.onStep?.({ kind: 'command', text: 'python train.py &' });
      return { callId: 'c1', threadId: 'worked', completed: false, error: 'claude exited with code 137', handoff: null, model: null, usage: null, ms: 1 };
    }
    return { callId: 'c2', threadId: 'worked', completed: true, error: null, handoff: { form: request.form, to: 'operator', letters: ['Training is running.'] }, model: 'fake', usage: null, ms: 1 };
  };
  const flow = new Flow(store, callAgent);
  assert.equal((await say(flow, id, 'train it')).status, 'failed');
  assert.equal(store.load(id).sessions.manager, 'worked');
  await say(flow, id, 'go on');
  assert.equal(requests[1]?.resume, 'worked');
});

test('concurrent operator requests keep their own verbatim briefs; team mail supplies no operator message', async t => {
  const held = gate();
  t.after(held.open);
  const { flow, id, requests, store } = await setup(t, [
    { ...toEngineer, waits: held.shut },
    { role: 'engineer', to: 'operator', letter: 'Which format?' },
    { role: 'manager', to: 'planner', letter: 'Plan the second request' },
    { role: 'planner', to: 'manager', letter: 'Team result' },
    { role: 'manager', to: 'engineer', letter: 'Follow up on the team result' },
    { role: 'engineer', to: 'operator', letter: 'Which output?' },
  ]);
  const firstText = '第一条原话  \n\n保留空格、标点。\n';
  const secondText = '第二条要求：不能混入第一条！';
  const first = flow.say(id, firstText, { request_id: 'first' });
  while (requests.length < 1) await tick();
  const second = flow.say(id, secondText, { request_id: 'second', attachments: [{ relative_path: 'input.csv', attachment_id: 'a', original_name: 'input.csv', stored_name: 'input.csv', size_bytes: 2, mime: 'text/csv' }] });
  held.open();
  await Promise.all([first, second]);
  await flow.settled(id);
  assert.equal(store.load(id).tasks[0]!.objective, withOperator(brief, firstText));
  const planner = requests.find(request => request.role === 'planner')!;
  assert.ok(planner.prompt.endsWith(`## Operator message\n${secondText}\n\nAttached, in the workdir:\n- input.csv`));
  assert.ok(!planner.prompt.includes(firstText));
  assert.equal(store.load(id).tasks[1]!.objective, 'Follow up on the team result');
});

test("a task's Reviewer keeps one session across review rounds, after a restart too", async t => {
  const { flow, id, callAgent, requests, store } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'first delivery' },
    { role: 'reviewer', to: 'engineer', letter: 'fix the parser' },
    { role: 'engineer', to: 'reviewer', letter: 'fixed delivery' },
    { role: 'reviewer', to: 'manager', letter: 'accepted' }, report,
  ]);
  const closed: string[] = [];
  callAgent.close = async prefix => { closed.push(prefix); };
  flow.edit(id, project => { project.sessions['t1.reviewer'] = 'old-judgment'; });
  await say(flow, id, 'Fix the parser');
  assert.deepEqual(requests.filter(request => request.role === 'reviewer').map(request => request.resume), ['old-judgment', 'old-judgment']);
  // Its process ends with the task's, once the task closes, not after each round.
  assert.equal(closed.filter(prefix => prefix === `${id}/t1.reviewer`).length, 0);
  assert.ok(closed.includes(`${id}/t1.`));
  assert.equal(store.load(id).sessions['t1.reviewer'], 'old-judgment');
});

test('a legacy project saves its first reported model for later roles and restart', async t => {
  const { flow, id, store, requests, home, events } = await setup(t, [toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'built' }, { role: 'reviewer', to: 'manager', letter: 'accepted' }, report]);
  flow.edit(id, project => { delete project.modelAutomatic; });
  assert.equal(Object.hasOwn(store.load(id), 'modelAutomatic'), false);
  await say(flow, id, 'Build it');
  const end = events().find(event => event.type === 'call.end');
  assert.equal(end?.type === 'call.end' && end.model, 'fake');
  assert.equal(store.load(id).model, 'fake');
  assert.equal(store.load(id).modelAutomatic, true);
  assert.equal(requests[0]!.model, undefined);
  assert.ok(requests.slice(1).every(request => request.model === 'fake'));
  const next = agent([report]);
  await say(new Flow(new Store(home), next.callAgent), id, 'Any news?');
  assert.equal(next.requests[0]!.model, 'fake');
});

test('a refused review form goes back to the Reviewer in its session', async t => {
  const { flow, id, requests } = await setup(t, [toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'current delivery' },
    { role: 'reviewer' }, { role: 'reviewer', to: 'manager', letter: 'accepted' }, report]);
  await say(flow, id, 'Check this exact request');
  const reviews = requests.filter(request => request.role === 'reviewer');
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0]!.resume, undefined);
  assert.equal(reviews[1]!.resume, 'reviewer-3');
  assert.ok(reviews[1]!.prompt.startsWith('Argus refused your hand-off:'));
});

for (const role of ['planner', 'manager'] as const) {
  test(`${role} failure and restart Resume keep process in the same reply at the original position`, async t => {
    const steps: Step[] = role === 'planner' ? [
      { role: 'manager', to: 'planner', letter: 'Arrange the work' },
      { role: 'planner', says: 'Process before failure', throws: 'relay failed' },
    ] : [
      toEngineer, { role: 'engineer', to: 'manager', letter: 'Team result' },
      { role: 'manager', says: 'Process before failure', throws: 'relay failed' },
    ];
    const { home, flow, id, store } = await setup(t, steps);
    await say(flow, id, 'Do the work');
    const idle = { since: null, calls: [], requests: [] };
    const before = conversationRows(readRecord(store, id), store.load(id), idle);
    const original = before.find(row => words(row).includes('Process before failure'))!;
    assert.ok(original);
    assert.equal(store.load(id).status, 'failed');
    // A queued operator message must not steal the resumed team's reply position.
    store.append(id, { type: 'message', from: 'operator', text: 'Queued B', request_id: 'queued-B' });
    const next = agent(role === 'planner' ? [
      { role, says: 'Process after Resume', to: 'manager', letter: 'Planned' },
      { role: 'manager', to: 'operator', letter: 'Final answer' },
    ] : [{ role, says: 'Process after Resume', to: 'operator', letter: 'Final answer' }]);
    const again = new Flow(new Store(home), next.callAgent);
    again.resume(id);
    await again.settled(id);
    const rows = conversationRows(readRecord(store, id), store.load(id), idle);
    const resumed = rows.find(row => row.row_id === original.row_id)!;
    assert.equal(resumed.order, original.order);
    assert.deepEqual(words(resumed), ['Process before failure', 'Process after Resume']);
    assert.ok(rows.indexOf(resumed) < rows.findIndex(row => row.text === 'Queued B'));
    assert.equal(rows.filter(row => words(row).includes('Process after Resume')).length, 1);
    if (role === 'manager') assert.equal(resumed.text, 'Final answer');
  });

  test(`${role} form correction keeps the original process reply rather than creating a new call row`, async t => {
    const starts: Step[] = role === 'planner' ? [{ role: 'manager', to: 'planner', letter: 'Arrange the work' }]
      : [toEngineer, { role: 'engineer', to: 'manager', letter: 'Team result' }];
    const { flow, id, store } = await setup(t, [...starts,
      { role, says: 'Before form correction' },
      { role, says: 'After form correction', to: role === 'planner' ? 'manager' : 'operator', letter: 'Corrected' },
      ...role === 'planner' ? [{ role: 'manager' as const, to: 'operator', letter: 'Final answer' }] : [],
    ]);
    await say(flow, id, 'Do the work');
    const rows = conversationRows(readRecord(store, id), store.load(id), { since: null, calls: [], requests: [] });
    const reply = rows.find(row => words(row).includes('Before form correction'))!;
    assert.deepEqual(words(reply), ['Before form correction', 'After form correction']);
    assert.equal(rows.filter(row => words(row).includes('After form correction')).length, 1);
    assert.equal(rows.filter(row => row.type === 'ui.argus').length, 2);
  });
}

for (const legacy of [false, true]) test(`${legacy ? 'legacy' : 'named'} parallel task letters keep separate Manager replies when A fails, B delivers and A resumes`, async t => {
  let releaseA!: () => void, releaseB!: () => void;
  const a = new Promise<void>(resolve => { releaseA = resolve; });
  const b = new Promise<void>(resolve => { releaseB = resolve; });
  const { home, flow, id, store, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Run A and B' },
    { role: 'planner', to: 'engineer', letters: ['Task A', 'Task B'] },
    { role: 'engineer', to: 'manager', letter: 'Report A', waits: a },
    { role: 'engineer', to: 'manager', letter: 'Report B', waits: b },
    { role: 'manager', says: 'A process before failure', throws: 'A failed' },
    { role: 'manager', says: 'B process', to: 'operator', letter: 'B answer' },
  ]);
  t.after(() => { releaseA(); releaseB(); });
  const idle = { since: null, calls: [], requests: [] };
  const rows = () => conversationRows(projectRecord(readEvents(store, id)), store.load(id), idle);
  await flow.say(id, 'Run both tasks');
  while (requests.length < 4) await new Promise(resolve => setImmediate(resolve));
  releaseA();
  while (!store.load(id).failures?.length) await new Promise(resolve => setImmediate(resolve));
  const original = rows().find(row => words(row).includes('A process before failure'))!;
  releaseB(); await flow.settled(id);
  // A waits for an explicit retry. B must not act on it and then leave it for a second delivery.
  assert.match(requests[5]!.prompt, /Report B/);
  assert.doesNotMatch(requests[5]!.prompt, /Report A/);
  if (legacy) {
    // Actual Flow output restored to the self/r23 representation before Resume.
    const old = store.load(id);
    old.forManager = old.forManager!.map(letter => typeof letter === 'string' ? letter : letter.text);
    store.save(old);
    const record = readEvents(store, id).map(event => { if (event.type === 'call.start' || event.type === 'handoff') delete event.input_id; return event; });
    writeFileSync(join(store.dir(id), 'events.jsonl'), record.map(event => JSON.stringify(event)).join('\n') + '\n');
  }
  const afterB = rows();
  const bReply = afterB.find(row => row.text === 'B answer')!;
  assert.notEqual(bReply.row_id, original.row_id);
  assert.deepEqual(words(bReply), ['B process']);
  assert.deepEqual(words(afterB.find(row => row.row_id === original.row_id)), ['A process before failure']);
  assert.equal(afterB.find(row => row.row_id === original.row_id)?.text, '');
  assert.ok(Number(original.order) < Number(bReply.order));
  const teamCalls = events().filter((event): event is Extract<FlowEvent, { type: 'call.start' }> => event.type === 'call.start' && event.role === 'manager' && !event.answers);
  assert.equal(teamCalls.length, 2);
  if (!legacy) { assert.ok(teamCalls[0]!.input_id); assert.notEqual(teamCalls[0]!.input_id, teamCalls[1]!.input_id); }
  const pending = store.load(id).forManager![0]!;
  if (!legacy) assert.equal(typeof pending === 'string' ? undefined : pending.input_id, teamCalls[0]!.input_id);
  else assert.equal(typeof pending, 'string');
  const next = agent([{ role: 'manager', says: 'A process after Resume', to: 'operator', letter: 'A answer' }]);
  const again = new Flow(new Store(home), next.callAgent); again.resume(id); await again.settled(id);
  const resumed = rows().find(row => row.row_id === original.row_id)!;
  assert.equal(resumed.order, original.order); assert.equal(resumed.text, 'A answer');
  assert.deepEqual(words(resumed), ['A process before failure', 'A process after Resume']);
  assert.deepEqual(rows().find(row => row.row_id === bReply.row_id), bReply);
  const last = events().filter((event): event is Extract<FlowEvent, { type: 'call.start' }> => event.type === 'call.start' && event.role === 'manager').at(-1)!;
  assert.equal(last.input_id, legacy ? `legacy-c${String(original.row_id).match(/^m(\d+)/)![1]}` : teamCalls[0]!.input_id);
});

for (const legacy of [false, true]) test(`${legacy ? 'legacy' : 'named'} A form correction retains A while B is queued, then B failure resumes its original reply`, async t => {
  let releaseB!: () => void, finishA!: () => void;
  const b = new Promise<void>(resolve => { releaseB = resolve; });
  const a = new Promise<void>(resolve => { finishA = resolve; });
  const { home, flow, id, store, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Run A and B' },
    { role: 'planner', to: 'engineer', letters: ['Task A', 'Task B'] },
    { role: 'engineer', to: 'manager', letter: 'Report A' },
    { role: 'engineer', to: 'manager', letter: 'Report B', waits: b },
    { role: 'manager', says: 'A before correction', waits: a },
    { role: 'manager', says: 'A after correction', to: 'operator', letter: 'A answer' },
    { role: 'manager', says: 'B before failure', throws: 'B failed' },
  ]);
  t.after(() => { releaseB(); finishA(); });
  await flow.say(id, 'Run both tasks');
  while (requests.length < 5) await new Promise(resolve => setImmediate(resolve));
  releaseB();
  while (store.load(id).forManager!.length < 2) await new Promise(resolve => setImmediate(resolve));
  finishA(); await flow.settled(id);
  if (legacy) {
    const old = store.load(id);
    old.forManager = old.forManager!.map(letter => typeof letter === 'string' ? letter : letter.text); store.save(old);
    const record = readEvents(store, id).map(event => { if (event.type === 'call.start' || event.type === 'handoff') delete event.input_id; return event; });
    writeFileSync(join(store.dir(id), 'events.jsonl'), record.map(event => JSON.stringify(event)).join('\n') + '\n');
  }
  const idle = { since: null, calls: [], requests: [] };
  const rows = () => conversationRows(projectRecord(readEvents(store, id)), store.load(id), idle);
  const aReply = rows().find(row => row.text === 'A answer')!;
  const bReply = rows().find(row => words(row).includes('B before failure'))!;
  assert.deepEqual(words(aReply), ['A before correction', 'A after correction']);
  assert.deepEqual(words(bReply), ['B before failure']);
  assert.equal(rows().filter(row => row.type === 'ui.argus').length, 3);
  assert.ok(Number(aReply.order) < Number(bReply.order));
  const next = agent([{ role: 'manager', says: 'B after Resume', to: 'operator', letter: 'B answer' }]);
  const again = new Flow(new Store(home), next.callAgent); again.resume(id); await again.settled(id);
  const resumed = rows().find(row => row.row_id === bReply.row_id)!;
  assert.deepEqual(words(resumed), ['B before failure', 'B after Resume']);
  assert.equal(resumed.text, 'B answer'); assert.equal(resumed.order, bReply.order);
  assert.deepEqual(rows().find(row => row.row_id === aReply.row_id), aReply);
  assert.equal(rows().filter(row => row.type === 'ui.argus').length, 3);
});

/** A git checkout with one commit, as the operator's workspace. */
function checkout(dir: string): void {
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir }).status, 0, args.join(' '));
  git('init', '-q');
  writeFileSync(join(dir, 'summary.py'), 'print(1)\n');
  writeFileSync(join(dir, '.gitignore'), 'projects/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
}

for (const withdraw of [false, true]) test(`an unconfirmed worktree stop survives ${withdraw ? 'a withdrawal event write failure' : 'normal task closure'}`, async t => {
  const { home, store, flow, id, callAgent, requests } = await setup(t, withdraw ? [
    { role: 'planner', to: 'engineer', letters: ['Stop t1.'], tasks: [{ task: 't1', after: [], withdraw: true }] },
  ] : [{ role: 'engineer', to: 'manager', letter: 'Result ready.' }, report]);
  checkout(home);
  const place = makeWorktree(home, 't1');
  flow.edit(id, project => {
    Object.assign(project, { status: 'stopped' });
    project.tasks.push({ id: 't1', title: 'Result', objective: 'Write the result', from: 'planner', status: 'open', holder: 'engineer', note: null, place });
    if (withdraw) {
      project.questions.push({ role: 'engineer', task: 't1', question: 'Can I proceed?' });
      project.inbox.push('Withdraw this task.');
    }
  });
  callAgent.close = async () => { throw new Error('test close failure'); };
  if (withdraw) {
    const append = store.append.bind(store);
    t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
      if (event.type === 'task.closed') throw new Error('test event append failure');
      append(key, event);
    });
  }
  flow.resume(id);
  await flow.settled(id);

  const saved = store.load(id);
  const reason = /could not confirm.*stopped.*check may be incomplete/i;
  assert.equal(saved.tasks[0]?.status, 'closed');
  assert.ok(existsSync(place.dir));
  assert.match(saved.tasks[0]?.worktreeWarning ?? '', reason);
  assert.match(progressMap(store, saved, 0, []).tasks.find(task => task.id === 't1')?.latest_action?.text ?? '', reason);
  assert.match(readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8'), reason);
  if (withdraw) {
    assert.ok(saved.forManager?.some(letter => typeof letter !== 'string' && reason.test(letter.text)));
  } else {
    assert.ok(requests.some(request => request.role === 'manager' && reason.test(request.prompt)));
  }
});

test('a task that begins while another works in a git workspace works in a worktree of its own, and the Planner is told so', async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { home, store, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', waits: held, to: 'planner', letter: 'Parsed 1.' },
    { role: 'engineer', to: 'planner', letter: 'Parsed 2.' },
    { role: 'planner', later: true, to: 'planner', letter: 'Waiting for t1.' },
    { role: 'planner', to: 'manager', letter: 'Both parsed.' },
    report,
  ]);
  checkout(home);
  writeFileSync(join(home, 'draft.txt'), 'uncommitted\n');
  await flow.say(id, 'Parse both files');
  while (requests.length < 4) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.match(requests[1]!.instructions ?? "", /begins while another task works in the workspace works in a git worktree of its own/);
  const [first, second] = [requests[2]!, requests[3]!];
  assert.equal(first.cwd, home);
  assert.equal(second.cwd, join(home, '.argus-worktrees', 't2'));
  assert.ok(second.writeDirs?.includes(home));
  assert.match(second.prompt, /## Where this task works\nIn .*\.argus-worktrees[\\/]t2, a git worktree of the workspace .* because t1 works in the workspace itself/);
  assert.match(second.prompt, /whether to keep the worktree or delete it \(`git worktree remove`\), are the task's to decide/);
  // Made from the workspace as it was, uncommitted files included; the task did not delete it, so it stays.
  const made = events().find(event => event.type === 'task.worktree' && event.base);
  assert.ok(made);
  assert.deepEqual(project.tasks.map(task => typeof task.place === 'object' ? task.id : task.place), ['workspace', 't2']);
  assert.ok(events().some(event => event.type === 'task.worktree' && event.task === 't2' && event.kept));
  assert.ok(!events().some(event => event.type === 'task.closed' && 'worktreeWarning' in event));
  assert.ok(existsSync(join(home, '.argus-worktrees', 't2')));
  // Its task is closed and cannot delete it now: PROGRESS.md says it is there and how much it holds,
  // for the Manager, who keeps the disk in view, to have it cleared.
  await (flow as unknown as { progress: { measured(): Promise<void> } }).progress.measured();
  const progress = readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8');
  assert.match(progress, /\n## Worktrees closed tasks left\n\nEach is a full copy of the workspace that its task did not delete\. .*`git worktree remove <folder>`.*\n\n- t2: \d+ MiB, .*\.argus-worktrees[\\/]t2\n/);
  assert.doesNotMatch(progress, /- t1: /);
  // Once someone deleted it, the page no longer lists it.
  spawnSync('git', ['worktree', 'remove', '--force', join(home, '.argus-worktrees', 't2')], { cwd: home });
  (flow as unknown as { record(project: Project, event: FlowEvent): void }).record(project, { type: 'status', status: 'idle' });
  assert.doesNotMatch(readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8'), /Worktrees closed tasks left/);
});

for (const withdraw of [false, true]) test(`undelivered work is kept and reported when a worktree task is ${withdraw ? 'withdrawn' : 'closed'}`, async t => {
  let releaseFirst = (): void => {};
  let releaseSecond = (): void => {};
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  let stoppedPendingBeforeDrain = false;
  const { home, store, flow, id, requests, events, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse the first file', 'Parse the second file', ...withdraw ? ['Check the second file'] : []],
      ...withdraw ? { tasks: [{ task: '', after: [] }, { task: '', after: [] }, { task: '', after: ['t2'] }] } : {} },
    { role: 'engineer', waits: first, to: 'planner', letter: 'Parsed the first file.' },
    { role: 'engineer', waits: second, ...withdraw ? { cut: true } : { to: 'planner', letter: 'Parsed the second file.' } },
    noted, noted,
    withdraw ? { role: 'planner', to: 'engineer', letters: ['Stop t2.', 'Stop t3.'],
      tasks: [{ task: 't2', after: [], withdraw: true }, { task: 't3', after: [], withdraw: true }] }
      : { role: 'planner', to: 'planner', letter: 'Waiting for the first file.' },
    { role: 'planner', to: 'planner', letter: '' },
  ]);
  checkout(home);
  const worktree = join(home, '.argus-worktrees', 't2');
  let closed: Project | undefined;
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    append(key, event);
    if (event.type === 'task.closed' && event.task === 't2') closed = store.load(id);
  });
  await flow.say(id, 'Parse both files');
  while (!requests.some(request => request.cwd === worktree)) await new Promise(resolve => setImmediate(resolve));
  if (withdraw) {
    const active = requests.find(request => request.cwd === worktree);
    assert.ok(active?.signal);
    let registered = true;
    let stoppedPending = false;
    active.signal.addEventListener('abort', () => {
      registered = false;
      setImmediate(() => {
        stoppedPendingBeforeDrain = stoppedPending;
        writeFileSync(join(worktree, 'second.txt'), 'unsaved in the workspace\n');
        releaseSecond();
      });
    }, { once: true });
    // Aborting a live call takes it out of the session registry before its process stops.
    callAgent.close = async prefix => {
      if (prefix.endsWith('/t3.')) stoppedPending = true;
      if (prefix.endsWith('/t2.') && registered) await second;
    };
    releaseFirst();
  } else {
    writeFileSync(join(worktree, 'second.txt'), 'committed in the worktree\n');
    const git = (...args: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: worktree }).status, 0);
    git('add', 'second.txt');
    git('commit', '-qm', 'second');
    const closing = gate();
    const drained = gate();
    t.after(drained.open);
    t.after(releaseFirst);
    callAgent.close = async prefix => {
      if (!prefix.endsWith('/t2.')) return;
      closing.open();
      await drained.shut;
    };
    releaseSecond();
    await closing.shut;
    // Another turn can save the project while this task's CLI is still stopping.
    flow.edit(id, project => { project.name = 'Parse both files'; });
    const whileStopping = store.load(id).tasks.find(task => task.id === 't2')?.status;
    drained.open();
    while (!events().some(event => event.type === 'task.closed' && event.task === 't2')) await new Promise(resolve => setImmediate(resolve));
    releaseFirst();
    await flow.settled(id);
    assert.equal(whileStopping, 'open');
    assert.ok(closed?.inbox.some(letter => letter.includes('Parsed the second file.')));
    assert.ok(closed?.forManager?.some(letter => typeof letter !== 'string' && letter.text.includes('Parsed the second file.')));
  }
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  if (withdraw) {
    assert.equal(stoppedPendingBeforeDrain, true);
    assert.equal(project.tasks.find(task => task.id === 't3')?.place, undefined);
  }
  assert.ok(existsSync(join(worktree, 'second.txt')));
  assert.ok(!existsSync(join(home, 'second.txt')));
  const reason = withdraw ? /uncommitted changes/ : /commits outside the workspace history/;
  const receipt = events().find(event => event.type === 'task.closed' && event.task === 't2');
  assert.match(receipt && 'worktreeWarning' in receipt ? String(receipt.worktreeWarning) : '', reason);
  assert.ok(requests.some(request => request.role === 'manager' && reason.test(request.prompt)));
  const rows = conversationRows(readRecord(store, id), project, { since: null, calls: [], requests: [] });
  assert.ok(rows.some(row => row.item_id === 't2' && reason.test(String(row.progress))));
  assert.match(readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8'), reason);
});

test('a task that deletes its own worktree goes on in the workspace: its Reviewer starts there, on a frozen candidate (replays worktree-deleted)', async t => {
  // The record: t4 cherry-picked its commit into the workspace, deleted its worktree and handed over;
  // Argus started its Reviewer in the deleted folder, and the spawn failed with ENOENT.
  const record = readFileSync(new URL('./fixtures/worktree-deleted/events.jsonl', import.meta.url), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { type: string; letter?: string; error?: string });
  const handover = record.find(event => event.type === 'handoff')!.letter!;
  assert.match(record.find(event => event.type === 'call.end')!.error!, /ENOENT/);
  let release = (): void => {};
  const deleted = new Promise<void>(resolve => { release = resolve; });
  const { home, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Parsed 1.' },
    { role: 'engineer', waits: deleted, to: 'reviewer', letter: handover },
    noted,
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted,
    { role: 'planner', later: true, to: 'planner', letter: '' },
    { role: 'planner', to: 'manager', letter: 'Both parsed.' },
    report,
  ]);
  checkout(home);
  await flow.say(id, 'Parse both files');
  while (!requests.some(request => request.role === 'engineer' && request.cwd.includes('.argus-worktrees'))) await new Promise(resolve => setImmediate(resolve));
  const worktree = join(home, '.argus-worktrees', 't2');
  assert.equal(spawnSync('git', ['worktree', 'remove', '--force', worktree], { cwd: home }).status, 0);
  release();
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  const review = requests.find(request => request.role === 'reviewer')!;
  assert.equal(review.cwd, home);
  assert.match(review.prompt, /## The candidate, frozen by Argus\nCommit [0-9a-f]+ holds the task's files/);
  assert.ok(events().some(event => event.type === 'task.worktree' && event.task === 't2' && event.removed));
  assert.deepEqual(project.tasks.map(task => task.place), ['workspace', 'workspace']);
});

test("a task's sessions do not follow it out of a deleted worktree: its next turn starts afresh and searches the old record", async t => {
  // B2's t4 deleted its worktree mid-turn; Argus resumed its session in the workspace, where Claude keeps none
  // ("No conversation found with session ID"), and retried it every minute.
  let release = (): void => {};
  const deleted = new Promise<void>(resolve => { release = resolve; });
  const { home, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Parsed 1.' },
    { role: 'engineer', waits: deleted, to: 'engineer', letter: 'Picked into the workspace; going on there.' },
    { role: 'engineer', to: 'reviewer', letter: 'Parsed 2.' },
    noted,
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted,
    { role: 'planner', later: true, to: 'planner', letter: '' },
    { role: 'planner', to: 'manager', letter: 'Both parsed.' },
    report,
  ]);
  checkout(home);
  await flow.say(id, 'Parse both files');
  while (!requests.some(request => request.role === 'engineer' && request.cwd.includes('.argus-worktrees'))) await new Promise(resolve => setImmediate(resolve));
  assert.equal(spawnSync('git', ['worktree', 'remove', '--force', join(home, '.argus-worktrees', 't2')], { cwd: home }).status, 0);
  release();
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  const engineers = requests.filter(request => request.role === 'engineer' && request.cwd === home && request.prompt.includes('## A fresh session'));
  assert.equal(engineers.length, 1);
  assert.equal(engineers[0]!.resume, undefined);
  assert.match(engineers[0]!.prompt, /Your worktree was removed/);
  assert.ok(events().some(event => event.type === 'session.fresh' && event.task === 't2' && event.context === 'moved'));
  assert.deepEqual(project.moved ?? [], []);
});

for (const failure of ['thrown', 'unpaid']) test(`a pending letter timer cannot hide or retry a failed turn (${failure})`, async t => {
  const held = gate();
  const { store, id, requests, events, callAgent } = await setup(t, [
    toEngineer,
    { role: 'engineer', waits: held.shut, ...failure === 'thrown' ? { throws: 'backend failed' } : { cut: true } },
    { role: 'manager', to: 'engineer', letter: 'Read A.', tasks: [{ task: 't1', after: [] }] },
  ]);
  const flow = new Flow(store, async request => {
    const result = await callAgent(request);
    return request.role === 'engineer' ? { ...result, unpaid: true, error: 'payment required' } : result;
  }, { deliverLettersAfterMs: 60_000 });
  await flow.say(id, 'Start.');
  while (requests.length < 2) await tick();
  await flow.say(id, 'A');
  held.open();
  const failed = await flow.settled(id);
  assert.equal(requests.filter(request => request.role === 'engineer').length, 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, failure === 'thrown' ? 'backend failed' : 'payment required');
  assert.equal(failed.failures?.[0]?.unpaid, failure === 'unpaid' ? true : undefined);
  assert.equal(failed.tasks[0]!.unread?.length, 1);
  assert.ok(!events().some(event => event.type === 'call.end' && event.cut));
});

test('a failed timed interrupt leaves the letter for the next turn and reports the error', async t => {
  const held = gate(), attempted = gate();
  const { flow, id, requests, callAgent } = await setup(t, [
    toEngineer,
    { role: 'engineer', waits: held.shut, to: 'reviewer', letter: 'Check the work.' },
    { role: 'manager', to: 'engineer', letter: 'Read the second table.', tasks: [{ task: 't1', after: [] }] },
    { role: 'reviewer', to: 'manager', letter: 'Checked.' }, report,
  ], undefined, { deliverLettersAfterMs: 1 });
  let diagnostic = '';
  t.mock.method(process.stderr, 'write', (text: string | Uint8Array) => { diagnostic += text; return true; });
  callAgent.interrupt = async () => { attempted.open(); throw new Error('cannot interrupt CLI'); };
  await flow.say(id, 'Start.');
  while (requests.length < 2) await tick();
  await flow.say(id, 'More data.');
  await attempted.shut;
  await tick();
  held.open();
  const done = await flow.settled(id);
  assert.equal(done.status, 'idle');
  assert.match(requests.find(request => request.role === 'reviewer')!.prompt, /Read the second table/);
  assert.match(diagnostic, /cannot interrupt CLI/);
});

test('a turn that finished before its letter timer cancels it instead of interrupting the next turn early', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = gate(), second = gate();
  const { flow, id, requests, callAgent } = await setup(t, [
    toEngineer,
    { role: 'engineer', waits: first.shut, to: 'engineer', letter: 'Continue.' },
    { role: 'manager', to: 'engineer', letter: 'Read A.', tasks: [{ task: 't1', after: [] }] },
    { role: 'engineer', waits: second.shut, cut: true },
    { role: 'manager', to: 'engineer', letter: 'Read B.', tasks: [{ task: 't1', after: [] }] },
    { role: 'engineer', to: 'manager', letter: 'Read both.' },
    report,
  ], undefined, { deliverLettersAfterMs: 100 });
  let cuts = 0;
  callAgent.interrupt = async () => { cuts++; second.open(); return true; };
  await flow.say(id, 'Start.');
  while (requests.length < 2) await tick();
  await flow.say(id, 'A');
  t.mock.timers.tick(50);
  first.open();
  while (requests.length < 4) await tick();
  await flow.say(id, 'B');
  t.mock.timers.tick(50);
  await tick();
  const early = cuts;
  t.mock.timers.tick(50);
  await tick();
  second.open();
  await flow.settled(id);
  assert.deepEqual([early, cuts], [0, 1]);
});

test('a confirmed first-turn delivery cut preserves the thread before any visible step', async t => {
  const held = gate();
  const { flow, id, requests, callAgent, events } = await setup(t, [
    toEngineer, { role: 'engineer', waits: held.shut, cut: true },
    { role: 'manager', to: 'engineer', letter: 'Read the second table.', tasks: [{ task: 't1', after: [] }] },
    { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ], undefined, { deliverLettersAfterMs: 1 });
  callAgent.interrupt = async () => { held.open(); return true; };
  await flow.say(id, 'Start.');
  while (requests.length < 2) await tick();
  await flow.say(id, 'More data.');
  assert.equal((await flow.settled(id)).status, 'idle');
  const cut = events().find(event => event.type === 'call.end' && event.cut === 'letters');
  assert.ok(cut?.type === 'call.end' && cut.threadId);
  const next = requests.filter(request => request.role === 'engineer')[1]!;
  assert.equal(next.resume, cut.threadId);
  assert.match(next.prompt, /Read the second table/);
});

test("a backend that cannot take a letter mid-turn gets the Planner's after a while: Argus ends the turn and it goes on in its session with it", async t => {
  // virtiofs on Copilot: t8's turn ran from 10:15 to 12:04 while the Planner's "freeze now" (11:04) and 22 other
  // letters waited unread, because Copilot cannot take a letter into a turn under way.
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, events, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Prove the tables'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Parsed 1.' },
    { role: 'engineer', says: 'Proving the tables.', waits: held, cut: true },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Freeze now: commit the contracts and hand over.'], tasks: [{ task: 't2', after: [] }] },
    { role: 'engineer', to: 'reviewer', letter: 'Frozen.' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Both done.' },
    report,
  ], undefined, { deliverLettersAfterMs: 5 });
  let interrupted = 0;
  callAgent.interrupt = async () => { interrupted += 1; release(); return true; };
  await flow.say(id, 'Parse and prove');
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  assert.equal(interrupted, 1);
  const engineers = requests.filter(request => request.role === 'engineer');
  assert.equal(engineers.length, 3);
  // The fake names a session by the requests made when its turn ends; the cut turn's session goes on.
  assert.match(engineers[2]!.resume ?? '', /^engineer-\d+$/);
  assert.match(engineers[2]!.prompt, /Freeze now: commit the contracts and hand over\./);
  // The restarted Engineer read this supplement. A subsequent holder must not receive it as unread.
  assert.doesNotMatch(requests.find(r => r.role === 'reviewer')!.prompt, /Freeze now: commit the contracts and hand over\./);
  assert.ok(events().some(event => event.type === 'letters.delivered' && event.task === 't2'));
  assert.deepEqual(project.failures ?? [], []);
  // The turn Argus ended for the letters is recorded as such, not as the CLI's SIGTERM failure.
  const ends = events().filter(event => event.type === 'call.end' && event.role === 'engineer');
  const cut = ends.filter(event => event.type === 'call.end' && event.cut === 'letters');
  assert.equal(cut.length, 1);
  assert.equal(cut[0]!.type === 'call.end' && cut[0]!.error, null);
  assert.ok(ends.every(event => event.type !== 'call.end' || event.error === null));
});

test('a delayed publication cannot overwrite a later project edit or an accounting hold', async t => {
  const { home, flow, id, store } = await setup(t, []);
  checkout(home);
  const remote = join(home, 'projects', 'local.git');
  assert.equal(spawnSync('git', ['init', '-q', '--bare', remote]).status, 0);
  flow.edit(id, project => { project.publish = remote; });
  flow.publish(id);
  const later = { ...store.load(id), name: 'Later name', sessions: { manager: 'new' }, status: 'failed' as const, error: 'ENOSPC',
    failures: [{ role: 'manager' as const, task: null, error: 'ENOSPC', usageWriteFailed: true as const }] };
  store.save(later);
  for (let attempt = 0; !readEvents(store, id).some(event => event.type === 'published'); attempt++) {
    assert.ok(attempt < 200, 'the local publication did not finish');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(store.load(id), later);
});

test("a project with a publish remote is pushed there when a task closes, Argus's page on a branch of its own", async t => {
  // virtiofs: no one could see the run without watching the machine; the team was told to push and never could.
  const { home, flow, id, events, store } = await setup(t, [
    { role: 'manager', to: 'engineer', letter: brief },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py prints the totals.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ], undefined, { publishAfterMs: 1 });
  checkout(home);
  const remote = join(home, 'projects', 'remote.git');
  assert.equal(spawnSync('git', ['init', '-q', '--bare', remote]).status, 0);
  flow.edit(id, project => { project.publish = remote; });
  await flow.say(id, 'Make me a CSV summary tool');
  await flow.settled(id);
  for (let i = 0; i < 200 && !events().some(event => event.type === 'published'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  const published = events().filter((event): event is Extract<FlowEvent, { type: 'published' }> => event.type === 'published');
  assert.ok(published.length >= 1, JSON.stringify(events().map(event => event.type)));
  assert.equal(published[0]!.error, undefined);
  assert.ok(published.some(event => event.pushed.includes('argus-progress')));
  const page = spawnSync('git', ['show', 'argus-progress:PROGRESS.md'], { cwd: remote, encoding: 'utf8' });
  assert.equal(page.status, 0);
  // The page pushed is the one Argus wrote (which it may have written again since).
  assert.equal(page.stdout.split('\n')[0], readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8').split('\n')[0]);
});

for (const failure of ['throw', 'result']) test(`withdrawal during the retry delay prevents another writable turn (${failure})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = gate();
  const { flow, id, store, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['A', 'B'] },
    { role: 'engineer', waits: first.shut, to: 'planner', letter: 'A covered B.' },
    { role: 'engineer', ...failure === 'throw' ? { throws: 'temporary failure' } : { cut: true } },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Stop B.'], tasks: [{ task: 't2', after: [], withdraw: true }] },
  ], undefined, { retryFailedAfterMs: 60_000 });
  await flow.say(id, 'Run both');
  while (!events().some(e => e.type === 'call.end' && e.task === 't2')) await tick();
  first.open();
  while (store.load(id).tasks[1]?.status !== 'closed') await tick();
  t.mock.timers.tick(60_001);
  const done = await flow.settled(id);
  assert.equal(requests.filter(request => request.session === `${id}/t2.engineer`).length, 1);
  assert.equal(events().filter(e => e.type === 'call.start' && e.task === 't2').length, 1);
  assert.deepEqual(done.failures ?? [], []);
  assert.equal(done.status, 'idle');
});

test('a withdrawal closes its open question and refuses a delayed answer', async t => {
  const { store, id, flow } = await setup(t, [{ role: 'planner', to: 'engineer', letters: ['Already solved.'],
    tasks: [{ task: 't1', after: [], withdraw: true }] }]);
  const question: Question = { role: 'engineer', task: 't1', question: 'Which table?' };
  store.save({ ...store.load(id), status: 'working', questions: [question], inbox: ['Review plan.'],
    tasks: [{ id: 't1', title: 'Table', objective: 'Inspect', status: 'open', holder: 'engineer', from: 'planner', note: null }] });
  flow.resume(id);
  const done = await flow.settled(id);
  assert.deepEqual(done.questions, []);
  assert.equal(done.status, 'idle');
  assert.throws(() => flow.answer(id, question, 'Use B.'), /no such open question/);
  assert.deepEqual(store.load(id).tasks[0]!.note, { from: 'planner', text: 'Already solved.' });
});

test('withdrawal while forwarding mail cannot reopen a question or send another letter', async t => {
  const offered = gate(), deliver = gate(), finish = gate();
  const { flow, store, id, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Open two tasks.' },
    { role: 'planner', to: 'engineer', letters: ['A', 'B'] },
    { role: 'engineer', to: 'operator', letter: 'An obsolete question?',
      tell: [{ task: 't2', letter: 'First' }, { task: 't2', letter: 'Second' }] },
    { role: 'engineer', waits: finish.shut, to: 'manager', letter: 'B done.' },
    { role: 'manager', to: 'planner', letter: 'A is no longer needed.' },
    { role: 'planner', to: 'engineer', letters: ['Stop A.'], tasks: [{ task: 't1', after: [], withdraw: true }] },
    report,
  ]);
  let forwarded = 0;
  callAgent.steer = async session => {
    if (!session.endsWith('/t2.engineer')) return false;
    forwarded++;
    offered.open();
    await deliver.shut;
    return true;
  };
  await flow.say(id, 'Start.');
  await offered.shut;
  await flow.say(id, 'Withdraw the first task.');
  while (store.load(id).tasks[0]!.status !== 'closed') await tick();
  deliver.open();
  await tick();
  finish.open();
  const done = await flow.settled(id);
  assert.equal(forwarded, 1);
  assert.deepEqual(done.questions, []);
  assert.deepEqual(done.tasks[0]!.note, { from: 'planner', text: 'Stop A.' });
  assert.equal(done.status, 'idle');
});

test('a task closed during setup cannot start its backend', async t => {
  const { store, id, requests, callAgent, events } = await setup(t, [toEngineer]);
  const flow = new Flow(store, callAgent, { onEvent: event => {
    if (event.type === 'call.start' && event.task === 't1') queueMicrotask(() => flow.edit(id, project => {
      project.tasks[0]!.status = 'closed';
    }));
  } });
  await say(flow, id, 'Start then withdraw');
  assert.deepEqual(requests.map(request => request.role), ['manager']);
  assert.ok(events().some(e => e.type === 'call.end' && e.task === 't1' && !e.callId && !e.completed));
});

test('a failed event append cannot skip cancellation of a withdrawn task in the saved plan', async t => {
  const second = gate();
  const { store, id, flow, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['A', 'B'] },
    { role: 'engineer', to: 'planner', letter: 'A replaced B.' },
    { role: 'engineer', waits: second.shut, cut: true }, noted,
    { role: 'planner', to: 'engineer', letters: ['New task', 'Cancel B.'],
      tasks: [{ task: '', after: [] }, { task: 't2', after: [], withdraw: true }] },
    { role: 'engineer', to: 'manager', letter: 'Result.' }, report,
  ]);
  let closed = false;
  callAgent.close = async prefix => { if (prefix === `${id}/t2.`) closed = true; };
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (key: string, event: FlowEvent) => {
    if (event.type === 'task.added' && event.task.id === 't3') throw new Error('event append failed');
    append(key, event);
  });
  await flow.say(id, 'Run both');
  while (store.load(id).tasks[1]?.status !== 'closed') await tick();
  second.open();
  await flow.settled(id);
  assert.ok(closed);
});

test("the Planner withdraws an open task: its turn under way stops, the task closes with the Planner's letter, and nothing is retried", async t => {
  // virtiofs t15: told its work was done by t25, it went on redoing it for hours, a letter being all the Planner had.
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Parsed both: data2.csv too.' },
    { role: 'engineer', says: 'Parsing data2.csv.', waits: held, cut: true },
    noted,
    { role: 'planner', to: 'engineer', letters: ['t1 parsed data2.csv already; this task is done.'], tasks: [{ task: 't2', after: [], withdraw: true }] },
  ], undefined, { retryFailedAfterMs: 1 });
  let closed = 0;
  callAgent.close = async (prefix: string) => { if (prefix.endsWith('/t2.')) { closed += 1; release(); } };
  await flow.say(id, 'Parse both files');
  const project = await flow.settled(id);
  const t2 = project.tasks.find(task => task.id === 't2')!;
  assert.deepEqual([t2.status, t2.note], ['closed', { from: 'planner', text: 't1 parsed data2.csv already; this task is done.' }]);
  assert.ok(closed >= 1);
  assert.deepEqual(project.failures ?? [], []);
  assert.equal(requests.filter(request => request.role === 'engineer').length, 2);
  assert.equal(project.status, 'idle');
});

test('an Engineer writes to the task beside its own, whose holder reads it as they work', async t => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Prove the chunks', 'Prove the loop'] },
    { role: 'engineer', waits: held, to: 'engineer', letter: 'Still on the loop.' },
    { role: 'engineer', to: 'reviewer', letter: 'Chunks proved.', tell: [{ task: 't1', letter: 'The chunk lemma is in lemmas.rs.' }] },
    { role: 'reviewer', to: 'planner', letter: 'Accepted the chunks.' },
    { role: 'planner', to: 'planner', letter: 'Watching.' },
    { role: 'planner', to: 'planner', letter: 'Waiting for t1.' },
  ]);
  await flow.say(id, 'Prove the decoder');
  while (!flow.store.load(id).tasks[0]?.unread?.length) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(flow.store.load(id).tasks[0]!.unread, [{ from: 'engineer', text: 'The chunk lemma is in lemmas.rs.' }]);
  flow.stop(id);
  release();
  await flow.settled(id);
  assert.ok(requests.length >= 4);
});

test("an Engineer going on asks the Reviewer to look now; the look's letter reaches the Engineer as they work", async t => {
  let release = (): void => {};
  const looked = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'engineer', letter: 'Half the parser is written.', look: 'Is the delimiter handling right so far?' },
    { role: 'reviewer', to: 'engineer', letter: 'So far right; mind empty lines.' },
    { role: 'engineer', waits: looked, to: 'engineer', letter: 'Writing the rest.' },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py prints the totals.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  void flow.say(id, 'Build the summary');
  while (!flow.store.load(id).tasks[0]?.unread?.length) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  const look = requests.find(request => request.role === 'reviewer' && request.prompt.includes('asks you to look now'));
  assert.match(look?.prompt ?? '', /## The Engineer asks you to look now, while they go on working\nIs the delimiter handling right so far\?/);
  // The look's letter is read by the Engineer, not taken as the review of the delivery.
  const after = requests.filter(request => request.role === 'engineer').at(-1);
  assert.match(after?.prompt ?? '', /From the Reviewer, since the task's last turn\nSo far right; mind empty lines\./);
  assert.equal(project.tasks[0]!.status, 'closed');
});

test('an Engineer writes to the Reviewer as their turn goes on, copied to the Planner: the Reviewer looks now and writes back into the turn, and the copy starts no Planner turn', async t => {
  lettersAt('http://127.0.0.1:1');
  t.after(() => lettersAt(null));
  let release = (): void => {};
  const looked = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests, events } = await setup(t, [
    toEngineer,
    { role: 'engineer', posts: [
      { to: ['bob'], text: 'hello', refused: /no reader "bob"/ },
      { to: ['t1'], text: 'hello', refused: /your own task/ },
      { to: ['reviewer'], cc: ['planner'], text: 'Is the delimiter handling right so far?' },
    ], waits: looked, to: 'reviewer', letter: 'summary.py prints the totals.' },
    { role: 'reviewer', to: 'engineer', letter: 'So far right; mind empty lines.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  void flow.say(id, 'Build the summary');
  while (!flow.store.load(id).tasks[0]?.unread?.length) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  assert.match(requests[1]!.letters ?? '', /^http:\/\/127\.0\.0\.1:1\/letters\/[0-9a-f]{32}$/);
  const look = requests.find(request => request.role === 'reviewer' && request.prompt.includes('asks you to look now'));
  assert.match(look?.prompt ?? '', /From the Engineer on task t1 \(.*\), as their turn goes on, to the Reviewer; copied to the Planner:\nIs the delimiter handling right so far\?/);
  // The copy asks nothing of the Planner: no turn starts for it, and it waits for the Planner's next letter.
  assert.equal(requests.filter(request => request.role === 'planner').length, 0);
  assert.match(project.beside?.[0] ?? '', /copied to the Planner:\nIs the delimiter handling right so far\?/);
  assert.deepEqual(project.inbox, []);
  assert.ok(events().some(event => event.type === 'letter' && event.to[0] === 'reviewer' && event.cc[0] === 'planner'));
  assert.equal(project.tasks[0]!.status, 'closed');
});

test("a letter copied to the Planner waits for its next letter, which it reads it beside; one written to it starts its turn", async t => {
  lettersAt('http://127.0.0.1:1');
  t.after(() => lettersAt(null));
  const { flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv'] },
    { role: 'engineer', posts: [{ to: ['manager'], cc: ['planner'], text: 'Half the rows are parsed.' }], to: 'engineer', letter: 'Going on.' },
    { role: 'manager', to: 'manager', letter: 'Nothing to change.' },
    noted,
    { role: 'engineer', posts: [{ to: ['planner'], text: 'The file has a second sheet: plan for it?' }], to: 'engineer', letter: 'Going on.' },
    { role: 'planner', later: true, to: 'planner', letter: '' },
    { role: 'engineer', later: true, to: 'planner', letter: 'Parsed.' },
    { role: 'planner', to: 'manager', letter: 'Parsed.' },
    report,
  ]);
  const project = await say(flow, id, 'Parse the file');
  assert.equal(project.status, 'idle');
  const planner = requests.filter(request => request.role === 'planner');
  // Three Planner turns: the brief, the letter written to it, the task's end. The copy started none.
  assert.equal(planner.length, 3);
  assert.match(planner[1]!.prompt, /## Copies and hand-overs inside your tasks since your last turn\nFrom the Engineer on task t1 \(.*\), as their turn goes on, to the Manager; copied to the Planner:\nHalf the rows are parsed\.\n\n## Since your last turn\nFrom the Engineer on task t1 \(.*\), as their turn goes on, to the Planner:\nThe file has a second sheet: plan for it\?/);
  assert.doesNotMatch(planner[2]!.prompt, /Half the rows are parsed/);
  assert.equal(project.beside, undefined);
});

test('a session past the project\'s limit of context goes on in a fresh one, which is told where the old one\'s record is', async t => {
  const { store, flow, id, requests, events } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'engineer', letter: 'Notes written; going on.', context: 150000 },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added.', context: 30000 },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  store.save({ ...store.load(id), freshAt: 100000 });
  await say(flow, id, 'Build the summary');
  const [first, second] = requests.filter(request => request.role === 'engineer');
  // Every role knows the limit; only the Engineer's turn is told to hand on when it passes it.
  assert.deepEqual([first!.freshAt, typeof first!.overflow], [100000, 'string']);
  assert.match(first!.overflow!, /past the 100000 this project allows.*handing the work to yourself/s);
  assert.deepEqual([requests[0]!.freshAt, requests[0]!.overflow], [100000, undefined]);
  // The turn after the long one starts a fresh session, told where the old one's record is.
  assert.equal(second!.resume, undefined);
  assert.match(second!.prompt, /^## A fresh session\nYour session on this work had grown to 150000 tokens of context.*calls[\\/]call-2\.jsonl.*Search it/s);
  assert.match(second!.prompt, /## Task t1, from the Manager/);
  const fresh = events().find(event => event.type === 'session.fresh');
  assert.deepEqual(fresh && 'context' in fresh ? [fresh.role, fresh.context] : null, ['engineer', 150000]);
  // The fresh session's own context is what counts from then on.
  assert.equal(store.load(id).contexts?.['t1.engineer'], 30000);
});

test("a role with an effort of its own is called with it, the others with the project's", async t => {
  const { store, flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  store.save({ ...store.load(id), effort: 'medium', efforts: { engineer: 'low' } });
  await say(flow, id, 'Build the summary');
  assert.deepEqual(requests.map(request => [request.role, request.effort]), [['manager', 'medium'], ['engineer', 'low'], ['reviewer', 'medium'], ['manager', 'medium']]);
});

test("a role with a model of its own is called with it, the others with the project's; what it reports is not taken for the project's", async t => {
  const { store, flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  store.save({ ...store.load(id), model: 'big', models: { engineer: 'small' } });
  await say(flow, id, 'Build the summary');
  assert.deepEqual(requests.map(request => [request.role, request.model]), [['manager', 'big'], ['engineer', 'small'], ['reviewer', 'big'], ['manager', 'big']]);
  assert.deepEqual([store.load(id).model, store.load(id).models], ['big', { engineer: 'small' }]);
});

test('a resumed session is given its standing instructions again only when they changed since it was given them', async t => {
  const { flow, id, requests } = await setup(t, [report, report, report]);
  await say(flow, id, 'first');
  await say(flow, id, 'second');
  assert.doesNotMatch(requests[1]!.prompt, /standing instructions, as they now are/);
  (flow as unknown as { projects: Map<string, Project> }).projects.get(id)!.instructed!.manager = 'older';
  await say(flow, id, 'third');
  assert.match(requests[2]!.prompt, /^## Your standing instructions, as they now are[^\n]*\n[\s\S]*## Where things are[\s\S]*third/);
});

test('editing a wiki page does not give resumed sessions their standing instructions again; a new page does', async t => {
  const { flow, id, requests, store } = await setup(t, [report, report, report]);
  const wiki = wikiHome(store.home);
  mkdirSync(wiki, { recursive: true });
  writeFileSync(join(wiki, 'routes.md'), 'one line\n');
  await say(flow, id, 'first');
  writeFileSync(join(wiki, 'routes.md'), 'one line\ntwo lines\nthree lines\n');
  await say(flow, id, 'second');
  assert.match(requests[1]!.instructions ?? '', /routes\.md \(4 lines\)/);
  assert.doesNotMatch(requests[1]!.prompt, /standing instructions, as they now are/);
  writeFileSync(join(wiki, 'pitfalls.md'), 'new\n');
  await say(flow, id, 'third');
  assert.match(requests[2]!.prompt, /^## Your standing instructions, as they now are[\s\S]*pitfalls\.md/);
});

test('library changes are saved in shared checkpoints after any role writes them', async t => {
  const { home, store, id, callAgent } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Add the CSV summary.' },
    { role: 'engineer', to: 'reviewer', letter: 'Added.' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted, { role: 'planner', to: 'manager', letter: 'Done.' }, report,
  ]);
  const written = new Set<Role>();
  const flow = new Flow(store, async request => {
    const { role } = request;
    if (role !== 'engineer' && !written.has(role)) {
      written.add(role);
      writeFileSync(join(wikiHome(home), `${role}.md`), `A lesson from the ${role}.\n`);
    }
    return callAgent(request);
  });
  assert.equal((await say(flow, id, 'Build the summary')).status, 'idle');
  for (const role of ['manager', 'planner', 'reviewer']) {
    const log = spawnSync('git', [`--git-dir=${join(home, '.library.git')}`, 'log', '-1', '--format=%s', '--', `wiki/${role}.md`], { cwd: home, encoding: 'utf8' });
    assert.equal(log.status, 0, log.stderr);
    assert.match(log.stdout, new RegExp(`^Library checkpoint after ${role} `));
  }
});

test("two looks at once on a task take turns in the task's one Reviewer session, and one that fails holds nothing up: the Engineer hears of it", async t => {
  lettersAt('http://127.0.0.1:1');
  t.after(() => lettersAt(null));
  let release = (): void => {};
  const looked = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', posts: [{ to: ['reviewer'], text: 'Look at the parser.' }, { to: ['reviewer'], text: 'Look at the totals.' }],
      waits: looked, to: 'reviewer', letter: 'summary.py prints the totals.' },
    { role: 'reviewer', throws: 'The backend CLI exited with 0.' },
    { role: 'reviewer', to: 'engineer', letter: 'Totals look right.' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ]);
  void flow.say(id, 'Build the summary');
  while ((flow.store.load(id).tasks[0]?.unread?.length ?? 0) < 2) await new Promise(resolve => setImmediate(resolve));
  release();
  const project = await flow.settled(id);
  assert.equal(project.status, 'idle');
  assert.equal(project.failures, undefined);
  const looks = requests.filter(request => request.prompt.includes('asks you to look now'));
  assert.equal(looks.length, 2);
  assert.equal(looks[0]!.session, looks[1]!.session);
  const notes = flow.store.load(id).tasks[0]!;
  assert.equal(notes.status, 'closed');
});

test("an installed pack's tools are set up before the first turn, writable to the Engineer, read-only to the Reviewer, and its env is in every role's commands", async t => {
  const { flow, id, requests, home } = await setup(t, [toEngineer, { role: 'engineer', to: 'reviewer', letter: 'built' }, { role: 'reviewer', to: 'manager', letter: 'ok' }, report]);
  const dir = join(home, 'skill-packs', 'prover');
  mkdirSync(join(dir, 'setup'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: prover\ndescription: test pack\nversion: 1\nsetup: setup/install\n---\n');
  writeFileSync(join(dir, 'setup', 'install'), '#!/bin/sh\necho \'PROVER_HOME=${ARGUS_PACK_HOME}\' > "$ARGUS_PACK_HOME/env"\n', { mode: 0o755 });
  await say(flow, id, 'Build it');
  const packHome = join(home, 'pack-homes', 'prover', '1');
  assert.ok(requests.every(request => request.env?.PROVER_HOME === packHome));
  const engineer = requests.find(request => request.role === 'engineer')!, reviewer = requests.find(request => request.role === 'reviewer')!;
  assert.ok(engineer.writeDirs?.includes(packHome) && !engineer.readDirs?.includes(packHome));
  assert.ok(reviewer.readDirs?.includes(packHome) && !reviewer.writeDirs?.includes(packHome));
  assert.match(engineer.instructions ?? '', /The prover pack's tools are installed in /);
});

test("the team's letters that wait for the Manager are read in one turn and answered once", async t => {
  let releaseEngineers = (): void => {}, releaseManager = (): void => {};
  const engineers = new Promise<void>(resolve => { releaseEngineers = resolve; });
  const manager = new Promise<void>(resolve => { releaseManager = resolve; });
  const { flow, id, requests, store } = await setup(t, [
    { role: 'manager', to: 'planner', letter: 'Arrange the two parsers.' },
    { role: 'planner', to: 'engineer', letters: ['Parse A.', 'Parse B.'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', waits: engineers, to: 'manager', letter: 'A is done.' },
    { role: 'engineer', waits: engineers, to: 'manager', letter: 'B is done.' },
    { role: 'manager', waits: manager, to: 'operator', letter: 'Both are under way.' },
    { role: 'manager', to: 'operator', letter: 'A and B are done.' },
  ]);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  void flow.say(id, 'Build both parsers');
  while (requests.length < 4) await tick();
  void flow.say(id, 'How is it going?');
  while (requests.length < 5) await tick();
  releaseEngineers();
  while ((store.load(id).forManager ?? []).length < 3) await tick();
  releaseManager();
  const project = await flow.settled(id);
  const managers = requests.filter(request => request.role === 'manager');
  assert.equal(managers.length, 3);
  assert.match(managers[2]!.prompt, /A is done\.[\s\S]*B is done\./);
  assert.equal(project.status, 'idle');
  assert.deepEqual(project.forManager ?? [], []);
});

test('retrying a failed Manager batch in the same process delivers every waiting letter once', async t => {
  const { flow, store, id, requests } = await setup(t, [
    { role: 'manager', throws: 'offline' }, report,
  ]);
  const letters = [{ input_id: 'first', text: 'Report A' }, { input_id: 'second', text: 'Report B' }];
  store.save({ ...store.load(id), status: 'working', forManager: letters });
  flow.resume(id);
  const failed = await flow.settled(id);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.forManager, letters);
  flow.resume(id);
  const done = await flow.settled(id);
  assert.equal(requests.length, 2);
  for (const request of requests) assert.match(request.prompt, /Report A[\s\S]*Report B/);
  assert.deepEqual(done.forManager, []);
  assert.equal(done.status, 'idle');
});

const retrying = { retryFailedAfterMs: 0 };

test('a turn that keeps ending without its form goes on once in a new session before it holds the work up', async t => {
  // virtiofs t43: four Reviewer replies in one session each outgrew the output limit; the project then waited
  // 7.4 hours for the operator. A new session, without the long draft, is what a failed call gets.
  const { flow, id, requests } = await setup(t, [
    toEngineer, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ], undefined, retrying);
  const project = await say(flow, id, 'Build it');
  assert.deepEqual([project.status, project.error, project.failures ?? []], ['idle', null, []]);
  const engineers = requests.filter(request => request.role === 'engineer');
  assert.equal(engineers.length, 5);
  assert.ok(engineers.slice(1, 4).every(request => request.resume === 'engineer-2'));
  assert.equal(engineers[4]!.resume, undefined);
});

test('a turn that ends without its form in its new session too is a failed call', async t => {
  const steps: Step[] = [toEngineer, ...Array.from({ length: 8 }, (): Step => ({ role: 'engineer' })),
    { role: 'manager', to: 'operator', letter: 'The Engineer is held up; any word sends it on.' }];
  const { flow, id, requests } = await setup(t, steps, undefined, retrying);
  const failed = await say(flow, id, 'Build it');
  assert.equal(failed.status, 'failed');
  assert.match(requests.at(-1)!.prompt, /failed and did not go on by itself/);
  assert.equal(failed.error, "The engineer's hand-off was refused: The turn ended without the hand-off form.");
  assert.equal(requests.filter(request => request.role === 'engineer').length, 8);
});

test('a failed turn goes on once by itself, and no one need hear of a failure that passed', async t => {
  const { flow, id, requests } = await setup(t, [
    toEngineer,
    { role: 'engineer', throws: 'flagged for possible cybersecurity risk' },
    { role: 'engineer', to: 'reviewer', letter: 'summary.py added' },
    { role: 'reviewer', to: 'manager', letter: 'Accepted.' },
    report,
  ], undefined, retrying);
  const project = await say(flow, id, 'Build it');
  assert.deepEqual([project.status, project.error, project.failures ?? []], ['idle', null, []]);
  assert.deepEqual(requests.map(request => request.role), ['manager', 'engineer', 'engineer', 'reviewer', 'manager']);
});

test('a turn that fails again beside work that goes on is told to the operator, and waits for them', async t => {
  const other = gate();
  t.after(other.open);
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { role: 'engineer', throws: 'flagged for possible cybersecurity risk' },
    { role: 'engineer', waits: other.shut, later: true, to: 'planner', letter: 'data2.csv parsed' },
    { role: 'engineer', throws: 'flagged for possible cybersecurity risk' },
    { role: 'manager', to: 'operator', letter: 'Parsing data.csv is held up; press Resume to send it on.' },
    noted,
    { role: 'planner', to: 'planner', letter: 'Waiting for data.csv.' },
  ];
  const { flow, id, requests } = await setup(t, steps, undefined, retrying);
  await flow.say(id, 'Summarise both');
  while (!requests.some(({ role, prompt }) => role === 'manager' && String(prompt).includes('failed'))) await tick();
  other.open();
  const held = await flow.settled(id);
  const told = String(requests.find(({ role, prompt }) => role === 'manager' && String(prompt).includes('failed'))?.prompt);
  assert.match(told, /task t1 \(Parse data\.csv\) failed.*flagged for possible cybersecurity risk.*any word from them/s);
  assert.deepEqual(held.failures, [{ role: 'engineer', task: 't1', error: 'flagged for possible cybersecurity risk' }]);
  assert.deepEqual(held.tasks.map(task => task.status), ['open', 'closed']);
  // The operator's word sends it on.
  steps.push({ role: 'engineer', to: 'planner', letter: 'data.csv parsed' }, noted, { role: 'planner', to: 'manager', letter: 'Both parsed.' }, report);
  flow.resume(id);
  const project = await flow.settled(id);
  assert.deepEqual([project.status, project.error, project.failures], ['idle', null, []]);
});

/** A team of one task whose Engineer fails until `cured` says its prompt is enough; the Manager answers each
 * held turn with `reply` (a letter to task t1, or null to tell the operator). */
function heldTeam(store: Store, cured: (prompt: string) => boolean, reply: () => string | null, options: FlowOptions = retrying) {
  const requests: AgentRequest[] = [];
  const result = (request: AgentRequest, to: string, letters: string[], extra: object = {}) =>
    ({ callId: 'c', threadId: request.resume ?? `${request.role}-${requests.length}`, completed: true, error: null,
      handoff: { form: request.form, to, letters, ...extra }, model: 'fake', usage: null, ms: 1 });
  const flow = new Flow(store, (async request => {
    requests.push(request);
    const prompt = String(request.prompt);
    if (request.role === 'manager') {
      if (requests.filter(({ role }) => role === 'manager').length === 1) return result(request, 'engineer', [brief]);
      const letter = /failed and did not go on by itself/.test(prompt) ? reply() : null;
      return letter ? result(request, 'engineer', [letter], { tasks: [{ task: 't1', after: [] }] }) : result(request, 'operator', ['Held up.']);
    }
    if (request.role === 'reviewer') return result(request, 'manager', ['Accepted.']);
    return cured(prompt) ? result(request, 'reviewer', ['Done.'])
      : { callId: 'c', threadId: request.resume ?? `e${requests.length}`, completed: false, error: 'flagged', handoff: null, model: null, usage: null, ms: 1 };
  }) as CallAgent, options);
  return { flow, requests };
}

test("the Manager's letter to a failed task sends it on, with the letter, as the operator's word would", async t => {
  // virtiofs t43: the Manager knew the fix ("deliver the report in parts") and could only tell the operator,
  // asleep; the work waited 7.4 hours.
  const { store, id, events } = await setup(t, []);
  const { flow, requests } = heldTeam(store, prompt => prompt.includes('Deliver it in parts.'), () => 'Deliver it in parts.');
  await flow.say(id, 'Build it');
  const project = await flow.settled(id);
  assert.deepEqual([project.status, project.error, project.failures ?? [], project.tasks[0]?.status], ['idle', null, [], 'closed']);
  assert.deepEqual(project.sentOn, { t1: 1 });
  const told = String(requests.find(({ role, prompt }) => role === 'manager' && /failed and did not go on/.test(String(prompt)))?.prompt);
  assert.match(told, /write it to task t1 \(to: engineer, task: t1\): your letter sends it on, with your letter, at most twice/);
  assert.ok(events().some(event => event.type === 'sent.on' && event.task === 't1' && event.times === 1));
});

test('the Manager sends one failed task on twice at most; then it waits for the operator, whose word still sends it on', async t => {
  const { store, id } = await setup(t, []);
  let cured = false;
  const { flow, requests } = heldTeam(store, () => cured, () => 'Try once more.');
  await flow.say(id, 'Build it');
  const held = await flow.settled(id);
  assert.equal(held.status, 'failed');
  assert.deepEqual(held.failures?.map(({ task }) => task), ['t1']);
  assert.deepEqual(held.sentOn, { t1: 2 });
  // Three held letters reached the Manager; only the first two sent the task on.
  assert.equal(requests.filter(({ role, prompt }) => role === 'manager' && /failed and did not go on/.test(String(prompt))).length, 3);
  cured = true;
  const project = await say(flow, id, 'Go on.');
  assert.deepEqual([project.failures ?? [], project.tasks[0]?.status], [[], 'closed']);
});

test("held-up work keeps the Manager's timed look, so the Manager can still send it on", async t => {
  const { store, id } = await setup(t, []);
  const { flow, requests } = heldTeam(store, () => false, () => null, { ...retrying, reviewEveryMs: 40 });
  await flow.say(id, 'Build it');
  const held = await flow.settled(id);
  assert.equal(held.status, 'failed');
  const look = () => requests.some(({ role, prompt }) => role === 'manager' && String(prompt).startsWith('From Argus: a look at how the team works'));
  for (let i = 0; i < 200 && !look(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(look());
  flow.stop(id);
  await flow.settled(id);
});

/** A team of one task whose Engineer works in a session, and fails as long as `fails` says. */
function sessioned(store: Store, fails: (request: AgentRequest) => boolean) {
  const requests: AgentRequest[] = [];
  const result = (request: AgentRequest, threadId: string, to: string, letters: string[]) =>
    ({ callId: 'c', threadId, completed: true, error: null, handoff: { form: request.form, to, letters }, model: 'fake', usage: null, ms: 1 });
  const flow = new Flow(store, (async request => {
    requests.push(request);
    const managers = requests.filter(({ role }) => role === 'manager').length;
    if (request.role === 'manager') return managers === 1 ? result(request, 'm', 'engineer', [brief]) : result(request, 'm', 'operator', ['Told.']);
    if (request.role === 'reviewer') return result(request, 'r', 'manager', ['Accepted.']);
    request.onStep?.({ kind: 'message', text: 'working' });
    const threadId = request.resume ?? `e${requests.length}`;
    return fails(request)
      ? { callId: 'c', threadId, completed: false, error: 'flagged', handoff: null, model: null, usage: null, ms: 1 }
      : result(request, threadId, 'reviewer', ['Done.']);
  }) as CallAgent, retrying);
  return { flow, requests };
}

test('a session that cannot go on is taken over by a new one, told what it has lost and where the work is', async t => {
  const { store, id } = await setup(t, []);
  const { flow, requests } = sessioned(store, request => !String(request.prompt).includes('You are taking over'));
  const project = await say(flow, id, 'Build it');
  const engineer = requests.filter(({ role }) => role === 'engineer');
  assert.equal(engineer.length, 3);
  assert.deepEqual([engineer[0]!.resume, engineer[1]!.resume, engineer[2]!.resume], [undefined, 'e2', undefined]);
  assert.match(String(engineer[2]!.prompt), new RegExp(`${brief.split('\n')[0]}[^]*Its failure: flagged[^]*events\\.jsonl`));
  assert.deepEqual([project.status, project.failures ?? []], ['idle', []]);
  assert.equal(project.tasks[0]?.status, 'closed');
});

test('when a new session fails too the operator is told, and a word from them sends it on', async t => {
  const { store, id } = await setup(t, []);
  let healthy = false;
  const { flow, requests } = sessioned(store, () => !healthy);
  const held = await say(flow, id, 'Build it');
  assert.equal(requests.filter(({ role }) => role === 'engineer').length, 3);
  assert.deepEqual(held.failures?.map(({ task }) => task), ['t1']);
  assert.ok(requests.some(({ role, prompt }) => role === 'manager' && /task t1 .*failed and did not go on by itself[^]*flagged[^]*any word from them/.test(String(prompt))));
  healthy = true;
  const project = await say(flow, id, 'Go on');
  assert.deepEqual([project.failures ?? [], project.tasks[0]?.status], [[], 'closed']);
});

test('no second try where it cannot help: a turn that wants paying, or the Manager with the operator before it', async t => {
  const { store, id } = await setup(t, []);
  const unpaid: Role[] = [];
  const flow = new Flow(store, (async request => {
    unpaid.push(request.role);
    return request.role === 'manager' && unpaid.length === 1
      ? { callId: 'c1', threadId: 'm', completed: true, error: null, handoff: { form: request.form, to: 'engineer', letters: [brief] }, model: 'fake', usage: null, ms: 1 }
      : { callId: 'c2', threadId: 'e', completed: false, error: '试用额度已用完。', unpaid: true, handoff: null, model: null, usage: null, ms: 1 };
  }) as CallAgent, retrying);
  const project = await say(flow, id, 'Build it');
  assert.equal(project.status, 'failed');
  assert.equal(unpaid.filter(role => role === 'engineer').length, 1);
  const { flow: alone, id: other, requests } = await setup(t, [{ role: 'manager', throws: 'unexpected status 401 Unauthorized' }], undefined, retrying);
  assert.equal((await say(alone, other, 'hello')).status, 'failed');
  assert.equal(requests.length, 1);
});

test('a working project does not rest before the Manager reads a closed task, on live delivery or restart', async t => {
  const managerHold = gate();
  t.after(managerHold.open);
  const { home, store, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Parse data.csv' },
    { role: 'engineer', to: 'planner', letter: 'Parsed.' },
    { role: 'manager', waits: managerHold.shut, to: 'engineer', letter: 'Now check data.csv.' },
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'manager', letter: 'Checked.' },
    report,
  ]);
  const done = say(flow, id, 'Parse and check');
  while (requests.filter(request => request.role === 'planner').length < 2) await tick();
  await tick();
  // Planner finished with nothing new while Manager is still reading the closed task: status stays working.
  assert.equal(store.load(id).status, 'working');
  managerHold.open();
  assert.equal((await done).status, 'idle');
  assert.deepEqual(events().filter(event => event.type === 'status').map(event => event.status), ['working', 'idle']);

  // Restart with all tasks closed and a team delivery still waiting in forManager: status stays working until Manager answers.
  const restartHold = gate();
  t.after(restartHold.open);
  const persisted = store.load(id);
  store.save({ ...persisted, status: 'working', forManager: [{ text: 'From the Engineer, on task t2:\nChecked.', input_id: 'in-restart' }] });
  const restarted = agent([{ role: 'manager', waits: restartHold.shut, to: 'operator', letter: 'All done.' }]);
  const nextFlow = new Flow(new Store(home), restarted.callAgent);
  nextFlow.resume(id);
  while (!restarted.requests.length) await tick();
  assert.equal(store.load(id).status, 'working');
  restartHold.open();
  assert.equal((await nextFlow.settled(id)).status, 'idle');
});

test('a dead Manager session is dropped when its backend reports no threadId, so the next message starts afresh', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-dead-mgr-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const { id } = store.create({ workdir: home, request: 'hi', backend: 'claude', model: null });
  store.save({ ...store.load(id), sessions: { manager: 'dead-session' } });
  const resumes: Array<string | undefined> = [];
  const callAgent: CallAgent = async request => {
    resumes.push(request.resume);
    if (request.resume === 'dead-session') {
      return { callId: 'c1', threadId: null, completed: false, error: 'No conversation found with session ID: dead-session', handoff: null, model: null, usage: null, ms: 1 };
    }
    return { callId: 'c2', threadId: 'fresh-session', completed: true, error: null, handoff: { form: 'manager', to: 'operator', letters: ['Recovered.'] }, model: 'fake', usage: null, ms: 1 };
  };
  const flow = new Flow(store, callAgent);
  assert.equal((await say(flow, id, 'First try')).status, 'failed');
  assert.equal(store.load(id).sessions.manager, undefined);
  assert.equal((await say(flow, id, 'Second try')).status, 'idle');
  // Sending again retries the unanswered first message in a fresh session, then answers the second on it.
  assert.deepEqual(resumes, ['dead-session', undefined, 'fresh-session']);
  assert.equal(store.load(id).sessions.manager, 'fresh-session');
});

test('the Planner may name a later task in the same batch in after, while a cycle is broken without deadlock', async t => {
  const order: string[] = [];
  const { flow, id, store } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Compare against baseline', 'Train baseline'],
      tasks: [{ task: '', after: ['t2'] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Baseline trained.' },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'planner', letter: 'Compared.' },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Cycle A', 'Cycle B'],
      tasks: [{ task: '', after: ['t4'] }, { task: '', after: ['t3'] }] },
    { role: 'engineer', to: 'planner', letter: 'B done.' },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'planner', letter: 'A done.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'All done.' },
    report,
  ]);
  const original = flow['callAgent'];
  (flow as unknown as { callAgent: CallAgent }).callAgent = async request => {
    if (request.role === 'engineer') order.push(request.prompt.match(/## Task (t\d+)/)?.[1] ?? '?');
    return original(request);
  };
  const project = await say(flow, id, 'Run forward and cyclic batches');
  assert.equal(project.status, 'idle');
  assert.deepEqual(order.slice(0, 2), ['t2', 't1']);
  assert.deepEqual(store.load(id).tasks.slice(0, 4).map(task => [task.id, task.after ?? []]), [
    ['t1', ['t2']], ['t2', []], ['t3', ['t4']], ['t4', []],
  ]);
});

test('a task opened after the workspace task closed still gets a worktree while another worktree task is open, and closing drops its letterbox', async t => {
  lettersAt('http://127.0.0.1:1');
  t.after(() => lettersAt(null));
  const t2Hold = gate();
  t.after(t2Hold.open);
  const { home, flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['First task', 'Second task'], tasks: [{ task: '', after: [] }, { task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'First done.' },
    { role: 'engineer', waits: t2Hold.shut, to: 'planner', letter: 'Second done.' },
    noted,
    { role: 'planner', to: 'engineer', letters: ['Third task'], tasks: [{ task: '', after: [] }] },
    { role: 'engineer', to: 'planner', letter: 'Third done.' },
    noted,
    { role: 'planner', later: true, to: 'planner', letter: '' },
    noted,
    { role: 'planner', to: 'manager', letter: 'All three done.' },
    report,
  ]);
  checkout(home);
  const done = say(flow, id, 'Run three overlapping tasks');
  while (requests.filter(request => request.role === 'engineer').length < 3) await tick();
  const [e1, e2, e3] = requests.filter(request => request.role === 'engineer');
  assert.equal(e1!.cwd, home);
  assert.equal(e2!.cwd, join(home, '.argus-worktrees', 't2'));
  assert.equal(e3!.cwd, join(home, '.argus-worktrees', 't3'));
  assert.deepEqual(e3!.protectDirs, [join(home, '.argus-worktrees', 't2')]);
  const t1Token = new URL(e1!.letters!).pathname.split('/').pop()!;
  const t2Token = new URL(e2!.letters!).pathname.split('/').pop()!;
  assert.equal(boxAt(t1Token), undefined);
  assert.equal(typeof boxAt(t2Token), 'function');
  t2Hold.open();
  assert.equal((await done).status, 'idle');
  assert.equal(boxAt(t2Token), undefined);
  // The final size measurement writes PROGRESS.md after the last turn. Let it
  // finish before the fixture directory is cleaned up.
  await flow['progress'].measured();
  const page = readFileSync(join(flow.store.dir(id), 'PROGRESS.md'), 'utf8');
  for (const task of ['t2', 't3']) assert.match(page, new RegExp(`- ${task}: \\d+ MiB,`));
});

test('PROGRESS.md strips duplicate task-id prefixes and marks unstarted tasks as waiting for their dependencies', async t => {
  const hold = gate();
  t.after(hold.open);
  const { store, flow, id, requests } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['t1 — Build baseline', 't2: Write paper'],
      tasks: [{ task: '', after: [] }, { task: '', after: ['t1'] }] },
    { role: 'engineer', waits: hold.shut, to: 'planner', letter: 'Baseline built.' },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'planner', letter: 'Paper written.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ]);
  const done = say(flow, id, 'Build and write');
  while (requests.filter(request => request.role === 'engineer').length < 1) await tick();
  const during = readFileSync(join(store.dir(id), 'PROGRESS.md'), 'utf8');
  assert.match(during, /\| t1 \| Build baseline \| open, with the Engineer \| \d+ min \|/);
  assert.match(during, /\| t2 \| Write paper \| open, waits for t1 \|  \|/);
  hold.open();
  await done;
});

test('once the work has spent the set amount, the Manager gets Argus\'s own measures of how the team works, and new ones begin', async t => {
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Sum the columns of data.csv' },
    { role: 'engineer', to: 'reviewer', letter: 'Delivered.' },
    { role: 'reviewer', to: 'engineer', letter: 'Missing the empty-file case.\nsummary.py fails on an empty data.csv.' },
    { role: 'engineer', to: 'reviewer', letter: 'Delivered again.' },
    noted,
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ];
  const home = await mkdtemp(join(tmpdir(), 'argus-flow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const { callAgent: scripted, requests } = agent(steps);
  // The Engineer's second turn costs $3; every other turn costs nothing.
  let engineerTurns = 0;
  const callAgent: CallAgent = async request => {
    const result = await scripted(request);
    const cost = request.role === 'engineer' && ++engineerTurns === 2 ? 3 : 0;
    return { ...result, usage: { input_tokens: 1, output_tokens: 1, cost_usd: cost } as NonNullable<typeof result.usage> };
  };
  const flow = new Flow(store, callAgent, { reviewEveryUsd: 2.5, reviewEveryMs: 3_600_000 });
  const { id } = store.create({ workdir: home, request: 'the request', backend: 'codex', model: null });
  const project = await say(flow, id, 'Sum the columns');
  assert.equal(project.status, 'idle');
  const looks = requests.filter(request => request.role === 'manager' && request.prompt.startsWith('From Argus: a look at how the team works'));
  assert.equal(looks.length, 1);
  const look = looks[0]!.prompt;
  assert.match(look, /^From Argus: a look at how the team works, \d+\.\d h and \$3\.00 since the last one/);
  assert.match(look, /## Pace, as Argus measures it\n\d of 1 open tasks have a turn under way/);
  assert.match(look, /## What Reviewers sent back to the Engineer\n- t1: Missing the empty-file case\.\n/);
  assert.match(look, /## What the operator said\n- Sum the columns\n/);
  assert.match(look, /What did the operator or a Reviewer catch first since your last look/);
  // Unset, the Manager never gets one.
  const plain = await setup(t, [{ role: 'manager', to: 'planner', letter: brief }, { role: 'planner', to: 'engineer', letter: 'Sum' },
    { role: 'engineer', to: 'planner', letter: 'Summed.' }, noted, { role: 'planner', to: 'manager', letter: 'Done.' }, report]);
  await say(plain.flow, plain.id, 'Sum the columns');
  assert.ok(!plain.requests.some(request => request.prompt.startsWith('From Argus: a look at how the team works')));
});

test('calls without a price bring no look by spending, and the look says what it does not know', async t => {
  const script = (): Step[] => [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letter: 'Sum the columns of data.csv' },
    { role: 'engineer', to: 'reviewer', letter: 'Delivered.' },
    { role: 'reviewer', to: 'planner', letter: 'Accepted.' },
    noted, noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ];
  const run = async (cost: (request: AgentRequest) => number | null | undefined) => {
    const { store, id } = await setup(t, []);
    const { callAgent, requests } = agent(script());
    await say(new Flow(store, costing(callAgent, cost), { reviewEveryUsd: 2.5 }), id, 'Sum the columns');
    return requests.filter(request => request.prompt.startsWith('From Argus: a look at how the team works')).map(request => request.prompt);
  };
  // However many calls are made, dollars nobody knows never add up to the set amount.
  assert.deepEqual(await run(() => null), []);
  assert.deepEqual(await run(() => undefined), []);
  // Measured from the start of the work: the Planner's call has no price, the Engineer's costs $3 and brings the look.
  const [look, ...more] = await run(({ role }) => role === 'engineer' ? 3 : role === 'reviewer' ? 0 : null);
  assert.equal(more.length, 0);
  assert.match(look!, /^From Argus: a look at how the team works, \d+\.\d h and at least \$3\.00 \(1 of 2 calls could not be priced\) since the last one/);
  assert.match(look!, /Calls without a price do not count towards the amount that brings this look/);
});

test('the look at how the team works says its cost is not known when no call had a price', () => {
  const measures = { hours: 2, pace: '', sentBack: [], operator: [], closed: [] };
  assert.match(reviewLetter({ ...measures, spent: { usd: 0, calls: 7, unpriced: 7 } }), /, 2\.0 h and a cost not known \(none of 7 calls could be priced\) since the last one/);
  const priced = reviewLetter({ ...measures, spent: { usd: 0, calls: 7, unpriced: 0 } });
  assert.match(priced, /, 2\.0 h and \$0\.00 since the last one/);
  assert.doesNotMatch(priced, /without a price/);
});

test('the Manager\'s look at the team names the commands several tasks keep typing and the wiki pages too long to read', async t => {
  const build = 'RUSTUP_TOOLCHAIN=1.99.1 CARGO_HOME=/work/.tools/cargo verus-run verify . --package t1-crate';
  const steps: Step[] = [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Prove a', 'Prove b', 'Prove c'], tasks: [{ task: '', after: [] }, { task: '', after: ['t1'] }, { task: '', after: ['t2'] }] },
    { role: 'engineer', to: 'planner', letter: 'a proved.', commands: [build, 'ls -la', build] },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'planner', letter: 'b proved.', commands: [build.replace('t1', 't2')] },
    noted,
    { role: 'planner', to: 'planner', letter: '' },
    { role: 'engineer', to: 'planner', letter: 'c proved.', commands: [build.replace('t1', 't3')] },
    noted, noted,
    { role: 'planner', to: 'manager', letter: 'Done.' },
    report,
  ];
  const home = await mkdtemp(join(tmpdir(), 'argus-flow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  writeFileSync(join(wikiHome(home), 'verus.md'), `# Verus\n${'A pitfall and how it showed.\n'.repeat(800)}`);
  const { callAgent: scripted, requests } = agent(steps);
  let engineerTurns = 0;
  const callAgent: CallAgent = async request => {
    const result = await scripted(request);
    const cost = request.role === 'engineer' && ++engineerTurns === 3 ? 3 : 0;
    return { ...result, usage: { input_tokens: 1, output_tokens: 1, cost_usd: cost } as NonNullable<typeof result.usage> };
  };
  const flow = new Flow(store, callAgent, { reviewEveryUsd: 2.5 });
  const { id } = store.create({ workdir: home, request: 'the request', backend: 'codex', model: null });
  await say(flow, id, 'Prove the three');
  const look = requests.find(request => request.role === 'manager' && request.prompt.startsWith('From Argus: a look at how the team works'))?.prompt ?? '';
  assert.match(look, /## The team library\nCommands the tasks keep typing, each in three or more tasks[^\n]*\n- typed 4 times in 3 tasks \(t1, t2, t3\): `RUSTUP_TOOLCHAIN=1\.99\.1 CARGO_HOME=\/work\/\.tools\/cargo verus-run verify \. --package tN-crate`\n/);
  assert.doesNotMatch(look, /ls -la/);
  assert.match(look, /Wiki pages too long to read whole, to split by topic:\n- wiki\/verus\.md \(23 KB\)/);
  assert.match(look, /What does the library need: a tool for a command the tasks keep typing/);
  // Each role is told which pages are too long to read whole.
  assert.match(requests[0]!.instructions ?? '', /verus\.md \(802 lines, too long: split it by topic before adding to it\)/);
});

test('a command is known by its opening, with task ids and hashes masked; one that only looks around is none', () => {
  assert.equal(commandKey('python3 - <<PY\nimport json\nprint(json.load(open(".system-proof/t12/run.json")))\nPY'), 'python3 - <<PY import json print(json.load(open(".system-proof/tN/run.json"))) PY');
  assert.equal(commandKey('git -C /work log --oneline 1a2b3c4d'), null);
  assert.equal(commandKey('ls'), null);
  assert.equal(commandKey(`cargo build ${'x'.repeat(200)}`)?.length, 120);
});

/** Files a letter may name: one in the workspace, and those that are never served. */
function named4(home: string): string[] {
  writeFileSync(join(home, 'summary.py'), 'print(1)\n');
  mkdirSync(join(home, '.argus-worktrees', 't1'), { recursive: true });
  writeFileSync(join(home, '.argus-worktrees', 't1', 'summary.py'), 'print(2)\n');
  return ['summary.py', 'gone.md', '.argus-worktrees/t1/summary.py', '../outside.md'];
}
const marks = { missing: 1, hidden: 1, outside: 1 };
const ofType = <T extends FlowEvent['type']>(events: FlowEvent[], type: T) => events.filter((event): event is Extract<FlowEvent, { type: T }> => event.type === type);

test('a letter to the Reviewer that names files no one can open is delivered at once without them, and says which', async t => {
  const open: string[] = [];
  const letter = 'summary.py added.\nIt prints the totals.';
  const { home, flow, id, requests, events } = await setup(t, [
    toEngineer, { role: 'engineer', to: 'reviewer', letter, open }, { role: 'reviewer', to: 'manager', letter: 'Accepted.' }, report,
  ]);
  open.push(...named4(home));
  const project = await say(flow, id, 'Build it');
  assert.equal(project.status, 'idle');
  assert.deepEqual(requests.map(request => request.role), ['manager', 'engineer', 'reviewer', 'manager']);
  const handoff = ofType(events(), 'handoff').find(event => event.role === 'engineer')!;
  // The record holds the letter as written, the file that opens, and why the others did not, without their names.
  assert.deepEqual([handoff.letter, handoff.open, handoff.snapshots?.map(({ path }) => path), handoff.leftOut], [letter, ['summary.py'], ['summary.py'], marks]);
  const { prompt } = requests[2]!;
  assert.ok(prompt.includes(`## From the Engineer\n${letter}\n\n## From Argus\n`), prompt);
  assert.match(prompt, /left out: gone\.md \(missing\), \.argus-worktrees\/t1\/summary\.py \(hidden\), \.\.\/outside\.md \(outside\)\./);
  assert.ok(ofType(events(), 'call.end').every(event => event.sentBack === undefined));
});

test('the Manager and the Planner too have a letter without the files that cannot be opened, in one turn', async t => {
  const first: string[] = [], last: string[] = [];
  const { home, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief, open: first },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv'] },
    { role: 'engineer', to: 'planner', letter: 'data.csv parsed.', open: last }, noted,
    { role: 'planner', to: 'manager', letter: 'Parsed.' }, report,
  ]);
  first.push(...named4(home)); last.push('gone.md');
  await say(flow, id, 'Build it');
  const planner = requests.filter(request => request.role === 'planner');
  assert.equal(planner.length, 2);
  assert.match(planner[0]!.prompt, /summary\.py prints the column totals\.\n\n## From Argus\n.*gone\.md \(missing\)[\s\S]*## Operator message\nBuild it/);
  assert.match(planner[1]!.prompt, /data\.csv parsed\.\n\n## From Argus\n.*gone\.md \(missing\)/);
  assert.equal(requests.filter(request => request.role === 'engineer').length, 1);
  assert.deepEqual(ofType(events(), 'handoff').map(event => event.leftOut).filter(Boolean), [marks, { missing: 1 }]);
});

test("a look's letter reaches the Engineer at once, whoever its form names", async t => {
  let release = (): void => {};
  const looked = new Promise<void>(resolve => { release = resolve; });
  const { flow, id, requests } = await setup(t, [
    toEngineer, { role: 'engineer', to: 'engineer', letter: 'Half is written.', look: 'Is it right so far?' },
    { role: 'reviewer', to: 'operator', letter: 'Mind empty lines.', open: ['gone.md'] },
    { role: 'engineer', waits: looked, to: 'engineer', letter: 'Writing the rest.' },
    { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ]);
  void flow.say(id, 'Build it');
  while (!flow.store.load(id).tasks[0]?.unread?.length) await tick();
  release();
  await flow.settled(id);
  assert.equal(requests.filter(request => request.role === 'reviewer').length, 1);
  assert.ok(requests.some(request => request.role === 'engineer' && /Mind empty lines\.\n\n## From Argus\n.*gone\.md \(missing\)/.test(request.prompt)));
});

test('a letter to the operator still goes back once over such a file, then is delivered without it; the record says both', async t => {
  const open: string[] = [];
  const { home, flow, id, requests, events } = await setup(t, [{ ...report, open }, { ...report, open }]);
  open.push(...named4(home));
  await say(flow, id, 'Build it');
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.prompt, /refused your hand-off: the operator cannot open gone\.md, \.argus-worktrees\/t1\/summary\.py, \.\.\/outside\.md: hand over/);
  assert.deepEqual(ofType(events(), 'call.end').map(event => event.sentBack), [marks, undefined]);
  assert.ok(ofType(events(), 'call.start').every(event => event.nudge === undefined && event.newSession === undefined));
  const handoffs = ofType(events(), 'handoff');
  assert.deepEqual(handoffs.map(event => [event.letter, event.open, event.leftOut]), [[report.letter, ['summary.py'], marks]]);
});

for (const again of ['repeats it', 'leaves it out']) test(`a question to the operator goes back over a file, and the letter to another task beside it does not wait: the corrected form ${again}`, async t => {
  const other = gate();
  t.after(other.open);
  const word = { task: 't2', letter: 'The delimiter is a semicolon.' };
  const ask: Step = { role: 'engineer', to: 'operator', letter: 'Which total do you want?', open: ['gone.md'] };
  const { store, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { ...ask, later: true, tell: [word] },
    { role: 'engineer', waits: other.shut, to: 'engineer', letter: 'Going on.' },
    { ...ask, ...again === 'repeats it' ? { tell: [word] } : {} },
    { role: 'engineer', to: 'planner', letter: 'data2.csv parsed.' }, noted,
    { role: 'planner', to: 'planner', letters: [] },
  ]);
  await flow.say(id, 'Summarise both');
  while (!store.load(id).questions.length) await tick();
  assert.deepEqual(store.load(id).tasks[1]!.unread, [{ from: 'engineer', text: word.letter }]);
  other.open();
  const project = await flow.settled(id);
  assert.deepEqual(project.questions.map(question => question.question), [ask.letter]);
  assert.match(requests.find(request => request.prompt.includes('refused your hand-off'))!.prompt, /cannot open gone\.md.*\. Your letters to t2 are delivered: leave them out/);
  const heard = requests.filter(request => request.role === 'engineer' && request.prompt.includes(word.letter));
  assert.equal(heard.length, 1);
  assert.equal(heard[0]!.prompt.split(word.letter).length, 2);
  // The Planner's empty letter leaves no hand-off; its call says so.
  assert.deepEqual(ofType(events(), 'call.end').filter(event => event.role === 'planner').map(event => event.silent), [undefined, true]);
  assert.deepEqual(ofType(events(), 'call.end').flatMap(event => event.sentBack ?? []), [{ missing: 1 }]);
});

test('the record says which turns went back for their form, and which was tried again in a new session', async t => {
  const { flow, id, events } = await setup(t, [
    toEngineer, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' },
    { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ], undefined, retrying);
  await say(flow, id, 'Build it');
  assert.deepEqual(ofType(events(), 'call.start').filter(event => event.role === 'engineer').map(({ nudge, newSession }) => nudge ?? newSession ?? null),
    [null, 1, 2, 3, true, 1]);
});

for (const [failure, says, marked] of [['before it began', undefined, [undefined, true]], ['at work', 'Reading.', [undefined, undefined, true]]] as const) test(`a turn that failed ${failure} is marked as tried again once it has a new session`, async t => {
  const cut: Step = { role: 'engineer', cut: true, ...says ? { says } : {} };
  const { flow, id, events } = await setup(t, [toEngineer, ...marked.slice(1).map(() => cut), { role: 'engineer', to: 'manager', letter: 'Done.' }, report], undefined, retrying);
  await say(flow, id, 'Build it');
  assert.deepEqual(ofType(events(), 'call.start').filter(event => event.role === 'engineer').map(event => event.newSession), marked);
});

test('a record from before the marks loads, and reads the same as one with them', async t => {
  const { home, store, flow, id, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief }, { role: 'planner', to: 'engineer', letters: ['Parse data.csv'] },
    { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' }, { role: 'engineer' },
    { role: 'engineer', to: 'planner', letter: 'Parsed.', open: ['gone.md'] }, noted, { role: 'planner', to: 'planner', letters: [] },
    { ...report, open: ['gone.md'] }, { ...report, open: ['gone.md'] },
  ], undefined, retrying);
  await say(flow, id, 'Build it');
  await say(flow, id, 'How is it?');
  const names = ['sentBack', 'silent', 'leftOut', 'nudge', 'newSession'];
  const marked = events() as (FlowEvent & { ts: string })[];
  for (const name of names) assert.ok(marked.some(event => name in event), name);
  const old = marked.map(event => Object.fromEntries(Object.entries(event).filter(([name]) => !names.includes(name))) as typeof event);
  assert.deepEqual(webEvents(old), webEvents(marked));
  const before = store.create({ workdir: home, request: 'the request', backend: 'codex', model: null }).id;
  writeFileSync(join(store.dir(before), 'events.jsonl'), old.map(event => `${JSON.stringify(event)}\n`).join(''));
  const [then, now] = [readRecord(store, before), readRecord(store, id)];
  for (const part of ['rows', 'trace', 'map', 'roleEvents', 'questions', 'tasks', 'lastReply'] as const) assert.deepEqual(then[part], now[part], part);
  assert.doesNotThrow(() => store.load(before));
});

test('why a file cannot be opened is one of three words, and none of them opens it', async t => {
  const { home } = await setup(t, []);
  named4(home);
  mkdirSync(join(home, 'folder'));
  for (const [path, why] of [['gone.md', 'missing'], ['folder', 'missing'], ['.', 'missing'], ['.argus-worktrees/t1/summary.py', 'hidden'], ['.argus-worktrees/t9/gone.md', 'hidden'],
    [join(home, '.argus-worktrees', 't1', 'summary.py'), 'hidden'], [join(home, 'gone.md'), 'missing'], ['../outside.md', 'outside'], ['..', 'outside'], [process.execPath, 'outside']] as const) {
    assert.deepEqual([path, files.under(home, path), files.unopened(home, path)], [path, null, why]);
  }
});

/** The prompts a role's turns were given, each with whether it was given to a session of its own. */
const given = (requests: AgentRequest[], of: Role) => requests.filter(({ role }) => role === of).map(({ prompt, resume }) => ({ prompt, fresh: resume === undefined }));
const cannotOpen = refusedPrompt('the operator cannot open gone.md: hand over files in the workspace, outside hidden folders');

test('a session past its limit of context as its form is refused: the new one is told of both', async t => {
  const { store, flow, id, requests, events } = await setup(t, [
    toEngineer, { role: 'engineer', context: 150000 }, { role: 'engineer' }, { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ]);
  store.save({ ...store.load(id), freshAt: 100000 });
  await say(flow, id, 'Build it');
  const [first, second, third] = given(requests, 'engineer');
  assert.ok(second!.fresh);
  assert.match(second!.prompt, /^## A fresh session\nYour session on this work had grown to 150000 tokens/);
  assert.ok(second!.prompt.includes(first!.prompt), 'the work, whole');
  assert.ok(second!.prompt.endsWith(refusal), second!.prompt);
  // Refused again in the new session, it is told only that.
  assert.deepEqual(third, { prompt: refusal, fresh: false });
  assert.deepEqual(ofType(events(), 'call.start').filter(event => event.role === 'engineer').map(({ nudge, newSession }) => [nudge, newSession]), [[undefined, undefined], [1, undefined], [2, undefined]]);
  assert.equal(ofType(events(), 'session.fresh').length, 1);
});

for (const then of ['at once', 'after one more refusal']) test(`a question that goes back over a file, its session past the limit ${then}: the new one is told why, and that its letter to another task is delivered`, async t => {
  const other = gate();
  t.after(other.open);
  const word = { task: 't2', letter: 'The delimiter is a semicolon.' };
  const ask: Step = { role: 'engineer', to: 'operator', letter: 'Which total do you want?', open: ['gone.md'] };
  const late = then !== 'at once';
  const { store, flow, id, requests, events } = await setup(t, [
    { role: 'manager', to: 'planner', letter: brief },
    { role: 'planner', to: 'engineer', letters: ['Parse data.csv', 'Parse data2.csv'] },
    { ...ask, later: true, tell: [word], context: late ? 30000 : 150000 },
    { role: 'engineer', waits: other.shut, to: 'engineer', letter: 'Going on.' },
    ...late ? [{ role: 'engineer', context: 150000 } as Step] : [],
    { ...ask, tell: [word], context: 30000 },
    { role: 'engineer', to: 'planner', letter: 'data2.csv parsed.' }, noted,
    { role: 'planner', to: 'planner', letters: [] },
  ]);
  store.save({ ...store.load(id), freshAt: 100000 });
  await flow.say(id, 'Summarise both');
  while (!store.load(id).questions.length) await tick();
  other.open();
  await flow.settled(id);
  const fresh = requests.filter(request => request.prompt.startsWith('## A fresh session'));
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0]!.resume, undefined);
  assert.match(fresh[0]!.prompt, /## Task t1, from the Planner\nParse data\.csv/);
  assert.match(fresh[0]!.prompt, late ? /refused your hand-off: The turn ended without the hand-off form\./ : /refused your hand-off: the operator cannot open gone\.md: hand over files/);
  assert.equal(fresh[0]!.prompt.split('Your letters to t2 are delivered: leave them out').length, 2);
  assert.equal(requests.filter(request => request.prompt.includes(word.letter)).length, 1);
  assert.deepEqual(ofType(events(), 'call.end').flatMap(event => event.sentBack ?? []), [{ missing: 1 }]);
  const starts = ofType(events(), 'call.start').filter(event => event.role === 'engineer' && event.task === 't1');
  assert.deepEqual(starts.map(({ nudge, newSession }) => [nudge, newSession]), [[undefined, undefined], [undefined, undefined], ...late ? [[1, undefined]] : []]);
});

for (const [what, refused, says] of [['its form is missing', {}, refusal], ['its question names a file that cannot be opened', { to: 'operator', letter: 'Which total?', open: ['gone.md'] }, cannotOpen]] as [string, Partial<Step>, string][]) {
  for (const context of [30000, 150000]) test(`a turn tried again in a new session, then sent back because ${what}, is told why${context > 100000 ? ' by the session after it' : ''}`, async t => {
    const { store, flow, id, requests, events } = await setup(t, [
      toEngineer, ...Array.from({ length: 4 }, (): Step => ({ role: 'engineer' })),
      { role: 'engineer', ...refused, context },
      { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
    ], undefined, retrying);
    store.save({ ...store.load(id), freshAt: 100000 });
    await say(flow, id, 'Build it');
    const turns = given(requests, 'engineer');
    assert.equal(turns.length, 6);
    assert.match(turns[4]!.prompt, /## You are taking over\n/);
    const last = turns[5]!;
    if (context < 100000) assert.deepEqual(last, { prompt: says, fresh: false });
    else {
      assert.ok(last.fresh && last.prompt.startsWith('## A fresh session\n') && last.prompt.includes(turns[0]!.prompt) && last.prompt.endsWith(says), last.prompt);
      assert.doesNotMatch(last.prompt, /You are taking over/);
    }
    assert.deepEqual(ofType(events(), 'call.start').filter(event => event.role === 'engineer').map(({ nudge, newSession }) => nudge ?? newSession ?? null),
      [null, 1, 2, 3, true, refused.open ? null : 1]);
  });
}

test('an ordinary restart past the limit of context, and an ordinary retry in a new session, are told what they were', async t => {
  const { store, flow, id, requests } = await setup(t, [
    toEngineer, { role: 'engineer', to: 'engineer', letter: 'Going on.', context: 150000 },
    ...Array.from({ length: 4 }, (): Step => ({ role: 'engineer' })), { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ], undefined, retrying);
  store.save({ ...store.load(id), freshAt: 100000 });
  await say(flow, id, 'Build it');
  const turns = given(requests, 'engineer');
  const work = `${turns[0]!.prompt}\n\n## From the Engineer\nGoing on.`;
  assert.deepEqual(turns.map(turn => turn.fresh), [true, true, false, false, false, true]);
  assert.equal(turns[1]!.prompt, freshSession(150000, [join(store.dir(id), 'calls', 'call-2.jsonl')], work));
  assert.deepEqual(turns.slice(2, 5).map(turn => turn.prompt), [refusal, refusal, refusal]);
  assert.equal(turns[5]!.prompt, startedAfresh('The turn ended without the hand-off form.', join(store.dir(id), 'events.jsonl'), work));
});

test('a turn that came back over a file, then failed past the limit of context, is tried again in a new session that is told why it came back', async t => {
  const { store, flow, id, requests, events } = await setup(t, [
    toEngineer, { role: 'engineer', to: 'operator', letter: 'Which total?', open: ['gone.md'] }, { role: 'engineer', cut: true, context: 150000 },
    { role: 'engineer', to: 'manager', letter: 'Done.' }, report,
  ], undefined, retrying);
  store.save({ ...store.load(id), freshAt: 100000 });
  await say(flow, id, 'Build it');
  const turns = given(requests, 'engineer');
  assert.deepEqual(turns.map(turn => turn.fresh), [true, false, true]);
  assert.ok(turns[2]!.prompt.startsWith('## A fresh session\n') && turns[2]!.prompt.endsWith(cannotOpen), turns[2]!.prompt);
  // A session replaced because a failed turn is tried again is marked so; one replaced as its form came back is not.
  assert.deepEqual(ofType(events(), 'call.start').filter(event => event.role === 'engineer').map(event => event.newSession), [undefined, undefined, true]);
});
