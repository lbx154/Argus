import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { formSchema, judge } from '../src/agent/handoff.js';
import { allowance, estimate } from '../src/allowance.js';
import { captureInput } from '../src/claims.js';
import { Flow } from '../src/flow.js';
import { webEvents } from '../src/serve/views.js';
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

function damagedLedger(t: TestContext, usd: number) {
  const home = mkdtempSync(join(tmpdir(), 'allowance-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const store = new Store(home);
  const { id } = store.create({ workdir: home, request: '', backend: 'codex', model: null });
  const project = store.load(id);
  project.tasks.push({ id: 't1', title: 'Claim', objective: 'Check the claim', from: 'manager', status: 'closed', holder: 'engineer', note: null,
    claim: { method: 'review', statement: 'x', source: '', artifact: '', request: 'Check the claim', limits: { seconds: 300, usd }, rejected: [] } });
  store.save(project);
  const usageFile = join(store.dir(id), 'usage.jsonl');
  writeFileSync(usageFile, '{"model":"unknown","tokens":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1},"cost_usd":null}\n{\n');
  const requests: AgentRequest[] = [];
  const callAgent: CallAgent = async r => {
    requests.push(r);
    return { callId: 'test', threadId: 'manager', completed: true, error: null,
      handoff: { form: r.form, to: 'operator', letters: ['Done.'] }, model: 'test', usage: null, ms: 1 };
  };
  return { flow: new Flow(store, callAgent), id, requests, store, usageFile, callAgent };
}

test('a project with a spending limit holds dispatch until its usage ledger is repaired', async t => {
  const { flow, id, requests, store, usageFile } = damagedLedger(t, 1);
  await flow.say(id, 'Check the project');
  await flow.settled(id);
  assert.equal(requests.length, 0);
  assert.equal(store.load(id).status, 'failed');
  assert.match(store.load(id).error ?? '', /spending limit.*usage ledger.*line 2.*Resume/);
  rmSync(usageFile);
  mkdirSync(usageFile);
  flow.resume(id);
  await flow.settled(id);
  assert.equal(requests.length, 0);
  assert.match(store.load(id).error ?? '', /spending limit.*read the usage ledger.*Resume/);
  rmSync(usageFile, { recursive: true });
  writeFileSync(usageFile, '{"cost_usd":0.01}\n');
  flow.resume(id);
  assert.equal((await flow.settled(id)).status, 'idle');
  assert.deepEqual(requests.map(r => r.role), ['manager']);
});

test('a time-only project still dispatches with a damaged usage ledger', async t => {
  const { flow, id, requests } = damagedLedger(t, 0);
  await flow.say(id, 'Check the project');
  assert.equal((await flow.settled(id)).status, 'idle');
  assert.deepEqual(requests.map(r => r.role), ['manager']);
});

test('a capped project remembers its usage across ledger loss, truncation and restart', async t => {
  const { flow, id, requests, store, usageFile, callAgent } = damagedLedger(t, 1);
  rmSync(usageFile);
  await flow.say(id, 'The first request has no ledger yet');
  assert.equal((await flow.settled(id)).status, 'idle');
  const paid = '{"cost_usd":0.125}\n{"cost_usd":0}\n{"cost_usd":0.25}\n';
  writeFileSync(usageFile, paid);
  await flow.say(id, 'Read the existing receipts');
  assert.equal((await flow.settled(id)).status, 'idle');
  assert.equal(requests.length, 2);

  for (const [label, remaining] of [
    ['empty', ''], ['missing', null], ['fewer receipts', '{"cost_usd":0.125}\n{"cost_usd":0.25}\n'],
    ['lower spend', '{"cost_usd":0}\n{"cost_usd":0}\n{"cost_usd":0.25}\n'],
  ] as const) {
    if (remaining === null) rmSync(usageFile);
    else writeFileSync(usageFile, remaining);
    const restarted = new Flow(store, callAgent);
    const before: number = requests.length;
    await restarted.say(id, `Check the ${label} ledger`);
    assert.equal((await restarted.settled(id)).status, 'failed', label);
    assert.equal(requests.length, before, label);
    assert.match(store.load(id).error ?? '', /usage ledger has less .* than previously recorded.*Resume/);
    writeFileSync(usageFile, paid);
    restarted.resume(id);
    assert.equal((await restarted.settled(id)).status, 'idle');
    assert.equal(requests.length, before + 1);
  }
});

test('reordering priced receipts preserves a capped project’s saved balance', async t => {
  const { flow, id, requests, store, usageFile, callAgent } = damagedLedger(t, 1);
  // The old snapshot saved the floating-point sum of these receipts in their original order.
  const project = store.load(id);
  Object.assign(project, { usageHighWater: { receipts: 3, spent: .1 + .2 + .3 } });
  store.save(project);
  for (const costs of [[.3, .2, .1], [.1, .2, .3]]) {
    writeFileSync(usageFile, costs.map(cost_usd => JSON.stringify({ cost_usd })).join('\n') + '\n');
    await flow.say(id, 'Check the reordered ledger');
    assert.equal((await flow.settled(id)).status, 'idle');
  }
  const restarted = new Flow(store, callAgent);
  await restarted.say(id, 'Check again after restart');
  assert.equal((await restarted.settled(id)).status, 'idle');
  assert.equal(requests.length, 3);
});

for (const marker of [{}, null, { receipts: '3', spent: '0.6' }, { receipts: 1.5, spent: .6 },
  { receipts: -1, spent: .6 }, { receipts: 3, spent: -1 }, { receipts: 3, spent: Infinity }]) {
  test(`a capped project holds with a missing ledger and invalid watermark ${JSON.stringify(marker)}`, async t => {
    const { id, requests, store, usageFile, callAgent } = damagedLedger(t, 1);
    const paid = [0.1, 0.2, 0.3].map(cost_usd => JSON.stringify({ cost_usd })).join('\n') + '\n';
    writeFileSync(usageFile, paid);
    const first = new Flow(store, callAgent);
    await first.say(id, 'Observe the receipts');
    assert.equal((await first.settled(id)).status, 'idle');
    const saved = store.load(id);
    const watermark = saved.usageHighWater;
    assert.ok(watermark);
    Object.assign(saved, { usageHighWater: marker });
    store.save(saved);
    rmSync(usageFile);

    const restarted = new Flow(store, callAgent);
    await restarted.say(id, 'Check with damaged storage');
    assert.equal((await restarted.settled(id)).status, 'failed');
    assert.match(store.load(id).error ?? '', /invalid saved usage high-water record.*Resume/);
    assert.equal(requests.length, 1);

    // Restore the last verified watermark, preserving the pending work in the current snapshot.
    store.save({ ...store.load(id), usageHighWater: watermark });
    const repaired = new Flow(store, callAgent);
    repaired.resume(id);
    assert.equal((await repaired.settled(id)).status, 'failed');
    assert.match(store.load(id).error ?? '', /fewer receipts than previously recorded/);
    assert.equal(requests.length, 1);

    writeFileSync(usageFile, paid);
    repaired.resume(id);
    assert.equal((await repaired.settled(id)).status, 'idle');
    assert.equal(requests.length, 2);
  });
}

test('planning estimates use cached input once, include earlier calls and keep unknown prices unknown', () => {
  const counts = { input_tokens: 100000, cached_input_tokens: 90000, output_tokens: 1000 };
  assert.equal(estimate('gpt-6.2-sol', counts), .043);
  assert.equal(estimate('no-known-price', counts), null);
  const a = allowance({ seconds: 0, usd: .1 }, new Date().toISOString(), .01)!;
  assert.match(a.initial, /USD 0.09/);
  assert.match(a.update('gpt-6.2-sol', counts)!, /USD 0.05/);
  assert.match(a.update('gpt-6.2-sol', counts)!, /USD 0.00/);
  assert.equal(a.update('unknown', counts), undefined);
});

test('the pack can distinguish a strategy checkpoint from the last chance to deliver', () => {
  const a = allowance({ seconds: 0, usd: 1 }, new Date().toISOString(), 0, { checkpoint: 'Change routes.', finish: 'Save now.' })!;
  const counts = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 40000 };
  assert.match(a.update('gpt-6.2-sol', counts)!, /Change routes/);
  assert.equal(a.update('gpt-6.2-sol', { ...counts, output_tokens: 1 }), undefined);
  assert.match(a.update('gpt-6.2-sol', { ...counts, output_tokens: 44000 })!, /Save now/);
});
