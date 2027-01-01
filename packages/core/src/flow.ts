// The flow: every turn ends in a letter to someone. The operator writes to the Manager, who
// answers at once, whether or not the team is working. An untargeted letter to the Engineer opens a task,
// whose brief it is; the Engineer and the Reviewer write to each other about it, and their letter
// to anyone else closes it. Open tasks run side by side, each once the tasks it waits for have
// closed, and the Planner reads its letters as they come, opening several tasks at once if it
// likes. Nothing is done or finished: the work rests when no letter waits for anyone but the
// operator. Where work goes is the addressee and nothing else; the letter is passed on as written.
// A question to the operator, or a failed turn, holds up only its role: the task, or the Planner,
// waits for the operator while the rest of the work goes on. Nothing retries a failed turn; a
// hand-off Argus refuses goes back to its writer up to three times.

import { createHash, randomUUID } from 'node:crypto';
import { join, delimiter, sep } from 'node:path';
import { readFileSync } from 'node:fs';
import type { UploadedAttachment } from '@argus/contracts';
import { allowance, projectSpending } from './allowance.js';
import { assess, captureInput, checks, claimPrompt, reminders, verdict } from './claims.js';
import type { Access, Claim, AgentResult, CallAgent, Form, HandOff, Role } from './types.js';
import { DEFAULT_NO_PROGRESS_LIMIT, effortOf, modelOf, usageHeld, type FlowEvent, type Note, type OperatorMessage, type ManagerLetter, type Project, type Question, type Status, type Store, type Task, type UnopenedCounts } from './store.js';
import { answered, closedTo, copied, libraryState, reviewLetter, freshSession, freshAfterRefusal, overflow, NAMES, heldLetter, startedAfresh, steeredPrompt, unfinishedLetter, handedTo, posted, reinstructed, instructions, lookPrompt, letterPrompt, withLeftOut, unread, managerPrompt, packsHome, plannerPrompt, refusedPrompt, SKILLS, skillsHome, toolsHome, wikiHome, taskPrompt } from './prompts.js';
import { changed, keep, titleOf, under, unopened } from './serve/files.js';
import { missingReceipts, nameLegacyInputs } from './inputs.js';
import { forgetWorktree, freeze, isCheckout, makeWorktree, worktreeChanges } from './worktrees.js';
import { Progress } from './progress.js';
import { addCall, nothingSpent, type Spending } from './spending.js';
import { PROGRESS_BRANCH, publish } from './publish.js';
import { closeLetterbox, letterbox } from './letters.js';
import { DEFAULT_QUIET_MINUTES, quietText, QuietWatch } from './quiet.js';
import { keepLibrary } from './libraryHistory.js';
import { packEnv, prepare, unfinished } from './packSetup.js';

const TURN: Record<Role, { form: Form; access: Access }> = {
  manager: { form: 'manager', access: 'read' },
  planner: { form: 'plan', access: 'read' },
  engineer: { form: 'engineer', access: 'write' },
  reviewer: { form: 'review', access: 'read' },
};

/** Uploaded files use the same workdir instructions for every recipient. */
const operatorText = ({ text, attachments }: OperatorMessage): string => text + (attachments?.length
  ? `\n\nAttached, in the workdir:\n${attachments.map(file => `- ${file.relative_path}`).join('\n')}` : '');

export interface FlowOptions {
  onEvent?: (event: FlowEvent) => void;
  /** The words a role's call is writing, as far as they have come; none once they are said. */
  onWords?: (role: Role, task: string | undefined, words: string, kind?: 'process' | 'answer') => void;
  /** Interrupts every call under way, and ends the work. */
  signal?: AbortSignal;
  /** With no one watching, a failed turn must not wait unseen: it goes on by itself after this long,
   * in its session and then in a new one, and if it still fails the Manager hears of it, to tell the operator. Unset, it just holds. */
  retryFailedAfterMs?: number;
  /** A backend that cannot take a letter into a turn under way (Copilot's runs a turn to its end) reads
   * one from the Planner or Manager this long after it came: Argus ends the turn, and it goes on in its
   * session with its letters. Unset, letters wait for the turn's end. */
  deliverLettersAfterMs?: number;
  /** A project with a publish remote is pushed there this long after a task closes or its status changes
   * (one push for what comes together), and every `publishEveryMs` while it works. Unset, never. */
  publishAfterMs?: number;
  publishEveryMs?: number;
  /** The git credential helper Argus pushes with, in place of the host's own. */
  gitCredentialHelper?: string;
  /** The Manager looks at how the team works, not only at what it has done: this long after its last such look
   * (or since the work began), or once this many more dollars are spent, Argus gives it its own measures of the
   * work (the pace, what Reviewers sent back, what the operator said) and asks what should change. Unset, never.
   * Only known dollars count: calls Argus cannot price bring the look by spending late, or never when none can
   * be priced, and then `reviewEveryMs` alone brings it. */
  reviewEveryMs?: number;
  reviewEveryUsd?: number;
  /** A server must run even a delayed look under the project's current owner. */
  onTimedReview?: (review: (flow: Flow) => void) => void;
}

/** What Argus gathers for the Manager's next look at how the team works. */
interface Watch {
  since: number;
  spent: Spending;
  sentBack: string[];
  operator: string[];
  closed: string[];
  timer?: ReturnType<typeof setTimeout> | undefined;
}

interface TurnProgress {
  quiet: number;
  seen: Set<string>;
  warned: boolean;
  cwd: string;
  files: string | undefined;
}

/** Use the existing list of recent workspace files. Sample metadata at the start and at the threshold. */
function fileActivity(cwd: string, records: string): string | undefined {
  try {
    const files = changed(cwd).filter(({ file }) => !file.startsWith(records + sep));
    return JSON.stringify(files.map(({ path, stat }) => [path, stat.size, stat.mtimeMs, stat.ctimeMs]));
  }
  catch { return undefined; }
}

function observe(progress: TurnProgress, observations: string[]): boolean {
  let novel = false;
  for (const observation of observations) {
    if (!progress.seen.delete(observation)) novel = true;
    progress.seen.add(observation);
  }
  while (progress.seen.size > 256) progress.seen.delete(progress.seen.values().next().value!);
  return novel;
}

function resumeProgress(progress: TurnProgress): void {
  progress.quiet = 0;
  progress.warned = false;
}

/** A role can edit the same file again. Remember recent commands and conclusions to catch repeated turns. */
function noteProgress(progress: TurnProgress | undefined, commands: Set<string>, conclusions: string[], edited: boolean): void {
  if (!progress) return;
  const observations = conclusions.map(text => text.trim()).filter(Boolean);
  if (commands.size) observations.push(`Commands: ${JSON.stringify([...commands].sort())}`);
  if (observe(progress, observations) || edited) resumeProgress(progress);
  else progress.quiet++;
}

/** Waits, or stops waiting when the work is interrupted. */
/** How many times a turn that ended without its form goes back before it counts as failed. */
const NUDGES = 3;
/** How often the Manager may send one failed task (or the Planner) on before it waits for the operator. */
const SEND_ON = 2;
/** How often the Manager is told that a pack finds the resting work unfinished, before the operator is. */
const REST_LETTERS = 2;

const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export class Flow {
  /** Each project this flow has opened: one object, which every turn on it shares. */
  private readonly projects = new Map<string, Project>();
  /** Each project's work under way, and how to wake it when a Manager turn adds to it. */
  private readonly works = new Map<string, { done: Promise<void>; wake: () => void }>();
  /** Reviewers' looks at work under way, which the work waits for before it rests. */
  private readonly looks = new Map<string, Set<Promise<void>>>();
  /** Each project's last Manager turn, which its next one follows. */
  private readonly managing = new Map<string, Promise<unknown>>();
  /** Consecutive quiet turns are counted for each role on its own work, across backend sessions. */
  private readonly turnProgress = new WeakMap<Project, Map<string, TurnProgress>>();

  constructor(readonly store: Store, private readonly callAgent: CallAgent, private readonly options: FlowOptions = {}) {
    this.progress = new Progress(store);
  }

  /** PROGRESS.md, where the work stands, rebuilt from the record. */
  private readonly progress: Progress;
  /** When each task was opened and when it last did anything, as this process saw it: the pace the Manager reads. */
  private readonly opened = new Map<string, number>();
  private readonly active = new Map<string, number>();

  /** Where the work's time goes, for the Manager at each closed task: what runs, what waits, what has gone quiet. */
  private pace(project: Project): string {
    const now = Date.now();
    const ago = (ms: number): string => ms < 60_000 ? 'under a minute' : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;
    const open = openTasks(project);
    if (!open.length) return '';
    const running = open.filter(task => this.running.has(`${project.id}/${task.id}.${task.holder}`));
    const waiting = open.filter(task => (task.after ?? []).some(id => project.tasks.some(other => other.id === id && other.status === 'open')));
    const rows = open.map(task => {
      const key = `${project.id}/${task.id}`;
      const since = this.opened.get(key);
      const last = this.active.get(key);
      const state = running.includes(task) ? `the ${NAMES[task.holder]} at work` : waiting.includes(task) ? `waits for ${(task.after ?? []).join(', ')}` : 'no turn under way';
      return `- ${task.id} (${task.title}): ${state}; open ${since ? ago(now - since) : 'since before Argus last started'}; last step ${last ? `${ago(now - last)} ago` : 'not seen since Argus last started'}`;
    });
    const quiet = open.filter(task => { const last = this.active.get(`${project.id}/${task.id}`); return last !== undefined && now - last > 30 * 60_000; });
    const long = open.filter(task => { const since = this.opened.get(`${project.id}/${task.id}`); return since !== undefined && now - since > 3 * 3_600_000; });
    return [
      `${running.length} of ${open.length} open tasks have a turn under way; ${waiting.length} wait for others.`,
      ...rows,
      ...quiet.length ? [`Quiet for over 30 minutes: ${quiet.map(task => task.id).join(', ')}.`] : [],
      ...long.length ? [`Open for over 3 hours: ${long.map(task => task.id).join(', ')}: one that has grown past one result is worth splitting.`] : [],
    ].join('\n');
  }

  /** Each working project's measures since the Manager's last look at how the team works. */
  private readonly watching = new Map<string, Watch>();
  /** Each project's commands as the tasks typed them (their opening, task ids and hashes masked), with the
   * tasks that typed each; and how many tasks each had when the Manager last heard of it. */
  private readonly typed = new Map<string, Map<string, { count: number; tasks: Set<string>; told: number }>>();

  /** Commands typed in three or more tasks, more than when the Manager last heard of them: a team tool's work. */
  private repeated(project: Project): string[] {
    const found = [...this.typed.get(project.id)?.entries() ?? []]
      .filter(([, seen]) => seen.tasks.size >= 3 && seen.tasks.size > seen.told)
      .sort(([, a], [, b]) => b.tasks.size - a.tasks.size || b.count - a.count).slice(0, 6);
    for (const [, seen] of found) seen.told = seen.tasks.size;
    return found.map(([key, seen]) => `typed ${seen.count} times in ${seen.tasks.size} tasks (${[...seen.tasks].sort().join(', ')}): \`${key}\``);
  }

  /** The project's measures, begun now if none are under way, with the clock of its next look set. */
  private watchOf(project: Project): Watch {
    let watch = this.watching.get(project.id);
    if (!watch) {
      watch = { since: Date.now(), spent: nothingSpent(), sentBack: [], operator: [], closed: [] };
      this.watching.set(project.id, watch);
    }
    const every = this.options.reviewEveryMs;
    if (every !== undefined && !watch.timer) {
      const taken = watch;
      taken.timer = setTimeout(() => {
        taken.timer = undefined;
        if (this.watching.get(project.id) !== taken || this.options.signal?.aborted) return;
        const look = (flow: Flow): void => {
          const current = flow.project(project.id);
          if (flow.going(current) || flow.heldUp(current)) flow.review(current, taken);
        };
        if (this.options.onTimedReview) this.options.onTimedReview(look);
        else look(this);
      }, Math.max(0, taken.since + every - Date.now()));
      taken.timer.unref?.();
    }
    return watch;
  }

  /** A held project can keep a timed look until it is stopped or a new run takes over. */
  pendingReview(id: string): boolean {
    return this.watching.get(id)?.timer !== undefined && this.heldUp(this.project(id));
  }

  cancelReview(id: string): void {
    clearTimeout(this.watching.get(id)?.timer);
    this.watching.delete(id);
  }

  /** Each event adds to the measures; the work at rest ends them, and its next start begins them again. */
  private watch(project: Project, event: FlowEvent): void {
    const { reviewEveryMs, reviewEveryUsd } = this.options;
    if (reviewEveryMs === undefined && reviewEveryUsd === undefined) return;
    // Held-up work is not at rest: the Manager, who may send it on, keeps getting its look.
    if (event.type === 'status' && event.status !== 'working' && event.status !== 'failed') {
      this.cancelReview(project.id);
      return;
    }
    if (project.status !== 'working' && !(event.type === 'message' && event.from === 'operator')) return;
    const watch = this.watchOf(project);
    if (event.type === 'call.end') addCall(watch.spent, event);
    else if (event.type === 'handoff' && event.role === 'reviewer' && event.to === 'engineer') watch.sentBack.push(`${event.task ? `${event.task}: ` : ''}${firstLine(event.letter)}`);
    else if (event.type === 'message' && event.from === 'operator') watch.operator.push(firstLine(event.text));
    else if (event.type === 'task.closed') watch.closed.push(event.task);
    else if (event.type === 'step' && event.kind === 'command' && event.task) {
      const key = commandKey(event.text);
      if (key) {
        const commands = this.typed.get(project.id) ?? new Map<string, { count: number; tasks: Set<string>; told: number }>();
        this.typed.set(project.id, commands);
        const seen = commands.get(key) ?? { count: 0, tasks: new Set<string>(), told: 0 };
        commands.set(key, seen);
        seen.count += 1;
        seen.tasks.add(event.task);
      }
    }
    if (reviewEveryUsd !== undefined && watch.spent.usd >= reviewEveryUsd && this.going(project)) this.review(project, watch);
  }

  /** The Manager's look at how the team works: Argus's measures since the last one go to it, and new ones begin. */
  private review(project: Project, watch: Watch): void {
    clearTimeout(watch.timer);
    this.watching.delete(project.id);
    const { since, spent, sentBack, operator, closed } = watch;
    this.watchOf(project);
    let library: ReturnType<typeof libraryState> | undefined;
    try { library = libraryState(this.store.home, since); } catch { /* a library that cannot be read is left out */ }
    this.tellManager(project, reviewLetter({ hours: (Date.now() - since) / 3_600_000, spent, pace: this.pace(project), sentBack, operator, closed,
      repeated: this.repeated(project), ...library ? { library } : {} }));
  }

  /** Each project's next push, while one waits; and the projects being pushed now. */
  private readonly publishing = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pushing = new Set<string>();

  /** The project goes to its publish remote soon: a push already waiting takes what comes before it. */
  private publishSoon(project: Project, after = this.options.publishAfterMs): void {
    if (!project.publish || after === undefined || this.publishing.has(project.id)) return;
    const timer = setTimeout(() => {
      this.publishing.delete(project.id);
      void this.publishNow(project).catch(error => process.stderr.write(`${project.id}: publication failed: ${String(error)}\n`));
    }, after);
    timer.unref?.();
    this.publishing.set(project.id, timer);
  }

  /** Pushes the workspace's branches and Argus's page; what the remote refused, or why nothing went, is recorded. */
  private async publishNow(project: Project): Promise<void> {
    const remote = project.publish;
    if (!remote) return;
    const current = this.store.load(project.id);
    if (current.publish !== remote || current.workdir !== project.workdir) return;
    if (this.pushing.has(project.id)) return this.publishSoon(project);
    this.pushing.add(project.id);
    try {
      const dir = this.store.dir(project.id);
      let page = '';
      try { page = readFileSync(join(dir, 'PROGRESS.md'), 'utf8'); } catch { /* none written yet */ }
      const readme = `# Where the work stands\n\nArgus keeps this branch (${PROGRESS_BRANCH}) for project ${project.id}: PROGRESS.md is its page of the work, `
        + `pushed when a task closes, when the work rests, and every while as it goes on. The team's own branches are beside it.\n`;
      const result = await publish(project.workdir, remote, { 'PROGRESS.md': page, 'README.md': readme }, this.options.gitCredentialHelper);
      if (result.pushed.length || result.rejected.length || result.error) this.record(project, { type: 'published', remote, ...result });
    } catch (error) {
      this.record(project, { type: 'published', remote, pushed: [], rejected: [], error: String(error) });
    } finally {
      this.pushing.delete(project.id);
    }
    // While the work goes on, it is pushed again every while, whether or not a task closes.
    if (project.status === 'working' && this.options.publishEveryMs !== undefined) this.publishSoon(project, this.options.publishEveryMs);
  }

  /** The operator's message. The Manager reads it in its next turn, and what its letter hands on
   * joins the work; like a letter from the team it waits in the record until a turn takes it.
   * Resolves with the Manager's hand-off, or null when the turn failed or was interrupted. */
  say(id: string, text: string, { request_id = randomUUID(), attachments }: Omit<OperatorMessage, 'text'> = {}): Promise<HandOff | null> {
    const project = this.project(id);
    // The message is named: the Manager's turn on it, and the letter that answers it, name it in turn.
    // A client may retry between the queue save and its receipt. The saved body owns the id.
    const saved = project.forManager?.find((letter): letter is OperatorMessage => typeof letter !== 'string' && letter.request_id === request_id);
    const message: OperatorMessage = saved ?? { text, request_id, ...attachments?.length ? { attachments } : {} };
    // A message to a stopped project takes the place of the operator's the stop left unanswered, not
    // of one sent since that a Manager turn is taking; the team's letters wait for Resume.
    const taking = (this.handing.get(project) ?? []).map(entry => entry.letter);
    const replaced = !saved && project.status === 'stopped' && !project.progressHold ? (project.forManager ?? []).filter(letter => typeof letter !== 'string' && !letter.input_id && !taking.includes(letter)) : [];
    if (replaced.length) project.forManager = project.forManager!.filter(letter => !replaced.includes(letter));
    // The project's request is its first message, or the one that took that one's place.
    if (!project.request || replaced.some(letter => typeof letter !== 'string' && letter.request_id === project.requestId)) {
      Object.assign(project, { request: message.text, requestId: request_id });
    }
    // The request and the work it queues must survive in the same project snapshot.
    if (!saved) (project.forManager ??= []).push(message);
    if (!saved || missingReceipts(this.store, id, [saved]).length) this.record(project, { type: 'message', from: 'operator', ...message });
    if (project.status !== 'stopped') this.retry(project, message);
    return this.handOver(project, message);
  }

  /** The operator's answer to one of the open questions goes to whoever asked it. */
  answer(id: string, asked: Question, text: string, attachments?: UploadedAttachment[]): void {
    const project = this.project(id);
    const at = project.questions.findIndex(({ task, role, question }) => task === asked.task && role === asked.role && question === asked.question);
    if (at < 0 || asked.task && !openTasks(project).some(task => task.id === asked.task)) throw new Error(`${id} has no such open question`);
    const [question] = project.questions.splice(at, 1) as [Question];
    const message: OperatorMessage = { text, ...attachments?.length ? { attachments } : {} };
    // Removing a question without saving its answer would strand the asker on restart.
    const note = answered(question.question, operatorText(message));
    if (question.role === 'planner') project.inbox.push(note);
    else Object.assign(this.task(project, question.task), { holder: question.role, note: { from: 'operator', text: note } });
    // A stopped project stays stopped: the asker reads the answer when it resumes.
    if (project.status !== 'stopped') {
      this.retry(project);
      this.status(project, 'working');
    }
    this.record(project, { type: 'message', from: 'operator', ...message, to: question.role, ...question.task ? { task: question.task } : {} });
    this.run(project);
  }

  /** The operator stops the work: no turn starts after those under way. */
  stop(id: string): void {
    const project = this.project(id);
    if (project.status !== 'stopped') this.status(project, 'stopped');
  }

  /** Carry on where the work stopped: after the operator stopped it, an interruption, or a failed call the operator retries. */
  resume(id: string): void {
    const project = this.project(id);
    if (project.progressHold) {
      delete project.progressHold;
      this.turnProgress.delete(project);
    }
    if (project.status === 'stopped') this.status(project, 'working');
    this.retry(project);
    this.run(project);
  }

  /** After a failed call the operator writes or resumes: the failed turns go on, and the letters a
   * failed or interrupted Manager turn left unread go to the Manager again. */
  private retry(project: Project, incoming?: OperatorMessage): void {
    // Pending team letters from older records acquire their identity before being called.
    if (project.forManager?.some(letter => typeof letter === 'string')) {
      project.forManager = nameLegacyInputs(this.store, project);
      this.save(project);
    }
    delete project.restLetters;
    if (project.failures?.length) Object.assign(project, { failures: [], error: null });
    if (project.status === 'failed') this.status(project, 'working');
    const under = (this.handing.get(project) ?? []).map(entry => entry.letter);
    const waiting = (project.forManager ?? []).filter(letter => letter !== incoming && !under.includes(letter));
    for (const message of missingReceipts(this.store, project.id, waiting)) {
      this.record(project, { type: 'message', from: 'operator', ...message });
    }
    for (const letter of waiting) this.handOver(project, letter).catch(error => this.fail(project, 'manager', null, String(error)));
  }

  /** A change to the project's record from outside its turns, such as its name, kept with the rest. */
  edit(id: string, change: (project: Project) => void): void {
    const project = this.project(id);
    change(project);
    this.save(project);
  }

  /** Pushes the project to its publish remote now, as it stands. */
  publish(id: string): void { this.publishSoon(this.project(id), 0); }

  /** The project once nothing is under way on it: no Manager turn, no work. */
  async settled(id: string): Promise<Project> {
    for (let busy = this.busy(id); busy.length; busy = this.busy(id)) await Promise.all(busy);
    return this.project(id);
  }

  private busy(id: string): Promise<unknown>[] {
    const project = this.projects.get(id);
    const handing = project ? (this.handing.get(project) ?? []).map(entry => entry.done) : [];
    return [...handing, this.managing.get(id), this.works.get(id)?.done].filter(promise => promise !== undefined);
  }

  private project(id: string): Project {
    const project = this.projects.get(id) ?? this.store.load(id);
    this.projects.set(id, project);
    return project;
  }

  /** Start the project's work, or wake the work under way to take up what a Manager turn added. */
  private run(project: Project): void {
    const under = this.works.get(project.id);
    if (under) return under.wake();
    const work = { done: Promise.resolve(), wake: () => {} };
    this.works.set(project.id, work);
    work.done = this.carryOn(project, work).finally(() => this.works.delete(project.id));
  }

  /** Every open task goes on in its own turns once the tasks it waits for have closed, and the
   * Planner reads its letters as they come, all side by side; what is held up waits for the operator. */
  private async carryOn(project: Project, work: { wake: () => void }): Promise<void> {
    const running = new Map<Task | 'planner', Promise<void>>();
    // A turn that throws (the record cannot be written, say) fails its role alone.
    const start = (who: Task | 'planner', go: () => Promise<void>): void => {
      const failed = (error: unknown): void => who === 'planner' ? this.fail(project, 'planner', null, String(error)) : this.fail(project, who.holder, who, String(error));
      running.set(who, go().catch(failed).finally(() => running.delete(who)));
    };
    // What the packs miss in the work now that nothing goes on; unset, not asked since something last did.
    let missing: string | undefined;
    for (;;) {
      if (this.going(project)) {
        for (const task of openTasks(project)) if (!running.has(task) && !this.closingTasks.has(task) && ready(project, task)) start(task, () => this.carry(project, task));
        if (!running.has('planner') && project.inbox.length && !held(project, null)) start('planner', () => this.plan(project));
      }
      const looks = this.looks.get(project.id) ?? new Set<Promise<void>>();
      const handing = this.going(project) ? (this.handing.get(project) ?? []).map(entry => entry.done) : [];
      if (!running.size && !looks.size && !handing.length) {
        if (!this.going(project) || !project.tasks.length || project.failures?.length || project.questions.length) break;
        if (missing === undefined) {
          missing = await unfinished(this.store.home, project.workdir, project.request, this.options.signal).catch(String);
          continue;
        }
        if (!missing) break;
        // The Manager is told, and the work goes on; when that did not help, it rests as failed, for the operator.
        if ((project.restLetters ?? 0) >= REST_LETTERS) {
          this.fail(project, 'manager', null, `The work stopped before it was finished. ${missing}`);
          break;
        }
        project.restLetters = (project.restLetters ?? 0) + 1;
        this.tellManager(project, unfinishedLetter(missing));
        missing = undefined;
        continue;
      }
      missing = undefined;
      await Promise.race([...running.values(), ...looks, ...handing, new Promise<void>(resolve => { work.wake = resolve; })]);
    }
    // At rest, what still waits is for the operator: a failed turn to resume, or a question.
    if (this.going(project)) {
      const failed = Boolean(project.failures?.length);
      this.status(project, failed ? 'failed' : project.questions.length ? 'asking' : 'idle', failed ? project.error : null);
    }
    this.save(project);
  }

  private going(project: Project): boolean {
    return project.status === 'working' && !this.options.signal?.aborted;
  }

  /** The work rests on a failed turn the Manager may still send on. */
  private heldUp(project: Project): boolean {
    return project.status === 'failed' && !this.options.signal?.aborted && !usageHeld(project);
  }

  private async carry(project: Project, task: Task): Promise<void> {
    this.place(project, task);
    while (task.status === 'open' && !this.closingTasks.has(task) && ready(project, task) && this.going(project)) await this.work(project, task);
  }

  /** As a task begins it works in the workspace, unless another open task already works on the project;
   * then, in a git checkout, in a worktree of its own. Elsewhere tasks share the workspace, as before. */
  private place(project: Project, task: Task): void {
    if (task.place) return;
    const shared = project.tasks.some(other => other !== task && other.status === 'open' && Boolean(other.place));
    if (shared && isCheckout(project.workdir)) {
      try {
        task.place = makeWorktree(project.workdir, task.id);
        this.record(project, { type: 'task.worktree', task: task.id, dir: task.place.dir, base: task.place.base });
      } catch (error) {
        task.place = 'workspace';
        this.record(project, { type: 'task.worktree', task: task.id, error: String(error) });
      }
    } else task.place = 'workspace';
    // Where the task's changes are counted from, for its Reviewer.
    if (isCheckout(project.workdir)) {
      try { task.frozen = { start: typeof task.place === 'object' ? task.place.base : freeze(project.workdir, `Argus: the workspace as task ${task.id} began`) }; }
      catch { /* a checkout git cannot read: the Reviewer reads the files as they are */ }
    }
    this.save(project);
  }

  /** The Manager's turns on a project come one after another, in the order their letters came. */
  private manager(project: Project, message: ManagerLetter): Promise<HandOff | null> {
    const next = (this.managing.get(project.id) ?? Promise.resolve()).then(() => {
      // A letter an earlier turn already read is answered by that turn.
      const read = typeof message === 'string' ? undefined : this.readBy.get(message);
      if (read) return read;
      // Batch active deliveries only. A failed letter still in the saved queue waits for Resume.
      const also = typeof message === 'string' || !message.input_id ? [] : (this.handing.get(project) ?? []).map(entry => entry.letter).filter((other): other is Exclude<ManagerLetter, string> =>
        other !== message && typeof other !== 'string' && Boolean(other.input_id) && !this.readBy.has(other));
      const turn = this.managerTurn(project, message, also);
      for (const other of also) this.readBy.set(other, turn);
      this.managerTurns.set(project.id, turn);
      void turn.finally(() => { if (this.managerTurns.get(project.id) === turn) this.managerTurns.delete(project.id); }).catch(() => {});
      return turn;
    });
    const last: Promise<unknown> = next.catch(() => null).finally(() => {
      if (this.managing.get(project.id) === last) this.managing.delete(project.id);
    });
    this.managing.set(project.id, last);
    return next;
  }

  /** The Manager's turn under way on each project. */
  private readonly managerTurns = new Map<string, Promise<HandOff | null>>();

  /** Team letters a Manager turn read beside the one it was started for, and that turn's answer. */
  private readonly readBy = new WeakMap<object, Promise<HandOff | null>>();

  private async managerTurn(project: Project, letter: ManagerLetter, also: Exclude<ManagerLetter, string>[] = []): Promise<HandOff | null> {
    const first = typeof letter !== 'string' && !letter.input_id && letter.request_id === project.requestId;
    const input = [typeof letter === 'string' ? letter : operatorText(letter), ...also.map(operatorText)].join('\n\n');
    const answers = typeof letter === 'string' ? undefined : letter.request_id;
    const input_id = typeof letter === 'string' ? undefined : letter.input_id;
    const handoff = (await this.call(project, 'manager', null,
      resumed => managerPrompt(input, resumed), { ...answers ? { answers } : {}, ...input_id ? { input_id } : {} }))?.handoff ?? null;
    // Only the first request's turn names the project, by the title of the work it hands the team;
    // answered directly, the project keeps its request's first line. Later turns keep that name, even
    // after a session reset.
    const name = !first || !handoff || project.name || handoff.to === 'operator' ? '' : title(read(handoff));
    if (name) project.name = name;
    // The first snapshot containing the work must already have retired every input
    // this turn read. Otherwise a restart dispatches the same request a second time.
    if (handoff) {
      const turn = this.managerTurns.get(project.id);
      project.forManager = (project.forManager ?? []).filter(other => other !== letter &&
        (typeof other === 'string' || !turn || this.readBy.get(other) !== turn));
    }
    // A letter to the operator is the Manager's reply; one to the team adds to the work; one to itself goes nowhere.
    if (handoff && handoff.to !== 'operator' && handoff.to !== 'manager') {
      const brief = withLeftOut(read(handoff), handoff.leftOut) + (typeof letter === 'string' || letter.input_id ? '' : `\n\n## Operator message\n${input}`);
      // A task created on a resting project must be resumable from that same snapshot.
      const wake = project.status === 'idle' || project.status === 'asking';
      if (wake) Object.assign(project, { status: 'working', error: null });
      if (handoff.to === 'engineer') {
        const id = handoff.tasks?.[0]?.task;
        if (id) {
          await this.taskLetter(project, 'manager', id, brief);
          this.sendOn(project, id);
        }
        else this.record(project, { type: 'task.added', task: this.open(project, 'manager', brief, handoff.tasks?.[0]?.claim, input_id || typeof letter === 'string' ? project.request : input) });
      }
      else {
        project.inbox.push(handedTo('manager', null, brief));
        this.sendOn(project, null);
      }
      if (wake && project.status === 'working') this.record(project, { type: 'status', status: 'working' });
    }
    if (handoff) this.save(project);
    this.run(project);
    return handoff;
  }

  private async work(project: Project, task: Task): Promise<void> {
    const role = task.holder;
    const closed = () => task.status !== 'open' || this.closingTasks.has(task);
    // A letter can restart the turn. Count what each prompt actually included, not only the first one's mail.
    const taken = new Set<Note>();
    const turn = () => this.call(project, role, task, resumed => {
      for (const note of task.unread ?? []) taken.add(note);
      return [taskPrompt(project, task, resumed), claimPrompt(this.store.home, task)].filter(Boolean).join('\n\n');
    });
    const handoff = (await (role === 'reviewer' ? this.reviewTurn(task, turn) : turn()))?.handoff;
    if (!handoff || closed()) return;
    const unread = task.unread?.filter(note => !taken.has(note) && !this.steered.has(note)) ?? [];
    if (unread.length) task.unread = unread;
    else delete task.unread;
    let { to } = handoff;
    const letter = read(handoff);
    const delivered = withLeftOut(letter, handoff.leftOut);
    // Letters to the tasks beside it reach their holders as they work.
    for (const { task: id, letter: text } of handoff.tell ?? []) if (id !== task.id) {
      await this.taskLetter(project, role, id, text);
      // The Planner may have withdrawn this task while another CLI took the letter.
      if (closed()) return;
    }
    if (handoff.look) this.lookAt(project, task, handoff.look);
    if (task.claim?.limits && role === 'engineer' && to === 'engineer' && !handoff.look) {
      // A bounded search can deliberately hand a new approach to a clean session.
      // Keep the brief, files and cumulative hand-off. Do not run two authors at once.
      if (task.note?.from === role && task.note.text === delivered) to = task.from;
      else {
        delete project.sessions[task.id + '.engineer'];
        await this.callAgent.close?.(project.id + '/' + task.id + '.engineer');
        if (closed() || !this.going(project)) return;
      }
    }
    if (task.claim && to !== 'operator' && !(role === 'engineer' && to === 'engineer')) {
      const receipt = await assess(this.store.home, project.workdir, task, letter, to, this.turnSignal(task));
      if (closed() || !this.going(project)) return;
      task.claim.receipt = receipt;
      to = receipt.outcome === 'pending' ? 'reviewer' : receipt.outcome === 'returned' ? 'engineer' : task.from;
      this.record(project, { type: 'claim.checked', task: task.id, receipt });
    }
    switch (to) {
      case 'engineer': case 'reviewer':
        // The candidate the Reviewer judges is frozen by Argus, not described by its producer.
        if (to === 'reviewer' && role === 'engineer' && task.frozen) {
          this.inWorkspaceOnceDeleted(project, task);
          try {
            const at = freeze(typeof task.place === 'object' ? task.place.dir : project.workdir, `Argus: task ${task.id} as handed to its Reviewer`);
            task.frozen = { start: task.frozen.start, before: task.frozen.last ?? task.frozen.start, last: at };
          } catch { /* the Reviewer reads the files as they are */ }
        }
        Object.assign(task, { holder: to, note: { from: role, text: delivered } });
        // Beside other tasks, the Planner reads each hand-over in one it gave as the work goes, and may
        // steer this task or those beside it: with its next letter, since a hand-over inside a task
        // changes no plan. What does (a task that closes, a letter written to it or copied to it) wakes it.
        if (to !== role && task.from === 'planner' && openTasks(project).some(other => other !== task)) {
          (project.beside ??= []).push(copied(role, to, task, delivered));
        }
        break;
      case 'planner': case 'manager': {
        const stopped = typeof task.place === 'object' ? await this.stopTask(project, task) : true;
        if (task.status !== 'open') return;
        const finish = this.stageClose(project, task, role, letter, stopped);
        const queued = finish(warning => {
          const suffix = verdict(task) + (warning ? `\n\n${warning}` : '');
          const result = handedTo(role, task, delivered) + suffix;
          if (to === 'planner') project.inbox.push(result);
          return this.queueManager(project, to === 'planner' ? closedTo(role, task, delivered, this.pace(project)) + suffix : result);
        });
        if (queued && to === 'manager') await this.handOver(project, queued);
        else if (queued) this.notifyManager(project, queued);
        break;
      }
      case 'operator':
        this.ask(project, role, task, letter);
    }
  }

  /** The Reviewer looks at a task's work under way, beside its Engineer's turns; the letter goes to the task's holder. */
  private lookAt(project: Project, task: Task, look: string): void {
    const looks = this.looks.get(project.id) ?? new Set<Promise<void>>();
    this.looks.set(project.id, looks);
    const going = (async () => {
      // The task's one Reviewer, already at work on it, reads the request in that turn and answers in it.
      if (this.reviewing.has(task) && await this.callAgent.steer?.(`${project.id}/${task.id}.reviewer`, letterPrompt('engineer', look))) return;
      const handoff = (await this.reviewTurn(task, () => this.call(project, 'reviewer', task, resumed => lookPrompt(project, task, look, resumed), { look: true })))?.handoff;
      if (!handoff) return this.lookFailed(project, task);
      for (const { task: id, letter } of handoff.tell ?? []) if (id !== task.id) await this.taskLetter(project, 'reviewer', id, letter);
      if (task.status === 'open') await this.taskLetter(project, 'reviewer', task.id, withLeftOut(read(handoff), handoff.leftOut));
    })().catch(() => this.lookFailed(project, task)).finally(() => {
      looks.delete(going);
      this.works.get(project.id)?.wake();
    });
    looks.add(going);
  }

  /** The session's letterbox, where its role writes as its turn goes on: none outside a server. */
  private box(project: Project, role: Role, task: Task | null, key: string): { letters?: string } {
    const letters = letterbox(key, (to, cc, text) => this.post(project, role, task, to, cc, text));
    return letters ? { letters } : {};
  }

  /** A letter written during a turn, which goes on: each reader named, or copied, has it as they work.
   * Readers: the Manager, the Planner, an open task (its holder), and on the writer's own task the
   * Reviewer, whom the Engineer asks to look now, or the Engineer, whom a Reviewer looking writes to. */
  private async post(project: Project, role: Role, task: Task | null, to: string[], cc: string[], text: string): Promise<string[]> {
    const names = [...new Set([...to, ...cc])];
    if (!names.length) throw new Error('name a reader: to=manager, planner, reviewer, engineer or a task id such as t3 (comma-separated); cc= the same');
    if (!text.trim()) throw new Error('the letter is empty: write it as the request body');
    if (project.status !== 'working') throw new Error(`the project's work is ${project.status}`);
    if (task && task.status !== 'open') throw new Error(`task ${task.id} is not open`);
    const deliver = names.map(name => this.reader(project, role, task, name, !to.includes(name)));
    const letter = posted(role, task, to, cc, text);
    for (const reach of deliver) await reach(letter);
    this.record(project, { type: 'letter', role, ...task ? { task: task.id } : {}, to, cc, text });
    return names;
  }

  /** How a letter written during a turn reaches `name`; throws when no such reader can have it. */
  private reader(project: Project, role: Role, task: Task | null, name: string, copy = false): (letter: string) => Promise<void> {
    if (name === 'manager') return async letter => { this.tellManager(project, letter); };
    // A copy asks nothing of the Planner: it reads it beside its next letter, and is not woken for it.
    if (name === 'planner' && copy) return async letter => { (project.beside ??= []).push(letter); this.save(project); };
    if (name === 'planner') return async letter => { project.inbox.push(letter); this.save(project); this.works.get(project.id)?.wake(); };
    if (name === 'reviewer') {
      if (role !== 'engineer' || !task) throw new Error('only an Engineer writes to the Reviewer of their task; for another task, name the task');
      return async letter => this.lookAt(project, task, letter);
    }
    if (name === 'engineer') {
      if (role !== 'reviewer' || !task || task.holder !== 'engineer') throw new Error('the Engineer of your task is not working now: your hand-off reaches them; for another task, name the task');
      return letter => this.taskLetter(project, 'reviewer', task.id, letter);
    }
    if (/^t\d+$/.test(name)) {
      if (name === task?.id) throw new Error(`${name} is your own task: name its reviewer or engineer`);
      if (!openTasks(project).some(open => open.id === name)) throw new Error(`task ${name} is not open`);
      return letter => this.taskLetter(project, role, name, letter);
    }
    throw new Error(`no reader ${JSON.stringify(name)}: name manager, planner, reviewer, engineer or a task id such as t3`);
  }

  /** Each task's Reviewer turns, its looks and reviews alike, one after another in its one session. */
  private readonly reviewing = new Map<Task, Promise<unknown>>();

  private reviewTurn<T>(task: Task, turn: () => Promise<T>): Promise<T> {
    // With none under way the turn starts now, else once the one before it has ended.
    const before = this.reviewing.get(task);
    const next = before ? before.catch(() => {}).then(turn) : turn();
    const settled: Promise<unknown> = next.catch(() => {}).finally(() => { if (this.reviewing.get(task) === settled) this.reviewing.delete(task); });
    this.reviewing.set(task, settled);
    return next;
  }

  /** A look that failed holds nothing up: the Engineer hears of it, and goes on. */
  private async lookFailed(project: Project, task: Task): Promise<void> {
    if (!project.progressHold && task.status === 'open' && !this.closingTasks.has(task)) await this.taskLetter(project, 'reviewer', task.id, 'The look you asked for failed before the Reviewer wrote back. Go on; ask again if you still need it.');
  }

  /** A letter to the Manager stays in the record until a Manager turn takes it. */
  private queueManager(project: Project, text: string): ManagerLetter {
    const letter = { text, input_id: randomUUID() };
    (project.forManager ??= []).push(letter);
    return letter;
  }

  /** Sends a team or host letter to the Manager alongside work under way. */
  private tellManager(project: Project, text: string): void {
    const letter = this.queueManager(project, text);
    this.save(project);
    this.notifyManager(project, letter);
  }

  private notifyManager(project: Project, letter: ManagerLetter): void {
    try {
      void this.handOver(project, letter).catch(error => {
        try { if (!this.options.signal?.aborted) this.fail(project, 'manager', null, String(error)); } catch { /* store gone */ }
      });
    } catch { /* store gone */ }
  }

  /** The letters put into a turn under way, which its hand-off shows it has read. */
  private readonly steered = new WeakSet<Note>();
  /** The sessions whose turn is under way, by key (project/task.role). */
  private readonly running = new Set<string>();
  /** A withdrawal ends the task's pending waits as well as its running CLIs. */
  private readonly taskStops = new WeakMap<Task, AbortController>();
  private readonly closingTasks = new WeakMap<Task, Promise<boolean>>();

  /** Revoke access immediately while leaving the task open until its result can be saved with the close. */
  private stopTask(project: Project, task: Task): Promise<boolean> {
    let closing = this.closingTasks.get(task);
    if (!closing) {
      const prefix = `${project.id}/${task.id}.`;
      closeLetterbox(prefix);
      // Capture the active CLIs before the abort removes them from the session registry.
      closing = (async () => {
        if (!this.callAgent.close) return ![...this.running].some(session => session.startsWith(prefix));
        try { await this.callAgent.close(prefix); return true; }
        catch (error) {
          process.stderr.write(`${project.id}/${task.id}: could not close the task sessions: ${String(error)}\n`);
          return false;
        }
      })();
      this.closingTasks.set(task, closing);
      this.taskStops.get(task)?.abort();
    }
    return closing;
  }

  private turnSignal(task: Task | null): AbortSignal | undefined {
    const parent = this.options.signal;
    if (!task) return parent;
    let stop = this.taskStops.get(task);
    if (!stop) this.taskStops.set(task, stop = new AbortController());
    return parent ? AbortSignal.any([parent, stop.signal]) : stop.signal;
  }
  /** A letter timer belongs to the turn it was set for, even when the session continues. */
  private readonly delivering = new Map<string, { timer: ReturnType<typeof setTimeout>; interrupt?: Promise<boolean> }>();

  /** Each project's letters a Manager turn is taking or will take, one entry for each. */
  private readonly handing = new Map<Project, Array<{ letter: ManagerLetter; done: Promise<unknown> }>>();

  private async handOver(project: Project, letter: ManagerLetter): Promise<HandOff | null> {
    if (project.progressHold) return null;
    let finish = (): void => {};
    const entry = { letter, done: new Promise<void>(resolve => { finish = resolve; }) };
    const list = this.handing.get(project) ?? [];
    list.push(entry);
    this.handing.set(project, list);
    try {
      // A team letter that comes while the Manager's turn goes on is read in that turn, which answers it.
      const running = this.managerTurns.get(project.id);
      if (running && typeof letter !== 'string' && letter.input_id && !this.readBy.has(letter)
        && await this.callAgent.steer?.(`${project.id}/manager`, steeredPrompt(letter.text))) this.readBy.set(letter, running);
      const handoff = await this.manager(project, letter);
      const at = project.forManager?.indexOf(letter) ?? -1;
      if (handoff && at >= 0) {
        project.forManager!.splice(at, 1);
        this.save(project);
      }
      return handoff;
    } finally {
      // A failed batch's answer cannot stand in for a new delivery of the same saved letter.
      if (typeof letter !== 'string') this.readBy.delete(letter);
      const now = this.handing.get(project);
      const index = now ? now.indexOf(entry) : -1;
      if (index >= 0) now!.splice(index, 1);
      finish();
    }
  }

  private async plan(project: Project): Promise<void> {
    // Letters that reach the Planner during its turn wait for its next one.
    const taken = project.inbox.length;
    const seen = project.beside?.length ?? 0;
    // The ids the Planner was told its tasks take, though the Manager may open tasks meanwhile.
    const base = project.tasks.length;
    const handoff = (await this.call(project, 'planner', null, () => plannerPrompt(project), { planner_inputs: taken }))?.handoff;
    if (!handoff) return;
    const { to, letters, tasks } = handoff;
    const stopped = new Map<Task, boolean>();
    if (to === 'engineer') {
      const withdrawals = openTasks(project).filter(task => tasks?.some(item => item.withdraw && item.task === task.id));
      const stopping = withdrawals.map(async task => { stopped.set(task, await this.stopTask(project, task)); });
      // A withdrawn process may finish writing as it stops. Drain it before making the plan visible.
      if (withdrawals.some(task => typeof task.place === 'object')) await Promise.all(stopping);
    }
    project.inbox.splice(0, taken);
    project.beside?.splice(0, seen);
    if (!project.beside?.length) delete project.beside;
    // A letter to itself opens nothing: the Planner reads on when the next letter comes; nor does
    // one naming a task, which its holder reads as soon as they can, or once it has closed, the Planner.
    if (to === 'engineer') {
      const opened = new Map<string, string>();
      const start = project.tasks.length;
      for (const [at] of letters.entries()) {
        if (!tasks?.[at]?.task) opened.set(`t${base + opened.size + 1}`, `t${start + opened.size + 1}`);
      }
      const existing = new Set(project.tasks.map(task => task.id));
      const added = new Set(opened.values());
      const accepted = new Map<string, string[]>();
      const reaches = (from: string, target: string, visited = new Set<string>()): boolean =>
        from === target || !visited.has(from) && Boolean(visited.add(from)) && (accepted.get(from) ?? []).some(next => reaches(next, target, visited));
      // Save the entire plan with the consumed inbox prefix before recording
      // individual changes or steering live turns. Withdrawals stop immediately.
      const afterSave: (() => void | Promise<void>)[] = [];
      let created = 0;
      for (const [at, letter] of letters.entries()) {
        const { task: id = '', after = [], withdraw } = tasks?.[at] ?? {};
        if (!id) {
          const own = `t${start + ++created}`;
          const waits: string[] = [];
          for (const raw of after) {
            const dep = opened.get(raw) ?? raw;
            if (dep === own || waits.includes(dep)) continue;
            if (existing.has(dep)) waits.push(dep);
            else if (added.has(dep) && !reaches(dep, own)) {
              waits.push(dep);
              accepted.set(own, waits);
            }
          }
          const task = this.open(project, 'planner', letter, tasks?.[at]?.claim, project.request, waits, added);
          const event: FlowEvent = { type: 'task.added', task: { ...task } };
          afterSave.push(() => this.record(project, event));
        } else if (withdraw) {
          const task = openTasks(project).find(task => task.id === id);
          if (task) {
            const finish = this.stageClose(project, task, 'planner', letter, stopped.get(task) ?? false);
            afterSave.push(() => { finish(); });
          }
          else this.returnLetter(project, 'planner', id, letter);
        } else {
          const offer = this.stageLetter(project, 'planner', id, letter);
          if (offer) afterSave.push(offer);
        }
      }
      this.save(project);
      await Promise.all(afterSave.map(deliver => deliver()));
    }
    else if (to === 'operator') this.ask(project, 'planner', null, read(handoff));
    else if (to === 'manager') {
      const queued = this.queueManager(project, handedTo('planner', null, read(handoff)));
      this.save(project);
      await this.handOver(project, queued);
    }
  }

  /** A letter stays on its task till a turn that read it ends; a backend that takes one reads it as it goes. */
  private async taskLetter(project: Project, from: Note['from'], id: string, letter: string): Promise<void> {
    const offer = this.stageLetter(project, from, id, letter);
    this.save(project);
    if (offer) await offer();
  }

  private stageLetter(project: Project, from: Note['from'], id: string, letter: string): (() => Promise<void>) | undefined {
    const task = openTasks(project).find(task => task.id === id);
    if (!task) { this.returnLetter(project, from, id, letter); return; }
    const note = { from, text: letter };
    (task.unread ??= []).push(note);
    return async () => {
      // A later instruction in this plan may have withdrawn the task.
      if (!task.unread?.includes(note)) return;
      const session = `${project.id}/${task.id}.${task.holder}`;
      if (await this.callAgent.steer?.(session, letterPrompt(from, letter))) this.steered.add(note);
      else if ((from === 'planner' || from === 'manager') && this.running.has(session)) this.deliverLater(project, task, note, session);
    };
  }

  /** A turn that ended on its own must not leave its timer to cut off the next turn or hold the CLI open. */
  private clearDelivery(session: string): Promise<boolean> | undefined {
    const delivery = this.delivering.get(session);
    if (!delivery) return;
    clearTimeout(delivery.timer);
    this.delivering.delete(session);
    return delivery.interrupt;
  }

  /** A letter a turn under way could not take: if it is still unread after a while, the turn ends,
   * and the task goes on in its session with what it was sent. */
  private deliverLater(project: Project, task: Task, note: Note, session: string): void {
    const { deliverLettersAfterMs: wait, signal } = this.options;
    if (wait === undefined || this.delivering.has(session)) return;
    const timer = setTimeout(async () => {
      const delivery = this.delivering.get(session);
      if (delivery?.timer !== timer) return;
      if (signal?.aborted || !this.running.has(session) || !task.unread?.includes(note)) {
        this.delivering.delete(session);
        return;
      }
      const role = task.holder, letters = task.unread.length;
      delivery.interrupt = (async () => {
        let interrupted = false;
        try {
          interrupted = await this.callAgent.interrupt?.(session) ?? false;
          if (interrupted) this.record(project, { type: 'letters.delivered', task: task.id, role, letters });
        } catch (error) {
          // The unread letter is already saved. A timer failure must not bring down the server.
          process.stderr.write(`${session}: timed letter delivery failed: ${String(error)}\n`);
        }
        return interrupted;
      })();
      if (!await delivery.interrupt && this.delivering.get(session) === delivery) this.delivering.delete(session);
    }, wait);
    this.delivering.set(session, { timer });
  }

  /** An unread letter goes back to its writer; a Manager's waits until its current turn ends. */
  private returnLetter(project: Project, from: Note['from'], task: string, letter: string): void {
    const note = unread(task, letter);
    if (from === 'manager') this.tellManager(project, note);
    else project.inbox.push(note);
  }

  /** One backend turn that ends in an accepted form; null when it failed (recorded, the work
   * stops) or was interrupted. A refused form goes back up to
   * NUDGES times, in the same session, with why. */
  private async call(project: Project, role: Role, task: Task | null, prompt: (resumed: boolean) => string,
                     turn: { refused?: string; answers?: string; input_id?: string; planner_inputs?: number; look?: true; retried?: true; afresh?: string; nudged?: number; told?: HandOff['tell'];
                       /** This start follows a failure, not a form that came back. */ again?: boolean } = {}): Promise<AgentResult | null> {
    const { refused, answers, input_id } = turn;
    const answering = { ...answers ? { answers } : {}, ...input_id ? { input_id } : {} };
    const signal = this.turnSignal(task);
    const taskClosing = () => task && (task.status !== 'open' || this.closingTasks.has(task));
    const cancelled = () => signal?.aborted || !!project.progressHold || usageHeld(project) || taskClosing();
    if (cancelled()) return null;
    // A task's Reviewer is one session, its looks and reviews alike, kept like the Engineer's.
    const key = task ? `${task.id}.${role}` : role;
    if (task) this.inWorkspaceOnceDeleted(project, task);
    const own = task && typeof task.place === 'object' ? task.place : null;
    const cwd = own?.dir ?? project.workdir;
    const mode = project.noProgressMode ?? 'warn';
    let progress: TurnProgress | undefined;
    if (mode === 'off') this.turnProgress.delete(project);
    else {
      const records = join(this.store.home, 'projects');
      const byRole = this.turnProgress.get(project) ?? new Map<string, TurnProgress>();
      this.turnProgress.set(project, byRole);
      const previous = byRole.get(key);
      progress = previous?.cwd === cwd ? previous : { quiet: 0, warned: false, seen: new Set(), cwd, files: task ? fileActivity(cwd, records) : undefined };
      byRole.set(key, progress);
      const input = task ? [task.note, ...task.unread ?? []].flatMap(note => note && note.from !== role ? [`Input from ${note.from}: ${note.text}`] : [])
        : role === 'planner' ? project.inbox.map(text => `Input: ${text}`) : [];
      const receipt = task?.claim?.receipt;
      if (receipt) input.push(`Receipt: ${JSON.stringify([receipt.contentHash, receipt.outcome, receipt.detail])}`);
      if (observe(progress, input)) resumeProgress(progress);
      const limit = project.noProgressLimit ?? DEFAULT_NO_PROGRESS_LIMIT;
      if (!answers && progress.quiet >= limit && (mode === 'pause' || !progress.warned)) {
        const files = task ? fileActivity(cwd, records) : undefined;
        if (files !== undefined && progress.files !== undefined && files !== progress.files) resumeProgress(progress);
        progress.files = files;
        if (progress.quiet >= limit) {
          const reason = `The ${NAMES[role]}${task ? ` on ${task.id}` : ''} made no new progress for ${progress.quiet} consecutive turns.`;
          if (mode === 'pause') {
            project.progressHold = `${reason} Resume to continue.`;
            this.status(project, 'stopped', project.progressHold);
            return null;
          }
          progress.warned = true;
          const text = `${reason} Work is continuing.`;
          const letter = this.queueManager(project, text);
          this.record(project, { type: 'progress.warning', role, ...task ? { task: task.id } : {}, text });
          this.notifyManager(project, letter);
        }
      }
    }
    // A session past the project's limit of context goes on in a fresh one, which searches the old one's record.
    const ran = project.contexts?.[key];
    // A session lives in its folder: once the task's worktree is gone, it cannot be resumed in the workspace.
    const moved = project.moved?.includes(key) ?? false;
    if (moved) project.moved = project.moved!.filter(other => other !== key);
    const fresh = project.sessions[key] !== undefined && (moved || (project.freshAt !== undefined && ran !== undefined && ran > project.freshAt))
      ? this.recordOf(project, project.sessions[key]!) : null;
    if (fresh) {
      this.record(project, { type: 'session.fresh', role, ...task ? { task: task.id } : {}, context: moved ? 'moved' : ran!, calls: fresh });
      delete project.sessions[key];
      if (project.contexts) delete project.contexts[key];
    }
    const resume = project.sessions[key];
    let stepped = false;
    let edited = false;
    const commands = new Set<string>();
    const where = task ? { task: task.id } : {};
    const dir = this.store.dir(project.id);
    const usageFile = join(dir, 'usage.jsonl');
    const checkSpending = () => {
      const spending = projectSpending(project, usageFile);
      if ('error' in spending) {
        (project.failures ??= []).push({ role, task: task?.id ?? null, error: spending.error, usageReadFailed: true });
        this.status(project, project.status === 'stopped' ? 'stopped' : 'failed', spending.error);
      } else if (spending.highWater) {
        project.usageHighWater = spending.highWater;
        this.save(project);
      }
      return spending;
    };
    this.record(project, { type: 'call.start', role, ...where, ...answering, ...turn.planner_inputs !== undefined ? { planner_inputs: turn.planner_inputs } : {},
      ...turn.nudged ? { nudge: turn.nudged } : turn.again && !resume ? { newSession: true as const } : {} });
    // A pack's tools are ready before any role works: the first turn waits for its setup.
    const packs = await prepare(this.store.home);
    if (cancelled()) {
      this.record(project, { type: 'call.end', role, ...where, callId: '', threadId: null, completed: false,
        error: project.error ?? 'Stopped during setup.', model: null, usage: null, ms: 0 });
      return null;
    }
    const spending = checkSpending();
    if ('error' in spending) {
      this.record(project, { type: 'call.end', role, ...where, callId: '', threadId: null, completed: false,
        error: spending.error, model: null, usage: null, ms: 0 });
      return null;
    }
    const ready = packs.filter(pack => pack.state === 'ready').map(pack => pack.home);
    const prompts = role === 'engineer' && task?.claim?.limits ? reminders(this.store.home, task.claim.method) : undefined;
    const budget = allowance(task?.claim?.limits, project.created, spending.spent, prompts);
    const standing = instructions(role, project, this.store);
    // Only what the session has not been told: a resumed one learns of changed instructions in its prompt.
    // The digest leaves out the date and the machine's load, which change by themselves, and the
    // length of each wiki page, which changes whenever anyone edits one; a new page still counts.
    const digest = createHash('sha256').update(standing.replace(/^Today is .*$|^\d+ logical CPUs.*$/gm, '').replace(/ \(\d+ lines\)/g, '')).digest('hex').slice(0, 16);
    const told = resume !== undefined && project.instructed?.[key] !== digest;
    let result: AgentResult;
    const session = `${project.id}/${key}`;
    this.running.add(session);
    const minutes = project.quietMinutes ?? DEFAULT_QUIET_MINUTES;
    // Only the record and the page hear of it: a letter to the Manager could be answered with one that ends the turn.
    const quiet = minutes ? new QuietWatch(minutes * 60_000, found => {
      try { this.record(project, { type: 'turn.quiet', role, ...where, ...found, text: quietText(role, task?.id, found) }); }
      catch (error) { process.stderr.write(`${project.id}: could not record that a turn is quiet: ${String(error)}\n`); }
    }) : undefined;
    try {
      const protectDirs = openTasks(project)
        .flatMap(other => other !== task && typeof other.place === 'object' ? [other.place.dir] : []);
      const stoppedQuestion = role === 'manager' && project.status === 'stopped' && !!answers;
      // The session a form came back to has heard which of its letters are delivered; a fresh one has not.
      const back = refused ? refusedPrompt(refused, fresh || !turn.nudged ? [...new Set(turn.told?.map(item => item.task))] : []) : null;
      const renewed = fresh && freshSession(moved ? 'moved' : ran!, fresh, prompt(false));
      // A new session is told once that it takes over; what it hands off after that can come back like any other.
      const message = renewed && back ? freshAfterRefusal(renewed, back)
        : turn.afresh !== undefined && !(back && resume) ? startedAfresh(turn.afresh, join(dir, 'events.jsonl'), prompt(false))
        : renewed || back || prompt(resume !== undefined);
      result = await this.callAgent({
        backend: project.backend, role, ...TURN[role], cwd, instructions: standing,
        canRetry: () => !cancelled() && (stoppedQuestion || project.status !== 'stopped') && !('error' in checkSpending()),
        ...budget ? { onUsage: budget.update } : {},
        prompt: (budget ? budget.initial + '\n\n' : '') + (told ? reinstructed(standing, message) : message),
        // Every role reads Argus's record of the project (the chief's, of every project) and the skills, and adds to the team's skills, wiki and tools.
        readDirs: [project.chief ? join(this.store.home, 'projects') : dir, SKILLS, packsHome(this.store.home), ...TURN[role].access === 'write' ? [] : ready], writeDirs: [skillsHome(this.store.home), wikiHome(this.store.home), toolsHome(this.store.home), ...own ? [project.workdir] : [], ...TURN[role].access === 'write' ? ready : []],
        ...protectDirs.length ? { protectDirs } : {},
        env: { ...withTools(packEnv(packs, project.workdir, { PATH: hostPath() }), toolsHome(this.store.home)), ...author(role, task) }, ...(modelOf(project, role) ? { model: modelOf(project, role)! } : {}),
        ...(effortOf(project, role) ? { effort: effortOf(project, role)! } : {}),
        ...(project.freshAt ? { freshAt: project.freshAt, ...role === 'engineer' ? { overflow: overflow(project.freshAt) } : {} } : {}), ...(resume ? { resume } : {}), ...(signal ? { signal } : {}), session: `${project.id}/${key}`,
        ...(task ? { giver: task.from } : { checks: checks(this.store.home) }), ...this.box(project, role, task, session),
        onStep: step => {
          stepped = true;
          quiet?.step(step);
          if (progress && step.kind === 'edit') edited = true;
          if (progress && step.kind === 'command' && step.text.trim()) commands.add(step.text.trim());
          this.record(project, { type: 'step', role, ...where, ...step });
        },
        onWords: (words, kind) => { quiet?.words(words); this.options.onWords?.(role, task?.id, words, kind); },
        onOutput: (text, live) => quiet?.output(text, live), callsDir: join(dir, 'calls'), usageFile,
      });
    } catch (thrown) {
      quiet?.end();
      this.running.delete(session);
      // The call never ran to an end of its own: it is recorded as ended, failed.
      const error = thrown instanceof Error ? thrown.message : String(thrown);
      this.record(project, { type: 'call.end', role, ...where, callId: '', threadId: null, completed: false, error, model: null, usage: null, ms: 0 });
      // A task withdrawn while its turn went on is over: nothing of the turn is taken or tried again.
      const waiting = this.clearDelivery(session);
      if (taskClosing()) return null;
      if (waiting && await waiting) return this.call(project, role, task, prompt, turn);
      const again = await this.tryAgain(project, role, key, turn, error, signal);
      if (again) return this.call(project, role, task, prompt, again);
      if (!cancelled() && !turn.look) this.fail(project, role, task, error);
      return null;
    }
    quiet?.end();
    this.running.delete(session);
    const { callId, threadId, completed, error, model, usage, ms, handoff, unpaid, context, usageWriteFailed } = result;
    const waiting = this.clearDelivery(session);
    // A confirmed interruption or reported work can precede the first visible step.
    const forLetters = !completed && !signal?.aborted && !usageWriteFailed && !unpaid && waiting && await waiting;
    const used = usage && Object.values(usage).some(value => typeof value === 'number' && value > 0);
    if (context !== undefined) (project.contexts ??= {})[key] = context;
    // The shared working tree can contain edits from several turns. Name the turn that triggered the checkpoint.
    keepLibrary(this.store.home, `Library checkpoint after ${role}${task ? ` on ${task.id}` : ''} (${project.id})`);
    // A turn goes on next time in the session its backend reported, whether it ended, was cut off
    // or failed: its work is not done again. With none reported, or a new one whose turn failed before
    // a step, which holds no work and may hold the settings it failed on, the role starts afresh; and
    // a session reset while the turn went on stays reset.
    if (project.sessions[key] === resume) {
      if (threadId && (resume || completed || stepped || used || forLetters || usageWriteFailed || signal?.aborted)) {
        project.sessions[key] = threadId;
        // A new session receives its initial instructions as configuration. An update to a
        // resumed session is part of the user prompt and stays pending until the call completes.
        if (completed || resume === undefined) (project.instructed ??= {})[key] = digest;
        else if (threadId !== resume && project.instructed) delete project.instructed[key];
      } else {
        delete project.sessions[key];
        if (project.instructed) delete project.instructed[key];
      }
    }
    // The project's model, left to the backend, is what a call without a model of its own reported.
    if (!project.model && model && !project.models?.[role]) {
      project.modelAutomatic ??= true;
      project.model = model;
    }
    // A turn Argus ended to give it its letters is no failure: its CLI's exit (a SIGTERM) is not recorded as one.
    if (usageWriteFailed) {
      // Storage trouble is a project-wide hold. Sending a Manager or retrying the task would incur another call.
      (project.failures ??= []).push({ role, task: task?.id ?? null, error: error!, usageWriteFailed });
      this.status(project, project.status === 'stopped' ? 'stopped' : 'failed', error);
    } else if (usage && !usageHeld(project)) checkSpending();
    // What a letter hands over is files its reader can open, by their paths in the workspace. The others (hidden,
    // outside it, not there) are left out, and a role is told which; the operator's letter goes back for them once.
    const found = (handoff?.open ?? []).map(path => ({ path, seen: under(project.workdir, path)?.path }));
    const leftOut = found.flatMap(({ path, seen }) => seen ? [] : [{ path, why: unopened(project.workdir, path) }]);
    const counts: UnopenedCounts = {};
    for (const { why } of leftOut) counts[why] = (counts[why] ?? 0) + 1;
    // A look's letter goes to the Engineer, whoever it names.
    const sentBack = leftOut.length > 0 && handoff?.to === 'operator' && !turn.look && threadId && !refused && !taskClosing();
    this.record(project, { type: 'call.end', role, ...where, callId, threadId, completed, error: forLetters ? null : error, model, usage, ms,
      ...usageWriteFailed && { usageWriteFailed }, ...forLetters ? { cut: 'letters' as const } : {},
      ...sentBack ? { sentBack: counts } : {}, ...handoff && !handoff.letters.length ? { silent: true as const } : {} });
    if (usageWriteFailed || usageHeld(project) && !handoff) return null;
    if (taskClosing()) return null;
    if (handoff) {
      const { to, letters, tasks } = handoff;
      // Its letters to other tasks, already delivered, are not delivered again with the corrected form.
      const tell = (handoff.tell ?? []).filter(({ task: id, letter }) => !turn.told?.some(item => item.task === id && item.letter === letter));
      if (sentBack) {
        // Only the operator's letter waits for its files: those to other tasks go on now.
        noteProgress(progress, commands, tell.map(item => item.letter), edited);
        const others = tell.filter(({ task: id }) => id !== task?.id);
        for (const { task: id, letter } of others) await this.taskLetter(project, role, id, letter);
        return this.call(project, role, task, prompt, { ...turn, again: false, ...others.length ? { told: others } : {},
          refused: `the operator cannot open ${leftOut.map(({ path }) => path).join(', ')}: hand over files in the workspace, outside hidden folders` });
      }
      const open = [...new Set(found.flatMap(({ seen }) => seen ?? []))];
      noteProgress(progress, commands, [...letters, ...tell.map(item => item.letter), ...open], edited || Boolean(answers));
      // A result's files are kept as delivered, so that what the next delivery changes can be shown.
      const delivered = open.length ? { open, snapshots: keep(project, dir, open), title: titleOf(project, open[0]!) } : {};
      // An empty letter to oneself is a turn that had nothing to say: it is not recorded.
      for (const [at, letter] of letters.entries()) this.record(project, { type: 'handoff', role, ...where,
        ...(tasks?.[at]?.task ? { task: tasks[at]!.task } : {}), to, letter, ...delivered, ...leftOut.length ? { leftOut: counts } : {}, ...answering });
      return { ...result, handoff: { ...handoff, ...handoff.tell ? { tell } : {}, ...leftOut.length ? { leftOut } : {} } };
    }
    // A turn Argus ended to give it its letters goes on at once, in its session, with them.
    if (forLetters) return this.call(project, role, task, prompt, turn);
    if (completed) noteProgress(progress, commands, [], edited);
    // A turn that ended without its form goes back, in its session, saying why: some models end a turn on
    // a sentence about what they will do next. After a few, it is a failed turn.
    const nudged = turn.nudged ?? 0;
    if (completed && threadId && nudged < NUDGES) return this.call(project, role, task, prompt, { ...turn, again: false, refused: error ?? '', nudged: nudged + 1 });
    // Those few spent, the session itself may be what fails (a reply that keeps outgrowing the model's output
    // limit, say): where failed calls go on by themselves, the turn goes on once in a new one, at once, before
    // it holds the work up.
    if (completed && nudged >= NUDGES && turn.afresh === undefined && this.options.retryFailedAfterMs !== undefined
      && role !== 'manager' && !turn.look && !signal?.aborted && project.status !== 'stopped') {
      delete project.sessions[key];
      this.save(project);
      const { refused: _, nudged: __, ...rest } = turn;
      return this.call(project, role, task, prompt, { ...rest, again: true, afresh: error ?? '' });
    }
    const again = !completed && !unpaid ? await this.tryAgain(project, role, key, turn, error ?? 'The turn failed.', signal) : null;
    if (again) return this.call(project, role, task, prompt, again);
    if (!cancelled() && !turn.look) this.fail(project, role, task, completed ? `The ${role}'s hand-off was refused: ${error}` : error ?? `The ${role}'s turn failed.`, unpaid);
    return null;
  }

  /** A failed turn holds up its role, on its task if it was on one, and the rest of the work goes
   * on; the project shows it failed once nothing else does, unless the operator stopped it. */
  /** How a call that failed goes on by itself, if it does: first in its session, as most failures pass;
   * then in a new one, for a session that itself cannot go on. A new one has lost the session's memory, not
   * its work. The Manager's failure shows at once to the operator who is talking to it. */
  private async tryAgain<Turn extends { look?: true; retried?: true; afresh?: string; refused?: string; nudged?: number; again?: boolean }>(project: Project, role: Role, key: string, turn: Turn, error: string, signal?: AbortSignal): Promise<Turn | null> {
    const { retryFailedAfterMs: wait } = this.options;
    if (wait === undefined || role === 'manager' || turn.look || signal?.aborted) return null;
    if (turn.afresh !== undefined || (turn.retried && !project.sessions[key])) return null;
    await pause(wait, signal);
    if (signal?.aborted || project.status === 'stopped' || usageHeld(project)) return null;
    if (!turn.retried) return { ...turn, again: true, retried: true };
    delete project.sessions[key];
    this.save(project);
    const { refused: _, nudged: __, ...rest } = turn;
    return { ...rest, again: true, afresh: error } as Turn;
  }

  /** The Manager's letter to a failed turn sends it on, with the letter, as the operator's word would: on
   * virtiofs t43 the Manager knew the fix (deliver the report in parts) and the work waited 7.4 hours for the
   * operator. At most SEND_ON times per task, so a turn that keeps failing comes back to the operator. */
  private sendOn(project: Project, id: string | null): void {
    if (usageHeld(project)) return;
    const key = id ?? 'planner';
    const held = (project.failures ?? []).filter(failure => id ? failure.task === id : failure.role === 'planner' && !failure.task);
    if (!held.length || (project.sentOn?.[key] ?? 0) >= SEND_ON) return;
    (project.sentOn ??= {})[key] = (project.sentOn[key] ?? 0) + 1;
    project.failures = project.failures!.filter(failure => !held.includes(failure));
    if (!project.failures.length) Object.assign(project, { failures: [], error: null });
    this.record(project, { type: 'sent.on', by: 'manager', ...id ? { task: id } : { role: 'planner' as const }, times: project.sentOn[key]! });
    if (project.status === 'failed' && !project.failures.length) this.status(project, 'working');
    else this.save(project);
  }

  private fail(project: Project, role: Role, task: Task | null, error: string, unpaid?: true): void {
    Object.assign(project, { failures: [...project.failures ?? [], { role, task: task?.id ?? null, error, ...unpaid && { unpaid } }], error });
    const goesOn = this.works.has(project.id);
    if (goesOn || project.status === 'stopped') this.save(project);
    else this.status(project, 'failed', error);
    // Beside work that goes on, nothing else shows that this part of it waits: the operator is told.
    if (this.options.retryFailedAfterMs !== undefined && goesOn && role !== 'manager' && project.status !== 'stopped') {
      this.tellManager(project, heldLetter(role, task, error));
    }
  }

  /** A letter to the Engineer opens a task; its first sentence names it. Its `after` has no circle. */
  private open(project: Project, from: Task['from'], letter: string, claim?: Claim, request = project.request, after: string[] = [], known?: ReadonlySet<string>): Task {
    const named = title(letter);
    const waits = [...new Set(after)].filter(id => known?.has(id) || project.tasks.some(task => task.id === id));
    const task: Task = {
      id: `t${project.tasks.length + 1}`, title: named, from, objective: letter, status: 'open', holder: 'engineer', note: null, ...waits.length ? { after: waits } : {},
    };
    if (claim) {
      if (claim.source && claim.input === undefined) captureInput(claim, [project.workdir]);
      task.claim = { ...claim, request, rejected: [] };
    }
    project.tasks.push(task);
    return task;
  }

  /** The raw records of the calls a backend session took, for a fresh session to search. */
  private recordOf(project: Project, thread: string): string[] {
    const calls = join(this.store.dir(project.id), 'calls');
    let text = '';
    try { text = readFileSync(join(this.store.dir(project.id), 'events.jsonl'), 'utf8'); } catch { return []; }
    const ids = new Set<string>();
    for (const line of text.split('\n')) {
      if (!line.includes('"call.end"') || !line.includes(thread)) continue;
      try { const event = JSON.parse(line) as { type: string; threadId?: string; callId?: string }; if (event.threadId === thread && event.callId) ids.add(event.callId); } catch { /* a line cut short */ }
    }
    return [...ids].map(id => join(calls, `${id}.jsonl`));
  }

  /** A task may delete its own worktree once its changes are in the workspace: from then on it works
   * there, and its candidate is frozen there. Argus only notes that the worktree is gone. */
  private inWorkspaceOnceDeleted(project: Project, task: Task): void {
    if (typeof task.place !== 'object' || !forgetWorktree(project.workdir, task.place.dir)) return;
    this.record(project, { type: 'task.worktree', task: task.id, dir: task.place.dir, removed: true });
    task.place = 'workspace';
    // Its sessions stayed in the worktree's folder; each goes on in a fresh one that searches its record.
    const own = Object.keys(project.sessions).filter(key => key.startsWith(`${task.id}.`));
    if (own.length) project.moved = [...new Set([...project.moved ?? [], ...own])];
    this.save(project);
  }

  /** Queue the unread mail with the change of holder. Commit the close only once
   * its caller has queued the result, before notifying anyone. */
  private stageClose(project: Project, task: Task, from: Role, letter: string, stopped: boolean):
    (queueResult?: (warning: string | undefined) => ManagerLetter) => ManagerLetter | undefined {
    const returned: ManagerLetter[] = [];
    for (const note of task.unread ?? []) {
      const text = unread(task.id, note.text);
      if (note.from === 'manager') returned.push(this.queueManager(project, text));
      else project.inbox.push(text);
    }
    delete task.unread;
    project.questions = project.questions.filter(question => question.task !== task.id);
    const established = !task.claim || task.claim.receipt?.outcome === 'accepted' && from !== 'planner';
    Object.assign(task, { status: established ? 'closed' : 'unestablished', note: { from, text: letter } });
    // Revoke access now. A later write of this plan or any of its events can fail.
    void this.stopTask(project, task);
    let worktree: FlowEvent | undefined;
    let warning: string | undefined;
    if (typeof task.place === 'object') {
      const { dir } = task.place;
      if (!stopped) {
        warning = `Argus could not confirm that task ${task.id}'s sessions stopped. The worktree check may be incomplete. Inspect ${dir} before relying on the workspace result.`;
        worktree = { type: 'task.worktree', task: task.id, dir, error: 'Task sessions did not confirm stopping.' };
      } else {
        try {
          const deleted = forgetWorktree(project.workdir, dir);
          worktree = { type: 'task.worktree', task: task.id, dir, ...deleted ? { removed: true } : { kept: true } };
          const changes = deleted ? [] : worktreeChanges(project.workdir, task.place);
          if (changes.length) warning = `Task ${task.id} closed with ${changes.join(' and ')}. Argus kept the worktree at ${dir} for recovery.`;
        } catch (error) {
          worktree = { type: 'task.worktree', task: task.id, dir, error: String(error) };
          warning = `Argus could not check task ${task.id}'s worktree at ${dir} for undelivered changes. Inspect it before relying on the workspace result.`;
        }
      }
    }
    if (warning) {
      task.worktreeWarning = warning;
      if (from === 'planner') returned.push(this.queueManager(project, warning));
    }
    return queueResult => {
      // The closing snapshot includes the result, its copy to the Manager, and any warning.
      const queued = queueResult?.(warning);
      this.record(project, { type: 'task.closed', task: task.id, ...warning ? { worktreeWarning: warning } : {},
        ...task.status === 'unestablished' ? { unestablished: task.claim?.receipt?.detail || 'No independent acceptance.' } : {} });
      if (worktree) this.record(project, worktree);
      for (const waiting of returned) this.notifyManager(project, waiting);
      return queued;
    };
  }

  /** The question's letter is in the record already; its asker waits for the answer. */
  private ask(project: Project, role: Role, task: Task | null, question: string): void {
    project.questions.push({ role, task: task?.id ?? null, question });
    this.save(project);
  }

  /** Saves the project's record. Where the one on disk can no longer be read, the store keeps this
   * one beside it, and the work stops for the operator: turns under way end and are saved there
   * too, and none starts till the operator has restored the file and resumes. */
  private save(project: Project): void {
    const kept = this.store.save(project);
    if (!kept || project.progressHold) return;
    project.progressHold = `${kept} The team has stopped. Restore project.json, then Resume.`;
    this.status(project, 'stopped', project.progressHold);
  }

  private status(project: Project, status: Status, error: string | null = null): void {
    if (project.status === status && project.error === error) return;
    Object.assign(project, { status, error });
    this.record(project, { type: 'status', status, ...(error ? { error } : {}) });
  }

  private task(project: Project, id: string | null): Task {
    const task = project.tasks.find(task => task.id === id);
    if (!task) throw new Error(`${project.id} has no task ${id}`);
    return task;
  }

  /** A step or a delayed publication is a receipt only. Its originating flow may
   * no longer own the project by the time the publication finishes. */
  private record(project: Project, event: FlowEvent): void {
    const hold = project.progressHold;
    if (event.type !== 'step' && event.type !== 'published') this.save(project);
    // Where that save stopped the work, the stop is recorded by now, and this status no longer holds.
    if (event.type === 'status' && project.progressHold !== hold) return;
    this.store.append(project.id, event);
    if (event.type === 'published') {
      this.options.onEvent?.(event);
      return;
    }
    // A projection that cannot be written holds nothing up.
    if (event.type !== 'step') try { this.progress.note(project, event); } catch { /* rebuilt at the next event */ }
    if (event.type === 'task.closed' || event.type === 'status') this.publishSoon(project);
    if (event.type === 'task.added') {
      this.opened.set(`${project.id}/${event.task.id}`, Date.now());
      const progress = this.turnProgress.get(project)?.get(event.task.from);
      if (progress) resumeProgress(progress);
    }
    else if (event.type !== 'turn.quiet' && 'task' in event && typeof event.task === 'string') this.active.set(`${project.id}/${event.task}`, Date.now());
    if (event.type === 'task.closed') {
      const byRole = this.turnProgress.get(project);
      byRole?.delete(`${event.task}.engineer`);
      byRole?.delete(`${event.task}.reviewer`);
      for (const role of ['manager', 'planner']) {
        const progress = byRole?.get(role);
        if (progress) resumeProgress(progress);
      }
    }
    this.watch(project, event);
    this.options.onEvent?.(event);
  }
}

export const openTasks = ({ tasks }: Project): Task[] => tasks.filter(task => task.status === 'open');

/** Commands that only look around (a listing, a read, a search, a git query) are no tool's work. */
const LOOKING = /^(?:cd|ls|cat|sed|head|tail|grep|rg|find|wc|echo|pwd|test|git|diff|stat|file|du|df|which|true|sleep)\b/;

/** A command as the tasks type it: its opening 120 characters on one line, task ids and hashes masked;
 * none for one that only looks around. */
export const commandKey = (text: string): string | null => {
  const line = text.replace(/\s+/g, ' ').trim().replace(/\bt\d+\b/g, 'tN').replace(/\b[0-9a-f]{7,40}\b/g, 'SHA');
  if (line.length < 12 || LOOKING.test(line)) return null;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};

/** A letter's first line as a heading reads it: a link as its words, without markup. It names the
 * task the letter opens. */
export const firstLine = (text: string): string => text.split('\n')
  .map(line => line.replace(/^#+\s*/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '').trim()).find(Boolean) ?? '';

/** What names a project or task: the first sentence of a letter's first line, as a letter that opens
 * with a whole paragraph would otherwise put that paragraph in the heading. */
export const title = (text: string): string => {
  const line = firstLine(text);
  return line.match(/^.+?(?:[。！？](?=.)|[.!?](?=\s))/u)?.[0] ?? line;
};

/** A hand-off's letters, read as one: there is more than one only when the Planner opens tasks. */
const read = ({ letters }: HandOff): string => letters.join('\n\n');

/** Whether a question or a failed turn holds up the task, or with none, the Planner: it waits for the operator. */
const held = ({ questions, failures = [] }: Project, task: Task | null): boolean =>
  [...questions, ...failures].some(hold => task ? hold.task === task.id : hold.role === 'planner');

/** Whether the task's next turn can start: nothing holds it up, and the tasks it waits for have closed. */
const ready = (project: Project, task: Task): boolean => !held(project, task)
  && (task.after ?? []).every(id => project.tasks.some(other => other.id === id && other.status !== 'open'));

/** Who made a commit, as git records it: the role, on its task. The history then says who did what. */
export function author(role: Role, task: Task | null): Record<string, string> {
  return { GIT_AUTHOR_NAME: `${NAMES[role]}${task ? ` ${task.id}` : ''}`, GIT_AUTHOR_EMAIL: `${role}${task ? `.${task.id}` : ''}@argus.local` };
}

const hostPath = () => process.env.PATH ?? (process.platform === 'win32' ? '' : `/usr/bin${delimiter}/bin`);

/** A call's environment with the team's tools after the other commands on PATH. */
export function withTools(env: Record<string, string>, dir: string): Record<string, string> {
  const path = (env.PATH ?? hostPath()).split(delimiter).filter(part => part && part !== dir);
  return { ...env, PATH: [...path, dir].join(delimiter) };
}
