import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectRow } from '@argus/contracts';
import type { AgentRequest, CallAgent } from '../src/types.js';
import { Store } from '../src/store.js';
import { instructions } from '../src/prompts.js';
import { serve } from '../src/serve/index.js';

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

test('the server starts, shows and outlives projects whose record cannot be read', async t => {
  const { home, store, make, damage, untouched, log, clean } = setup(t);
  const web = join(home, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'manifest.webmanifest'), '{"name":"Argus"}');
  const requests: AgentRequest[] = [];
  const callAgent: CallAgent = async request => {
    requests.push(request);
    return { callId: 'c', threadId: 'thread', completed: true, error: null, handoff: { form: request.form, to: 'operator', letters: ['Hello.'] }, model: null, usage: null, ms: 1 };
  };
  const chief = store.chief({ backend: 'codex', model: null })!;
  store.save({ ...chief, onRest: 'Check progress.' });
  const good = make('Good');
  damage();
  const served = await serve({ store, callAgent, backend: 'codex', model: null, port: 0, web });
  t.after(() => served.close());
  t.after(clean);
  const get = (path: string) => fetch(served.url + path);
  const rows = async () => (await (await get('/api/projects')).json() as { projects: ProjectRow[] }).projects;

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

  // When work comes to rest the chief is looked up in the list, where no request catches a throw.
  await (await fetch(`${served.url}/api/projects/${good.id}/message/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hi', request_id: 'r' }),
  })).text();
  for (let tries = 0; !requests.some(request => request.cwd === chief.workdir); tries++) {
    assert.ok(tries < 200, 'the chief hears that the work rests');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await rows()).length, 4);
  untouched();

  // A restored record is a project again, with no restart.
  writeFileSync(join(store.dir('p-bad1'), 'project.json'), JSON.stringify({ ...good, id: 'p-bad1' }));
  assert.equal((await rows()).find(row => row.id === 'p-bad1')!.unreadable, undefined);
  assert.ok(!existsSync(join(store.dir('p-bad0'), 'project.json')));
});
