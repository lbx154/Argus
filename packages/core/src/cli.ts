#!/usr/bin/env node
// `argus`: the web cockpit, where projects are started, talked to and followed. The work of its
// projects runs in this process.
import { randomBytes } from 'node:crypto';
import { seed } from './starter.js';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { callAgent } from './agent/call.js';
import { notInstalled, startSandbox, UNSANDBOXED_WARNING, unsandboxedReason } from './agent/sandbox.js';
import { serve } from './serve/index.js';
import { add, catalog, installed, remove } from './packs.js';
import { Store } from './store.js';
import { BACKENDS, type Backend } from './types.js';

const USAGE = `Usage: argus [--host H] [--port N] [--preview-url URL] [--backend codex|claude|copilot|pi] [--model M] [--web DIR] [--allow-unsandboxed] [--version]
       argus skills [add|remove <name>]
Serves the web cockpit on 127.0.0.1, or on --host (0.0.0.0: every network), at the address it prints.
Local previews use <identifier>.localhost on the browser-facing cockpit port.
LAN/mobile previews fall back to port + 1 with shared preview storage.
--preview-url is an HTTP(S) origin template, e.g. https://js-trial1-*.argusbot.cn.
Its entire hostname namespace is static-only; the cockpit hostname must be outside it.
Forwarding must preserve Host and Origin.
The team works through the --backend CLI (codex unless chosen), which must be installed and signed in.
Linux: --allow-unsandboxed or ARGUS_ALLOW_UNSANDBOXED=1 permits this launch only if the bubblewrap probe fails.
In that case Argus provides no file or process isolation for roles. Use only with trusted projects and tools.
Work stops when this process exits; the next start resumes projects that were running. Closing the browser leaves work running.
ARGUS_WEB_TOKEN: the token the cockpit asks for; unset, the one kept in the state root. ARGUS_HOME: the state root (~/.argus). ARGUS_SHARED: where the team's skills/, wiki/ and tools/ live, shared by every state root that names it (the state root itself when unset).
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '8799' },
    'preview-url': { type: 'string' },
    'allow-unsandboxed': { type: 'boolean' },
    backend: { type: 'string', default: 'codex' }, model: { type: 'string' }, web: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  } });
  if (values.help || values.version) {
    process.stdout.write(values.help ? USAGE : `${(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version}\n`);
    return;
  }
  if (positionals.length) {
    const store = new Store();
    const [command, action, name] = positionals;
    if (command !== 'skills' || positionals.length > 3) throw new Error(USAGE);
    if (!action) {
      for (const pack of await catalog()) {
        process.stdout.write(`${pack.name}\t${pack.version}\t${installed(store.home, pack.name) ?? '-'}\t${pack.description_zh ?? pack.description}\t${pack.needs.join(', ')}\n`);
      }
    } else if (name && action === 'add') await add(store.home, name);
    else if (name && action === 'remove') await remove(store.home, name);
    else throw new Error(USAGE);
    return;
  }
  const backend = values.backend as Backend;
  if (!BACKENDS.includes(backend)) throw new Error(`--backend must be one of ${BACKENDS.join(', ')}`);
  const allow = values['allow-unsandboxed'] === true || process.env.ARGUS_ALLOW_UNSANDBOXED === '1';
  delete process.env.ARGUS_ALLOW_UNSANDBOXED;
  const absent = await startSandbox(allow);
  if (unsandboxedReason) process.stderr.write(`${unsandboxedReason}\n${UNSANDBOXED_WARNING}\n`);
  if (absent.length) process.stderr.write(`Optional tools missing in the Linux sandbox include ${absent.join(', ')}. Install those needed for your project before starting work.\n`);
  const store = new Store();
  const release = store.own();
  // A new operator's library begins as the starter library; an upgrade adds only what is new to it.
  const given = seed(store.home);
  if (given.length) process.stdout.write(`Added to your skills, wiki and tools from the starter library: ${given.join(', ')}\n`);
  // Always a token: the roles' sandbox shares this machine's network, so the cockpit's address
  // alone must not let a role, or a page the operator visits, start work.
  const configured = process.env.ARGUS_WEB_TOKEN;
  const token = configured?.trim() ? configured : kept(join(store.home, 'web-token'));
  store.chief({ backend, model: values.model ?? null });
  const served = await serve({
    store, callAgent, backend, model: values.model ?? null, host: values.host, port: Number(values.port), token,
    ...(values['preview-url'] !== undefined ? { previewUrl: values['preview-url'] } : {}),
    web: resolve(values.web ?? fileURLToPath(new URL('../web', import.meta.url))),
  }).catch((error: unknown) => { release(); throw error; });
  const stop = (): void => { void served.close().finally(release); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  process.stdout.write(`Argus is at ${served.url}/?token=${encodeURIComponent(token)}\n`);
  process.stdout.write('Work stops when this process exits; the next start resumes projects that were running. Closing the browser leaves work running.\n');
  const missing = notInstalled(backend);
  if (missing) process.stdout.write(`${missing}, then sign in to it.\n`);
}

/** The token made on the first start and kept, so a restart leaves the open pages signed in. The
 * sandbox shows the roles a private state root, without it. */
function kept(file: string): string {
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved) return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const token = randomBytes(16).toString('hex');
  const dir = mkdtempSync(`${file}.`);
  try {
    const temp = join(dir, 'token');
    writeFileSync(temp, token, { mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return token;
}

main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
