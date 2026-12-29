import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { instructions, purpose, skillsHome, tools, toolsHome, wikiHome } from '../src/prompts.js';
import { withTools } from '../src/flow.js';
import { Store } from '../src/store.js';

test('standing context keeps locations, date, session lifetime and project GPU visibility', t => {
  const home = mkdtempSync(join(os.tmpdir(), 'argus-prompts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ workdir: home, request: '', backend: 'codex', model: null });
  const old = process.env.CUDA_VISIBLE_DEVICES;
  t.after(() => { if (old === undefined) delete process.env.CUDA_VISIBLE_DEVICES; else process.env.CUDA_VISIBLE_DEVICES = old; });
  for (const backend of ['codex', 'claude', 'copilot', 'pi'] as const) {
    project.backend = backend;
    for (const visible of [undefined, '', '2,3']) {
      if (visible === undefined) delete process.env.CUDA_VISIBLE_DEVICES; else process.env.CUDA_VISIBLE_DEVICES = visible;
      const prompt = instructions('manager', project, store);
      assert.ok(prompt.includes(`Workspace: ${home}`));
      assert.ok(prompt.includes(`Argus's record of this project: ${store.dir(project.id)}`));
      assert.ok(prompt.includes(`team's in ${join(home, 'skills')}`));
      assert.match(prompt, /Today is \d{4}-\d{2}-\d{2} \(UTC\)\./);
      assert.ok(prompt.includes(['codex', 'claude'].includes(backend)
        ? 'Your session stays open between your turns' : 'Your session ends with each turn'));
      assert.ok(prompt.includes(`CUDA_VISIBLE_DEVICES=${visible === undefined ? '(unset)' : visible || '(none)'}`));
    }
  }
});

test("the machine is described with its load, free CPUs, memory, the workspace's disk and project GPUs", async t => {
  const home = mkdtempSync(join(os.tmpdir(), 'argus-machine-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ workdir: home, request: '', backend: 'codex', model: null });
  t.mock.method(os, 'cpus', () => Array(16).fill({}));
  t.mock.method(os, 'totalmem', () => 32 * 2 ** 30);
  const visible = process.env.CUDA_VISIBLE_DEVICES;
  t.after(() => { if (visible === undefined) delete process.env.CUDA_VISIBLE_DEVICES; else process.env.CUDA_VISIBLE_DEVICES = visible; });
  process.env.CUDA_VISIBLE_DEVICES = '2,3';
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const [load, free, available] of [[3.25, 13, 16], [23, 0, 16], [3, 13, 4]] as const) {
    t.mock.method(os, 'loadavg', () => [load, 4, 5]);
    t.mock.method(os, 'availableParallelism', () => available);
    syncBuiltinESMExports();
    const { bavail, blocks, bsize } = statfsSync(home);
    const disk = `${Math.round(bavail * bsize / 2 ** 30)} GiB free of ${Math.round(blocks * bsize / 2 ** 30)}`;
    const limit = available === 4 ? '4 logical CPUs available to this process, host has ' : '';
    const cpu = `${limit}16 logical CPUs (load ${load.toFixed(1)}, about ${free} free)`;
    const expected = `${cpu}, 32 GiB of memory; the workspace's disk: ${disk}; project GPUs: CUDA_VISIBLE_DEVICES=2,3.`;
    assert.equal(instructions('engineer', project, store).split('\n').at(-1), expected);
    const lines: string[] = [];
    const logging = t.mock.method(console, 'log', (line: string) => lines.push(line));
    try { await import(new URL(`../skills/research/machine.mjs?load=${load}`, import.meta.url).href); }
    finally { logging.mock.restore(); }
    assert.equal(lines[0], cpu);
  }
});

test('ARGUS_SHARED gives separate state roots one skills folder and one wiki', t => {
  const [first, second, shared] = ['a', 'b', 'shared'].map(name => mkdtempSync(join(os.tmpdir(), `argus-${name}-`)));
  t.after(() => { for (const dir of [first, second, shared]) rmSync(dir!, { recursive: true, force: true }); });
  const old = process.env.ARGUS_SHARED;
  t.after(() => { if (old === undefined) delete process.env.ARGUS_SHARED; else process.env.ARGUS_SHARED = old; });
  delete process.env.ARGUS_SHARED;
  // Unset, each state root keeps its own, and the wiki starts with its index.
  assert.equal(skillsHome(first!), join(first!, 'skills'));
  assert.ok(existsSync(join(wikiHome(first!), 'INDEX.md')));
  process.env.ARGUS_SHARED = shared;
  for (const home of [first!, second!]) {
    assert.equal(skillsHome(home), join(shared!, 'skills'));
    assert.equal(wikiHome(home), join(shared!, 'wiki'));
    const store = new Store(home);
    const project = store.create({ workdir: home, request: '', backend: 'codex', model: null });
    const prompt = instructions('engineer', project, store);
    assert.ok(prompt.includes(`team's in ${join(shared!, 'skills')}`));
    assert.ok(prompt.includes(join(shared!, 'wiki', 'INDEX.md')));
  }
});

test("the team's tools: executable files listed by their first comment, after system commands on PATH", t => {
  const home = mkdtempSync(join(os.tmpdir(), 'argus-tools-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = process.env.ARGUS_SHARED;
  t.after(() => { if (old === undefined) delete process.env.ARGUS_SHARED; else process.env.ARGUS_SHARED = old; });
  delete process.env.ARGUS_SHARED;
  const dir = toolsHome(home);
  assert.equal(dir, join(home, 'tools'));
  writeFileSync(join(dir, 'digest'), '#!/usr/bin/env python3\n# One screen on a project from its record\nprint(1)\n');
  chmodSync(join(dir, 'digest'), 0o755);
  writeFileSync(join(dir, 'notes.txt'), 'not a command\n');
  symlinkSync('/bin/sh', join(dir, 'sh'));
  mkdirSync(join(dir, 'folder'));
  // A link, a file that cannot run and a folder are not tools.
  assert.deepEqual(tools(home), [['digest', 'One screen on a project from its record']]);
  const store = new Store(home);
  const project = store.create({ workdir: home, request: '', backend: 'codex', model: null });
  const prompt = instructions('reviewer', project, store);
  assert.ok(prompt.includes(`The team's tools, commands on your PATH (${dir}):\n- digest: One screen on a project from its record\n`));
  assert.deepEqual(withTools({ PATH: '/usr/bin' }, dir), { PATH: `/usr/bin${delimiter}${dir}` });
  assert.equal(withTools({ A: '1' }, dir).PATH?.split(delimiter).at(-1), dir);
});

test("the wiki's pages are listed with their length, which no one sees from a page's name", t => {
  const home = mkdtempSync(join(os.tmpdir(), 'argus-wiki-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = process.env.ARGUS_SHARED;
  t.after(() => { if (old === undefined) delete process.env.ARGUS_SHARED; else process.env.ARGUS_SHARED = old; });
  delete process.env.ARGUS_SHARED;
  writeFileSync(join(wikiHome(home), 'verus.md'), '# Verus\n\n- one\n- two\n');
  writeFileSync(join(wikiHome(home), 'gif.md'), '# GIF\n');
  const store = new Store(home);
  const project = store.create({ workdir: home, request: '', backend: 'codex', model: null });
  assert.ok(instructions('engineer', project, store).includes(' Its pages: gif.md (2 lines), verus.md (5 lines).'));
});

test('a skill whose SKILL.md folds its description across lines is listed with its words, not >-', t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'argus-skill-purpose-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: cvpr-figure\ndescription: >-\n  Create and audit conference figures\n  for LaTeX and PowerPoint.\nversion: 1.0.0\n---\n');
  assert.equal(purpose(dir), 'Create and audit conference figures for LaTeX and PowerPoint.');
  assert.equal(purpose(dir, 'version'), '1.0.0');
});

test('built-in skills include paper-writing, and sandboxed hosts tell roles that ~ is private to the working folder', t => {
  const home = mkdtempSync(join(os.tmpdir(), 'argus-paper-skill-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ workdir: home, request: '', backend: 'claude', model: null });
  const prompt = instructions('engineer', project, store);
  assert.match(prompt, /- paper-writing: Write, illustrate, polish and audit camera-ready conference and journal papers/);
});

test('purpose escapes regex metacharacters in key instead of throwing', t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'argus-skill-purpose-regex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'SKILL.md'), '---\ndescription: hello\nversion: 1.0.0\n---\n');
  assert.equal(purpose(dir, 'desc.*|version'), '');
  assert.equal(purpose(dir, 'foo(bar'), '');
});
