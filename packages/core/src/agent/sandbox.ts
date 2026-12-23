// How an agent CLI starts and what it may see: under bubblewrap, the workdir and the directories
// its call is given, system software, the CLI itself, and a private home per workdir into which
// only the CLI's login and settings are brought. The operator may register more environment values.

import { execFile } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { argusHome } from '../store.js';
import { credentials } from '../credentials.js';
import type { AgentRequest, Backend } from '../types.js';


const NAMESPACES = ['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-uts', '--unshare-ipc'];
let bwrap: Promise<string[]> | undefined;
let probedLauncher: string | undefined;
class SandboxProbeError extends Error {
  constructor(readonly reason: string) { super(`${reason} Linux roles require a working bwrap.`); }
}
export const UNSANDBOXED_WARNING = 'WARNING — Argus is running unsandboxed. Argus provides no file or process isolation for roles, including resumed work. Only run trusted projects.';
/** Set only at CLI startup, before loading projects, packs or saved credentials. */
export let unsandboxedReason: string | undefined;

function bubblewrapPath(): string {
  const found = which('bwrap');
  if (!found) throw new SandboxProbeError('Bubblewrap probe failed (bwrap is not installed on PATH).');
  return real(found);
}

export async function startSandbox(allowUnsandboxed: boolean): Promise<string[]> {
  try { return await checkSandbox(); }
  catch (error) {
    if (!(error instanceof SandboxProbeError)) throw error;
    if (!allowUnsandboxed) throw new Error([
      error.message,
      'Install the bubblewrap package and make bwrap available on PATH. For timeouts, check system load and retry.',
      'Ask your administrator to check unprivileged user namespaces, or use a host or container that supports bubblewrap.',
      'For trusted work only, --allow-unsandboxed or ARGUS_ALLOW_UNSANDBOXED=1 permits this launch with no file or process isolation for roles.',
    ].join('\n'));
    unsandboxedReason = error.reason;
    return [];
  }
}

/** Share one launch probe. Its result lists optional commands missing from the sandbox. */
export function checkSandbox(): Promise<string[]> {
  if (process.platform !== 'linux') return Promise.resolve([]);
  return bwrap ??= new Promise<string[]>((resolve, reject) => {
    // Binding / recursively also remounts unrelated host filesystems. Exercise the role's
    // namespaces and Node with system software alone, before opening a project or its login.
    const executable = bubblewrapPath();
    const child = execFile(executable, [
      ...NAMESPACES, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      ...SYSTEM.flatMap(path => ['--ro-bind-try', path, path]), ...runtimeTools(process.env.PATH),
      '--', '/bin/sh', '-ec', `
        for tool do command -v "$tool" >/dev/null || echo "$tool"; done
        found=
        for solver in minisat cryptominisat5 cadical kissat z3; do
          if command -v "$solver" >/dev/null; then found=yes; break; fi
        done
        test -n "$found" || echo 'SAT solver'
        exec node --version
      `, 'argus', 'git', 'python3', 'rg', 'g++', 'lean', 'gp',
    ], { env: { PATH: process.env.PATH } }, (error, stdout, stderr) => {
      clearTimeout(timer);
      const missing = stdout.trim().split(/\r?\n/);
      if (!error && missing.pop() === process.version) {
        probedLauncher = executable;
        return resolve(missing);
      }
      const why = error?.code === 'ENOENT' ? 'bwrap is not installed on PATH' : stderr.trim() || error?.code || 'Node did not start';
      reject(new SandboxProbeError(`Bubblewrap probe failed (${why}).`));
    });
    // Namespace teardown can keep pipes open long after bwrap exits. Once it exited
    // successfully AND we have the final line, execFile already has the entire report.
    let report = '\n';
    const finish = (): void => {
      if (child.exitCode === 0 && report.endsWith(`\n${process.version}\n`)) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    };
    child.stdout?.on('data', chunk => { report += chunk; finish(); });
    child.once('exit', finish);
    // Do not wait on the pipes of a process stuck in a kernel wait.
    const timer = setTimeout(() => {
      reject(new SandboxProbeError('Bubblewrap probe timed out after 10 seconds.'));
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }, 10_000);
  });
}

/** A failed Linux probe rejects calls unless the operator already accepted that failure at startup. */
export async function sandboxed(): Promise<boolean> {
  if (unsandboxedReason) return false;
  await checkSandbox();
  return process.platform === 'linux';
}

const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };
const read = (path: string): string => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
const within = (path: string, dir: string): boolean => {
  const rest = relative(dir, path);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};
const depth = (path: string): number => path.split(sep).filter(Boolean).length;
const outermost = (paths: string[]): string[] => [...new Set(paths)].sort((a, b) => depth(a) - depth(b))
  .reduce<string[]>((kept, path) => kept.some(outer => within(path, outer)) ? kept : [...kept, path], []);
/** A path as the CLI may name it: as given and resolved. */
const namedAs = (path: string): string[] => [...new Set([resolve(path), real(path)])];

function which(name: string): string | null {
  // Windows finds a command by the extensions PATHEXT lists.
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const candidates = name.includes(sep) ? [name]
    : (process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => extensions.map(extension => join(dir, name + extension)));
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); if (isFile(candidate)) return candidate; } catch { /* not this one */ }
  }
  return null;
}

const INSTALL: Record<Backend, string> = {
  codex: 'npm install -g @openai/codex@latest',
  claude: 'npm install -g @anthropic-ai/claude-code',
  copilot: 'npm install -g @github/copilot',
  pi: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
};

/** How the operator signs a backend's CLI in. */
export const SIGN_IN: Record<Backend, string> = {
  codex: 'run `codex login` in a terminal',
  claude: 'run `claude` in a terminal, then `/login`',
  copilot: 'run `copilot login` in a terminal',
  pi: 'run `pi` in a terminal, then `/login`',
};

/** Why a call could not start its CLI, when it is not on PATH: with how to install it. */
export function notInstalled(backend: Backend): string | null {
  return which(backend) ? null : `${backend} is not installed (not found on PATH). Install it with: ${INSTALL[backend]}`;
}

/** How to start the CLI `name` with no shell. On Windows npm installs it as a .cmd shim, which only
 * cmd.exe runs, reparsing every argument: the shim's target is run instead, a script by this node. */
export function launcher(name: string): string[] {
  const found = which(name);
  if (!found || !/\.(cmd|bat)$/i.test(found)) return [found ?? name];
  const target = [...read(found).matchAll(/"%~?dp0%?\\([^"]+)"/g)].at(-1)?.[1];
  if (!target) return [found];
  const file = join(dirname(found), target);
  return /\.(exe|com)$/i.test(file) ? [file] : [process.execPath, file];
}

/** The login files the CLI refreshes, the settings it only reads, the variables it signs in with, and
 * those its settings set, which it reads from there at each start: not from Argus's own environment,
 * where they stay as they were when Argus started though the file changes (a token rotated). */
function cliSetup(backend: Backend): { login: string[]; settings: string[]; signsInWith: (name: string) => boolean; setInSettings?: Set<string> } {
  if (backend === 'claude') {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    let set = new Set<string>();
    try { set = new Set(Object.keys((JSON.parse(read(join(dir, 'settings.json')) || '{}') as { env?: Record<string, unknown> }).env ?? {})); }
    catch { /* settings it cannot read set nothing */ }
    return {
      login: [join(dir, '.credentials.json')], settings: [join(dir, 'settings.json'), join(dir, 'CLAUDE.md')],
      signsInWith: name => name.startsWith('ANTHROPIC_') || name === 'CLAUDE_CODE_OAUTH_TOKEN', setInSettings: set,
    };
  }
  if (backend === 'copilot') {
    const dir = process.env.COPILOT_HOME || join(homedir(), '.copilot');
    return {
      // The standalone copilot runs from the package it unpacked into ~/.cache/copilot.
      login: [join(dir, 'config.json')],
      settings: [join(dir, 'settings.json'), join(dir, 'permissions-config.json'), join(homedir(), '.cache', 'copilot')],
      // Not the GH_TOKEN or GITHUB_TOKEN it also takes: those are git's and gh's.
      signsInWith: name => name.startsWith('COPILOT_'),
    };
  }
  if (backend === 'pi') {
    const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
    return {
      login: [join(dir, 'auth.json')], settings: [join(dir, 'models.json'), join(dir, 'settings.json')],
      // Pi reaches many providers, each with its own key.
      signsInWith: name => name.endsWith('_API_KEY') || name.startsWith('ANTHROPIC_'),
    };
  }
  const dir = process.env.CODEX_HOME || join(homedir(), '.codex');
  const config = read(join(dir, 'config.toml'));
  // A setting's string, in TOML's quotes, double or single.
  const values = (keys: string): string[] => [...config.matchAll(new RegExp(`^\\s*(?:${keys})\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'gm'))]
    .map(([, double, single]) => (double ?? single)!);
  // Files the config names for codex to read before its first turn; one missing fails the call.
  const named = values('model_catalog_json|model_instructions_file|experimental_compact_prompt_file|experimental_instructions_file')
    .map(value => value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(dir, value));
  const keys = new Set(['OPENAI_API_KEY', 'CODEX_API_KEY', ...values('env_key')]);
  return {
    login: [join(dir, 'auth.json')], settings: [join(dir, 'config.toml'), join(dir, 'AGENTS.md'), ...named],
    signsInWith: name => keys.has(name),
  };
}

/** The CLI's login environment and the operator's registrations; other credentials and ambient git overrides stay out. */
export function agentEnv(backend: Backend): Record<string, string> {
  const { signsInWith, setInSettings } = cliSetup(backend);
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || setInSettings?.has(name)) continue;
    if (signsInWith(name) || !/^(GH_|GITHUB_|GIT_)|^SSH_AUTH_SOCK$|TOKEN|SECRET|KEY/i.test(name)) kept[name] = value;
  }
  const env = { ...kept, ...credentials() };
  delete env.ARGUS_ALLOW_UNSANDBOXED;
  return env;
}

/** Where agents working in `cwd` keep `path`, a file of their home or of Argus's. */
export function privatePath(path: string, cwd: string): string {
  const workdir = encodeURIComponent(real(cwd)).replace(/%/g, '=');
  return join(real(argusHome()), 'sandbox', workdir, real(path));
}

/** An npm-installed CLI needs the node_modules it was installed into; anything else is one file. */
function installRoot(executable: string): string {
  const parts = executable.split(sep);
  const at = parts.indexOf('node_modules');
  return at >= 0 && at < parts.length - 1 ? parts.slice(0, at + 1).join(sep) : executable;
}

/** The interpreter a script's `#!` line names, e.g. node. */
function interpreter(executable: string): string[] {
  const head = Buffer.alloc(256);
  let line = '';
  try { const fd = openSync(executable, 'r'); line = head.toString('utf8', 0, readSync(fd, head)).split('\n')[0]!; closeSync(fd); } catch { return []; }
  let words = line.startsWith('#!') ? line.slice(2).trim().split(/\s+/) : [];
  if (words[0] && basename(words[0]) === 'env') words = words.slice(1).filter(word => !word.startsWith('-'));
  const found = words[0] ? which(words[0]) : null;
  return found ? [real(found)] : [];
}

/** A linked worktree's repository, whose history it reads but never edits. */
function gitCommonDir(cwd: string): string[] {
  const pointer = /^gitdir:\s*(.+)$/m.exec(read(join(cwd, '.git')))?.[1];
  if (!pointer) return [];
  const gitdir = resolve(cwd, pointer.trim());
  const common = read(join(gitdir, 'commondir')).trim();
  return [common ? resolve(gitdir, common) : gitdir];
}

const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/sys'];
/** Elan's proxy needs its home. Use only an already installed toolchain, without exposing
 * the proxy's settings or running a host installer on a project's lean-toolchain file. */
function leanRoot(): string | undefined {
  const lean = which('lean');
  if (!lean) return;
  const elan = real(process.env.ELAN_HOME || join(homedir(), '.elan'));
  const versions = join(elan, 'toolchains');
  let root = dirname(dirname(real(lean)));
  if (root === elan) {
    const selected = process.env.ELAN_TOOLCHAIN || /^default_toolchain\s*=\s*"([^"]+)"/m.exec(read(join(elan, 'settings.toml')))?.[1];
    if (!selected) return;
    root = join(versions, selected.replaceAll('/', '--').replaceAll(':', '---'));
  }
  if (dirname(root) === versions && real(root) === root && isFile(join(root, 'lib', 'lean', 'Init.olean'))) return root;
  return;
}

/** Only the runtime files, read-only. Keep the rest of the host's installation and home private. */
function runtimeTools(path: string | undefined): string[] {
  const args = ['--ro-bind', real(process.execPath), '/run/argus/bin/node'];
  const solver = which('z3');
  if (solver && solver === real(solver)) args.push('--ro-bind', solver, '/run/argus/bin/z3');
  const lean = leanRoot();
  if (lean) {
    for (const part of ['lib', 'bin/lean', 'bin/lake', 'bin/cadical']) {
      const file = join(lean, part);
      if (file === real(file)) args.push('--ro-bind-try', file, file);
    }
  }
  return [...args, '--setenv', 'PATH', ['/run/argus/bin', lean && join(lean, 'bin'), path].filter(Boolean).join(delimiter)];
}

/** `argv` under bubblewrap, seeing only what the call is given. */
export function confine(argv: string[], request: AgentRequest, temp?: string): string[] {
  const [name, ...args] = argv;
  const found = which(name!);
  const executable = found ? real(found) : name!;
  const { login, settings } = cliSetup(request.backend);
  const cwd = resolve(request.cwd);
  const given = [cwd, ...request.readDirs ?? [], ...request.writeDirs ?? []].map(path => resolve(path));
  // Writable: the workdir and the directories given to write, to a role that writes. A directory given
  // to read inside one is mounted after it, being deeper, and read-only: Argus's record stays put.
  const writes = request.access === 'write' ? [cwd, ...request.writeDirs ?? []].map(path => resolve(path)) : [];
  // Files and directories the arguments name, such as the schema or extension a call writes.
  const passed = args.filter(arg => isAbsolute(arg) && existsSync(arg)).map(real);
  const readable = outermost([
    ...SYSTEM, installRoot(executable), ...interpreter(executable), ...gitCommonDir(cwd), ...passed,
    // The resolver file, where /etc/resolv.conf points outside /etc.
    ...[real('/etc/resolv.conf')].filter(target => target !== '/etc/resolv.conf' && isFile(target)),
  ]).filter(path => !given.some(dir => within(path, real(dir))));
  // (source, target, writable): deeper mounts cover shallower ones, and at equal depth a
  // private copy covers the real directory.
  const mounts: Array<[string, string, boolean]> = readable.map(path => [path, path, false]);
  for (const dir of outermost([homedir(), argusHome(), ...[...login, ...settings].map(dirname)].map(real))) {
    const copy = privatePath(dir, cwd);
    mkdirSync(copy, { recursive: true, mode: 0o700 });
    mounts.push(...namedAs(dir).map((target): [string, string, boolean] => [copy, target, true]));
  }
  // What a role downloads (a model, a package, a browser) the next project's roles find: they share
  // one cache, npm's too, Argus's own, not the machine's, which may hold its owner's tokens. So one project
  // reads what another left there, a token a CLI saves in its cache among it: projects are their
  // operator's alike, and none of them reaches the machine's.
  const cache = join(real(argusHome()), 'cache');
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  mounts.push(...namedAs(join(homedir(), '.cache')).map((target): [string, string, boolean] => [cache, target, true]));
  const bind = (path: string, writable: boolean): void => {
    mounts.push(...namedAs(path).map((target): [string, string, boolean] => [real(path), target, writable]));
  };
  for (const file of login) bind(file, true);
  for (const file of settings) bind(file, false);
  // A directory inside one mounted alike is reached through it, not mounted again: a mount point
  // cannot be deleted from inside, and a task's worktree is the task's to delete.
  for (const dir of given) {
    const writable = writes.includes(dir);
    if (!given.some(outer => outer !== dir && within(dir, outer) && writes.includes(outer) === writable)) bind(dir, writable);
  }
  for (const dir of request.protectDirs ?? []) {
    const target = resolve(dir);
    if (target !== cwd && existsSync(target)) bind(target, false);
  }
  const ordered = [...new Map(mounts.map(mount => [mount.join('\0'), mount])).values()]
    .sort((a, b) => depth(a[1]) - depth(b[1]) || Number(a[0] !== a[1]) - Number(b[0] !== b[1]));
  return [
    // A pack or the team's tools can set the role's PATH. Use the launcher the host checked.
    probedLauncher ?? bubblewrapPath(), ...NAMESPACES,
    '--proc', '/proc', '--dev-bind', '/dev', '/dev', '--tmpfs', '/dev/shm',
    ...temp ? ['--bind', temp, '/tmp'] : ['--tmpfs', '/tmp'],
    ...ordered.flatMap(([source, target, writable]) => [writable ? '--bind-try' : '--ro-bind-try', source, target]),
    ...runtimeTools(request.env?.PATH ?? process.env.PATH),
    // The sandbox ends with the CLI, and everything in it: a session's CLI outlives what it started.
    '--setenv', 'TMPDIR', '/tmp', '--setenv', 'XDG_CACHE_HOME', join(homedir(), '.cache'), '--setenv', 'npm_config_cache', join(homedir(), '.cache', 'npm'),
    '--chdir', cwd, '--', executable, ...args,
  ];
}
