// A pack may need tools before its roles can work with it: a toolchain, a verifier, a checker. Its
// SKILL.md says so in its front matter (`setup: setup/install`), and Argus runs that script once for
// each version of the pack, as the operator who installed it, outside the sandbox. The script installs
// into ARGUS_PACK_HOME, a folder of the pack's own, and writes there `env`: KEY=VALUE lines that every
// role's commands then get, in which ${ARGUS_PACK_HOME}, ${WORKSPACE} (the project's workdir) and ${PATH}
// stand for what they say. The host PATH takes precedence over pack-local additions, and the env file
// cannot set loader or shell startup variables. The sandbox holds the folder at the same path, writable to a role
// that writes. Only packs the operator installed have their setup run; the team's own skills never do.

import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { packsHome, purpose, SKILL } from './prompts.js';

/** A pack whose SKILL.md names a setup script, and how its setup stands. */
export interface PackSetup {
  name: string;
  version: string;
  /** ARGUS_PACK_HOME: where the setup installs, and its `env`, `setup.log` and state are kept. */
  home: string;
  state: 'ready' | 'failed' | 'pending';
  /** The setup's output, kept for the operator and the roles to read. */
  log: string;
}

const READY = '.ready';
const FAILED = '.failed';
const safe = (part: string): string => part.replace(/[^A-Za-z0-9._-]/g, '_') || '_';

/** The operator's installed packs that name a setup script, and how each one's setup stands now. */
export function packSetups(home: string): (PackSetup & { script: string })[] {
  const root = packsHome(home);
  return readdirSync(root).flatMap(name => {
    const dir = resolve(root, name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory() || !existsSync(resolve(dir, SKILL))) return [];
    const setup = purpose(dir, 'setup');
    if (!setup) return [];
    const script = resolve(dir, setup);
    // The script is the pack's own file, never one outside it.
    if (relative(dir, script).startsWith('..')) return [];
    const version = purpose(dir, 'version') || '0';
    const packHome = resolve(home, 'pack-homes', safe(name), safe(version));
    const state = existsSync(join(packHome, READY)) ? 'ready' : existsSync(join(packHome, FAILED)) ? 'failed' : 'pending';
    return [{ name, version, home: packHome, script, state, log: join(packHome, 'setup.log') }];
  });
}

/** The setups under way in this process, by pack home. */
const running = new Map<string, Promise<void>>();

/** Runs every installed pack's setup that has not run for its version, one pack at a time, each
 * once in this process; resolves with every setup as it then stands. A failed one is tried again
 * when Argus next starts. */
export async function prepare(home: string): Promise<PackSetup[]> {
  for (const pack of packSetups(home)) {
    if (pack.state === 'ready') continue;
    if (pack.state === 'failed' && !running.has(pack.home)) continue;
    let going = running.get(pack.home);
    if (!going) {
      going = install(pack);
      running.set(pack.home, going);
    }
    await going;
  }
  return packSetups(home).map(({ script: _, ...pack }) => pack);
}

/** A failed setup is tried once more, by the next process. */
export function forgetFailures(home: string): void {
  for (const pack of packSetups(home)) if (pack.state === 'failed') rmSync(join(pack.home, FAILED), { force: true });
}

function install(pack: PackSetup & { script: string }): Promise<void> {
  mkdirSync(pack.home, { recursive: true });
  rmSync(join(pack.home, FAILED), { force: true });
  const log = openSync(pack.log, 'w');
  // A script the store kept without its executable bit runs with the interpreter its #! line names.
  let executable = process.platform !== 'win32' || /\.(cmd|bat|exe)$/i.test(pack.script);
  if (executable) try { accessSync(pack.script, constants.X_OK); } catch { executable = false; }
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(readFileSync(pack.script, 'utf8').split(/\r?\n/)[0] ?? '');
  const named = shebang ? (shebang[1]!.endsWith('/env') && shebang[2] ? [shebang[2]] : [shebang[1]!, ...shebang[2] ? [shebang[2]] : []]) : ['/bin/sh'];
  const interpreter = process.platform === 'win32' && named[0]!.startsWith('/') ? basename(named[0]!) : named[0]!;
  const [command, args] = executable ? [pack.script, []] : [interpreter, [...named.slice(1), pack.script]];
  return new Promise<void>(done => {
    const child = spawn(command, args, {
      cwd: resolve(pack.script, '..'), stdio: ['ignore', log, log],
      env: { ...process.env, ARGUS_PACK_HOME: pack.home, ARGUS_PACK_DIR: resolve(pack.script, '..'), ARGUS_PACK_NAME: pack.name, ARGUS_PACK_VERSION: pack.version },
    });
    const end = (ok: boolean, why: string): void => {
      closeSync(log);
      writeFileSync(join(pack.home, ok ? READY : FAILED), `${new Date().toISOString()} ${why}\n`);
      done();
    };
    child.once('error', error => end(false, String(error)));
    child.once('exit', (code, signal) => end(code === 0, signal ? `signal ${signal}` : `exit ${code}`));
  });
}

/** What the installed packs still miss in a project whose work comes to rest. A pack whose work has stages of
 * its own names a Python script in its front matter (`at_rest: checks/at_rest.py`); as with setup it is trusted
 * pack code, run outside the sandbox, so it only reads the workspace. It gets `workspace` and `request` as JSON on
 * stdin; exit 0 says the work is finished or not the pack's, exit 1 prints what is missing. A script that cannot
 * say either counts as unfinished: silence must not look like success. Empty when nothing is missing. */
export async function unfinished(home: string, workspace: string, request: string, signal?: AbortSignal): Promise<string> {
  const said = await Promise.all(packSetups(home).filter(pack => pack.state === 'ready').map(pack => {
    const dir = resolve(packsHome(home), pack.name);
    const check = purpose(dir, 'at_rest');
    const script = resolve(dir, check);
    if (!check || relative(dir, script).startsWith('..')) return '';
    return new Promise<string>(done => {
      const child = execFile(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', script], {
        cwd: dir, timeout: 120_000, maxBuffer: 1024 * 1024, signal,
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ARGUS_PACK_HOME: pack.home },
      }, (error, out, err) => {
        const missing = out.trim().slice(0, 4000);
        done(!error ? '' : `The ${pack.name} pack's check: ${error.code === 1 && missing ? missing
          : `it could not tell whether the work is finished. ${(err.trim() || error.message).slice(-600)}`}`);
      });
      child.stdin!.on('error', () => { /* a script that exits early is reported by execFile */ });
      child.stdin!.end(JSON.stringify({ workspace, request }));
    });
  }));
  return said.filter(Boolean).join('\n');
}

// The pack home is writable by roles. Its env file must not change how a later process starts.
const STARTUP_ENV = /^(?:(?:LD_|DYLD_|GIT_).*|GLIBC_TUNABLES|NODE_(?:OPTIONS|PATH)|PYTHON(?:HOME|PATH|STARTUP|USERBASE)|BASH_ENV|BASHOPTS|SHELLOPTS|ENV|ZDOTDIR|HOME|USERPROFILE|PATHEXT|COMSPEC|ARGUS_ALLOW_UNSANDBOXED)$/i;

/** The variables a ready pack wrote for `workspace`. A pack can add its own directories to PATH. */
export function packEnv(packs: PackSetup[], workspace: string, base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pack of packs.filter(pack => pack.state === 'ready')) {
    let text: string, root: string;
    try {
      root = realpathSync.native(pack.home);
      text = readFileSync(join(root, 'env'), 'utf8');
    } catch { continue; }
    for (const line of text.split('\n')) {
      const [, key, value] = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line) ?? [];
      if (!key || STARTUP_ENV.test(key)) continue;
      const path = env.PATH ?? base.PATH ?? '';
      const expanded = value!.replace(/^"(.*)"$/, '$1')
        .replaceAll('${ARGUS_PACK_HOME}', () => pack.home).replaceAll('${WORKSPACE}', () => workspace).replaceAll('${PATH}', () => path);
      if (key.toUpperCase() !== 'PATH') { env[key] = expanded; continue; }
      const additions = expanded.split(delimiter).flatMap(dir => {
        if (!isAbsolute(dir)) return [];
        try {
          const real = realpathSync.native(dir);
          const rest = relative(root, real);
          if (rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest) || !statSync(real).isDirectory()) return [];
          return [real];
        } catch { return []; }
      });
      if (additions.length) env.PATH = [...new Set([...path.split(delimiter).filter(Boolean), ...additions])].join(delimiter);
    }
  }
  return env;
}
