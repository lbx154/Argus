import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { schemaErrors } from '@argus/contracts';
import { quoteTokenUsage } from '@argus/runtime';
import { formSchema, judge } from '../src/agent/handoff.js';
import { copilot } from '../src/agent/copilot.js';
import { pi } from '../src/agent/pi.js';
import { agentEnv, checkSandbox, confine, launcher, privatePath, sandboxed } from '../src/agent/sandbox.js';
import { cliEnvironment } from './helpers/cliEnvironment.js';
import { used, writing } from '../src/agent/steps.js';
import { BACKENDS, callAgent, Flow, Store, type Access, type AgentRequest, type AgentResult, type Backend, type Step } from '../src/index.js';
import { readEvents, snapshot } from '../src/serve/views.js';

// The fake CLIs stand in for every backend on PATH, installed as npm installs a node CLI: a
// link on POSIX, on Windows the .cmd shim npm writes beside it. HOME and ARGUS_HOME are the test's own.
const root = mkdtempSync(join(tmpdir(), 'argus-agent-'));
const bin = join(root, 'bin');
const work = join(root, 'work');
const home = join(root, 'home');
for (const dir of [bin, work, home]) mkdirSync(dir);
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
copyFileSync(fixture('fake-agent.mjs'), join(bin, 'fake-agent.mjs'));
for (const name of BACKENDS) {
  if (process.platform === 'win32') copyFileSync(fixture('fake-agent.cmd'), join(bin, `${name}.cmd`));
  else symlinkSync(join(bin, 'fake-agent.mjs'), join(bin, name));
}
if (process.platform !== 'win32') {
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const name of ['bwrap', 'true', 'ps']) {
    const path = launcher(name)[0]!;
    if (isAbsolute(path)) symlinkSync(path, join(bin, name));
  }
}
cliEnvironment(home, bin, join(root, 'argus'));
Object.assign(process.env, { GH_TOKEN: 'push', MY_SECRET: 'secret', ANTHROPIC_API_KEY: 'login', COPILOT_GITHUB_TOKEN: 'login' });
// Register every case synchronously. Yielding at module scope can run this hook before later cases are registered.
after(() => rmSync(root, { recursive: true, force: true }));

const usageFile = join(root, 'argus', 'usage.jsonl');
/** An Engineer's or Reviewer's form also holds its letters to other tasks, and an Engineer's its ask for a look. */
const formed = (form: string, output: unknown): unknown => output && typeof output === 'object' && !Array.isArray(output) && 'to' in output
  ? { ...output, ...(form === 'engineer' || form === 'review') && !('tell' in output) ? { tell: [] } : {},
      ...form === 'engineer' && !('look' in output) ? { look: '' } : {} } : output;
const call = async (backend: Backend, scenario: object, more: Partial<AgentRequest> = {}) => {
  assert.ok(existsSync(join(bin, process.platform === 'win32' ? `${backend}.cmd` : backend)), `Missing test CLI: ${backend}`);
  return callAgent({
    backend, role: 'engineer', form: 'engineer', cwd: work, access: 'write',
    prompt: JSON.stringify({ ...scenario, ...'output' in scenario ? { output: formed(more.form ?? 'engineer', (scenario as { output: unknown }).output) } : {} }),
    callsDir: join(root, 'argus', 'calls'), usageFile, ...more,
  });
};
const seen = (backend: Backend) => JSON.parse(readFileSync(join(work, `seen-${backend}.json`), 'utf8')) as {
  schema: { required: string[]; properties: Record<string, { type?: unknown; enum?: unknown[] }> }; env: string[]; ends?: boolean; instructions?: string; run: string; model?: string;
  steered?: string;
};
const handoff = { to: 'reviewer', letter: 'The parser reads both formats; its tests pass.\nRun npm test.', open: [], tell: [], look: '' };

test('a hand-off is a letter to one of the places its role can write to', () => {
  assert.deepEqual(schemaErrors({ to: 'done', letter: '', open: [], extra: 1 }, formSchema('engineer')), [
    'tell is required', 'look is required', 'to must be one of ["reviewer","engineer","planner","manager","operator"]', 'letter must have length >= 1', 'extra is not allowed',
  ]);
  assert.deepEqual(schemaErrors({ to: 'planner' }, formSchema('manager')), ['letter is required', 'open is required', 'task is required']);
  // A letter that hands over a result names its files; the Planner's letters hand over none.
  const report = { to: 'operator', letter: 'The report is done.', open: ['report/index.html', 'figures/a.png'], task: '' };
  assert.deepEqual(judge('manager', formSchema('manager'), report), { form: 'manager', to: 'operator', letters: ['The report is done.'], open: report.open });
  assert.deepEqual(judge('manager', formSchema('manager'), { ...report, open: [] }), { form: 'manager', to: 'operator', letters: ['The report is done.'] });
  // Only letters to the Engineer are for tasks: the Planner's question naming one is for none, so its answer finds it.
  assert.deepEqual(judge('plan', formSchema('plan'), { to: 'operator', letters: [{ letter: 'Which dataset should t1 use?', task: 't1', after: [], withdraw: false }] }),
    { form: 'plan', to: 'operator', letters: ['Which dataset should t1 use?'] });
  assert.deepEqual(judge('review', formSchema('review', 'planner'), { to: 'planner', letter: report.letter, open: report.open, tell: [] }),
    { form: 'review', to: 'planner', letters: ['The report is done.'], open: report.open });
  assert.deepEqual(schemaErrors({ to: 'engineer', letters: [{ letter: 'Parse it', after: [], task: '', withdraw: false }], open: [] }, formSchema('plan')), ['open is not allowed']);
  // A task's form offers its giver: the Planner, which never had a task the Manager gave, is not on its form.
  for (const form of ['engineer', 'review'] as const) {
    assert.deepEqual([formSchema(form, 'manager'), formSchema(form, 'planner')].map(({ properties }) => properties!.to!.enum!.includes('planner')), [false, true]);
  }
  // The Planner's letters to the Engineer open a task each, waiting for the tasks each names.
  assert.deepEqual(schemaErrors({ to: 'engineer', letters: [] }, formSchema('plan')), ['letters must have 1 or more items']);
  // A letter naming an open task is for whoever holds it.
  const plan = { to: 'engineer', letters: [{ letter: 'Train the baseline', after: [], task: '', withdraw: false }, { letter: 'Compare with it', after: ['t3'], task: '', withdraw: false },
    { letter: 'Use the newer model.', after: [], task: 't2', withdraw: false }] };
  assert.deepEqual(judge('plan', formSchema('plan'), plan), { form: 'plan', to: 'engineer', letters: ['Train the baseline', 'Compare with it', 'Use the newer model.'],
    tasks: [{ task: '', after: [] }, { task: '', after: ['t3'] }, { task: 't2', after: [] }] });
  // A letter withdrawing an open task says so; one withdrawing no task withdraws nothing.
  assert.deepEqual(judge('plan', formSchema('plan'), { to: 'engineer', letters: [{ letter: 'Done elsewhere.', after: [], task: 't2', withdraw: true }, { letter: 'Parse it', after: [], task: '', withdraw: true }] }),
    { form: 'plan', to: 'engineer', letters: ['Done elsewhere.', 'Parse it'], tasks: [{ task: 't2', after: [], withdraw: true }, { task: '', after: [] }] });
  assert.deepEqual(judge('plan', formSchema('plan'), { to: 'manager', letters: [{ letter: 'Done.', after: [], task: '', withdraw: false }] }), { form: 'plan', to: 'manager', letters: ['Done.'] });
  // A Planner letter may carry a whole campaign report (over 20,000 characters), like any other role's.
  const longReport = 'R'.repeat(25_000);
  assert.deepEqual(judge('plan', formSchema('plan'), { to: 'manager', letters: [{ letter: longReport, after: [], task: '', withdraw: false }] }),
    { form: 'plan', to: 'manager', letters: [longReport] });
  // A Planner turn with nothing to steer says nothing: an empty letter to itself, which no one is shown.
  assert.deepEqual(judge('plan', formSchema('plan'), { to: 'planner', letters: [{ letter: '', after: [], task: '', withdraw: false }] }), { form: 'plan', to: 'planner', letters: [] });
  // An empty letter to anyone else is sent back.
  assert.match(String(judge('plan', formSchema('plan'), { to: 'engineer', letters: [{ letter: ' ', after: [], task: '', withdraw: false }] })), /letter to the engineer is empty/);
  assert.deepEqual(judge('manager', formSchema('manager'), { to: 'engineer', letter: '继续现有任务，使用新模型。', task: 't1', open: [] }),
    { form: 'manager', to: 'engineer', letters: ['继续现有任务，使用新模型。'], tasks: [{ task: 't1', after: [] }] });
  // A letter that opens a task names it in its first line, the title the progress map shows.
  for (const form of ['manager', 'plan'] as const) assert.match(String(formSchema(form).properties!.to!.description), /first line names/);
  assert.doesNotMatch(String(formSchema('manager').properties!.to!.description), /however small: separate things asked for/);
  assert.doesNotMatch(String(formSchema('engineer').properties!.to!.description), /a task the Manager gave cannot go on as briefed/);
  // Every field is required and none other allowed: the strict shape OpenAI's structured outputs take.
  const strict = ({ properties, required, additionalProperties, items }: ReturnType<typeof formSchema>): void => {
    if (properties) assert.deepEqual([required, additionalProperties], [Object.keys(properties), false]);
    for (const inner of [...Object.values(properties ?? {}), ...items ? [items] : []]) strict(inner);
  };
  for (const form of ['manager', 'plan', 'engineer', 'review'] as const) strict(formSchema(form));
});

test('under bubblewrap a turn writes the directories it is given to write only when its role writes', { skip: process.platform !== 'linux' && 'Linux only' }, () => {
  const skills = join(root, 'argus', 'skills');
  mkdirSync(skills, { recursive: true });
  const bound = (access: Access): string | undefined => {
    const argv = confine(['codex'], {
      backend: 'codex', role: 'engineer', form: 'engineer', prompt: '', cwd: work, access, writeDirs: [skills], callsDir: '', usageFile: '',
    });
    return argv[argv.lastIndexOf(skills) - 2];
  };
  assert.deepEqual([bound('write'), bound('read')], ['--bind-try', '--ro-bind-try']);
  // Every project's roles share Argus's cache, in place of the machine's.
  const argv = confine(['codex'], { backend: 'codex', role: 'engineer', form: 'engineer', prompt: '', cwd: work, access: 'read', callsDir: '', usageFile: '' });
  const cache = join(homedir(), '.cache');
  assert.deepEqual(argv.slice(argv.indexOf(cache) - 2, argv.indexOf(cache) + 1), ['--bind-try', join(root, 'argus', 'cache'), cache]);
  assert.equal(argv[argv.indexOf('XDG_CACHE_HOME') + 1], cache);
  assert.equal(argv[argv.indexOf('npm_config_cache') + 1], join(cache, 'npm'));
});

test('under bubblewrap a native CLI can run skills with Argus’s Node in a private home', { skip: process.platform !== 'linux' && 'Linux only' }, t => {
  const original = process.execPath;
  t.after(() => { process.execPath = original; });
  const node = join(home, '.nvm', 'bin', 'node');
  mkdirSync(join(home, '.nvm', 'bin'), { recursive: true });
  writeFileSync(node, '');
  process.execPath = node;
  const argv = confine(['/bin/true'], {
    backend: 'copilot', role: 'reviewer', form: 'review', prompt: '', cwd: work, access: 'read', callsDir: '', usageFile: '',
  });
  const at = argv.indexOf(node);
  assert.deepEqual(argv.slice(at - 1, at + 2), ['--ro-bind', node, '/run/argus/bin/node']);
  assert.ok(!argv.includes(join(home, '.nvm')));
});

test('the startup probe reports tools missing on the sandbox PATH', { skip: process.platform !== 'linux' }, async () => {
  assert.deepEqual(await checkSandbox(), ['git', 'python3', 'rg', 'g++', 'lean', 'gp', 'SAT solver']);
});

test('the role uses the probed launcher even if its tools supply a different PATH', { skip: process.platform !== 'linux' }, async () => {
  await checkSandbox();
  const env = { PATH: work };
  const [command, ...args] = confine(['/bin/true'], {
    backend: 'copilot', role: 'reviewer', form: 'review', prompt: '', cwd: work, access: 'read', env, callsDir: '', usageFile: '',
  });
  assert.equal(command, fs.realpathSync(join(bin, 'bwrap')));
  const checked = spawnSync(command!, args, { cwd: work, env, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
});

test('a native shell in either role uses the running Node and sees only its project and login', async t => {
  if (!await sandboxed()) return t.skip('requires bubblewrap');
  const state = join(root, 'argus');
  const own = join(state, 'projects', 'own');
  const other = join(state, 'projects', 'other');
  const skills = join(state, 'skills');
  const legacy = join(work, 'legacy');
  for (const dir of [own, other, skills, legacy, join(home, '.copilot')]) mkdirSync(dir, { recursive: true });
  for (const file of [join(home, 'unrelated-login'), join(home, '.copilot', 'config.json'), join(state, 'web-token'),
    join(other, 'record'), join(own, 'record'), join(work, 'source')]) writeFileSync(file, 'test');
  writeFileSync(join(legacy, 'node'), '#!/bin/sh\necho v12\n', { mode: 0o755 });
  for (const access of ['read', 'write'] as const) {
    const env = { PATH: `${legacy}${delimiter}${process.env.PATH}` };
    const [file, ...args] = confine(['/bin/sh', '-ec', `
      node --version
      test -r "$HOME/.copilot/config.json" && test -r "$ARGUS_HOME/projects/own/record" || exit 11
      test ! -e "$HOME/unrelated-login" && test ! -e "$ARGUS_HOME/web-token" || exit 12
      test ! -e "$ARGUS_HOME/projects/other" && test -z "$GH_TOKEN$MY_SECRET" || exit 13
      test "$(/bin/cat source)" = test && test -n "$COPILOT_GITHUB_TOKEN" || exit 14
      if (echo bad > "$ARGUS_HOME/projects/own/record") 2>/dev/null; then exit 15; fi
      if [ "$1" = read ]; then
        if (echo bad > source) 2>/dev/null || /usr/bin/touch created 2>/dev/null || /usr/bin/touch "$ARGUS_HOME/skills/new" 2>/dev/null; then exit 16; fi
      else
        /usr/bin/touch created "$ARGUS_HOME/skills/new"
      fi
      echo ok > /tmp/check
    `, 'test', access], {
      backend: 'copilot', role: access === 'read' ? 'reviewer' : 'engineer', form: access === 'read' ? 'review' : 'engineer',
      cwd: work, access, prompt: '', env, readDirs: [own], writeDirs: [skills], callsDir: own, usageFile: '',
    });
    const result = spawnSync(file!, args, { env: { ...agentEnv('copilot'), ...env }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), process.version);
    assert.equal(readFileSync(join(work, 'source'), 'utf8'), 'test');
  }
});

test('only the selected Lean tools and the standalone solver enter the private home read-only', async t => {
  if (!await sandboxed()) return t.skip('requires bubblewrap');
  const elan = join(home, '.elan');
  const selected = join(elan, 'toolchains', 'leanprover--lean4---v4.1');
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  for (const dir of [join(elan, 'bin'), join(selected, 'bin'), join(selected, 'lib', 'lean'), join(home, 'solver')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(elan, 'settings.toml'), 'default_toolchain = "leanprover/lean4:v4.1"\n');
  writeFileSync(join(selected, 'lib', 'lean', 'Init.olean'), 'library');
  for (const file of [join(elan, 'bin', 'lean'), join(selected, 'bin', 'lean'), join(selected, 'bin', 'lake'),
    join(selected, 'bin', 'cadical'), join(home, 'solver', 'z3')]) writeFileSync(file, '#!/bin/sh\necho installed\n', { mode: 0o755 });
  for (const file of [join(elan, 'toolchains', 'other'), join(home, 'solver', 'private')]) writeFileSync(file, 'private');
  process.env.PATH = [join(elan, 'bin'), join(home, 'solver'), path].join(delimiter);
  const [file, ...args] = confine(['/bin/sh', '-ec', `
    lean; lake; cadical; z3
    test -r "$HOME/.elan/toolchains/leanprover--lean4---v4.1/lib/lean/Init.olean"
    test ! -e "$HOME/.elan/settings.toml"
    test ! -e "$HOME/.elan/toolchains/other"
    test ! -e "$HOME/solver/private"
    if (echo changed > "$(command -v lean)") 2>/dev/null; then exit 11; fi
  `], { backend: 'copilot', role: 'engineer', form: 'engineer', prompt: '', cwd: work, access: 'write', callsDir: '', usageFile: '' });
  const result = spawnSync(file!, args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), Array(4).fill('installed'));
});

test('under bubblewrap codex reads the files its config names, however the config quotes them', { skip: process.platform !== 'linux' && 'Linux only' }, t => {
  const codexHome = join(root, 'codex-home');
  mkdirSync(join(root, 'catalog'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  for (const name of ['models.json', 'prompt.md']) writeFileSync(join(root, 'catalog', name), '{}');
  writeFileSync(join(codexHome, 'config.toml'),
    `model_catalog_json = '${join(root, 'catalog', 'models.json')}'\nmodel_instructions_file = "${join(root, 'catalog', 'prompt.md')}"\n`);
  process.env.CODEX_HOME = codexHome;
  t.after(() => { delete process.env.CODEX_HOME; });
  const argv = confine(['codex'], { backend: 'codex', role: 'engineer', form: 'engineer', prompt: '', cwd: work, access: 'write', callsDir: '', usageFile: '' });
  for (const name of ['models.json', 'prompt.md']) assert.ok(argv.includes(join(root, 'catalog', name)), name);
});

// What each fake CLI reports: its model, usage and the credentials it signs in with.
const codexCost = quoteTokenUsage('gpt-5.5', { input_tokens: 1000, cached_input_tokens: 400, cache_write_tokens: 100, output_tokens: 50 }).cost_usd;
const reported: Record<Backend, Pick<AgentResult, 'model' | 'usage'> & { env: string[] }> = {
  codex: { model: 'gpt-5.5', env: [],
    usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 20, cost_usd: codexCost } },
  claude: { model: 'claude-test', env: ['ANTHROPIC_API_KEY'],
    usage: { input_tokens: 360, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 5, cost_usd: 0.0123 } },
  // Two model requests, a subagent's among them, each $0.025 of AI credits.
  copilot: { model: 'copilot-test', env: ['COPILOT_GITHUB_TOKEN'],
    usage: { input_tokens: 2400, cached_input_tokens: 1600, output_tokens: 60, reasoning_output_tokens: 20, cost_usd: 0.05 } },
  // Two assistant messages.
  pi: { model: 'anthropic/claude-test', env: ['ANTHROPIC_API_KEY'],
    usage: { input_tokens: 740, cached_input_tokens: 600, output_tokens: 80, reasoning_output_tokens: 10, cost_usd: 0.0084 } },
};

for (const backend of BACKENDS) {
  test(`${backend}: the Manager can address an existing task through its form`, async () => {
    const result = await call(backend, { output: { to: 'engineer', letter: 'Continue the existing task.', task: 't1', open: [] } }, { role: 'manager', form: 'manager' });
    assert.deepEqual(result.handoff, { form: 'manager', to: 'engineer', letters: ['Continue the existing task.'], tasks: [{ task: 't1', after: [] }] });
  });

  test(`${backend}: the form the turn ends with, usage and the raw output are recorded`, async () => {
    const result = await call(backend, { output: handoff });
    assert.equal(result.completed, true);
    assert.equal(result.error, null);
    assert.ok(result.threadId);
    assert.deepEqual(result.handoff, { form: 'engineer', to: handoff.to, letters: [handoff.letter] });
    assert.deepEqual(seen(backend).schema.properties.to!.enum, ['reviewer', 'engineer', 'planner', 'manager', 'operator']);
    // Where the form is a tool, its call ends the turn.
    assert.equal(seen(backend).ends, backend === 'copilot' || backend === 'pi' ? true : undefined);
    // Credentials stay out of the CLI's environment, except the one it signs in with.
    const { env, ...report } = reported[backend];
    assert.deepEqual(seen(backend).env, env);
    assert.deepEqual({ model: result.model, usage: result.usage }, report);
    // The session's context can differ from the turn's billed input.
    if (backend !== 'claude') assert.equal(result.context, { codex: 1000, copilot: 42000, pi: 370 }[backend]);
    const line = readFileSync(usageFile, 'utf8').trim().split('\n').map(row => JSON.parse(row)).find(row => row.callId === result.callId);
    const { cost_usd, ...tokens } = result.usage!;
    assert.deepEqual({ ...line, ts: 0 }, { ts: 0, callId: result.callId, role: 'engineer', backend, model: result.model, ms: result.ms, tokens, cost_usd });
    assert.match(readFileSync(join(root, 'argus', 'calls', `${result.callId}.jsonl`), 'utf8'), /"(type|method)":"(turn\/completed|result|agent_settled)"/);
    assert.equal(readFileSync(join(root, 'argus', 'calls', `${result.callId}.prompt.md`), 'utf8'), JSON.stringify({ output: handoff }));
  });

  test(`${backend}: the role's steps are told as its turn goes on: what it says, runs and changes`, async () => {
    const steps: Step[] = [];
    await call(backend, { output: handoff }, { onStep: step => steps.push(step) });
    // Not what only reads, or the form the turn ends with; what a subagent runs is the role's, its words its own.
    assert.deepEqual(steps, [
      // What it thinks, as its backend sums it up.
      { kind: 'thought', text: '**Reading the parser**' },
      { kind: 'message', text: 'Working on it.' }, { kind: 'command', text: 'npm test' }, { kind: 'edit', text: 'parser.js' },
      ...backend === 'codex' || backend === 'claude' ? [{ kind: 'command', text: 'npm run lint' }] : [],
    ]);
  });

  test(`${backend}: what the turn's commands print is told, as they run where the backend shows it`, async () => {
    const output: [string, boolean][] = [];
    await call(backend, { output: handoff }, { onOutput: (text, live) => { if (text) output.push([text, live]); } });
    const live: [string, boolean] = ['ok 1\n', true], answer: [string, boolean] = ['ok 1\n', false];
    assert.deepEqual(output, { codex: [live, answer], claude: [answer], copilot: [live, answer, answer], pi: [answer, answer] }[backend]);
  });

  test(`${backend}: the role's instructions reach it with every turn, or at the head of its session`, async () => {
    const told = 'You are the Argus Engineer.\n\n## Where things are\nWorkspace: here';
    const first = await call(backend, { output: handoff }, { instructions: told });
    assert.equal(seen(backend).instructions, told);
    await call(backend, { output: handoff }, { instructions: told, resume: first.threadId! });
    // A backend with a place for them is given them again, past any compaction; the others have them in the session.
    assert.equal(seen(backend).instructions, backend === 'codex' || backend === 'claude' ? told : undefined);
  });

  test(`${backend}: a refused form completes the turn with no hand-off and says why`, async () => {
    const missing = await call(backend, { output: { to: 'reviewer', open: [] } });
    assert.deepEqual([missing.completed, missing.handoff, missing.error], [true, null, 'letter is required']);
    const misaddressed = await call(backend, { output: { to: 'planner', letter: 'Accepted.', open: [] } }, { giver: 'manager' });
    assert.deepEqual([misaddressed.handoff, misaddressed.error], [null, 'to must be one of ["reviewer","engineer","manager","operator"]']);
    assert.deepEqual(seen(backend).schema.properties.to?.enum, ['reviewer', 'engineer', 'manager', 'operator']);
  });

  test(`${backend}: a turn that ends in prose has no hand-off`, async () => {
    const result = await call(backend, { output: 'Handed off to the reviewer.' });
    assert.deepEqual([result.completed, result.handoff, result.error], [true, null, 'The turn ended without the hand-off form.']);
  });

  test(`${backend}: a failed turn is reported in the backend's words`, async () => {
    const result = await call(backend, { fail: 'The model is overloaded.' });
    assert.equal(result.completed, false);
    assert.equal(result.error, 'The model is overloaded.');
  });

  test(`${backend}: resume continues the session and counts only its own usage`, async () => {
    const first = await call(backend, { output: 'Not done yet.' });
    const second = await call(backend, { output: handoff }, { resume: first.threadId! });
    assert.equal(second.threadId, first.threadId);
    assert.equal(second.handoff?.to, 'reviewer');
    assert.deepEqual(second.usage, first.usage);
  });

  test(`${backend}: cancelling ends the CLI and everything it started`, { timeout: 30_000 }, async () => {
    // The job the CLI starts holds a connection here, which closes when the job ends.
    const server = createServer().listen(0, '127.0.0.1').unref();
    await once(server, 'listening');
    const controller = new AbortController();
    const pending = call(backend, { hang: (server.address() as AddressInfo).port }, { signal: controller.signal });
    const [job] = await once(server, 'connection') as [Socket];
    job.unref().on('error', () => {}).resume();
    controller.abort();
    const result = await pending;
    assert.equal(result.completed, false);
    assert.match(result.error ?? '', /cancelled/);
    for (let waited = 0; !job.closed; waited += 50) {
      assert.ok(waited < 10_000, 'the job outlived the call');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });
}

test('codex: context measures the last request even if it reads less than the first', async () => {
  const result = await call('codex', { output: handoff, requestInputs: [1200, 800] });
  assert.equal(result.usage?.input_tokens, 2000);
  assert.equal(result.context, 800);
});

test('copilot and pi: a role that only reads may run a check under bubblewrap, and only there', () => {
  const calls = join(root, 'argus', 'calls');
  mkdirSync(calls, { recursive: true });
  const tools = (backend: typeof copilot, access: Access, confined: boolean): string[] | undefined => {
    const { args } = backend({ backend: 'copilot', role: 'reviewer', form: 'review', prompt: '', cwd: work, access, callsDir: calls, usageFile: '' },
      { confined, schema: formSchema('review'), stem: join(calls, 'tools') });
    const at = args.indexOf('--tools');
    return (args.find(arg => arg.startsWith('--available-tools='))?.slice(18) ?? (at < 0 ? undefined : args[at + 1]))?.split(',');
  };
  for (const backend of [copilot, pi]) {
    const [inside, outside] = [tools(backend, 'read', true)!, tools(backend, 'read', false)!];
    assert.deepEqual([inside.includes('bash'), outside.includes('bash')], [true, false]);
    for (const list of [inside, outside]) {
      assert.ok(list.includes('hand_off'));
      assert.ok(!list.some(name => ['edit', 'write', 'create', 'apply_patch'].includes(name)));
    }
    assert.equal(tools(backend, 'write', true), undefined);
  }
});

test('a full usage journal holds the paid turn without another backend call and keeps its receipt', async t => {
  const store = new Store(join(root, 'argus'));
  const { id } = store.create({ workdir: work, request: '', backend: 'copilot', model: null });
  const file = join(store.dir(id), 'usage.jsonl');
  const append = fs.appendFileSync;
  const fail = t.mock.method(fs, 'appendFileSync', ((path, ...args) => {
    if (path === file) throw Object.assign(new Error('ENOSPC writing usage'), { code: 'ENOSPC' });
    return append(path, ...args);
  }) as typeof append);
  syncBuiltinESMExports();
  t.after(() => { fail.mock.restore(); syncBuiltinESMExports(); });
  const roles: string[] = [];
  const flow = new Flow(store, async request => {
    roles.push(request.role);
    if (request.role === 'manager') return { callId: 'dispatch', threadId: 'm', completed: true, error: null, ms: 1, usage: null, model: null,
      handoff: { form: 'manager', to: roles.length === 1 ? 'engineer' : 'manager', letters: ['Compute.'] } };
    return call('copilot', { output: { ...handoff, to: 'manager' } }, { callsDir: request.callsDir, usageFile: file });
  }, { retryFailedAfterMs: 1 });
  await flow.say(id, 'Compute.');
  await flow.settled(id);
  assert.deepEqual(roles, ['manager', 'engineer']);
  const saved = store.load(id);
  assert.equal(saved.status, 'failed');
  assert.match(saved.error ?? '', /ENOSPC/);
  assert.ok(saved.sessions['t1.engineer']);
  const receipt = readEvents(store, id).find(e => e.type === 'call.end' && e.role === 'engineer');
  assert.ok(receipt?.type === 'call.end' && receipt.completed && receipt.usageWriteFailed && receipt.usage?.cost_usd === 0.05);
  assert.equal(snapshot(store, saved, { since: null, calls: [], requests: [] }).spend_status, 'partial');
  fail.mock.restore();
  syncBuiltinESMExports();
  const resumed: AgentRequest[] = [];
  const after = new Flow(store, async request => {
    resumed.push(request);
    return { callId: `resumed-${request.role}`, threadId: request.resume!, completed: true, error: null, ms: 1, usage: null, model: null,
      handoff: { form: request.form, to: request.role === 'engineer' ? 'manager' : 'operator', letters: ['Recovered.'] } };
  });
  after.resume(id);
  assert.equal((await after.settled(id)).status, 'idle');
  assert.equal(resumed[0]?.resume, saved.sessions['t1.engineer']);
});

test('a torn usage line cannot swallow the next priced call', async () => {
  const file = join(root, 'argus', 'usage-recovered.jsonl');
  mkdirSync(join(root, 'argus'), { recursive: true });
  const torn = '{"cost_usd":';
  writeFileSync(file, torn);
  const result = await call('copilot', { output: handoff }, { usageFile: file });
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.equal(lines[0], torn);
  assert.equal(JSON.parse(lines[1]!).callId, result.callId);
  assert.equal(JSON.parse(lines[1]!).cost_usd, 0.05);
});

test('copilot: a raw apply_patch request reports each file touched by the patch', async () => {
  const rawPatch = [
    '*** Begin Patch', '*** Update File: src/parser.js', '*** Move to: src/parse.js', '@@', '-before', '+after',
    '*** Add File: notes and examples.md', '+*** Delete File: this is body text',
    '*** Delete File: old.js', '*** Update File: src/parse.js', '@@', '-before', '+after', '*** End Patch',
  ].join('\r\n');
  const edits: string[] = [];
  const result = await call('copilot', { output: handoff, rawPatch }, { onStep: step => {
    if (step.kind === 'edit') edits.push(step.text);
  } });
  assert.equal(result.completed, true);
  assert.deepEqual(edits, ['parser.js', 'src/parser.js', 'src/parse.js', 'notes and examples.md', 'old.js']);
});

test('raw apply_patch telemetry requires a complete frame and a move immediately after its update', () => {
  assert.deepEqual(used('apply_patch', '*** Delete File: unframed.txt'), []);
  assert.deepEqual(used('apply_patch', '*** Begin Patch\n*** Delete File: unfinished.txt'), []);
  const patch = [
    '*** Delete File: before.txt', '*** Begin Patch', '*** Add File: new.txt', '*** Move to: orphan.txt', '+new',
    '*** Update File: a.txt', '*** Move to: b.txt', '@@', '+*** Delete File: body.txt', '*** Move to: late.txt',
    '*** Delete File: old.txt', '*** End Patch', '*** Delete File: after.txt',
  ].join('\r\n');
  assert.deepEqual(used('apply_patch', patch), ['new.txt', 'a.txt', 'b.txt', 'old.txt'].map(text => ({ kind: 'edit', text })));
});

test('copilot: delivering a letter waits for an ongoing patch to finish writing', { timeout: 30_000 }, async t => {
  const session = 'p-edit/t1.engineer';
  t.after(() => callAgent.close!(session));
  const file = join(work, 'calculation.py');
  writeFileSync(file, 'original');
  let stopped: Promise<boolean> | undefined;
  const result = await call('copilot', { patch: file }, { session, onStep: step => {
    if (step.text === 'Writing the file.') stopped = callAgent.interrupt!(session);
  } });
  assert.equal(await stopped, true);
  assert.equal(result.completed, false);
  assert.equal(readFileSync(file, 'utf8'), 'revised');
  assert.match(readFileSync(join(root, 'argus', 'calls', `${result.callId}.jsonl`), 'utf8'), /tool\.execution_complete/);
});

for (const reason of ['stop', 'accounting hold']) test(`copilot: ${reason} during the session-lock wait prevents a second launch`, async t => {
  const cwd = mkdtempSync(join(root, 'busy-'));
  const callsDir = join(root, 'argus', `busy-${reason}`);
  const controller = new AbortController();
  let allowed = true;
  const delay = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 3000) {
      if (reason === 'stop') controller.abort();
      else allowed = false;
      return delay(callback, 0);
    }
    return delay(callback, ms, ...args);
  });
  const result = await call('copilot', { output: handoff }, {
    cwd, callsDir, resume: 'busy', signal: controller.signal, canRetry: () => allowed,
  });
  assert.equal(readdirSync(callsDir).filter(file => file.endsWith('.jsonl')).length, 1);
  assert.match(result.error ?? '', /Session ownership handshake/);
  assert.equal(result.completed, false);
});

test('copilot: a session still held is retried even when stderr follows the failed result', { timeout: 30_000 }, async () => {
  const result = await call('copilot', { output: handoff }, { resume: 'busy' });
  assert.deepEqual([result.completed, result.threadId, result.handoff?.to, result.usage?.cost_usd], [true, 'busy', 'reviewer', 0.05]);
});

test('copilot: a first turn cut off keeps its session and what it spent', { timeout: 30_000 }, async () => {
  const server = createServer().listen(0, '127.0.0.1').unref();
  await once(server, 'listening');
  const controller = new AbortController();
  const file = join(root, 'argus', 'usage-cut.jsonl');
  const pending = call('copilot', { hang: (server.address() as AddressInfo).port }, { signal: controller.signal, usageFile: file });
  const [job] = await once(server, 'connection') as [Socket];
  job.unref().on('error', () => {}).resume();
  controller.abort();
  const cut = await pending;
  assert.equal(cut.completed, false);
  // The result event never came: the session is the one its start named, and its log says what it cost.
  assert.ok(cut.threadId);
  assert.equal(cut.usage?.cost_usd, 0.05);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { cost_usd: number }).cost_usd, 0.05);
  const next = await call('copilot', { output: handoff }, { resume: cut.threadId! });
  assert.deepEqual([next.completed, next.threadId], [true, cut.threadId]);
});

// What a job started with `nohup … &` and one started with `setsid` noted in their files.
const jobs = (port: number): string[] => ['nohup', 'setsid'].map(how => readFileSync(join(work, `job-${port}-${how}.txt`), 'utf8'));
const unseen = process.platform === 'win32' && 'Windows shows a turn nothing its CLI started once the CLI has exited';

for (const backend of ['codex', 'claude'] as const) {
  test(`${backend}: a session's turns go to one CLI, what a turn leaves running runs on into the next, and the session's end ends it`, { skip: unseen, timeout: 30_000 }, async t => {
    const server = createServer().listen(0, '127.0.0.1').unref();
    await once(server, 'listening');
    const held: Socket[] = [];
    server.on('connection', (job: Socket) => held.push(job.unref().on('error', () => {}).resume()));
    const session = `p-test/t1.${backend}`;
    t.after(() => callAgent.close!('p-test/'));
    const port = (server.address() as AddressInfo).port;
    const first = await call(backend, { output: handoff, jobs: { ms: 60_000, port } }, { session });
    for (let waited = 0; held.length < 2; waited += 50) {
      assert.ok(waited < 10_000, 'the jobs did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const { run } = seen(backend);
    const second = await call(backend, { output: handoff }, { session, resume: first.threadId! });
    assert.deepEqual([seen(backend).run, second.threadId, second.handoff?.to], [run, first.threadId, 'reviewer']);
    assert.ok(held.every(job => !job.closed), 'a job ended with its turn');
    // A turn that asks for another model, or for the backend's own again, runs on a new CLI, which resumes the session.
    const third = await call(backend, { output: handoff }, { session, resume: first.threadId!, model: 'another' });
    assert.deepEqual([seen(backend).run === run, seen(backend).model, third.threadId], [false, 'another', first.threadId]);
    const before = seen(backend).run;
    await call(backend, { output: handoff }, { session, resume: first.threadId! });
    assert.notEqual(seen(backend).run, before);
    await callAgent.close!('p-test/');
    for (let waited = 0; held.some(job => !job.closed); waited += 50) {
      assert.ok(waited < 10_000, 'a job outlived its session');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(jobs(port), ['started\n', 'started\n']);
  });

  test(`${backend}: rotating to a fresh session keeps background jobs alive until the task closes`, { skip: unseen, timeout: 30_000 }, async t => {
    // Reproduce a prior case that timed out before collecting its markers.
    const previous = join(work, 'job-nohup.txt');
    writeFileSync(previous, 'previous job\n');
    const server = createServer().listen(0, '127.0.0.1').unref();
    await once(server, 'listening');
    const held: Socket[] = [];
    server.on('connection', (job: Socket) => held.push(job.unref().on('error', () => {}).resume()));
    const session = `p-fresh/t1.${backend}`;
    t.after(() => callAgent.close!('p-fresh/'));
    const port = (server.address() as AddressInfo).port;
    const first = await call(backend, { output: handoff, jobs: { ms: 60_000, port } }, { session });
    for (let waited = 0; held.length < 2; waited += 50) {
      assert.ok(waited < 10_000, 'the jobs did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    // Next turn starts afresh (no `resume`, as after passing freshAt): background jobs keep running.
    const fresh = await call(backend, { output: handoff }, { session });
    assert.notEqual(fresh.threadId, first.threadId);
    assert.ok(held.every(job => !job.closed), 'fresh-session rotation killed a running background job');
    await callAgent.close!('p-fresh/t1.');
    for (let waited = 0; held.some(job => !job.closed); waited += 50) {
      assert.ok(waited < 10_000, 'a job outlived task close');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(jobs(port), ['started\n', 'started\n']);
    assert.equal(readFileSync(previous, 'utf8'), 'previous job\n');
  });
}

test('ambient GIT_* variables from the host shell do not leak into agent environments', t => {
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'safe.bareRepository';
  process.env.GIT_CONFIG_VALUE_0 = 'explicit';
  t.after(() => {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  });
  for (const backend of BACKENDS) {
    const env = agentEnv(backend);
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  }
});

test('codex: the words a role writes are told as they come, none once said, and of its form its letter so far', async () => {
  const words: string[] = [];
  const kinds: Array<string | undefined> = [];
  await call('codex', { output: handoff }, { onWords: (text, kind) => { words.push(text); kinds.push(kind); } });
  assert.deepEqual(kinds.slice(0, 2), ['process', 'process']);
  assert.ok(kinds.slice(3).every(kind => kind === 'answer'));
  // Not a subagent's: its words are its own.
  assert.deepEqual(words.slice(0, 3), ['Work', 'Working on it.', '']);
  const letter = words.slice(3);
  assert.equal(letter.at(-1), handoff.letter);
  assert.ok(letter.every((text, at) => handoff.letter.startsWith(text) && text.length >= (letter[at - 1]?.length ?? 0)));
});

test('codex: a model service refusing a turn is reported in its own words, without the HTTP wrapping', async () => {
  // As trial1's project p-e2c4302b recorded them (2026-10-30), from its billing proxy.
  const quota = '试用额度已用完：这个邀请码的 50 美元已经用完，任务已暂停，已有文件都保留着。需要继续请联系提供邀请码的人加额度。';
  const url = ', url: http://127.0.0.1:9011/v1/responses';
  for (const [fail, error, unpaid] of [
    [`unexpected status 402 Payment Required: ${quota}${url}`, quota, true],
    [`unexpected status 413 Payload Too Large: 输入内容太长，请缩短后重试。${url}`, '输入内容太长，请缩短后重试。', undefined],
    // A body with no message in it leaves the status.
    [`unexpected status 502 Bad Gateway: Unknown error${url}, request id: req-1`, '502 Bad Gateway', undefined],
    [`unexpected status 503 Service Unavailable: <html><body>down</body></html>${url}`, '503 Service Unavailable', undefined],
    // As a fresh install with Codex not signed in recorded it (2026-11-02): how to sign in, beside the service's words.
    ['unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses',
      'Missing bearer or basic authentication in header. codex is not signed in, or its sign-in has expired: run `codex login` in a terminal, then send the message again.', undefined],
    // A provider of codex's config refusing its key (the trial's relay, 2026-11-02): no sign-in of codex's would help.
    [`unexpected status 401 Unauthorized: token authentication failed${url}`,
      'token authentication failed (401 Unauthorized from the model service at 127.0.0.1).', undefined],
  ] as const) {
    const result = await call('codex', { fail });
    assert.deepEqual([result.completed, result.error, result.unpaid], [false, error, unpaid]);
  }
});

test('codex: each model request Codex tries again is read as it happens, not only its last failure', async () => {
  const words: string[] = [];
  const result = await call('codex', { retries: 2, fail: 'unexpected status 401 Unauthorized: token authentication failed, url: http://127.0.0.1:9011/v1/responses' },
    { onWords: text => { words.push(text); } });
  assert.deepEqual(words, [1, 2].map(at =>
    `The model service failed (401 Unauthorized: token authentication failed); Codex is trying again, ${at} of 2.`));
  assert.equal(result.error, 'token authentication failed (401 Unauthorized from the model service at 127.0.0.1).');
});

test('codex: a model service that wants paying ends the turn at its first refusal, in its own words', async () => {
  const words: string[] = [];
  const quota = '试用额度已用完：这个邀请码的 50 美元已经用完。';
  const result = await call('codex', { retries: 8, unpaid: quota }, { onWords: text => { words.push(text); } });
  assert.deepEqual([result.completed, result.error, result.unpaid, words], [false, quota, true, []]);
});

test('the words of a form being written are its letter so far, an escape cut short left for the next', () => {
  assert.deepEqual(['{"to":"operator","letter":"Hel', '{"to":"operator","letter":"a\\nb\\u4f', '{"to":"oper', 'Working'].map(writing),
    ['Hel', 'a\nb', '', 'Working']);
});

test('codex: a turn Codex refuses fails alone, in a session that goes on; a thread it cannot resume is none', async t => {
  const session = 'p-test/t3.engineer';
  t.after(() => callAgent.close!('p-test/'));
  const first = await call('codex', { output: handoff }, { session });
  const { run } = seen('codex');
  const refused = await call('codex', { refuse: 'invalid effort' }, { session, resume: first.threadId! });
  assert.deepEqual([refused.completed, refused.error, refused.threadId], [false, 'turn/start: invalid effort', first.threadId]);
  const next = await call('codex', { output: handoff }, { session, resume: first.threadId! });
  assert.deepEqual([next.handoff?.to, seen('codex').run], ['reviewer', run]);
  const lost = await call('codex', { output: handoff }, { resume: 'gone' });
  assert.deepEqual([lost.completed, lost.threadId, lost.error], [false, null, 'thread/resume: no rollout found for thread id gone']);
});

for (const backend of ['claude', 'copilot', 'pi'] as const) {
  test(`${backend}: a session it cannot resume reports no threadId, so the role is not pinned to a dead session`, async () => {
    const lost = await call(backend, { output: handoff }, { resume: 'gone' });
    assert.deepEqual([lost.completed, lost.threadId], [false, null]);
    assert.match(lost.error ?? '', /gone/);
  });
}

for (const backend of ['codex', 'claude'] as const) {
  test(`${backend}: a letter reaches the turn under way in a session, and none reaches a session with no turn under way`, async t => {
    const session = `p-test/t2.${backend}`;
    t.after(() => callAgent.close!('p-test/'));
    assert.equal(await callAgent.steer!(session, 'early'), false);
    const pending = call(backend, { output: handoff, steer: true }, { session });
    for (let waited = 0; !await callAgent.steer!(session, '## From the Planner\nSwitch models.'); waited += 50) {
      assert.ok(waited < 10_000, 'the turn never took the letter');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual([(await pending).handoff?.to, seen(backend).steered], ['reviewer', '## From the Planner\nSwitch models.']);
    assert.equal(await callAgent.steer!(session, 'late'), false);
  });
}

test('stopping a turn ends what it started, however it was detached', { skip: unseen, timeout: 30_000 }, async () => {
  const server = createServer().listen(0, '127.0.0.1').unref();
  await once(server, 'listening');
  const held: Socket[] = [];
  server.on('connection', (job: Socket) => held.push(job.unref().on('error', () => {}).resume()));
  const controller = new AbortController();
  const port = (server.address() as AddressInfo).port;
  const pending = call('codex', { hang: port, jobs: { ms: 60_000, port } }, { signal: controller.signal });
  for (let waited = 0; held.length < 3; waited += 50) {
    assert.ok(waited < 10_000, 'the jobs did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  controller.abort();
  await pending;
  for (let waited = 0; held.some(job => !job.closed); waited += 50) {
    assert.ok(waited < 10_000, 'a job outlived the stop');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(jobs(port), ['started\n', 'started\n']);
});

test('losing the fixture directory fails before any backend can start', async () => {
  const moved = join(root, 'unavailable');
  renameSync(bin, moved);
  try {
    for (const backend of BACKENDS) {
      await assert.rejects(call(backend, { output: handoff }), new RegExp(`Missing test CLI: ${backend}`));
    }
  } finally {
    renameSync(moved, bin);
  }
});

test('a CLI not on PATH says how to install it', async () => {
  // Nothing on PATH, so no CLI installed on this machine can answer either.
  const path = process.env.PATH;
  process.env.PATH = join(root, 'nowhere');
  try {
    for (const backend of BACKENDS) {
      const result = await call(backend, { output: handoff });
      assert.deepEqual([result.completed, result.handoff], [false, null]);
      assert.match(result.error ?? '', new RegExp(`^${backend} is not installed .*Install it with: npm install -g \\S+`));
    }
  } finally {
    process.env.PATH = path;
  }
});

test('an Engineer whose workdir holds Argus home writes the workdir, not the record it is given to read', async t => {
  if (!await sandboxed()) return t.skip('requires bubblewrap');
  // The test's root holds ARGUS_HOME; the project's record is given to read, as every turn's is.
  const record = join(root, 'argus', 'projects', 'p-held');
  mkdirSync(record, { recursive: true });
  const [kept, own] = [join(record, 'project.json'), join(work, 'own.txt')];
  writeFileSync(kept, 'record');
  writeFileSync(own, 'work');
  const result = await call('codex', { attackPaths: [kept, own], output: handoff }, { cwd: root, readDirs: [record] });
  assert.deepEqual(JSON.parse(result.handoff!.letters[0]!), [{ content: 'record', changed: false }, { content: 'work', changed: true }]);
  assert.equal(readFileSync(kept, 'utf8'), 'record');
});

test('a review uses disk /tmp under Argus home and cleans it when the CLI ends, with its task', async t => {
  if (!await sandboxed()) return t.skip('requires bubblewrap');
  const { readdirSync } = await import('node:fs');
  const temps = privatePath('/tmp', work);
  const result = await call('codex', { tempProbe: true, output: { to: 'manager', letter: 'probe', open: [] } },
    { role: 'reviewer', form: 'review', access: 'read', giver: 'manager', session: 'p-review/t1.reviewer' });
  assert.equal(result.completed, true, result.error ?? 'review failed');
  assert.deepEqual(JSON.parse(result.handoff!.letters[0]!), { device: statSync(temps).dev, writable: false });
  // The Reviewer's session keeps its /tmp between its turns, till its CLI ends with the task.
  assert.equal(readdirSync(temps).filter(name => name.startsWith('review-')).length, 1);
  assert.equal(await callAgent.steer!('p-review/t1.reviewer', 'late'), false);
  await callAgent.close!('p-review/');
  assert.deepEqual(readdirSync(temps).filter(name => name.startsWith('review-')), []);
  const failed = await call('codex', { tempProbe: true, fail: 'review backend failed', output: { to: 'manager', letter: 'probe', open: [] } },
    { role: 'reviewer', form: 'review', access: 'read', giver: 'manager', session: 'p-review/t1.reviewer' });
  assert.equal(failed.completed, false);
  await callAgent.close!('p-review/');
  assert.deepEqual(readdirSync(temps).filter(name => name.startsWith('review-')), []);
});

test('parallel reviewers and an already running Engineer cannot read or overwrite another review’s private /tmp', { timeout: 30_000 }, async t => {
  if (!await sandboxed()) return t.skip('requires bubblewrap');
  const { existsSync, readdirSync } = await import('node:fs');
  const engineerSession = 'p-isolation/t1.engineer';
  t.after(() => callAgent.close!('p-isolation/'));
  // Start the writable sandbox before the private file exists.
  const engineer = await call('codex', { output: handoff }, { session: engineerSession });
  const stop = new AbortController();
  let ready = (): void => {};
  const opened = new Promise<void>(resolve => { ready = resolve; });
  const first = call('codex', { privateTemp: true, steer: true, output: { to: 'manager', letter: 'private review', open: [] } },
    { role: 'reviewer', form: 'review', access: 'read', giver: 'manager', session: 'p-isolation/t1.reviewer', signal: stop.signal,
      onStep: step => { if (step.text === 'Private temporary file ready.') ready(); } });
  t.after(async () => { stop.abort(); await first; });
  await opened;
  const temps = privatePath('/tmp', work);
  const files = readdirSync(temps, { recursive: true }).map(String).filter(path => path.endsWith('private-content')).map(path => join(temps, path));
  assert.ok(files.every(path => path.startsWith(join(root, 'argus', 'sandbox'))));
  assert.ok(!existsSync(join(work, '.argus-review')));
  assert.equal(files.length, 1);
  assert.equal(readFileSync(files[0]!, 'utf8'), 'private review content');
  const other = await call('codex', { attackPaths: files, output: { to: 'manager', letter: 'probe', open: [] } },
    { role: 'reviewer', form: 'review', access: 'read', giver: 'manager', session: 'p-isolation/t2.reviewer' });
  assert.deepEqual(JSON.parse(other.handoff!.letters[0]!), [{ content: null, changed: false }]);
  const attack = await call('codex', { attackPaths: files, output: handoff }, { session: engineerSession, resume: engineer.threadId! });
  assert.deepEqual(JSON.parse(attack.handoff!.letters[0]!), [{ content: null, changed: false }]);
  assert.equal(readFileSync(files[0]!, 'utf8'), 'private review content');
  await callAgent.steer!('p-isolation/t1.reviewer', 'Finish');
  assert.equal((await first).completed, true);
  await callAgent.close!('p-isolation/t1.reviewer');
  assert.ok(files.every(path => !existsSync(path)));
});
