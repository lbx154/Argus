// An assignment fixes the target. Only the installed checker or the reviewing role can
// establish it. A task may stop without establishing anything.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { packsHome, purpose, SKILL } from './prompts.js';
import { under } from './serve/files.js';
import type { Claim } from './types.js';
import type { Task } from './store.js';

export interface Receipt {
  id: string;
  statementHash: string;
  inputHash: string;
  artifactHash: string;
  contentHash: string;
  method: string;
  outcome: 'pending' | 'returned' | 'accepted' | 'unestablished';
  detail: string;
}

export interface Assignment extends Claim {
  request: string;
  receipt?: Receipt;
  rejected: string[];
  /** A letter can itself be the work submitted for review. */
  submission?: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Only operator-installed packs can supply a verifier. Never run a command from a role. */
function verifier(home: string, name: string) {
  const dir = join(packsHome(home), name);
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.') || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(join(dir, SKILL), { throwIfNoEntry: false })?.isFile()) return;
  const check = purpose(dir, 'verify');
  if (!check || !/^[\w-]+\.py$/.test(check) || !lstatSync(join(dir, check), { throwIfNoEntry: false })?.isFile()) return;
  return { dir, check, checkpoint: purpose(dir, 'checkpoint'), finish: purpose(dir, 'finish'),
    use: purpose(dir, 'targets'), guidance: purpose(dir, 'attempts'), env: purpose(dir, 'verify_env').split(/\s+/) };
}

export function reminders(home: string, method: string) {
  const pack = verifier(home, method);
  return pack && { checkpoint: pack.checkpoint, finish: pack.finish };
}

export function checks(home: string): Record<string, string> {
  return Object.fromEntries(readdirSync(packsHome(home)).flatMap(name => {
    const pack = verifier(home, name);
    return pack?.use ? [[name, pack.use]] : [];
  }));
}

/** Check exactly the bytes sent to the verifier. Reject aliases, non-text, links and special files. */
function read(root: string, path: string): string | undefined {
  try {
    const file = under(root, path);
    if (!file) return;
    const requested = resolve(realpathSync.native(root), path);
    // An absolute input can use the spelling of the mount, but its name within it must still match.
    if (file.file !== requested && relative(root, requested).split(sep).join('/') !== file.path) return;
    const expected = lstatSync(file.file, { bigint: true });
    if (!expected.isFile()) return;
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(file.file, flags);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4n * 1024n * 1024n || stat.ino !== expected.ino) return;
      if (stat.dev !== expected.dev) {
        if (process.platform !== 'win32') return;
        // Windows can report different volume IDs by path and by handle. Compare handles.
        const current = openSync(file.file, flags);
        try {
          const entry = fstatSync(current, { bigint: true });
          if (entry.dev !== stat.dev || entry.ino !== stat.ino) return;
        } finally { closeSync(current); }
      }
      if (realpathSync.native(file.file) !== file.file) return;
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** Capture at dispatch, where the backend knows all the authorized read-only mounts. */
export function captureInput(claim: Claim, roots: string[]): void {
  for (const root of isAbsolute(claim.source) ? roots : roots.slice(0, 1)) {
    const input = read(root, claim.source);
    if (input !== undefined) { claim.input = input; return; }
  }
}

function receipt(id: string, claim: Assignment, text: string | undefined): Receipt {
  const statementHash = hash(claim.statement);
  const inputHash = hash(JSON.stringify([claim.request, claim.source, claim.input]));
  const artifactHash = text === undefined ? '' : hash(text);
  const contentHash = hash(JSON.stringify({ artifact: claim.artifact, artifact_hash: artifactHash, claim_id: id,
    input_hash: inputHash, method: claim.method, statement: claim.statement, statement_hash: statementHash }));
  return { id, method: claim.method, statementHash, inputHash, artifactHash, contentHash, outcome: 'pending', detail: '' };
}

function verify(home: string, claim: Assignment, text: string, signal?: AbortSignal): Promise<{ pass: boolean; detail: string }> {
  const pack = verifier(home, claim.method);
  if (!pack) return Promise.resolve({ pass: false, detail: 'The assigned verifier is unavailable.' });
  return new Promise(resolve => {
    // As with setup, this entry point is trusted pack code. It must isolate all untrusted work.
    const python = process.platform === 'win32' ? 'python.exe' : 'python3';
    const child = execFile(python, ['-I', pack.check], {
      cwd: pack.dir, timeout: 360_000, maxBuffer: 64 * 1024, signal,
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...Object.fromEntries(pack.env.filter(key => key).map(key => [key, process.env[key]])) },
    }, (error, out, err) => {
      const result = out.trim();
      resolve({ pass: !error && result.startsWith('PASS '), detail: result || err.trim() || error?.message || 'No verifier verdict.' });
    });
    child.stdin!.on('error', () => { /* a verifier that exits early is reported by execFile */ });
    child.stdin!.end(JSON.stringify({ request: claim.request, statement: claim.statement, input: claim.input, candidate: text }));
  });
}

export function claimPrompt(home: string, task: Task): string {
  const claim = task.claim;
  if (!claim) return '';
  const result = claim.receipt;
  const target = `Assigned claim ${task.id} (${claim.method}) — ${claim.statement}\nInput: ${claim.source || 'request'}. Deliver: ${claim.artifact || 'your letter'}.`;
  if (task.holder === 'reviewer' && result?.outcome === 'pending') {
    return [target, 'Read the exact statement and this evidence independently. Send acceptance to the giver only if fully supported. Include exactly one standalone decision line:',
      `ACCEPT ${task.id} ${result.contentHash}`, `or, for a gap, send the Engineer a specific repair with this line:\nRETURN ${task.id} ${result.contentHash}`].join('\n');
  }
  return [target, result?.outcome === 'returned' && `Argus returned this candidate. ${result.detail} Change the evidence or approach. Repeating the same submission ends this claim unestablished.`,
    claim.method === 'review' ? 'Send the finished evidence to the Reviewer for a decision on this statement.' : verifier(home, claim.method)?.guidance].filter(Boolean).join('\n');
}

/** Decide the next holder from the actual evidence. A consultation never enters this path. */
export async function assess(home: string, workdir: string, task: Task, letter: string, to: string, signal?: AbortSignal): Promise<Receipt> {
  const claim = task.claim!;
  const review = task.holder === 'reviewer';
  if (!review && !claim.artifact) claim.submission = letter;
  const candidate = () => claim.artifact ? read(workdir, claim.artifact) : claim.submission;
  const text = candidate();
  const result = receipt(task.id, claim, text);
  const previous = claim.receipt;
  if (claim.rejected.includes(result.contentHash)) {
    result.outcome = 'unestablished';
    result.detail = 'Same evidence submitted again. ' + (previous?.detail || 'No independent acceptance.');
  } else if (claim.source && claim.input === undefined) {
    result.outcome = 'unestablished';
    result.detail = 'Original input was unavailable at dispatch. Supply the original file before retrying.';
  } else if (!text?.trim()) {
    result.detail = 'Missing, empty or unreadable result. Submit a regular UTF-8 file in the workspace (up to 4 MiB).';
  } else if (claim.method === 'review') {
    if (!review) return result;
    if (previous?.outcome !== 'pending' || previous.contentHash !== result.contentHash) {
      result.detail = 'The statement or evidence changed since submission. Submit the new version for review.';
      // Unseen bytes still need their first review.
      result.outcome = 'returned';
      return result;
    }
    const lines = letter.split(/\r?\n/).filter(line => /^(ACCEPT|RETURN)\b/.test(line));
    if (to === task.from && lines.length === 1 && lines[0] === `ACCEPT ${task.id} ${result.contentHash}`) {
      result.outcome = 'accepted';
      result.detail = 'Reviewer accepted the submitted statement and evidence.';
    } else result.detail = 'Missing independent acceptance of this exact submission. See the Reviewer’s letter.';
  } else {
    const verdict = await verify(home, claim, text, signal);
    if (candidate() !== text) {
      result.outcome = 'returned';
      result.detail = 'Result changed during verification. Resubmit the final bytes.';
      return result;
    }
    result.detail = verdict.detail;
    if (verdict.pass) result.outcome = 'accepted';
  }
  if (result.outcome === 'pending') {
    result.outcome = 'returned';
    claim.rejected.push(result.contentHash);
  }
  return result;
}

export function verdict(task: Task): string {
  if (!task.claim) return '';
  const r = task.claim.receipt;
  return `\n\nArgus decision on ${task.id} (${JSON.stringify(task.claim.statement)}): ${r?.outcome === 'accepted' ? 'established' : 'NOT ESTABLISHED'}. ${r?.detail || 'No independent acceptance.'}`;
}
