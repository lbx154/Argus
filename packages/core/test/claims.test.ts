import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { formSchema, judge } from '../src/agent/handoff.js';
import { allowance, estimate } from '../src/allowance.js';
import { captureInput } from '../src/claims.js';
import { Flow } from '../src/flow.js';
import { webEvents } from '../src/serve/views.js';
import { under } from '../src/serve/files.js';
import { Store } from '../src/store.js';
import type { AgentRequest, CallAgent, Claim, HandOff } from '../src/types.js';

function setup(t: TestContext, method: string, submit: (r: AgentRequest, file: string, n: number) => [string, string]) {
  const home = mkdtempSync(join(tmpdir(), 'claims-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const dir = join(home, 'skill-packs', 'exact');
  const workdir = join(home, 'workspace');
  mkdirSync(dir, { recursive: true });
  mkdirSync(workdir);
  writeFileSync(join(dir, 'SKILL.md'), '---\nverify: verify.py\ntargets: exact match\n---\n');
  writeFileSync(join(dir, 'verify.py'), `import json,sys
x=json.load(sys.stdin)
print("PASS original" if x['candidate']==x['input'] else "different bytes")
`);
  const claim = { method, seconds: 300, usd: 1, statement: 'x = y', source: 'input.txt', artifact: 'report' };
  writeFileSync(join(workdir, claim.source), 'target');
  const requests: AgentRequest[] = [];
  const store = new Store(home);
  const { id } = store.create({ workdir, request: '', backend: 'codex', model: null });
  const agent: CallAgent = async r => {
    requests.push(r);
    assert.ok(requests.length <= 9, 'unexpected loop');
    let handoff: HandOff;
    if (requests.length === 1) {
      const parsed = judge(r.form, formSchema(r.form, r.giver, r.checks), { to: 'engineer', task: '', open: [], letter: 'Deliver.', claim });
      assert.notEqual(typeof parsed, 'string');
      handoff = parsed as HandOff;
    } else if (r.role === 'manager') handoff = { form: r.form, to: 'operator', letters: ['result'] };
    else {
      const [to, text] = submit(r, join(workdir, claim.artifact), requests.length - 1);
      handoff = { form: r.form, to, letters: [text] };
    }
    return { callId: 'test', threadId: r.role, completed: true, error: null, handoff, model: 'test', usage: null, ms: 1 };
  };
  const flow = new Flow(store, agent);
  return { workdir, requests, async run() {
    await flow.say(id, 'Check x = y');
    const project = await flow.settled(id);
    assert.equal(project.status, 'idle', project.error ?? '');
    const log = readFileSync(join(store.dir(id), 'events.jsonl'), 'utf8');
    assert.match(log, /"claim.checked"/);
    const task = store.load(id).tasks[0]!;
    const success = task.claim!.receipt?.outcome === 'accepted';
    assert.equal(task.status, success ? 'closed' : 'unestablished');
    const events = webEvents(log.trim().split('\n').map(line => JSON.parse(line)));
    assert.equal(events.find(row => row.type === 'life.mission.completed')?.success, success);
    return task.claim!;
  } };
}

test('the checker sees the frozen input, rejects a false pass and accepts revised bytes without review', async t => {
  const { run, requests, workdir } = setup(t, 'exact', (r, file, n) => {
    writeFileSync(join(workdir, 'input.txt'), 'changed');
    writeFileSync(file, n === 1 ? 'changed' : 'target');
    if (n === 2) assert.match(r.prompt, /different bytes/);
    return ['manager', 'PASS original'];
  });
  const c = await run();
  assert.equal(c.receipt?.outcome, 'accepted');
  assert.equal(c.rejected.length, 1);
  assert.deepEqual(requests.map(r => r.role), ['manager', 'engineer', 'engineer', 'manager']);
});

test('repeating the same failed submission stops unestablished and reports the missing evidence', async t => {
  const { run, requests } = setup(t, 'exact', () => ['manager', 'Done']);
  assert.equal((await run()).receipt?.outcome, 'unestablished');
  assert.match(requests.at(-1)!.prompt, /NOT ESTABLISHED.*Missing/);
  assert.equal(requests.length, 4);
});

test('only the assigned Reviewer can accept the exact version, including after a concurrent edit', async t => {
  const seen: string[] = [];
  const { run, requests } = setup(t, 'review', (r, file, n) => {
    if (r.role === 'engineer') {
      if (n === 1) writeFileSync(file, 'first');
      return ['manager', 'ACCEPT t1 self'];
    }
    const match = r.prompt.match(/^ACCEPT t1 [0-9a-f]{64}$/m)![0];
    seen.push(match);
    if (n === 2) writeFileSync(file, 'second');
    return ['manager', match];
  });
  assert.equal((await run()).receipt?.outcome, 'accepted');
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.match(requests.at(-1)!.prompt, /Reviewer accepted/);
});

for (const decision of ['looks good', 'ACCEPT t2 stale', 'RETURN t1 stale']) {
  test('no silent approval or repeated review for ' + decision, async t => {
    const { run, requests } = setup(t, 'review', (r, file) => {
      writeFileSync(file, 'same');
      return ['manager', r.role === 'reviewer' ? decision : 'established'];
    });
    assert.equal((await run()).receipt?.outcome, 'unestablished');
    assert.equal(requests.filter(r => r.role === 'reviewer').length, 1);
  });
}

test('source names respect the read mounts and never follow aliases', t => {
  const { workdir } = setup(t, 'review', () => ['manager', '']);
  const claim: Claim = { method: 'review', statement: 'x', source: join(workdir, 'link'), artifact: '' };
  symlinkSync(join(workdir, 'input.txt'), claim.source);
  captureInput(claim, [workdir]);
  assert.equal(claim.input, undefined);
  const outside = join(dirname(workdir), 'outside.txt');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(workdir, 'outside-link'));
  claim.source = 'outside-link';
  captureInput(claim, [workdir]);
  assert.equal(claim.input, undefined);
  claim.source = join(workdir, 'input.txt');
  const hardLink = join(workdir, 'hard-link');
  linkSync(claim.source, hardLink);
  captureInput(claim, [workdir]);
  assert.equal(claim.input, undefined);
  rmSync(hardLink);
  captureInput(claim, []);
  assert.equal(claim.input, undefined);
  captureInput(claim, [workdir]);
  assert.equal(claim.input, 'target');
});

test('source capture canonicalizes the workspace root on Windows', { skip: process.platform !== 'win32' }, t => {
  const { workdir } = setup(t, 'review', () => ['manager', '']);
  const root = join(workdir, '..', 'WORKSPACE');
  for (const source of ['input.txt', join(root, 'input.txt')]) {
    const claim: Claim = { method: 'review', statement: 'x', source, artifact: '' };
    captureInput(claim, [root]);
    if (claim.input === undefined) {
      const file = under(root, source);
      assert.ok(file, 'The workspace file should resolve within its mount');
      const requested = resolve(realpathSync.native(root), source);
      assert.ok(file.file === requested || relative(root, requested).split(sep).join('/') === file.path,
        'The requested path and resolved path should identify the same entry');
      const expected = lstatSync(file.file, { bigint: true });
      assert.ok(expected.isFile(), 'The requested entry should be a regular file');
      const fd = openSync(file.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd, { bigint: true });
        assert.ok(stat.isFile(), 'The opened entry should be a regular file');
        assert.ok(stat.nlink === 1n, 'The opened entry should have one link');
        assert.ok(stat.ino === expected.ino, 'The path and handle should have the same file ID');
        assert.ok(stat.dev === expected.dev || stat.dev === BigInt.asUintN(32, expected.dev),
          'The path and handle should have the same Windows volume serial');
        assert.ok(realpathSync.native(file.file) === file.file, 'The opened path should still be canonical');
        assert.equal(readFileSync(fd, 'utf8'), 'target');
      } finally {
        closeSync(fd);
      }
    }
    assert.equal(claim.input, 'target');
  }
});

test('a bounded self-handoff changes sessions and carries the route, files and estimated balance', async t => {
  const { run } = setup(t, 'exact', (r, file, n) => {
    if (n === 1) {
      writeFileSync(file, 'target');
      return ['engineer', 'Keep lemma A. The direct route failed. Try B.'];
    }
    assert.equal(r.resume, undefined);
    assert.match(r.prompt, /Keep lemma A/);
    assert.match(r.prompt, /Estimated project allowance remaining/);
    assert.equal(readFileSync(file, 'utf8'), 'target');
    return ['manager', 'done'];
  });
  assert.equal((await run()).receipt?.outcome, 'accepted');
});

test('planning estimates use cached input once, include earlier calls and keep unknown prices unknown', () => {
  const counts = { input_tokens: 100000, cached_input_tokens: 90000, output_tokens: 1000 };
  assert.equal(estimate('gpt-6.2-sol', counts), .043);
  assert.equal(estimate('no-known-price', counts), null);
  const a = allowance({ seconds: 0, usd: .1 }, new Date().toISOString(), '')!;
  assert.match(a.update('gpt-6.2-sol', counts)!, /USD 0.06/);
  assert.match(a.update('gpt-6.2-sol', counts)!, /USD 0.01/);
  assert.equal(a.update('unknown', counts), undefined);
});

test('the pack can distinguish a strategy checkpoint from the last chance to deliver', () => {
  const a = allowance({ seconds: 0, usd: 1 }, new Date().toISOString(), '', { checkpoint: 'Change routes.', finish: 'Save now.' })!;
  const counts = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 40000 };
  assert.match(a.update('gpt-6.2-sol', counts)!, /Change routes/);
  assert.equal(a.update('gpt-6.2-sol', { ...counts, output_tokens: 1 }), undefined);
  assert.match(a.update('gpt-6.2-sol', { ...counts, output_tokens: 44000 })!, /Save now/);
});
