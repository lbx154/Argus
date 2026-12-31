// The work of each project runs in this process, projects side by side. The operator may write at
// any time: the Manager answers while the team's work goes on. Stopping a project interrupts every
// call under way on it, and its work stays where it was, to be resumed; once nothing is under way,
// its roles' sessions end, and everything they left running.

import type { UploadedAttachment } from '@argus/contracts';
import { Flow } from '../flow.js';
import { UNSANDBOXED_WARNING, unsandboxedReason } from '../agent/sandbox.js';
import { projectSpending } from '../allowance.js';
import { closeLetterbox } from '../letters.js';
import { usageHeld, type FlowEvent, type Project, type Question, type Store } from '../store.js';
import type { AgentRequest, AgentResult, CallAgent } from '../types.js';
import { readRecord, conversationRows, type Live } from './views.js';

/** One frame of a message's stream: `phase` while the Manager works, then `delta`, the reply's row in the record, and `done`; or `error`. */
export type Frame = { type: 'phase' | 'delta' | 'done' | 'error'; [field: string]: unknown };

/** A project's flow while anything is under way on it, and the calls under way. */
interface Active { flow: Flow; controller: AbortController; since: number; calls: Live['calls']; settled: Promise<void> }

/** `changed` is told of each event a project records, and of each change to what this process
 * knows of it with none: its record edited, a message request begun or ended, its run over. */
export class Runs {
  private readonly active = new Map<string, Active>();
  /** A failed run may have scheduled a Manager look. Its old state is never reused. */
  private readonly reviews = new Map<string, Flow>();
  private readonly standaloneCalls = new Map<AbortController, { id: string; done: Promise<AgentResult> }>();
  private closing = false;
  /** Message requests whose Manager turn has not ended, by project. */
  private readonly requests = new Map<string, Set<string>>();

  constructor(private readonly store: Store, readonly callAgent: CallAgent, readonly changed: (id: string, event?: FlowEvent | 'words') => void) {}

  live(id: string): Live {
    const active = this.active.get(id);
    return { since: active?.since ?? null, calls: active?.calls ?? [], requests: [...this.requests.get(id) ?? []] };
  }

  /** The answer goes to whoever asked; it throws when the question was answered meanwhile. */
  answer(id: string, question: Question, text: string, attachments?: UploadedAttachment[]): Promise<void> {
    return this.start(id, flow => flow.answer(id, question, text, attachments));
  }

  resume(id: string): void { this.start(id, flow => flow.resume(id)).catch(error => log(id, error)); }

  /** Pushes the project to its publish remote now. */
  publish(id: string): void { this.start(id, flow => flow.publish(id)).catch(error => log(id, error)); }

  /** Drafts and model probes run separately from the conversation but charge the same project. */
  async standalone(id: string, purpose: 'rewrite' | 'probe', request: AgentRequest): Promise<AgentResult> {
    if (this.closing) throw new Error('Argus is shutting down. Send the request again after restart.');
    const controller = new AbortController();
    const done = this.runStandalone(id, purpose, { ...request, signal: controller.signal });
    this.standaloneCalls.set(controller, { id, done });
    try { return await done; }
    finally { this.standaloneCalls.delete(controller); }
  }

  /** These calls have no conversation row, but still need their project directory. */
  hasStandalone(id: string): boolean {
    return [...this.standaloneCalls.values()].some(call => call.id === id);
  }

  private async runStandalone(id: string, purpose: 'rewrite' | 'probe', request: AgentRequest): Promise<AgentResult> {
    const blocked = () => {
      const project = this.store.load(id);
      if (usageHeld(project)) return project.error ?? 'Check the usage ledger before resuming.';
      const spending = projectSpending(project, request.usageFile);
      if ('spent' in spending) {
        const { highWater } = spending;
        if (highWater) this.edit(id, current => { current.usageHighWater = highWater; });
        return;
      }
      this.cancelReview(id);
      this.edit(id, current => {
        (current.failures ??= []).push({ role: 'manager', task: null, error: spending.error, usageReadFailed: true });
        current.error = spending.error;
        if (current.status !== 'stopped') current.status = 'failed';
      });
      return spending.error;
    };
    let blockedBy = blocked();
    if (blockedBy) throw new Error(blockedBy);
    const result = await this.callAgent({ ...request, ...unsandboxedReason && { instructions: UNSANDBOXED_WARNING },
      canRetry: () => !this.closing && !(blockedBy = blocked()) });
    if (result.usageWriteFailed) {
      const { callId, threadId, model, usage, ms } = result;
      const error = result.error ?? 'Could not record usage. Check storage before resuming.';
      this.cancelReview(id);
      this.edit(id, current => {
        (current.failures ??= []).push({ role: 'manager', task: null, error, usageWriteFailed: true });
        current.error = error;
        if (current.status !== 'stopped') current.status = 'failed';
      });
      this.store.append(id, { type: 'usage.failed', purpose, callId, threadId, error, model, usage, ms });
      throw new Error(error);
    }
    if (blockedBy) throw new Error(blockedBy);
    if (result.usage) blocked();
    return result;
  }

  /** Change the project's record where it is held: by its flow while anything is under way, or on disk. */
  edit(id: string, change: (project: Project) => void): void {
    const active = this.active.get(id);
    if (active) active.flow.edit(id, change);
    else {
      const project = this.store.load(id);
      change(project);
      this.store.save(project);
    }
    this.changed(id);
  }

  /** Stop the work and interrupt every call under way; only the operator starts it again. */
  stop(id: string): void {
    this.cancelReview(id);
    for (const [controller, call] of this.standaloneCalls) if (call.id === id) controller.abort();
    const active = this.active.get(id);
    if (active) {
      active.flow.stop(id);
      active.controller.abort();
    }
    else {
      this.edit(id, project => { if (project.status === 'working') project.status = 'stopped'; });
      closeLetterbox(`${id}/`);
      void this.callAgent.close?.(`${id}/`);
    }
  }

  /** Interrupt every project's calls, wait until the work has wound down and written its record, and end every session. */
  async stopAll(): Promise<void> {
    this.closing = true;
    for (const id of this.reviews.keys()) this.cancelReview(id);
    const active = [...this.active.values()];
    for (const { controller } of active) controller.abort();
    for (const controller of this.standaloneCalls.keys()) controller.abort();
    await Promise.allSettled([...this.standaloneCalls.values()].map(call => call.done));
    await Promise.all(active.map(({ settled }) => settled));
    closeLetterbox('');
    await this.callAgent.close?.('');
  }

  /** The operator's message. Its frames follow the Manager's turn and end with the reply; the
   * team's work it starts, or that was under way, goes on after the stream has ended. */
  async message(id: string, text: string, request: string, send: (frame: Frame) => void, attachments: UploadedAttachment[] = []): Promise<Frame> {
    const acknowledge = (): Frame | null => {
      const rows = conversationRows(readRecord(this.store, id), this.store.load(id), this.live(id));
      if (!rows.some(row => row.type === 'ui.operator' && row.request_id === request)) return null;
      const reply = rows.find(row => row.type === 'ui.argus' && row.request_id === request);
      const status = reply?.status ?? 'replied';
      send({ type: 'phase', role: 'manager', label: 'Manager', accepted: true, request_id: request, status });
      return { type: 'done', result: { kind: 'received', accepted: true, request_id: request, status, reply: '已收下' } };
    };
    const existing = acknowledge();
    if (existing) return existing;
    const requests = this.requests.get(id) ?? new Set<string>();
    this.requests.set(id, requests);
    let ownsRequest = false;
    let received: Frame | null = null;
    try {
      const handoff = await this.start(id, flow => {
        // This check and Flow.say's durable append run without an await between them.
        // It also runs after any stopped flow has settled, so concurrent retries agree.
        received = acknowledge();
        if (received) return null;
        ownsRequest = true;
        requests.add(request);
        this.changed(id);
        const reply = flow.say(id, text, { request_id: request, ...(attachments.length ? { attachments } : {}) });
        const status = this.store.load(id).status === 'stopped' ? 'stopped'
          : this.live(id).calls.some(call => call.answers === request) ? 'running' : 'waiting';
        send({ type: 'phase', role: 'manager', label: 'Manager', accepted: true, request_id: request, status });
        return reply;
      });
      if (received) return received;
      // A Manager turn that failed says why; one a stop cut off ends, its message waiting for Resume.
      if (!handoff) {
        const failed = this.store.load(id).failures?.filter(failure => failure.role === 'manager').at(-1);
        return failed ? { type: 'error', error: failed.error } : { type: 'done', result: { kind: 'stopped', reply: null } };
      }
      // The reply is its row in the record, as the conversation shows it: whom it is to, the message it answers.
      const event = conversationRows(readRecord(this.store, id), this.store.load(id), this.live(id)).find(row => row.type === 'ui.argus' && row.request_id === request && row.live !== true);
      send({ type: 'delta', event });
      return { type: 'done', result: { kind: handoff.to === 'operator' ? 'chat' : 'task', reply: handoff.letters.join('\n\n') } };
    } catch (error) {
      try { this.store.load(id); } catch (cause) { return { type: 'error', error: this.store.damage(id, cause) }; }
      return { type: 'error', error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (ownsRequest) { requests.delete(request); this.changed(id); }
    }
  }

  private cancelReview(id: string): void {
    this.reviews.get(id)?.cancelReview(id);
    this.reviews.delete(id);
  }

  /** `act` on the project's flow: the one under way, or a new one, once a stopped one has wound down. */
  private async start<T>(id: string, act: (flow: Flow) => T): Promise<T> {
    let active = this.active.get(id);
    while (active?.controller.signal.aborted) {
      await active.settled;
      active = this.active.get(id);
    }
    // A request can have arrived before shutdown and still be waiting for a stopped run.
    if (this.closing) throw new Error('Argus is shutting down. Send the request again after restart.');
    if (active) return act(active.flow);
    this.cancelReview(id);
    const controller = new AbortController();
    const calls: Live['calls'] = [];
    const flow = new Flow(this.store, this.callAgent, {
      retryFailedAfterMs: 60_000,
      deliverLettersAfterMs: 10 * 60_000,
      // A project with a publish remote is pushed 20 s after a task closes or the work rests, and every half hour as it works.
      publishAfterMs: 20_000,
      publishEveryMs: 30 * 60_000,
      // The Manager looks at how the team works every two hours of work, or every $50 spent, whichever comes first.
      reviewEveryMs: 2 * 3_600_000,
      reviewEveryUsd: 50,
      onTimedReview: look => {
        if (this.active.get(id)?.flow !== flow && this.reviews.get(id) !== flow) return;
        void this.start(id, look).catch(error => log(id, error));
      },
      ...process.env.ARGUS_GIT_CREDENTIAL_HELPER ? { gitCredentialHelper: process.env.ARGUS_GIT_CREDENTIAL_HELPER } : {},
      signal: controller.signal,
      onEvent: event => {
        if (event.type === 'call.start') calls.push({ role: event.role, task: event.task, started_ts: Date.now() / 1000, ...event.answers ? { answers: event.answers } : {} });
        else if (event.type === 'call.end') calls.splice(calls.findIndex(call => call.role === event.role && call.task === event.task), 1);
        this.changed(id, event);
      },
      onWords: (role, task, words, kind) => {
        const call = calls.find(call => call.role === role && call.task === task);
        if (call) { call.words = words; call.wordsKind = kind ?? 'process'; this.changed(id, 'words'); }
      },
    });
    const entry: Active = { flow, controller, since: Date.now() / 1000, calls, settled: Promise.resolve() };
    this.active.set(id, entry);
    try {
      return act(flow);
    } finally {
      entry.settled = flow.settled(id).then(project => project.status, (error: unknown) => log(id, error)).then(status => {
        this.active.delete(id);
        if (!this.closing && status === 'failed' && flow.pendingReview(id)) this.reviews.set(id, flow);
        else flow.cancelReview(id);
        this.changed(id);
        // A project at rest keeps no CLI running, unless a question or a failure waits in a session:
        // what the failed task left running in the background runs on till the task closes.
        if (status !== 'asking' && status !== 'failed') {
          closeLetterbox(`${id}/`);
          return this.callAgent.close?.(`${id}/`);
        }
      });
    }
  }
}

const log = (id: string, error: unknown): void => { process.stderr.write(`${id}: ${error instanceof Error ? error.message : String(error)}\n`); };
