import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Runs } from '../src/serve/runs.js';
import { progressMap, snapshot, type Live, type Recorded } from '../src/serve/views.js';
import type { CallAgent } from '../src/types.js';

const clarification = readFileSync(new URL('./fixtures/map-clarification/events.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line) as Recorded);
const updates = readFileSync(new URL('./fixtures/manager-task-update/events.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line) as Recorded);

test('snapshot joins a live raw request to its map card, including a clarification sharing the original card', t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-map-calls-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ request: '', workdir: home, backend: 'codex', model: null });
  const path = join(store.dir(project.id), 'events.jsonl');
  const write = (events: Recorded[]) => writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  // The actual clarification record's second request is still answering q0.
  write(clarification.slice(0, 6));
  const started = Date.parse(clarification[5]!.ts) / 1000;
  project.forManager = [{ text: '都用 6 面。', request_id: 'operator-answer' }];
  const live: Live = { since: started - 60, calls: [{ role: 'manager', task: undefined, answers: 'operator-answer', started_ts: started }], requests: ['operator-answer'] };
  const reading = snapshot(store, project, live);
  assert.deepEqual(reading.daemon.calls, [{ role: 'manager', answers: 'operator-answer', started_ts: started, request_card_id: 'q0' }]);
  assert.deepEqual(progressMap(store, project, 0, []).tasks.map(card => card.id), ['q0']);
  // Two recorded requests have distinct cards; only the second is being answered now.
  const second = store.create({ request: '', workdir: home, backend: 'codex', model: null });
  writeFileSync(join(store.dir(second.id), 'events.jsonl'), updates.slice(0, 5).map(event => JSON.stringify(event)).join('\n') + '\n');
  const added = updates[2];
  assert.ok(added?.type === 'task.added');
  second.tasks = [added.task];
  second.status = 'working';
  const request = updates[4];
  assert.ok(request?.type === 'message' && request.request_id);
  second.forManager = [{ text: request.text, request_id: request.request_id }];
  live.calls[0]!.answers = request.request_id;
  live.requests = [request.request_id!];
  const multiple = snapshot(store, second, live);
  assert.deepEqual(multiple.daemon.calls, [{ role: 'manager', answers: request.request_id, started_ts: started, request_card_id: 'q4' }]);
  assert.deepEqual(progressMap(store, second, 0, []).tasks.filter(card => 'turn_kind' in card).map(card => card.id), ['q0', 'q4']);
  // Work status distinguishes a question at rest from an operator stop, regardless of liveness.
  second.questions = [{ role: 'engineer', task: added.task.id, question: '请问输出用中文还是英文？' }];
  second.forManager = [];
  const resting: Live = { since: null, calls: [], requests: [] };
  second.status = 'asking';
  assert.equal(snapshot(store, second, resting).work_status?.reason, 'operator_input');
  second.status = 'stopped';
  assert.equal(snapshot(store, second, resting).work_status?.reason, 'not_running');
  assert.deepEqual(snapshot(store, second, resting).daemon.calls, []);
});

for (const action of ['resume', 'stop', 'close', 'accounting hold', 'review']) {
  test(`a failed run's two-hour review respects the current owner after ${action}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'argus-timed-review-'));
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const store = new Store(home);
    const { id } = store.create({ request: '', workdir: '', backend: 'codex', model: null });
    const prompts: string[] = [];
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const runs = new Runs(store, async request => {
      prompts.push(request.prompt);
      if (prompts.length === 1) throw new Error('offline');
      if (action === 'review') await held;
      return { callId: 'after', threadId: 'after', completed: true, error: null, model: null, usage: null, ms: 1,
        handoff: { form: 'manager', to: 'operator', letters: ['Received.'] } };
    }, () => {});
    t.after(async () => { finish(); await runs.stopAll(); rmSync(home, { recursive: true, force: true }); });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    await runs.message(id, 'Start', 'first', () => {});
    await tick();
    assert.equal(runs.live(id).since, null);
    assert.equal(store.load(id).status, 'failed');
    runs.edit(id, project => {
      project.name = 'Edited while resting';
      project.sessions.planner = 'new-session';
      if (action === 'accounting hold') project.failures!.push({ role: 'planner', task: null, error: 'ENOSPC', usageWriteFailed: true });
    });
    if (action === 'resume') runs.resume(id);
    if (action === 'stop') runs.stop(id);
    if (action === 'close') await runs.stopAll();
    await tick();
    t.mock.timers.tick(2 * 3_600_000);
    await tick();
    if (action === 'review') {
      assert.match(prompts[1] ?? '', /a look at how the team works/);
      assert.notEqual(runs.live(id).since, null);
      assert.equal(runs.live(id).calls.length, 1);
      finish();
      await tick();
    }
    const current = store.load(id);
    assert.equal(prompts.length, action === 'resume' || action === 'review' ? 2 : 1);
    assert.equal(current.name, 'Edited while resting');
    assert.equal(current.sessions.planner, 'new-session');
    if (action === 'resume') assert.deepEqual([current.status, current.forManager, current.sessions.manager], ['idle', [], 'after']);
    if (action === 'accounting hold') assert.ok(current.failures?.some(failure => failure.usageWriteFailed));
  });
}

test('shutdown waits for a draft receipt and refuses subsequent standalone calls', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-shutdown-draft-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ request: '', workdir: '', backend: 'copilot', model: null });
  let release!: () => void, stopped = false, finished = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  const runs = new Runs(store, async request => {
    request.signal?.addEventListener('abort', () => { stopped = true; });
    await held;
    return { callId: 'draft', threadId: 'temp', completed: false, error: 'stopped', model: null, usage: null, ms: 1, handoff: null };
  }, () => {});
  const draft = () => runs.standalone(project.id, 'rewrite', { backend: 'copilot', form: 'manager', role: 'manager', prompt: 'draft',
    access: 'read', cwd: project.workdir, usageFile: join(home, 'usage'), callsDir: home });
  const running = draft();
  const closing = runs.stopAll().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = finished;
  release();
  await Promise.all([running, closing]);
  assert.deepEqual([stopped, early, finished], [true, false, true]);
  await assert.rejects(draft(), /shutting down/);
});

test('shutdown refuses new work and requests waiting for an aborted flow to settle', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-shutdown-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const make = () => store.create({ request: '', workdir: '', backend: 'codex', model: null }).id;
  const first = make(), other = make();
  let ready!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const runs = new Runs(store, async () => {
    calls++;
    ready();
    await held;
    return { callId: 'one', threadId: null, completed: false, error: 'stopped', model: null, usage: null, ms: 1, handoff: null };
  }, () => {});
  const send = (id: string, text: string) => runs.message(id, text, text, () => {});
  const active = send(first, 'in progress');
  await started;
  runs.stop(first);
  const waiting = send(first, 'arrived before shutdown');
  const closing = runs.stopAll();
  const late = send(other, 'arrived during shutdown');
  release();
  await Promise.all([active, closing]);
  const replies = await Promise.all([waiting, late]);
  assert.equal(calls, 1);
  for (const reply of replies) {
    assert.equal(reply.type, 'error');
    assert.match(String(reply.error), /shutting down/);
  }
  assert.deepEqual(store.load(first).forManager, [{ text: 'in progress', request_id: 'in progress' }]);
  assert.equal(store.load(other).forManager, undefined);
});

test('Runs records the new call time while the project run and another task continue', async t => {
  const home = mkdtempSync(join(tmpdir(), 'argus-map-call-clock-'));
  const store = new Store(home);
  const project = store.create({ request: 'Continue the work.', workdir: home, backend: 'codex', model: null });
  const added = updates[2];
  assert.ok(added?.type === 'task.added');
  project.tasks = [added.task];
  project.status = 'stopped';
  store.save(project);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let engineerReady!: () => void, managerReady!: () => void, finish!: () => void;
  const engineerStarted = new Promise<void>(resolve => { engineerReady = resolve; });
  const managerStarted = new Promise<void>(resolve => { managerReady = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const callAgent: CallAgent = async request => {
    (request.role === 'engineer' ? engineerReady : managerReady)();
    await Promise.race([finished, new Promise(resolve => request.signal?.addEventListener('abort', resolve, { once: true }))]);
    return { callId: request.role, threadId: null, completed: true, error: null, model: 'fixture', usage: null, ms: 1,
      handoff: request.role === 'manager' ? { form: 'manager', to: 'operator', letters: ['Recorded.'] } : null };
  };
  const runs = new Runs(store, callAgent, () => {});
  t.after(() => runs.stopAll());
  t.after(() => rmSync(home, { recursive: true, force: true }));
  runs.resume(project.id);
  await engineerStarted;
  assert.equal(runs.live(project.id).since, 1000);
  now += 75_000;
  const reply = runs.message(project.id, 'How is it going?', 'later-request', () => {});
  await managerStarted;
  assert.deepEqual(runs.live(project.id).calls.map(call => [call.role, call.answers, call.started_ts]), [
    ['engineer', undefined, 1000], ['manager', 'later-request', 1075],
  ]);
  const current = snapshot(store, store.load(project.id), runs.live(project.id));
  assert.equal(current.daemon.started_at_iso, new Date(1_000_000).toISOString());
  assert.equal(current.daemon.calls?.find(call => call.role === 'manager')?.started_ts, 1075);
  // The completed manager call leaves the live projection, not a persisted duplicate.
  finish();
  await reply;
  assert.ok(!runs.live(project.id).calls.some(call => call.role === 'manager'));
});
