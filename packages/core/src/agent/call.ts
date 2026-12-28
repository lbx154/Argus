// One backend turn, in its role's session: the session's CLI (under bubblewrap where it starts)
// runs from the session's first turn to its end (session.ts); a turn gives it the prompt, follows
// its events to the turn's end, judges the form the turn ended with, and records the turn's raw
// output and usage.

import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PayloadSchema } from '@argus/contracts';
import { appendRecords } from '../store.js';
import { KEPT, type AgentRequest, type AgentResult, type Backend, type CallAgent, type Step, type Usage } from '../types.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { captureInput } from '../claims.js';
import { formSchema, judge } from './handoff.js';
import { pi } from './pi.js';
import { agentEnv, confine, launcher, notInstalled, privatePath, sandboxed, SIGN_IN } from './sandbox.js';
import { models } from './models.js';
import { Cli } from './session.js';

/** A backend's side of a session: how its CLI starts, and how a turn goes on it. */
export interface Conversation {
  /** The CLI's arguments, for the session's life. */
  args: string[];
  /** Settings the CLI takes only from its environment. */
  env?: Record<string, string>;
  /** The CLI takes the request's instructions itself. */
  instructed?: boolean;
  /** One turn: the prompt in, how the turn ended out, each step told as it comes. The first turn
   * on a CLI readies it for the session first, with the request that started it; `request` is
   * this turn's. */
  turn(cli: Cli, prompt: string, turn: { request: AgentRequest; onStep: (step: Step | null) => void; started: number }): Promise<TurnEnd>;
  /** Puts `text` into the turn under way, which reads it at its next step: false when none is. */
  steer?(cli: Cli, text: string): Promise<boolean>;
  /** An edit in progress: a letter may interrupt the turn once the backend finishes writing. */
  readonly editing?: Promise<void> | undefined;
}

/** How a turn ended; `output` is its final answer, the form as filled in. */
export type TurnEnd = Pick<AgentResult, 'threadId' | 'completed' | 'error' | 'model' | 'usage' | 'context'> & { output: unknown };

export type StartBackend = (
  request: AgentRequest,
  call: { confined: boolean; schema: PayloadSchema; /** calls/<call>, the stem of any file the session needs. */ stem: string },
) => Conversation;

const START: Record<Backend, StartBackend> = { codex, claude, copilot, pi };

/** A session's CLI, the settings it runs with, and the backend session it holds. */
interface Live { cli: Cli; conversation: Conversation; settings: string; thread: string | null; tempRoot: string | undefined }
/** Every CLI running, by its session's key, or for a call with none, by the call's. */
const live = new Map<string, Live>();
/** Earlier CLIs of a kept role that started a fresh session: what they left running in the
 * background runs on until the task closes or the project comes to rest. */
const retired = new Map<string, Live[]>();

/** What a CLI is started with: a turn that asks for others starts a new one. */
const settings = ({ backend, cwd, access, readDirs, writeDirs, model, effort, env, checks }: AgentRequest): string =>
  JSON.stringify([backend, cwd, access, readDirs, writeDirs, model, effort, env ?? {}, checks]);

async function closeLive(entry: Live): Promise<void> {
  try { await entry.cli.close(); }
  finally { if (entry.tempRoot) rmSync(entry.tempRoot, { recursive: true, force: true }); }
}

/** The session's CLI as it runs, or a new one, which resumes the session from the backend's record. */
async function session(key: string, request: AgentRequest, stem: string): Promise<Live> {
  const kept = live.get(key);
  if (kept && !kept.cli.gone && kept.settings === settings(request) && kept.thread === (request.resume ?? null)) return kept;
  if (kept && !kept.cli.gone && KEPT.includes(request.backend) && request.session !== undefined && !request.resume && kept.thread !== null) {
    live.delete(key);
    const list = retired.get(key) ?? [];
    list.push(kept);
    retired.set(key, list);
    const forget = (): void => {
      const current = retired.get(key);
      const at = current ? current.indexOf(kept) : -1;
      if (at >= 0) current!.splice(at, 1);
      if (current && !current.length) retired.delete(key);
    };
    void kept.cli.ended.then(forget);
    request.signal?.addEventListener('abort', () => { forget(); void closeLive(kept); }, { once: true });
  } else await end(key);
  const confined = await sandboxed();
  if (request.signal?.aborted) throw new Error('Run cancelled before starting the CLI.');
  const temps = request.role === 'reviewer' ? privatePath('/tmp', request.cwd) : undefined;
  if (temps) mkdirSync(temps, { recursive: true, mode: 0o700 });
  const tempRoot = temps ? mkdtempSync(join(temps, 'review-')) : undefined;
  try {
    const temp = tempRoot;
    const conversation = START[request.backend](request, { confined, schema: formSchema(request.form, request.giver, request.checks), stem });
    const argv = confined ? confine([request.backend, ...conversation.args], request, temp) : [...launcher(request.backend), ...conversation.args];
    const env: Record<string, string> = { ...agentEnv(request.backend), ...conversation.env, ...temp && !confined ? { TMPDIR: temp } : {}, ...request.letters ? { ARGUS_LETTERS: request.letters } : {}, ...request.env };
    delete env.ARGUS_ALLOW_UNSANDBOXED;
    const started: Live = {
      cli: new Cli(argv, request.cwd, env),
      conversation, settings: settings(request), thread: request.resume ?? null, tempRoot,
    };
    live.set(key, started);
    return started;
  } catch (error) {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Ends a CLI, the one kept under `key` unless another is named, and all it started. */
async function end(key: string, cli = live.get(key)?.cli): Promise<void> {
  const kept = live.get(key);
  if (kept && kept.cli === cli) {
    live.delete(key);
    await closeLive(kept);
    return;
  }
  await cli?.close();
}

async function once(request: AgentRequest): Promise<AgentResult> {
  const started = Date.now();
  const callId = `${new Date(started).toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
  mkdirSync(request.callsDir, { recursive: true });
  const stem = join(request.callsDir, callId);
  // A raw output that cannot be written costs only itself.
  const raw = createWriteStream(`${stem}.jsonl`).on('error', () => {});
  const key = request.session ?? `call/${callId}`;
  try {
    const kept = await session(key, request, stem);
    const { cli, conversation } = kept;
    const { instructions } = request;
    const prompt = conversation.instructed || request.resume || !instructions ? request.prompt : `${instructions}\n\n${request.prompt}`;
    // What the role was told, as sent: a turn can be read, and replayed, from the record.
    writeFileSync(`${stem}.prompt.md`, conversation.instructed && instructions ? `${instructions}\n\n${prompt}` : prompt);
    // A stop ends the session: the turn, and all its CLI started.
    const stop = (): void => { void end(key, cli); };
    request.signal?.addEventListener('abort', stop, { once: true });
    if (request.signal?.aborted) stop();
    cli.raw = line => raw.write(`${line}\n`);
    cli.stderr.length = 0;
    let turn: TurnEnd;
    let broke = false;
    try {
      turn = await conversation.turn(cli, prompt, { request, onStep: step => { if (step) request.onStep?.(step); }, started });
    } catch (thrown) {
      broke = true;
      turn = { threadId: kept.thread, completed: false, error: thrown instanceof Error ? thrown.message : String(thrown), output: undefined, model: null, usage: null };
    } finally {
      cli.raw = null;
      request.signal?.removeEventListener('abort', stop);
    }
    kept.thread = turn.threadId;
    // A CLI stays for its session's next turn only where its backend keeps one, its turn was not
    // stopped and it is still in step; otherwise it ends now, with all it started. A turn the
    // backend failed leaves it running.
    if (!KEPT.includes(request.backend) || request.session === undefined || cli.gone || broke || request.signal?.aborted) await end(key, cli);
    const { output, ...ended } = turn;
    const schema = formSchema(request.form, request.giver, request.checks);
    const verdict = ended.completed ? judge(request.form, schema, output) : null;
    if (verdict && typeof verdict !== 'string') for (const { claim } of verdict.tasks ?? []) {
      if (claim?.source) captureInput(claim, [request.cwd, ...request.readDirs ?? []]);
    }
    const result: AgentResult = {
      callId, ...ended, handoff: typeof verdict === 'string' ? null : verdict, ms: Date.now() - started,
      // A refused form says why; a failed turn its cause, in order: a CLI not installed, a stop,
      // the backend's own words, the CLI's.
      ...refusal(request.backend, typeof verdict === 'string' ? verdict : ended.completed ? null
        : notInstalled(request.backend) ?? (request.signal?.aborted ? 'Run cancelled.' : null) ?? ended.error ?? cli.why()),
    };
    // What a call used, as its backend reported it; one it reported nothing for (a stopped turn) adds nothing.
    if (result.usage) {
      try {
        mkdirSync(dirname(request.usageFile), { recursive: true });
        appendRecords(request.usageFile, {
          ts: Date.now() / 1000, callId, role: request.role, backend: request.backend, model: result.model,
          ms: result.ms, tokens: tokens(result.usage), cost_usd: result.usage.cost_usd ?? null,
        });
      } catch (cause) {
        // Preserve the receipt and session in call.end. The call itself has already been made.
        return { ...result, handoff: null, usageWriteFailed: true,
          error: `Could not record usage for call ${callId}. Check storage and the receipt before resuming. ${String(cause)}` };
      }
    }
    return result;
  } finally {
    await new Promise(resolve => raw.end(resolve));
  }
}

/** Copilot holds a session's lock a moment after its CLI exits: a turn that starts at once on the same
 * session (one sent back for its missing form) is refused with this, and goes on once the lock is free. */
const HELD = /Session ownership handshake is already held/;

export const callAgent: CallAgent = Object.assign(async (request: AgentRequest): Promise<AgentResult> => {
  for (let tries = 1; ; tries++) {
    const result = await once(request);
    if (result.completed || result.usageWriteFailed || tries >= 10 || request.signal?.aborted || !HELD.test(result.error ?? '')) return result;
    await new Promise(resolve => setTimeout(resolve, 3000));
    if (request.signal?.aborted || request.canRetry?.() === false) return result;
  }
}, {
  /** Ends every CLI kept under a key that starts with `prefix`, and all they started. */
  close: async (prefix: string): Promise<void> => {
    const closing = [...live.keys()].filter(key => key.startsWith(prefix)).map(key => end(key));
    for (const [key, list] of retired) {
      if (!key.startsWith(prefix)) continue;
      retired.delete(key);
      closing.push(...list.map(entry => closeLive(entry)));
    }
    await Promise.all(closing);
  },
  interrupt: async (key: string): Promise<boolean> => {
    const kept = live.get(key);
    if (!kept || kept.cli.gone) return false;
    while (kept.conversation.editing) {
      await Promise.race([kept.conversation.editing, kept.cli.ended]);
      if (live.get(key) !== kept || kept.cli.gone) return false;
    }
    await end(key);
    return true;
  },
  steer: async (key: string, text: string): Promise<boolean> => {
    const kept = live.get(key);
    return !!kept && !kept.cli.gone && (await kept.conversation.steer?.(kept.cli, text) ?? false);
  },
  models,
});

const tokens = ({ cost_usd: _, ...counts }: Usage): Omit<Usage, 'cost_usd'> => counts;

/** A model service's refusal in its own words, which codex wraps as `unexpected status 402 Payment
 * Required: <message>, url: <its address>`; where it gave none (an empty body, a page, JSON
 * without one), its status. HTTP 402 is a service that serves no turn till it is paid; HTTP 401, one
 * that does not know who asks: the CLI's own service, one the operator signs in to, says how to;
 * another (a provider in codex's config, a proxy) is named, its key being no sign-in of the CLI's. */
function refusal(backend: Backend, error: string | null): Pick<AgentResult, 'error' | 'unpaid'> {
  const [, status, code, message = '', url = ''] = /^unexpected status ((\d{3})[^:]*): ([\s\S]*?)(?:, url: (\S*)[\s\S]*)?$/.exec(error ?? '') ?? [];
  if (!status) return { error };
  const said = /^(?:Unknown error)?$|^[<{[]/.test(message.trim()) ? status : message.trim();
  const host = /^https?:\/\/([^/:]+)/.exec(url)?.[1] ?? '';
  if (code === '401' && host && !/(^|\.)(openai|chatgpt)\.com$/.test(host)) return { error: `${said} (${status} from the model service at ${host}).` };
  if (code === '401') return { error: `${said}. ${backend} is not signed in, or its sign-in has expired: ${SIGN_IN[backend]}, then send the message again.` };
  return { error: said, ...code === '402' ? { unpaid: true } : {} };
}
