import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { ProjectRow } from '@argus/contracts';
import type { AgentRequest, CallAgent } from '../src/types.js';
import { Store } from '../src/store.js';
import { Flow } from '../src/flow.js';
import { instructions } from '../src/prompts.js';
import { serve, type Served } from '../src/serve/index.js';

const TORN = '{"id":"p-bad1","tasks":[';

/** A state root with a project that has no project.json and one whose project.json is not valid JSON. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'argus-damaged-'));
  const store = new Store(home);
  const make = (request: string) => store.create({ request, workdir: '', backend: 'codex', model: null });
  const damage = () => {
    mkdirSync(store.dir('p-bad0'), { recursive: true });
    mkdirSync(store.dir('p-bad1'), { recursive: true });
    writeFileSync(join(store.dir('p-bad1'), 'project.json'), TORN);
  };
  /** Nothing was written to either, and neither was deleted. */
  const untouched = () => {
    assert.deepEqual(readdirSync(store.dir('p-bad0')), []);
    assert.deepEqual(readdirSync(store.dir('p-bad1')), ['project.json']);
    assert.equal(readFileSync(join(store.dir('p-bad1'), 'project.json'), 'utf8'), TORN);
  };
  const log = { text: '' };
  t.mock.method(process.stderr, 'write', (text: string) => { log.text += text; return true; });
  const clean = () => rmSync(home, { recursive: true, force: true });
  return { home, store, make, damage, untouched, log, clean };
}

test('a project whose record cannot be read is reported, once in the log, and the others are listed', t => {
  const { store, make, damage, untouched, log, clean } = setup(t);
  t.after(clean);
  const good = make('Good');
  damage();
  // Valid JSON, but not a project.
  mkdirSync(store.dir('p-bad2'));
  writeFileSync(join(store.dir('p-bad2'), 'project.json'), '{}');
  assert.deepEqual(store.list().map(project => project.id), [good.id]);
  assert.deepEqual(store.scan().damaged.map(({ id }) => id).sort(), ['p-bad0', 'p-bad1', 'p-bad2']);
  for (const id of ['p-bad0', 'p-bad1', 'p-bad2']) assert.equal(log.text.split(`${id}: Argus cannot read`).length, 2, log.text);
  untouched();
});

test('no second chief is made while a project that may be the chief cannot be read', t => {
  const { store, damage, untouched, clean } = setup(t);
  t.after(clean);
  damage();
  assert.equal(store.chief({ backend: 'codex', model: null }), undefined);
  assert.deepEqual(store.list(), []);
  untouched();
});

test('a project that could not be saved leaves no directory behind', t => {
  const { home, store, make, clean } = setup(t);
  t.after(clean);
  t.mock.method(store, 'save', () => { throw new Error('ENOSPC'); });
  assert.throws(() => make('New'), /ENOSPC/);
  assert.deepEqual(readdirSync(join(home, 'projects')), []);
});

for (const [what, spoil] of [
  ['torn', (path: string) => writeFileSync(path, TORN)],
  ['gone', (path: string) => rmSync(path)],
] as const) test(`a record ${what} while the team works is not saved over: the turn is kept beside it and the team stops till Resume`, async t => {
  const { store, make, log, clean } = setup(t);
  t.after(clean);
  const { id } = make('');
  const path = join(store.dir(id), 'project.json');
  const roles: string[] = [];
  let broken = false;
  const callAgent: CallAgent = async request => {
    roles.push(request.role);
    // The Engineer hands its work to the Reviewer; the record is damaged during that turn.
    if (request.role === 'engineer' && !broken) { broken = true; spoil(path); }
    const to = request.role === 'manager' ? roles.length === 1 ? 'engineer' : 'operator' : request.role === 'engineer' ? 'reviewer' : 'manager';
    return { callId: 'c', threadId: `${request.role}-thread`, completed: true, error: null, handoff: { form: request.form, to, letters: [`From the ${request.role}.`] }, model: null, usage: null, ms: 1 };
  };
  const files = () => readdirSync(store.dir(id)).filter(name => name.startsWith('project.'));
  const flow = new Flow(store, callAgent);
  await flow.say(id, 'Do it');
  await flow.settled(id);
  await wait(50);

  // The damaged file is as it was, and no turn followed the one under way.
  if (what === 'torn') assert.equal(readFileSync(path, 'utf8'), TORN);
  assert.deepEqual(roles, ['manager', 'engineer']);
  const kept = files().filter(name => name !== 'project.json');
  assert.deepEqual(files().length, what === 'torn' ? 2 : 1);
  assert.match(kept[0]!, /^project\.unsaved-.*\.json$/);
  // The operator is told, with where the work is; the log says it once.
  const [damaged] = store.scan().damaged;
  assert.ok(damaged!.error.includes(join(store.dir(id), kept[0]!)), damaged!.error);
  assert.equal(log.text.split('Argus cannot read').length, 2, log.text);
  const statuses = readFileSync(join(store.dir(id), 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.type === 'status');
  assert.deepEqual(statuses.map(event => event.status), ['working', 'stopped']);

  // The copy holds the Engineer's turn: in place of the record, the work goes on from there.
  copyFileSync(join(store.dir(id), kept[0]!), path);
  const restored = store.load(id);
  assert.equal(restored.status, 'stopped');
  assert.match(restored.error!, /could no longer read .*project\.json.*then Resume/);
  assert.equal(restored.tasks[0]!.holder, 'reviewer');
  assert.equal(restored.tasks[0]!.note!.text, 'From the engineer.');
  const again = new Flow(store, callAgent);
  again.resume(id);
  const done = await again.settled(id);
  assert.deepEqual(roles, ['manager', 'engineer', 'reviewer', 'manager']);
  assert.deepEqual([done.status, done.error, done.tasks[0]!.status], ['idle', null, 'closed']);
  assert.equal(store.load(id).status, 'idle');
  assert.deepEqual(files().sort(), [...kept, 'project.json'].sort());
});

test('a second damage does not replace the work kept from the first', async t => {
  const { store, make, clean } = setup(t);
  t.after(clean);
  const project = make('First');
  const path = join(store.dir(project.id), 'project.json');
  const damage = (request: string) => { writeFileSync(path, TORN); store.save({ ...project, request }); };
  damage('First work');
  writeFileSync(path, JSON.stringify(project));
  assert.equal(store.save(project), undefined);
  await wait(5);
  damage('Second work');
  const kept = readdirSync(store.dir(project.id)).filter(name => name.startsWith('project.unsaved-')).sort();
  assert.deepEqual(kept.map(name => JSON.parse(readFileSync(join(store.dir(project.id), name), 'utf8')).request), ['First work', 'Second work']);
});

/** A server over that state root, with a chief that hears when work rests and a project named Good. */
async function start(t: TestContext, before: (root: ReturnType<typeof setup>) => void = () => {}) {
  const root = setup(t);
  const { home, store, make, clean } = root;
  const web = join(home, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'manifest.webmanifest'), '{"name":"Argus"}');
  const requests: AgentRequest[] = [];
  const callAgent: CallAgent = async request => {
    requests.push(request);
    // '<task>' has the Manager open a task, whose Engineer reports back: the project's work runs, then rests.
    const to = request.role === 'manager' && request.prompt.includes('<task>') ? 'engineer' : request.role === 'engineer' ? 'manager' : 'operator';
    return { callId: 'c', threadId: 'thread', completed: true, error: null, handoff: { form: request.form, to, letters: ['Hello.'] }, model: null, usage: null, ms: 1 };
  };
  const chief = store.chief({ backend: 'codex', model: null })!;
  store.save({ ...chief, onRest: 'Check progress.' });
  const good = make('Good');
  before(root);
  let served: Served | undefined;
  t.after(async () => { await served?.close(); clean(); });
  const { url } = served = await serve({ store, callAgent, backend: 'codex', model: null, port: 0, web });
  const get = (path: string) => fetch(url + path);
  const rows = async () => (await (await get('/api/projects')).json() as { projects: ProjectRow[] }).projects;
  /** Good's team does a task and rests; the chief is told. */
  const workAndRest = async () => {
    await (await fetch(`${url}/api/projects/${good.id}/message/stream`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '<task>', request_id: 'r' }),
    })).text();
    for (let tries = 0; !requests.some(request => request.cwd === chief.workdir); tries++) {
      assert.ok(tries < 200, 'the chief hears that the work rests');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return { ...root, chief, good, get, rows, workAndRest };
}

test('records damaged while the server runs do not end it when another project comes to rest', async t => {
  const { damage, untouched, rows, workAndRest } = await start(t);
  damage();
  // The chief is looked up in the list of projects then, where no request catches a throw.
  await workAndRest();
  assert.equal((await rows()).length, 4);
  untouched();
});

test('the server starts with projects whose record cannot be read, shows what is wrong and takes them back once restored', async t => {
  const { store, chief, good, get, rows, untouched, log } = await start(t, ({ damage }) => damage());
  const listed = await rows();
  assert.deepEqual(listed.map(row => row.id).sort(), [chief.id, good.id, 'p-bad0', 'p-bad1'].sort());
  for (const id of ['p-bad0', 'p-bad1']) {
    const row = listed.find(project => project.id === id)!;
    assert.equal(row.unreadable, true);
    assert.match(row.last_message!, /cannot read this project's record.*project\.json/);
    assert.match(log.text, new RegExp(`${id}: Argus cannot read`));
    const opened = await get(`/api/projects/${id}/snapshot`);
    assert.equal(opened.status, 409);
    assert.match(await opened.text(), /cannot read this project's record/);
  }
  assert.equal((await get('/api/projects/p-0000/snapshot')).status, 404);
  assert.match(instructions('manager', store.load(chief.id), store), /- p-bad1: Argus cannot read/);
  untouched();

  // A restored record is a project again, with no restart.
  writeFileSync(join(store.dir('p-bad1'), 'project.json'), JSON.stringify({ ...good, id: 'p-bad1' }));
  assert.equal((await rows()).find(row => row.id === 'p-bad1')!.unreadable, undefined);
});

test('a status whose save finds the record damaged is recorded once, with why the work stopped', async t => {
  const { store, make, clean } = setup(t);
  t.after(clean);
  const { id } = make('');
  const flow = new Flow(store, async request => ({ callId: 'c', threadId: 't', completed: true, error: null, handoff: { form: request.form, to: 'operator', letters: ['Hello.'] }, model: null, usage: null, ms: 1 }));
  await flow.say(id, 'Hi');
  const project = await flow.settled(id);
  writeFileSync(join(store.dir(id), 'project.json'), TORN);
  flow.stop(id);
  assert.equal(project.status, 'stopped');
  const events = readFileSync(join(store.dir(id), 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.type === 'status');
  assert.equal(events.length, 1);
  assert.match(events[0].error, /could no longer read/);
});
