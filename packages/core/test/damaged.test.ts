import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectRow } from '@argus/contracts';
import type { AgentRequest, CallAgent } from '../src/types.js';
import { Store } from '../src/store.js';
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
