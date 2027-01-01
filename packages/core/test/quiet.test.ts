import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRequest, CallAgent } from '../src/types.js';
import { Store, type FlowEvent } from '../src/store.js';
import { Flow } from '../src/flow.js';
import { readEvents, webEvents } from '../src/serve/views.js';

const MINUTE = 60_000;
const tick = () => new Promise(resolve => setImmediate(resolve));

/** A project whose Engineer's one turn stays open, on a clock the test moves, until the test ends it. */
async function openTurn(t: TestContext, quietMinutes?: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-01T00:00:00Z') });
  const home = mkdtempSync(join(tmpdir(), 'argus-quiet-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const requests: AgentRequest[] = [];
  let end = (_error?: Error): void => {};
  const ended = new Promise<void>((resolve, reject) => { end = error => error ? reject(error) : resolve(); });
  let managed = 0;
  const callAgent: CallAgent = async request => {
    requests.push(request);
    if (request.role === 'engineer') await ended;
    const to = request.role === 'engineer' ? 'manager' : managed++ ? 'operator' : 'engineer';
    return { callId: `call-${requests.length}`, threadId: `${request.role}-1`, completed: true, error: null, model: 'fake', usage: null, ms: 1,
      handoff: { form: request.form, to, letters: ['Prove the ring lemma.'] } };
  };
  const flow = new Flow(store, callAgent);
  const { id } = store.create({ workdir: home, request: 'the request', backend: 'copilot', model: null });
  if (quietMinutes !== undefined) flow.edit(id, project => { project.quietMinutes = quietMinutes; });
  const events = (): FlowEvent[] => readFileSync(join(store.dir(id), 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as FlowEvent);
  const quiet = () => events().flatMap(event => event.type === 'turn.quiet' ? [event] : []);
  await flow.say(id, 'Start.');
  while (requests.length < 2) await tick();
  return { flow, store, id, requests, events, quiet, end, turn: requests[1]!, /** A minute at a time: one long tick shows every timer in it the clock at its end. */
    pass: (minutes: number) => { for (let at = 0; at < minutes; at++) t.mock.timers.tick(MINUTE); } };
}

test('a turn that shows nothing new for half an hour is reported, with what it was doing, and goes on', async t => {
  const { flow, store, id, requests, events, quiet, end, turn, pass } = await openTurn(t);
  turn.onStep?.({ kind: 'command', text: 'verus-run --preset ring' });
  turn.onOutput?.('error: loop invariant\n950 |   while index < limit {\n    |   ^^^^^^^^^^^^^^^\n\n', true);
  pass(29);
  assert.equal(quiet().length, 0);
  pass(1);
  assert.deepEqual(quiet().map(({ role, task, minutes, doing, output }) => ({ role, task, minutes, doing, output })), [{
    role: 'engineer', task: 't1', minutes: 30, doing: { kind: 'command', text: 'verus-run --preset ring' }, output: '950 |   while index < limit {',
  }]);
  assert.match(quiet()[0]!.text, /Engineer on t1 .* 30 minutes.*verus-run --preset ring.*while index < limit.*nothing was stopped/s);
  // The page has it as a notice on the task.
  assert.ok(webEvents(readEvents(store, id)).some(row => row.type === 'life.status' && row.quiet === 30 && row.operator_alert === true && row.item_id === 't1'));

  // Each further warning needs twice the silence: two more in the next three hours.
  pass(180);
  assert.deepEqual(quiet().map(event => event.minutes), [30, 60, 120]);
  // Nobody was sent anything, and the turn is the one that began.
  assert.equal(requests.length, 2);
  assert.equal(turn.signal?.aborted ?? false, false);
  end();
  assert.equal((await flow.settled(id)).status, 'idle');
  assert.equal(events().filter(event => event.type === 'call.start' && event.role === 'engineer').length, 1);
  assert.equal(events().some(event => event.type === 'progress.warning'), false);
  pass(600);
  assert.equal(quiet().length, 3);
});

test('a long build that keeps printing is not quiet, even when its lines repeat', async t => {
  const { flow, id, quiet, end, turn, pass } = await openTurn(t);
  turn.onStep?.({ kind: 'command', text: 'make all' });
  for (let at = 0; at < 12; at++) { pass(20); turn.onOutput?.('.', true); }
  assert.equal(quiet().length, 0);
  end();
  await flow.settled(id);
});

test('asking a silent command again and again is quiet: the same answer is nothing new', async t => {
  const { flow, id, quiet, end, turn, pass } = await openTurn(t);
  turn.onStep?.({ kind: 'command', text: 'verus-run' });
  turn.onOutput?.('checking ring.rs\n', true);
  for (let at = 0; at < 12; at++) { pass(3); turn.onOutput?.('checking ring.rs\n<still running after 180 seconds>', false); }
  assert.deepEqual(quiet().map(({ minutes, output }) => ({ minutes, output })), [{ minutes: 30, output: 'checking ring.rs' }]);
  end();
  await flow.settled(id);
});

test('reading, writing words and editing are news; a silence after a warning must be twice as long', async t => {
  const { flow, id, quiet, end, turn, pass } = await openTurn(t);
  pass(20); turn.onOutput?.('the contents of a file', false);
  pass(20); turn.onWords?.('The lemma holds because');
  pass(20); turn.onStep?.({ kind: 'edit', text: 'ring.rs' });
  pass(20); turn.onStep?.({ kind: 'edit', text: 'ring.rs' });
  assert.equal(quiet().length, 0);
  pass(30);
  assert.deepEqual(quiet().map(({ minutes, doing }) => ({ minutes, doing })), [{ minutes: 30, doing: { kind: 'edit', text: 'ring.rs' } }]);
  turn.onStep?.({ kind: 'message', text: 'Going on.' });
  pass(59);
  assert.equal(quiet().length, 1);
  pass(1);
  assert.deepEqual(quiet().map(event => event.minutes), [30, 60]);
  end();
  await flow.settled(id);
});

test('the threshold is the project\'s, and 0 turns the warning off', async t => {
  await t.test('ten minutes', async t => {
    const { flow, id, quiet, end, pass } = await openTurn(t, 10);
    pass(10);
    assert.deepEqual(quiet().map(event => event.minutes), [10]);
    end();
    await flow.settled(id);
  });
  await t.test('off', async t => {
    const { flow, id, quiet, end, pass } = await openTurn(t, 0);
    pass(24 * 60);
    assert.equal(quiet().length, 0);
    end();
    await flow.settled(id);
  });
});

test('a turn that throws takes its quiet clock with it', async t => {
  const { flow, id, quiet, end, pass } = await openTurn(t);
  end(new Error('the CLI is gone'));
  assert.equal((await flow.settled(id)).status, 'failed');
  pass(24 * 60);
  assert.equal(quiet().length, 0);
});

test('a warning that cannot be written does not touch the turn', async t => {
  const { flow, store, id, end, turn, pass } = await openTurn(t);
  const append = store.append.bind(store);
  t.mock.method(store, 'append', (project: string, event: FlowEvent) => {
    if (event.type === 'turn.quiet') throw new Error('disk full');
    return append(project, event);
  });
  const said = t.mock.method(process.stderr, 'write', () => true);
  pass(30);
  assert.match(String(said.mock.calls[0]?.arguments[0]), /disk full/);
  said.mock.restore();
  assert.equal(turn.signal?.aborted ?? false, false);
  end();
  assert.equal((await flow.settled(id)).status, 'idle');
});
