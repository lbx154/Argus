// The state root: one process owns it (owner.json), and each project is a directory with its
// current state (project.json, replaced atomically) and its history (events.jsonl, appended).
// A fact lives in project.json only; events record changes and are never read back as state.

import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Unopened } from './serve/files.js';
import type { DeliverySnapshot, UploadedAttachment } from '@argus/contracts';
import type { Assignment, Receipt } from './claims.js';
import type { Backend, Role, Step, Usage } from './types.js';

/** `idle`: no letter is waiting for anyone but the operator; `asking`: nothing goes on but what
 * waits for the operator's answers; `failed`: nothing goes on but what waits for the operator to
 * resume failed turns; `stopped`: work waits for the operator after a Stop or a pause for lack of progress. */
export type Status = 'working' | 'asking' | 'stopped' | 'failed' | 'idle';
export const DEFAULT_NO_PROGRESS_LIMIT = 32;
export const NO_PROGRESS_MODES = ['off', 'warn', 'pause'] as const;
export type NoProgressMode = typeof NO_PROGRESS_MODES[number];
/** A task opens with a letter to the Engineer and closes with a letter from it, or from its
 * Reviewer, to anyone but the two of them. */
export type TaskStatus = 'open' | 'closed' | 'unestablished';
export type Holder = 'engineer' | 'reviewer';

export interface Note { from: Role | 'operator'; text: string }

export interface Task {
  id: string;
  title: string;
  /** Who gave it, the Manager or the Planner, and the letter that did: its whole brief. */
  from: 'manager' | 'planner';
  objective: string;
  status: TaskStatus;
  holder: Holder;
  claim?: Assignment;
  /** The last letter on it: what the holder reads next, or for a closed task, its last word. */
  note: Note | null;
  /** The tasks it waits for: it starts once they have all closed. */
  after?: string[];
  /** Letters to whoever holds it, written while they worked, that their turn could not take: they read them at their next. */
  unread?: { from: Note['from']; text: string }[];
  /** Where it works, set as it begins: the workspace itself, or a git worktree of its own when
   * another open task already works in the workspace (base: the commit it was made from). */
  place?: 'workspace' | { dir: string; base: string };
  /** A closed worktree's recovery notice, saved with the task even if its event cannot be appended. */
  worktreeWarning?: string;
  /** Argus's commits of the task's files, uncommitted ones included: as the task began, as it was last
   * handed to its Reviewer (`last`), and the one before that (`before`). */
  frozen?: { start: string; last?: string; before?: string };
}

/** A question to the operator: its asker, the task's holder or the Planner, waits for the answer. */
export interface Question {
  role: Role;
  task: string | null;
  /** The asker's letter. */
  question: string;
}

/** A turn that failed: its role waits, on its task if it was on one, till the operator resumes the
 * work; the rest of the work goes on. */
export interface Failure {
  role: Role;
  task: string | null;
  error: string;
  /** The model service wants paying before it serves another turn: resuming waits for that. */
  unpaid?: true;
  /** Only the operator can resume after a failed accounting write. */
  usageWriteFailed?: true;
  /** A project spending limit cannot be checked against a damaged ledger. */
  usageReadFailed?: true;
}

export interface OperatorMessage { text: string; request_id?: string; attachments?: UploadedAttachment[] }

/** Team letters have a durable identity independent of their text or recipient's session. */
export type ManagerLetter = string | (OperatorMessage & { input_id?: string });

export interface Project {
  id: string;
  created: string;
  workdir: string;
  request: string;
  /** The first operator message's request id; absent in older projects. */
  requestId?: string;
  backend: Backend;
  /** Pinned for every role; null in records made before the default was resolved. */
  model: string | null;
  /** Automatic selection is resolved afresh for a new project; model above stays pinned here. */
  modelAutomatic?: boolean;
  /** The reasoning effort of every call, in the backend's word for it; absent, the backend's default. */
  effort?: string;
  /** A role's own reasoning effort, where the operator set one: its calls use it in place of `effort`. */
  efforts?: Partial<Record<Role, string>>;
  /** Tokens of context past which a role's session is replaced by a fresh one, which searches the old
   * one's record for what it needs instead of reading it all again at every step; absent, never. */
  freshAt?: number;
  /** Consecutive turns without new work allowed for a role on one task, or for the Manager or Planner. */
  noProgressLimit?: number;
  /** What to do when a role reaches the limit: absent, warn once and keep going. */
  noProgressMode?: NoProgressMode;
  /** Minutes a turn may show nothing new before Argus says so (quiet.ts): absent, 30; 0, never. */
  quietMinutes?: number;
  /** Why the project stopped dispatching until the operator explicitly resumes it. */
  progressHold?: string;
  /** Each session's context at its last step, by the session's key, as its backend reported it. */
  contexts?: Record<string, number>;
  /** Where the project is published: a GitHub `owner/repo` or a git URL; Argus pushes the workspace's
   * branches there, and its page of the work to a branch of its own. Absent, nowhere. */
  publish?: string;
  /** Sessions whose task's worktree was removed: each goes on in a fresh session that searches its record. */
  moved?: string[];
  /** A role's own model, one of the project's backend, where the operator set one: its calls use it in place of `model`. */
  models?: Partial<Record<Role, string>>;
  /** Highest receipt count and known spend observed in a capped project's usage ledger. */
  usageHighWater?: { receipts: number; spentNanoUsd: number };
  /** The project's name: the operator's, or fixed by the first request's Manager turn;
   * absent, the page names it by its request. */
  name?: string;
  status: Status;
  /** Why the last call failed, while a failed turn waits. */
  error: string | null;
  /** The operator's open questions, one per asker at most; the rest of the work goes on. */
  questions: Question[];
  /** The failed turns that wait for the operator to resume the work. */
  failures?: Failure[];
  /** How often the Manager has sent a failed turn on by writing to it, per task id ('planner' for the Planner). */
  sentOn?: Record<string, number>;
  /** How often the Manager has been told, since the operator's last word, that a pack finds the resting work unfinished. */
  restLetters?: number;
  tasks: Task[];
  /** Letters to the Planner, which it reads as they come. */
  inbox: string[];
  /** Hand-overs inside the Planner's tasks as the work goes, and letters it was only copied on: what it reads beside its next letter,
   * which they do not wake it for. */
  beside?: string[];
  /** Letters to the Manager, the operator's and the team's, that no Manager turn has taken yet. */
  forManager?: ManagerLetter[];
  /** Backend session per role: manager, planner, <task>.engineer. Review turns start afresh. */
  sessions: Record<string, string>;
  /** For each session, a digest of the standing instructions it was last given: a resumed session
   * is not given them again by its backend, so a change goes in its next prompt. */
  instructed?: Record<string, string>;
  /** The versions kept of each file a result was delivered with, oldest first: copies in delivered/. */
  delivered?: Record<string, string[]>;
  /** The operator's chief: one project above the others, whose roles read every project's record. */
  chief?: true;
  /** A message Argus sends the project every day at `at` (HH:MM, UTC), as if the operator wrote it then. */
  repeat?: Repeat;
  /** A message Argus sends the project every `hours` hours, counted from midnight UTC. */
  every?: Every;
  /** The chief's: what Argus sends it when another project's work comes to rest, which project and how after it. */
  onRest?: string;
}

/** An accounting failure needs the operator's attention before any automatic wake or retry. */
export const usageHeld = (project: Project): boolean => !!project.failures?.some(failure => failure.usageWriteFailed || failure.usageReadFailed);

/** A project whose record, project.json, cannot be read, and why. */
export interface Damaged { id: string; error: string }

export interface Repeat { at: string; text: string }
export interface Every { hours: number; text: string }

/** How many of a form's files could not be opened, by why. Records from before these marks have none. */
export type UnopenedCounts = Partial<Record<Unopened, number>>;

export type FlowEvent =
  /** The operator's words: to the Manager, or to the role whose question they answer. */
  | ({ type: 'message'; from: 'operator'; to?: Role; task?: string } & OperatorMessage)
  /** Manager turns name their input. Planner turns count the inbox prefix they actually read;
   * form corrections retain that count, even when more letters arrive meanwhile. */
  | { type: 'call.start'; role: Role; task?: string; answers?: string; input_id?: string; planner_inputs?: number;
      /** The turn goes back for its form, the `nudge`-th time. */
      nudge?: number;
      /** A turn that failed, or kept ending without its form, is tried again in a new session. */
      newSession?: true }
  /** A standalone request's receipt must never end a live Manager call. */
  | { type: 'usage.failed'; purpose: 'rewrite' | 'probe'; callId: string; threadId: string | null; error: string; model: string | null; usage: Usage | null; ms: number }
  | { type: 'call.end'; role: Role; task?: string; callId: string; threadId: string | null; completed: boolean;
      error: string | null; model: string | null; usage: Usage | null; ms: number;
      usageWriteFailed?: true;
      /** Argus ended the turn to hand it the letters it was sent; it goes on at once, in its session. Not a failure. */
      cut?: 'letters';
      /** The form was accepted, but its letter to the operator went back over this many files they cannot open. */
      sentBack?: UnopenedCounts;
      /** The form was accepted and says nothing, to no one: no `handoff` follows. */
      silent?: true }
  /** A delivered result's files (`open`), each as it was then (`snapshots`); how many it named that
   * could not be opened and were left out (`leftOut`). */
  | { type: 'handoff'; role: Role; task?: string; to: string; letter: string; open?: string[]; snapshots?: DeliverySnapshot[]; title?: string; leftOut?: UnopenedCounts; answers?: string; input_id?: string }
  /** A letter written during a turn, to its readers and copied to others, as the work goes on. */
  | { type: 'letter'; role: Role; task?: string; to: string[]; cc: string[]; text: string }
  | { type: 'task.added'; task: Task }
  | { type: 'task.closed'; task: string; unestablished?: string; worktreeWarning?: string }
  | { type: 'claim.checked'; task: string; receipt: Receipt }
  | { type: 'task.worktree'; task: string; dir?: string; base?: string; removed?: true; kept?: true; error?: string }
  /** A session past the project's limit of context, replaced by a fresh one; `calls` hold its record. */
  | { type: 'published'; remote: string; pushed: string[]; rejected: string[]; error?: string }
  | { type: 'letters.delivered'; task: string; role: Role; letters: number }
  /** The Manager's letter sent a failed turn on (its task's, or the Planner's), the `times`-th time for it. */
  | { type: 'sent.on'; by: 'manager'; task?: string; role?: Role; times: number }
  | { type: 'session.fresh'; role: Role; task?: string; context: number | 'moved'; calls: string[] }
  | { type: 'progress.warning'; role: Role; task?: string; text: string }
  /** A turn still open has shown nothing new for `minutes`; nothing was done about it. */
  | { type: 'turn.quiet'; role: Role; task?: string; minutes: number; doing?: Step; output?: string; text: string }
  | ({ type: 'step'; role: Role; task?: string } & Step)
  | { type: 'status'; status: Status; error?: string };

/** A project's id, and the name of its directory: `p-` and hex. */
export const PROJECT_ID = /^p-[0-9a-f]+$/;

/** The state root: $ARGUS_HOME, absolute, or ~/.argus. */
export const argusHome = (): string => resolve(process.env.ARGUS_HOME || join(homedir(), '.argus'));

export class Store {
  /** The damage already in the log: a list is read often, and says each once. */
  private readonly logged = new Map<string, string>();
  /** Where the record of each project goes whose own file was damaged while its work went on. */
  private readonly beside = new Map<string, string>();

  constructor(readonly home = argusHome()) {}

  dir(id: string): string { return join(this.home, 'projects', id); }

  /** Take the state root for this process; the returned function gives it back. */
  own(): () => void {
    mkdirSync(this.home, { recursive: true });
    const path = join(this.home, 'owner.json');
    for (;;) {
      try {
        writeFileSync(path, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }) + '\n', { flag: 'wx' });
        return () => { if (ownerPid(path) === process.pid) rmSync(path, { force: true }); };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const pid = ownerPid(path);
      if (pid !== null && alive(pid)) throw new Error(`${this.home} is in use by process ${pid}`);
      rmSync(path, { force: true });
    }
  }

  /** A new project; without a workdir it works in its own under $ARGUS_HOME/workspaces. */
  create(init: Pick<Project, 'workdir' | 'request' | 'backend' | 'model' | 'modelAutomatic' | 'effort' | 'efforts' | 'models'>): Project {
    const id = `p-${randomBytes(4).toString('hex')}`;
    const project: Project = {
      id, created: new Date().toISOString(), ...init, workdir: init.workdir || join(this.home, 'workspaces', id),
      modelAutomatic: init.modelAutomatic ?? init.model === null,
      status: 'idle', error: null, questions: [], tasks: [], inbox: [], sessions: {},
    };
    mkdirSync(project.workdir, { recursive: true });
    try {
      mkdirSync(join(this.dir(id), 'calls'), { recursive: true });
      this.save(project, true);
    } catch (error) {
      // A full disk, say: a directory without a record would show as a damaged project.
      rmSync(this.dir(id), { recursive: true, force: true });
      throw error;
    }
    return project;
  }

  /** The operator's chief, made when there is none: a project above the others, one per state root,
   * which does nothing till the operator tells it what they need. Settings as a new project's.
   * None is made while a project cannot be read, as that one may be the chief. */
  chief(init: Pick<Project, 'backend' | 'model'>): Project | undefined {
    const { projects, damaged } = this.scan();
    const there = projects.find(project => project.chief);
    if (there || damaged.length) return there;
    const recent = projects.at(-1);
    const modelAutomatic = recent?.modelAutomatic ?? (recent ?? init).model === null;
    const made: Project = { ...this.create({ workdir: '', request: '', backend: (recent ?? init).backend,
      model: modelAutomatic ? null : (recent ?? init).model, modelAutomatic, ...inherited(recent) }), chief: true };
    this.save(made);
    return made;
  }

  load(id: string): Project {
    const saved = JSON.parse(readFileSync(join(this.dir(id), 'project.json'), 'utf8')) as Project & { question?: Question | null } | null;
    if (typeof saved?.created !== 'string' || !Array.isArray(saved.tasks)) throw new Error('project.json does not hold a project');
    const { question, ...project } = saved;
    // A record from before there could be several questions holds its one as `question`.
    return { ...project, questions: project.questions ?? (question ? [question] : []) };
  }

  /** Replaces the record on disk, unless it was damaged since it was loaded: that file is left as it
   * is, this record goes to a file of its own beside it, and what happened is returned. */
  save(project: Project, created = false): string | undefined {
    const { id } = project;
    const path = join(this.dir(id), 'project.json');
    const text = JSON.stringify(project, null, 2) + '\n';
    if (!created) try { outlast(() => this.load(id)); } catch (cause) {
      // Each time a file is damaged has its own: the work kept the time before may still be needed.
      const beside = this.beside.get(id) ?? join(this.dir(id), `project.unsaved-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      writeAtomically(beside, text);
      this.beside.set(id, beside);
      this.log(id, this.damage(id, cause));
      return `Argus could no longer read ${path} (${reason(cause)}) and left it as it is. The work since is saved in ${beside}.`;
    }
    writeAtomically(path, text);
    this.beside.delete(id);
    return undefined;
  }

  append(id: string, event: FlowEvent): void {
    appendRecords(join(this.dir(id), 'events.jsonl'), { ts: new Date().toISOString(), ...event });
  }

  /** The projects whose record can be read, oldest first. */
  list(): Project[] { return this.scan().projects; }

  /** Every project: those that can be read, oldest first, and those that cannot, which hold up no
   * other. Their files are left as they are, for the operator to restore. */
  scan(): { projects: Project[]; damaged: Damaged[] } {
    let ids: string[];
    try { ids = readdirSync(join(this.home, 'projects')); } catch { return { projects: [], damaged: [] }; }
    const projects: Project[] = [];
    const damaged: Damaged[] = [];
    for (const id of ids.filter(id => PROJECT_ID.test(id))) {
      try {
        projects.push(this.load(id));
        this.logged.delete(id);
      } catch (cause) {
        const error = this.damage(id, cause);
        damaged.push({ id, error });
        this.log(id, error);
      }
    }
    return { projects: projects.sort((a, b) => a.created.localeCompare(b.created)), damaged };
  }

  private log(id: string, error: string): void {
    if (this.logged.get(id) !== error) process.stderr.write(`${id}: ${error}\n`);
    this.logged.set(id, error);
  }

  /** What the operator is told of a record that `load` could not read. */
  damage(id: string, cause: unknown): string {
    let kept: string | undefined;
    try { kept = readdirSync(this.dir(id)).filter(name => /^project\.unsaved-.*\.json$/.test(name)).sort().at(-1); } catch { /* the directory cannot be read either */ }
    return `Argus cannot read this project's record, ${join(this.dir(id), 'project.json')}: ${reason(cause)}. It has changed nothing there. Restore the file to use the project again.`
      + (kept ? ` The team's work that Argus would not save over a damaged file is in ${join(this.dir(id), kept)}. Put a copy of it in place of project.json to go on from there.` : '');
  }
}

/** What a new project takes from the one made before it, beside its backend and model: its effort, and each role's own effort and model. */
export const inherited = (recent: Project | undefined): Pick<Project, 'effort' | 'efforts' | 'models'> => ({
  ...recent?.effort ? { effort: recent.effort } : {}, ...recent?.efforts && Object.keys(recent.efforts).length ? { efforts: { ...recent.efforts } } : {},
  ...recent?.models && Object.keys(recent.models).length ? { models: { ...recent.models } } : {},
});

/** The model of a role's calls: its own where one is set, else the project's; none, the backend's choice. */
export const modelOf = (project: Pick<Project, 'model' | 'models'>, role: Role): string | null => project.models?.[role] ?? project.model;

/** The reasoning effort of a role's calls: its own where one is set, else the project's. */
export const effortOf = (project: Pick<Project, 'effort' | 'efforts'>, role: Role): string | undefined => project.efforts?.[role] ?? project.effort;

/** Preserve a torn record after a crash or full disk, and give the next record its own line. */
export function appendRecords(path: string, ...records: object[]): void {
  appendFileSync(path, (endsLine(path) ? '' : '\n') + records.map(row => JSON.stringify(row)).join('\n') + '\n');
}

/** Whether a file is missing, empty, or ends its last line. */
function endsLine(path: string): boolean {
  let file: number;
  try { file = openSync(path, 'r'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  try {
    const { size } = fstatSync(file);
    const last = Buffer.alloc(1);
    return size === 0 || readSync(file, last, 0, 1, size - 1) === 1 && last[0] === 0x0a;
  } finally { closeSync(file); }
}

const pause = new Int32Array(new SharedArrayBuffer(4));

export function writeAtomically(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  replace(temp, path);
}

/** Rename `from` over `to`. */
const replace = (from: string, to: string): void => outlast(() => renameSync(from, to));

const reason = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** Windows refuses a file while another program (a virus scanner, an indexer) has it open, which
 * lasts a moment: `act` is tried again for up to two seconds. */
function outlast<T>(act: () => T): T {
  for (let waited = 0; ; waited += 20) {
    try { return act(); } catch (error) {
      const busy = ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');
      if (process.platform !== 'win32' || !busy || waited >= 2_000) throw error;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

function ownerPid(path: string): number | null {
  try { return (JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid; } catch { return null; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Who asked a question, which names it: an asker has one open at most, since asking holds them. */
export const asker = ({ role, task }: { role: string; task?: string | null }): string => task ? `${role}-${task}` : role;
