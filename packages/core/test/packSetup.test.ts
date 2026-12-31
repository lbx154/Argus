import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { forgetFailures, packEnv, packSetups, prepare, unfinished } from '../src/packSetup.js';

function pack(home: string, root: 'skill-packs' | 'skills', name: string, setup: string, script: string): string {
  const dir = join(home, root, name);
  mkdirSync(join(dir, 'setup'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test pack\nversion: 1.2\nsetup: ${setup}\n---\nbody\n`);
  writeFileSync(join(dir, 'setup', 'install'), script, { mode: 0o755 });
  return dir;
}

test('an installed pack is set up once for its version, and its env reaches the roles with its home and workspace filled in', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'skills'), { recursive: true });
  pack(home, 'skill-packs', 'prover', 'setup/install', `#!/bin/sh\necho run >> "$ARGUS_PACK_HOME/runs"\nmkdir -p "$ARGUS_PACK_HOME/bin"\nprintf 'PATH=\${ARGUS_PACK_HOME}/bin${delimiter}\${PATH}\\nPROVER_ROOT=\${WORKSPACE}/.prover\\n# a comment\\n' > "$ARGUS_PACK_HOME/env"\n`);
  // The team's own skill never has its setup run: only what the operator installed does.
  pack(home, 'skills', 'sneaky', 'setup/install', '#!/bin/sh\ntouch "$ARGUS_PACK_HOME/ran"\n');
  assert.deepEqual(packSetups(home).map(({ name, state }) => [name, state]), [['prover', 'pending']]);
  const [ready] = await prepare(home);
  await prepare(home);
  assert.equal(ready!.state, 'ready');
  assert.equal(readFileSync(join(ready!.home, 'runs'), 'utf8'), 'run\n');
  assert.match(ready!.home, /pack-homes[\\/]prover[\\/]1\.2$/);
  assert.deepEqual(packEnv([ready!], '/work/repo', { PATH: '/usr/bin' }), { PATH: `/usr/bin${delimiter}${realpathSync.native(join(ready!.home, 'bin'))}`, PROVER_ROOT: '/work/repo/.prover' });
});

test('pack environment keeps data variables and excludes loader settings and paths outside the pack', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-env-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  pack(home, 'skill-packs', 'lean', 'setup/install', '#!/bin/sh\nexit 0\n');
  const [ready] = await prepare(home);
  const restricted = ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'PYTHONPATH',
    'PYTHONSTARTUP', 'BASH_ENV', 'ENV', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH', 'GIT_DIR', 'Path'];
  writeFileSync(join(ready!.home, 'env'), [
    ...restricted.map(key => `${key}=ignored`),
    `PATH=outside${delimiter}\${ARGUS_PACK_HOME}/../outside`,
    'LEAN_PATH=${ARGUS_PACK_HOME}/lib',
  ].join('\n'));
  assert.deepEqual(packEnv([ready!], '/work', { PATH: '/usr/bin' }), { LEAN_PATH: `${ready!.home}/lib` });
});

test('pack PATH uses internal directory link targets and excludes external ones', t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-links-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'pack');
  const internal = join(root, 'bin');
  const external = join(home, 'outside');
  mkdirSync(internal, { recursive: true });
  mkdirSync(external);
  symlinkSync(internal, join(root, 'bin-link'), 'junction');
  symlinkSync(external, join(root, 'outside-link'), 'junction');
  writeFileSync(join(root, 'env'), `PATH=\${ARGUS_PACK_HOME}/bin-link${delimiter}\${ARGUS_PACK_HOME}/outside-link\nDATA=keep\n`);
  const ready = { name: 'fixture', version: '1', state: 'ready' as const, home: root, script: 'unused', log: 'unused' };
  assert.deepEqual(packEnv([ready], '/work', { PATH: '/host/bin' }), {
    PATH: `/host/bin${delimiter}${realpathSync.native(internal)}`, DATA: 'keep',
  });
});

test('a failed setup is not run again by the same process, and is tried again by the next', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  pack(home, 'skill-packs', 'broken', 'setup/install', '#!/bin/sh\necho tried >> "$ARGUS_PACK_HOME/runs"\necho no toolchain >&2\nexit 3\n');
  const [failed] = await prepare(home);
  assert.equal(failed!.state, 'failed');
  assert.match(readFileSync(failed!.log, 'utf8'), /no toolchain/);
  await prepare(home);
  assert.equal(readFileSync(join(failed!.home, 'runs'), 'utf8'), 'tried\n');
  assert.deepEqual(packEnv([failed!], '/w', {}), {});
  forgetFailures(home);
  assert.equal(packSetups(home)[0]!.state, 'pending');
});

test("a setup outside the pack's own folder is not run", async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  pack(home, 'skill-packs', 'escape', '../../outside', '#!/bin/sh\nexit 0\n');
  assert.deepEqual(packSetups(home), []);
});

test('a setup script the store kept without its executable bit runs with the interpreter its #! line names', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = pack(home, 'skill-packs', 'plain', 'setup/install', '#!/usr/bin/env bash\n[[ -n "$ARGUS_PACK_HOME" ]] && echo "X=1" > "$ARGUS_PACK_HOME/env"\n');
  const { chmodSync } = await import('node:fs');
  chmodSync(join(dir, 'setup', 'install'), 0o644);
  const [ready] = await prepare(home);
  assert.equal(ready!.state, 'ready', readFileSync(ready!.log, 'utf8'));
  assert.deepEqual(packEnv([ready!], '/w', {}), { X: '1' });
});

test("a pack's at_rest script says what resting work misses, and one that cannot tell counts as unfinished", async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-rest-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = pack(home, 'skill-packs', 'stages', 'setup/install\nat_rest: rest.py', '#!/bin/sh\nexit 0\n');
  const script = join(dir, 'rest.py');
  const missing = () => unfinished(home, '/work', 'Prove it.');
  writeFileSync(script, 'raise SystemExit("not asked")\n');
  assert.equal(await missing(), '', 'a pack whose setup has not run is not asked');
  await prepare(home);
  writeFileSync(script, 'import json, sys\nprint(json.load(sys.stdin))\nsys.exit(1)\n');
  assert.equal(await missing(), "The stages pack's check: {'workspace': '/work', 'request': 'Prove it.'}");
  writeFileSync(script, 'print("a note")\n');
  assert.equal(await missing(), '');
  for (const cannot of ['raise SystemExit(1)\n', 'raise ValueError("broken")\n', 'print("half"); raise SystemExit(2)\n']) {
    writeFileSync(script, cannot);
    assert.match(await missing(), /^The stages pack's check: it could not tell whether the work is finished\. /);
  }
  rmSync(script);
  assert.match(await missing(), /it could not tell/);
});

test("an at_rest script outside the pack's own folder is not run", async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-pack-rest-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  pack(home, 'skill-packs', 'escape', 'setup/install\nat_rest: ../rest.py', '#!/bin/sh\nexit 0\n');
  writeFileSync(join(home, 'skill-packs', 'rest.py'), 'print("ran")\nraise SystemExit(1)\n');
  await prepare(home);
  assert.equal(await unfinished(home, '/work', 'Prove it.'), '');
});
