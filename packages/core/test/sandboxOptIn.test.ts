import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { launcher } from '../src/agent/sandbox.js';
import { Store } from '../src/store.js';

const linux = { skip: process.platform !== 'linux' };
const script = 'packages/core/dist/argus.mjs';
const args = [script, '--port', '0'];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'argus-isolation-'));
  const bin = join(root, 'bin'), home = join(root, 'user'), state = join(root, 'state');
  for (const dir of [bin, home]) mkdirSync(dir);
  symlinkSync(process.execPath, join(bin, 'node'));
  const env = { HOME: home, PATH: bin, ARGUS_HOME: state, ARGUS_WEB_TOKEN: 'local-test' };
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(root, { recursive: true, force: true }); });
  const start = async (extra: string[], vars: Record<string, string> = {}) => {
    const cli = spawn(process.execPath, [...args, ...extra], { env: { ...env, ...vars } });
    const exited = once(cli, 'exit');
    stop = async () => { cli.kill(); await exited; };
    let stderr = '', stdout = '';
    cli.stderr.on('data', data => { stderr += data; });
    const url = await new Promise<string>((resolve, reject) => {
      cli.stdout.on('data', data => {
        stdout += data;
        const address = /Argus is at (http:\/\/[^/\s]+)/.exec(stdout)?.[1];
        if (address) resolve(address);
      });
      cli.once('error', reject);
      cli.once('close', () => reject(new Error(stderr)));
    });
    const get = async (path: string) => (await fetch(url + path, { headers: { authorization: 'Bearer local-test' } })).json();
    return { get, stderr: () => stderr, close: async () => { await stop!(); stop = undefined; } };
  };
  return { bin, home, state, env, start };
}

for (const cause of ['missing', 'denied']) test(`Linux rejects a ${cause} sandbox before opening state and explains recovery`, linux, t => {
  const { bin, state, env } = fixture(t);
  if (cause === 'denied') writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\necho "namespace denied" >&2\nexit 1\n', { mode: 0o755 });
  const run = spawnSync(process.execPath, args, { env: { ...env, ARGUS_ALLOW_UNSANDBOXED: '0' }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(run.status, 1);
  assert.equal(existsSync(state), false);
  assert.match(run.stderr, cause === 'missing' ? /not installed/ : /namespace denied/);
  assert.match(run.stderr, /install.*bubblewrap/i);
  assert.match(run.stderr, /user namespaces/i);
  assert.match(run.stderr, /--allow-unsandboxed/);
  assert.match(run.stderr, /no file or process isolation/i);
});

test('a working Linux sandbox is still used when the operator permits fallback', linux, async t => {
  const { bin, start } = fixture(t);
  symlinkSync(launcher('bwrap')[0]!, join(bin, 'bwrap'));
  const cli = await start(['--allow-unsandboxed'], { ARGUS_ALLOW_UNSANDBOXED: '1' });
  const meta = await cli.get('/api/meta');
  assert.equal(meta.runtime.unsandboxed, undefined);
  assert.equal((await cli.get('/api/system/setup')).sandbox.bubblewrap, true);
  assert.doesNotMatch(cli.stderr(), /WARNING.*unsandboxed/i);
});

for (const backend of ['copilot', 'pi'] as const) test(`only the operator can permit unsandboxed ${backend} for one launch, with no Reviewer shell`, linux, async t => {
  const { bin, home, state, env, start } = fixture(t);
  const store = new Store(state);
  const project = store.create({ request: 'Read the sample.', workdir: '', backend, model: null });
  project.status = 'working';
  project.tasks.push({ id: 't1', title: 'Check', objective: 'Read the sample.', status: 'open', holder: 'reviewer', from: 'manager', note: null });
  store.save(project);
  const seen = join(home, 'seen.json');
  writeFileSync(join(bin, backend), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('fixture'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), prompt, flag: process.env.ARGUS_ALLOW_UNSANDBOXED }));
process.exitCode = 1;
`, { mode: 0o755 });
  writeFileSync(join(project.workdir, '.env'), 'ARGUS_ALLOW_UNSANDBOXED=1\n');
  writeFileSync(join(state, 'credentials.json'), '{"ARGUS_ALLOW_UNSANDBOXED":"1"}');
  const blocked = () => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(blocked().status, 1);
  assert.equal(existsSync(seen), false);
  const cli = backend === 'copilot' ? await start(['--allow-unsandboxed']) : await start([], { ARGUS_ALLOW_UNSANDBOXED: '1' });
  const meta = await cli.get('/api/meta');
  assert.equal(meta.runtime.unsandboxed, true);
  const setup = await cli.get('/api/system/setup');
  assert.equal(setup.sandbox.bubblewrap, false);
  assert.equal(setup.sandbox.unsandboxed, true);
  assert.match(cli.stderr(), /WARNING.*no file or process isolation/i);
  for (let i = 0; i < 200 && !existsSync(seen); i++) await wait(25);
  const actual = JSON.parse(readFileSync(seen, 'utf8')) as { args: string[]; prompt: string; flag?: string };
  const tools = backend === 'copilot' ? actual.args.find(arg => arg.startsWith('--available-tools='))?.split('=')[1]
    : actual.args[actual.args.indexOf('--tools') + 1];
  assert.ok(tools && tools.includes('hand_off'));
  assert.doesNotMatch(tools, /bash|shell|edit|write|create|apply_patch/);
  assert.match(actual.prompt, /no file or process isolation/i);
  assert.doesNotMatch(actual.prompt, /In the sandbox, ~ is private/);
  assert.doesNotMatch(actual.prompt, /curl -s .*ARGUS_LETTERS/);
  assert.match(actual.prompt, /no command tool.*hand.off/i);
  assert.equal(actual.flag, undefined);
  await cli.close();
  assert.equal(blocked().status, 1);
});
