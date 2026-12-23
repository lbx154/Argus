import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import type { BacklogItem } from '@argus/contracts';
import { Store, type Task } from '../src/store.js';
import { keep } from '../src/serve/files.js';
import { serve } from '../src/serve/index.js';
import { previewFetch } from './helpers/preview-fetch.js';
import { unified } from '../src/serve/versions.js';

/** A server over one project made by hand, with these files in its workdir; no call is made. */
async function setup(t: TestContext, files: Record<string, string> = {}, token?: string) {
  const home = await mkdtemp(join(tmpdir(), 'argus-workbench-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ workdir: join(home, 'work'), request: 'Chart the sales by region.', backend: 'codex', model: null });
  for (const [name, body] of Object.entries(files)) {
    await mkdir(dirname(join(project.workdir, name)), { recursive: true });
    await writeFile(join(project.workdir, name), body);
  }
  const served = await serve({ store, callAgent: () => assert.fail('no call is made'), backend: 'codex', model: null, port: 0, web: home, ...token ? { token } : {} });
  t.after(() => served.close());
  const call = (path: string, init: RequestInit = {}) =>
    fetch(served.url + path, { ...init, headers: { ...token ? { authorization: `Bearer ${token}` } : {}, ...init.headers } });
  const get = async <T = Record<string, unknown>>(path: string): Promise<T> => {
    const response = await call(path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return await response.json() as T;
  };
  return { store, project, call, get };
}

/** A zip's files by name, read from its directory as an unzip does, each checked against its CRC. */
function unzip(zip: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  for (let at = zip.readUInt32LE(end + 16), left = zip.readUInt16LE(end + 10); left--; at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)) {
    const local = zip.readUInt32LE(at + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)));
    assert.equal(crc32(data), zip.readUInt32LE(at + 16));
    files[zip.toString('utf8', at + 46, at + 46 + zip.readUInt16LE(at + 28))] = data.toString();
  }
  return files;
}

test('workspace trees use directory entries and never follow links; text opens only inside the workspace', async t => {
  const { project, call, get } = await setup(t, { 'src/main.txt': 'inside\n' });
  const outside = join(project.workdir, '..', 'outside.txt');
  await writeFile(outside, 'outside\n');
  await symlink('src/main.txt', join(project.workdir, 'inside-link'));
  await symlink('src', join(project.workdir, 'dir-link'));
  await symlink(outside, join(project.workdir, 'outside-link'));
  await symlink('missing', join(project.workdir, 'broken-link'));
  const base = `/api/v2/workspace/`;
  const query = `?sid=${project.id}&workspace_id=project:${project.id}`;
  const stats = t.mock.method(fs, 'lstatSync');
  syncBuiltinESMExports();
  t.after(() => { stats.mock.restore(); syncBuiltinESMExports(); });
  const tree = await get<{ entries: { path: string; type: string }[] }>(base + 'tree' + query);
  assert.equal(stats.mock.callCount(), 0);
  assert.deepEqual(tree.entries, [
    { path: 'broken-link', type: 'symlink' }, { path: 'dir-link', type: 'symlink' },
    { path: 'inside-link', type: 'symlink' }, { path: 'outside-link', type: 'symlink' },
    { path: 'src', type: 'directory' }, { path: 'src/main.txt', type: 'file' },
  ]);
  assert.deepEqual(await get(base + 'file' + query + '&path=inside-link'), { content: 'inside\n' });
  for (const path of ['outside-link', 'broken-link', 'dir-link']) {
    assert.equal((await call(base + 'file' + query + '&path=' + path)).status, 404);
  }
});

test('the code workspace is the workdir: its tree, a file as text or bytes, and what git says', async t => {
  const { store, project, call, get } = await setup(t, {
    'src/main.py': 'print(1)\n', 'Makefile': 'all:\n', 'plot.png': 'png', 'blob.bin': 'a\0b', '.env': 'KEY=1', '.argus/team/log.json': '{}', 'node_modules/x/index.js': '',
  });
  const sid = project.id;
  const W = (path: string, more: Record<string, string> = {}) =>
    `/api/v2/workspace/${path}?${new URLSearchParams({ sid, workspace_id: `project:${sid}`, ...more })}`;
  const profiles = await get<{ profiles: { id: string; path: string }[]; default_id: string }>(`/api/v2/workspaces?sid=${sid}`);
  assert.deepEqual(profiles.profiles.map(({ id, path }) => [id, path]), [[`project:${sid}`, project.workdir]]);
  assert.equal(profiles.default_id, `project:${sid}`);

  // The tree, which the composer's `@` completion lists too: no hidden file, nothing tools fill.
  const tree = await get<{ entries: { path: string; type: string }[]; truncated: boolean }>(W('tree'));
  assert.deepEqual(tree.entries.map(entry => `${entry.type} ${entry.path}`).sort(),
    ['directory src', 'file Makefile', 'file blob.bin', 'file plot.png', 'file src/main.py']);
  assert.equal(tree.truncated, false);
  for (const entry of tree.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['path', 'type']);
  }

  assert.deepEqual(await get(W('file', { path: 'src/main.py' })), { content: 'print(1)\n' });
  assert.equal((await get<{ content: string }>(W('file', { path: 'Makefile' }))).content, 'all:\n');
  assert.equal((await call(W('file', { path: 'blob.bin' }))).status, 415);
  for (const path of ['.env', '../work/.env', join(store.dir(sid), 'project.json'), 'missing.txt']) {
    assert.equal((await call(W('file', { path }))).status, 404, path);
  }
  assert.equal((await call(`/api/v2/workspace/tree?sid=${sid}&workspace_id=project:p-0`)).status, 404);

  const raw = await call(W('raw', { path: 'plot.png' }));
  assert.equal(raw.headers.get('content-type'), 'image/png');
  assert.equal(await raw.text(), 'png');
  assert.match((await call(W('download', { path: 'src/main.py' }))).headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''main\.py$/);

  // Git: nothing until the workdir is a repository, then its branch, changes, diff and history.
  assert.equal((await get<{ available: boolean }>(W('git'))).available, false);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { cwd: project.workdir });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('add', 'src/main.py');
  git('commit', '-q', '-m', 'First script');
  const first = git('rev-parse', 'HEAD').toString().trim();
  const firstDiff = await get<{ diff: string; truncated: boolean }>(W('git/commit', { commit: first }));
  assert.match(firstDiff.diff, /^\+print\(1\)$/m);
  assert.equal(firstDiff.truncated, false);
  await writeFile(join(project.workdir, 'src/main.py'), 'print(3)\n');
  git('add', 'src/main.py');
  git('commit', '-q', '-m', 'Third print');
  const second = git('rev-parse', 'HEAD').toString().trim();
  await writeFile(join(project.workdir, 'src/main.py'), 'print(2)\n');
  const status = await get<{ available: boolean; branch: string; status: string; diff: string; log: string }>(W('git'));
  assert.equal(status.available, true);
  assert.equal(status.branch, 'main');
  assert.match(status.status, /^ M src\/main\.py$/m);
  assert.match(status.diff, /^\+print\(2\)$/m);
  assert.match(status.log, /\tAda\tFirst script$/);
  const secondDiff = await get<{ diff: string }>(W('git/commit', { commit: second }));
  assert.match(secondDiff.diff, /^-print\(1\)$/m);
  assert.match(secondDiff.diff, /^\+print\(3\)$/m);
  assert.doesNotMatch(secondDiff.diff, /^\+print\(2\)$/m);
  assert.equal((await call(W('git/commit', { commit: '--output=/tmp/not-allowed' }))).status, 400);
  assert.equal((await get<{ diff: string }>(W('git/commit', { commit: 'a'.repeat(40) }))).diff, '');
  assert.equal((await call(`/api/v2/workspace/git/commit?sid=${sid}&workspace_id=project:p-0&commit=${first}`)).status, 404);
  // A program the repository's config or attributes name, which a role may write, never runs.
  const ran = join(project.workdir, '..', 'ran');
  await writeFile(join(project.workdir, '..', 'program.sh'), `#!/bin/sh\ntouch ${ran}\ncat\n`);
  await chmod(join(project.workdir, '..', 'program.sh'), 0o755);
  git('config', 'core.fsmonitor', join(project.workdir, '..', 'program.sh'));
  git('config', 'filter.x.clean', join(project.workdir, '..', 'program.sh'));
  git('config', 'filter.x.process', join(project.workdir, '..', 'program.sh'));
  await writeFile(join(project.workdir, '.gitattributes'), '* filter=x\n');
  await mkdir(join(project.workdir, '.git', 'info'), { recursive: true });
  await writeFile(join(project.workdir, '.git', 'info', 'attributes'), '* filter=x\n');
  const shown = await get<{ status: string; diff: string }>(W('git'));
  assert.match(shown.status, /src\/main\.py/);
  assert.match(shown.diff, /^\+print\(2\)$/m);
  await get(W('git/commit', { commit: first }));
  assert.equal(existsSync(ran), false);
  // A diff past the limit is shown up to it, and says so.
  await writeFile(join(project.workdir, 'big.txt'), 'x'.repeat(1.5 * (1 << 20)));
  git('add', 'big.txt');
  assert.equal((await get<{ truncated: boolean }>(W('git'))).truncated, true);
});

test('a partial clone fetching what it lacks runs no program its config names', async t => {
  const { project, get } = await setup(t);
  const home = dirname(project.workdir);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=A', '-c', 'user.email=a@b', ...args], { cwd, encoding: 'utf8' }).trim();
  const origin = join(home, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  await writeFile(join(origin, 'a.txt'), 'one\n');
  git(origin, 'add', 'a.txt');
  git(origin, 'commit', '-q', '-m', 'one');
  await writeFile(join(origin, 'a.txt'), 'two\n');
  git(origin, 'commit', '-q', '-am', 'two');
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${origin}`, project.workdir]);
  const ran = join(home, 'ran');
  await writeFile(join(home, 'program.sh'), `#!/bin/sh\ntouch ${ran}\nexec git-upload-pack "$@"\n`);
  await chmod(join(home, 'program.sh'), 0o755);
  git(project.workdir, 'config', 'remote.origin.uploadpack', join(home, 'program.sh'));
  const W = (path: string, more: Record<string, string> = {}) =>
    `/api/v2/workspace/${path}?${new URLSearchParams({ sid: project.id, workspace_id: `project:${project.id}`, ...more })}`;
  await get(W('git/commit', { commit: git(origin, 'rev-parse', 'HEAD') }));
  await get(W('git'));
  assert.equal(existsSync(ran), false);
});

test('the results listed are the newest files, however many the workdir has', async t => {
  const { project, get } = await setup(t);
  // More files than are listed, made in an order other than their times.
  const start = Date.parse(project.created) / 1000 + 60;
  for (let index = 0; index < 250; index += 1) {
    const name = `out/${String((index * 97) % 250).padStart(3, '0')}.txt`;
    await mkdir(join(project.workdir, 'out'), { recursive: true });
    await writeFile(join(project.workdir, name), name);
    await utimes(join(project.workdir, name), start + index, start + index);
  }
  const { artifacts } = await get<{ artifacts: { path: string }[] }>(`/api/projects/${project.id}/artifacts`);
  const newest = Array.from({ length: 200 }, (_, at) => `out/${String(((249 - at) * 97) % 250).padStart(3, '0')}.txt`);
  assert.deepEqual(artifacts.map(row => row.path), newest);
  // A workdir moved or deleted lists nothing.
  await rm(project.workdir, { recursive: true, force: true });
  assert.deepEqual((await get<{ artifacts: unknown[] }>(`/api/projects/${project.id}/artifacts`)).artifacts, []);
});

test('the results listed are what the project delivered and changed, not what its repository ignores', async t => {
  const { store, project, get } = await setup(t, {
    '.gitignore': 'dist/\nout/\n', 'dist/index.js': 'built', 'src/index.js': 'source', 'out/report.md': '# Report', 'docs/old.md': 'old',
  });
  execFileSync('git', ['init', '-q'], { cwd: project.workdir });
  // docs/old.md predates the project; out/report.md does too, and git ignores it, but it was delivered.
  const before = Date.parse(project.created) / 1000 - 60;
  for (const path of ['docs/old.md', 'out/report.md']) await utimes(join(project.workdir, path), before, before);
  // A file written as the project was made may carry a time a little before it, by the clock files are stamped with.
  for (const path of ['dist/index.js', 'src/index.js']) await utimes(join(project.workdir, path), before + 120, before + 120);
  store.save({ ...project, delivered: { 'out/report.md': [] } });
  const { artifacts } = await get<{ artifacts: { path: string }[] }>(`/api/projects/${project.id}/artifacts`);
  assert.deepEqual(artifacts.map(row => row.path), ['out/report.md', 'src/index.js']);
});

test('an HTML result and its modules, CSP and styles are served unchanged on a separate origin', async t => {
  const { files } = JSON.parse(await readFile(new URL('./fixtures/static-preview.json', import.meta.url), 'utf8')) as { files: Record<string, string> };
  const { project, call, get } = await setup(t, files);
  const P = `/api/projects/${project.id}`;
  const shown = await get<{ url: string }>(`${P}/artifact/preview?path=site/index.html`);
  const url = new URL(shown.url);
  assert.notEqual(url.origin, new URL((await call('/api/meta')).url).origin);
  assert.match(url.hostname, /^[a-z0-9]{32}\.localhost$/);
  assert.equal(url.pathname, '/site/index.html');
  for (const [path, content] of Object.entries(files)) {
    const response = await previewFetch(new URL(path.slice('site/'.length), shown.url));
    if (path.includes('/.')) { assert.equal(response.status, 404); continue; }
    assert.equal(response.status, 200);
    assert.equal(await response.text(), content);
    assert.equal(response.headers.get('content-security-policy'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await previewFetch(new URL('engine.mjs?v=1', shown.url))).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await previewFetch(shown.url, { method: 'HEAD' })).headers.get('content-length'), String(Buffer.byteLength(files['site/index.html']!)));
  assert.equal(await (await previewFetch(shown.url, { method: 'HEAD' })).text(), '');
  assert.equal((await previewFetch(shown.url, { headers: { range: 'bytes=0-8' } })).status, 206);
  assert.equal((await call(`${P}/artifact/preview?path=site/style.css`)).status, 404);
  assert.equal((await call(`${P}/artifact/preview?path=site/index.html`)).headers.get('set-cookie'), null);
  assert.equal((await call(`${P}/artifact/preview/page?path=site/index.html`)).status, 404);
  await writeFile(join(project.workdir, '..', 'outside.txt'), 'outside');
  await symlink('../outside.txt', join(project.workdir, 'site/leak.txt'));
  for (const path of ['leak.txt', '../../../outside.txt', '%2e%2e%2f%2e%2e%2foutside.txt', '.env']) {
    assert.equal((await previewFetch(new URL(path, shown.url))).status, 404, path);
  }
  for (const path of ['/api/meta', P + '/snapshot', '/wrong/site/index.html']) {
    assert.equal((await previewFetch(new URL(path, url))).status, 404);
  }
  assert.equal((await previewFetch(shown.url, { method: 'POST' })).status, 404);
  // Preview requests cannot reach even a token-free cockpit's API.
  for (const path of ['/api/meta', '/api/daemons', P + '/snapshot']) {
    assert.equal((await call(path, { method: path === '/api/daemons' ? 'POST' : 'GET', headers: { origin: url.origin } })).status, 403);
  }
  assert.equal((await call('/api/meta', { headers: { origin: 'null' } })).status, 403);
  assert.equal((await call('/api/meta', { headers: { origin: new URL((await call('/api/meta')).url).origin } })).status, 200);
  const site = await call(`${P}/artifact/bundle?path=site/index.html`);
  assert.deepEqual([site.headers.get('content-type'), site.headers.get('content-disposition')], ['application/zip', 'attachment; filename*=UTF-8\'\'argus-website.zip']);
  assert.deepEqual(unzip(Buffer.from(await site.arrayBuffer())), Object.fromEntries(Object.entries(files).filter(([path]) => !path.includes('/.')).map(([path, body]) => [path.slice(5), body])));
  const deep = await call(`${P}/artifact/bundle?path=site/deep/page.html`);
  assert.deepEqual(unzip(Buffer.from(await deep.arrayBuffer())), Object.fromEntries(Object.entries(files).filter(([path]) => !path.includes('/.')).map(([path, body]) => [path.slice(5), body])));

  // Results chosen together: each once, under its path; those not there are named in the summary's README.
  const bundle = (body: Record<string, unknown>) => call(`${P}/artifacts/bundle`, { method: 'POST', body: JSON.stringify(body) });
  const chosen = await bundle({
    paths: ['site/app.js', ' site/img/dot.svg ', 'site/app.js', 'gone.csv', '../../secret.png'], name: 'Q3: sales / "final".', summary: ' The sales site. ',
  });
  assert.equal(chosen.headers.get('content-disposition'), 'attachment; filename*=UTF-8\'\'Q3%20sales%20final.zip');
  assert.deepEqual(unzip(Buffer.from(await chosen.arrayBuffer())), {
    'site/app.js': files['site/app.js'], 'site/img/dot.svg': files['site/img/dot.svg'],
    'README-Argus.md': 'The sales site.\n\nNot included (no longer available):\n- gone.csv\n- ../../secret.png\n',
  });
  assert.equal((await bundle({ paths: ['site/app.js'], name: ' .. ' })).headers.get('content-disposition'), 'attachment; filename*=UTF-8\'\'argus-results.zip');
  assert.equal((await bundle({ paths: ['gone.csv'] })).status, 404);
  assert.equal((await bundle({ paths: [] })).status, 400);
  // Past 2 GiB in all, the results download one by one (the file is sparse, taking no disk).
  await writeFile(join(project.workdir, 'huge.bin'), '');
  await truncate(join(project.workdir, 'huge.bin'), 2 ** 31 + 1);
  assert.equal((await bundle({ paths: ['huge.bin'] })).status, 413);
});

test('website downloads include only the page and files served by that preview, without scanning directories', async t => {
  const { files } = JSON.parse(await readFile(new URL('./fixtures/static-preview.json', import.meta.url), 'utf8')) as { files: Record<string, string> };
  const { project, call, get } = await setup(t, files);
  const P = `/api/projects/${project.id}`;
  await writeFile(join(project.workdir, 'large-unrelated.bin'), '');
  // Sparse on POSIX; NTFS allocates it, so Windows uses the 2 GiB the bundle limit test above uses.
  await truncate(join(project.workdir, 'large-unrelated.bin'), process.platform === 'win32' ? 2 ** 31 + 1 : 2 ** 35);
  const download = async (path = 'site/deep/index.html', delivery = '') => unzip(Buffer.from(await (await call(`${P}/artifact/bundle?${new URLSearchParams({ path, ...(delivery ? { delivery } : {}) })}`)).arrayBuffer()));
  assert.deepEqual(await download(), { 'index.html': files['site/deep/index.html'] });
  const { url } = await get<{ url: string }>(`${P}/artifact/preview?path=site/deep/index.html`);
  assert.deepEqual(await download(), { 'index.html': files['site/deep/index.html'] });
  const servedPaths = ['site/deep/index.html', 'site/style.css', 'site/app.js', 'site/engine.mjs', 'site/lib/formula.mjs', 'site/img/dot.svg'];
  for (const path of servedPaths) {
    const response = await previewFetch(new URL('../' + path.slice(5), url));
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  // HEAD and rejected/missing requests do not add a resource.
  await previewFetch(new URL('page.html', url), { method: 'HEAD' });
  assert.equal((await previewFetch(new URL('../.env', url))).status, 404);
  assert.equal((await previewFetch(new URL('missing.js', url))).status, 404);
  assert.equal((await previewFetch(new URL('page.html', url), { headers: { range: 'bytes=1000-' } })).status, 416);
  const expected = Object.fromEntries(servedPaths.map(path => [path.slice(5), files[path]]));
  // Guard the real download entry point: no directory should be listed, however large the workspace.
  t.mock.method(fs, 'readdirSync', () => { throw new Error('website download must not walk the workspace'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const path of ['site/deep/index.html', join(project.workdir, 'site/deep/index.html')]) assert.deepEqual(await download(path), expected);
  // A different delivery gets a different key and no files from the current preview.
  assert.deepEqual(await download('site/deep/index.html', 'd-other'), { 'index.html': files['site/deep/index.html'] });
});

test('static directories redirect to their slash URL only when the index passes the file boundary', async t => {
  const { project, get } = await setup(t, {
    'index.html': '<p>root</p>', 'site/index.html': '<a href="deep">next</a>',
    'site/deep/index.html': '<p>nested</p>', 'site/file': '<p>file</p>',
    'site/.hidden/index.html': '<p>hidden</p>',
  });
  const { url } = await get<{ url: string }>(`/api/projects/${project.id}/artifact/preview?path=site/index.html`);
  const target = new URL('deep?from=link', url);
  for (const method of ['GET', 'HEAD']) {
    const redirect = await previewFetch(target, { redirect: 'manual', method });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), target.pathname + '/?from=link');
    assert.equal(await redirect.text(), '');
  }
  const followed = await previewFetch(target);
  assert.equal(followed.status, 200);
  assert.equal(followed.url, target.origin + target.pathname + '/?from=link');
  assert.equal(await followed.text(), '<p>nested</p>');
  assert.equal(await (await previewFetch(new URL('file', url), { redirect: 'manual' })).text(), '<p>file</p>');
  const root = new URL('../', url);
  root.pathname = root.pathname.slice(0, -1);
  assert.equal((await previewFetch(root, { redirect: 'manual' })).status, 200);
  assert.equal(await (await previewFetch(root)).text(), '<p>root</p>');
  const outside = join(project.workdir, '..', 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'index.html'), 'outside');
  await symlink(outside, join(project.workdir, 'site/linked'));
  for (const name of ['linked', 'linked/', '.hidden', '.hidden/', 'missing', 'missing/']) {
    assert.equal((await previewFetch(new URL(name, url), { redirect: 'manual' })).status, 404, name);
  }
});

test('a valid bearer still works when a development proxy changes Host but preserves Origin', async t => {
  const { project, call, get } = await setup(t, { 'index.html': '<p>site</p>' }, 'secret');
  const P = `/api/projects/${project.id}`;
  const directOrigin = new URL((await call('/api/meta')).url).origin;
  for (const origin of [directOrigin, 'http://127.0.0.1:5173', 'http://localhost:5173']) {
    const response = await call(`${P}/daemon/stop`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200, origin);
  }
  const { url } = await get<{ url: string }>(`${P}/artifact/preview?path=index.html`);
  // The preview's real Origin survives the same proxy, including a different host spelling.
  for (const origin of [new URL(url).origin, 'null']) {
    const response = await call(`${P}/daemon/stop`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 403, origin);
  }
  assert.equal((await call(`${P}/daemon/stop`, { method: 'POST', headers: { origin: 'http://127.0.0.1:5173', authorization: '' }, body: '{}' })).status, 401);
});

test('a token-free API rejects every foreign browser origin before a text/plain JSON request creates a project', async t => {
  const { store, call, get } = await setup(t, { 'index.html': '<p>delivery</p>' });
  const work = store.list()[0]!;
  const origin = new URL((await call('/api/meta')).url).origin;
  const site = new URL((await get<{ url: string }>(`/api/projects/${work.id}/artifact/preview?path=index.html`)).url);
  const other = new URL(origin);
  other.port = String([30000, 30001, 30002].find(port => ![new URL(origin).port, site.port].includes(String(port)))!);
  for (const foreign of [other.origin, 'http://untrusted.example', 'null']) {
    const response = await call('/api/daemons', {
      method: 'POST', headers: { origin: foreign, 'content-type': 'text/plain', authorization: 'Bearer unconfigured', 'x-forwarded-host': new URL(foreign === 'null' ? other.origin : foreign).host }, body: '{}',
    });
    assert.deepEqual({ status: response.status, projects: store.list().length, directories: (await readdir(join(store.home, 'projects'))).length },
      { status: 403, projects: 1, directories: 1 }, foreign);
    assert.equal((await call('/api/meta', { headers: { origin: foreign } })).status, 403, foreign);
  }
  // Ordinary browser requests and local HTTP clients keep their existing access.
  for (const headers of [{ origin }, {}]) {
    const response = await call('/api/daemons', { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(response.status, 200);
  }
  assert.equal((await readdir(join(store.home, 'projects'))).length, 3);
});

test('preview URLs need a bearer to obtain, never grant cookies, and confer no API access', async t => {
  const { store, project, call, get } = await setup(t, { 'index.html': '<p>hi</p>' }, 'secret');
  const P = `/api/projects/${project.id}`;
  const path = `${P}/artifact/preview?path=index.html`;
  assert.equal((await call(path, { headers: { authorization: '' } })).status, 401);
  assert.equal((await call(path, { headers: { authorization: '', cookie: 'argus_preview_access=secret' } })).status, 401);
  const granted = await call(path);
  assert.equal(granted.headers.get('set-cookie'), null);
  const { url } = await granted.json() as { url: string };
  assert.doesNotMatch(url, /secret|token=/);
  assert.equal(await (await previewFetch(url)).text(), '<p>hi</p>');
  assert.deepEqual(await get(path), { url });
  const second = store.create({ workdir: join(project.workdir, '../other'), request: '', backend: 'codex', model: null });
  await mkdir(second.workdir, { recursive: true });
  await writeFile(join(second.workdir, 'index.html'), 'other');
  const secondUrl = (await get<{ url: string }>(`/api/projects/${second.id}/artifact/preview?path=index.html`)).url;
  assert.notEqual(new URL(url).origin, new URL(secondUrl).origin);
  assert.equal((await call(P + '/snapshot', { headers: { authorization: '', cookie: 'argus_preview_access=secret' } })).status, 401);
});

test('unknown file extensions preview UTF-8 text, including JSONL, and leave binary bytes downloadable', async t => {
  const jsonl = '{"sample":1,"value":42}\n{"sample":2,"value":43}\n';
  // A file is judged by its first bytes, which may end inside a character.
  const wide = '中'.repeat(3000);
  const { project, call, get } = await setup(t, { 'results.jsonl': jsonl, 'notes.unknown': '研究记录\n', 'README': 'No extension\n', 'wide.unknown': wide });
  await writeFile(join(project.workdir, 'nul.unknown'), Buffer.from([65, 0, 66]));
  await writeFile(join(project.workdir, 'invalid.unknown'), Buffer.from([0xff, 0xfe]));
  const P = `/api/projects/${project.id}`;
  for (const [path, preview] of [['results.jsonl', jsonl], ['notes.unknown', '研究记录\n'], ['README', 'No extension\n'], ['wide.unknown', wide]]) {
    assert.deepEqual(await get(`${P}/artifact?path=${path}`).then(({ kind, mime, preview: text }) => ({ kind, mime, text })),
      { kind: 'text', mime: 'text/plain; charset=utf-8', text: preview });
    assert.match((await call(`${P}/artifact/raw?path=${path}`)).headers.get('content-type')!, /^text\/plain/);
  }
  for (const path of ['nul.unknown', 'invalid.unknown']) {
    assert.equal((await get(`${P}/artifact?path=${path}`)).kind, 'binary');
    assert.equal((await call(`${P}/artifact/raw?path=${path}&download=true`)).status, 200);
  }
});

test('raw downloads sniff an unknown type once and preserve it through ranges and HEAD', async t => {
  const content = '研究记录\n';
  const { project, call } = await setup(t, { 'notes.unknown': content });
  const reads = t.mock.method(fs, 'readSync');
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  const url = `/api/projects/${project.id}/artifact/raw?path=notes.unknown&download=true`;
  for (const init of [{}, { headers: { range: 'bytes=0-5' } }, { method: 'HEAD' }]) {
    reads.mock.resetCalls();
    const response = await call(url, init);
    assert.equal(response.status, 'headers' in init ? 206 : 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), "attachment; filename*=UTF-8''notes.unknown");
    const body = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(body, init.method === 'HEAD' ? Buffer.alloc(0) : 'headers' in init ? Buffer.from(content).subarray(0, 6) : Buffer.from(content));
    assert.equal(reads.mock.calls.filter(call => Array.from(call.arguments)[3] === 8192).length, 1);
  }
});

test('a complete edition missing only its final newline still participates in conflict checks', async t => {
  const { store, project, call, get } = await setup(t, { 'report.md': 'original' });
  const url = `/api/projects/${project.id}/editions/artifact`;
  const rows = ['original', 'last durable edit'].map((content, version) => ({
    kind: 'artifact', source: 'report.md', version, content, note: '', created: 1,
  }));
  const file = join(store.dir(project.id), 'editions.jsonl');
  const before = rows.map(row => JSON.stringify(row)).join('\n');
  fs.writeFileSync(file, before);
  const save = (base_version: number) => call(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'report.md', content: 'new edit', base_version }) });
  assert.equal((await save(0)).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual((await get<{ versions: unknown[] }>(`${url}?source=report.md`)).versions, rows);
  assert.equal((await save(1)).status, 200);
  const after = await get<{ versions: typeof rows }>(`${url}?source=report.md`);
  assert.deepEqual(after.versions.map(row => [row.version, row.content]), [[0, 'original'], [1, 'last durable edit'], [2, 'new edit']]);
});

test('an interrupted first save preserves the original and a later edit exactly once', async t => {
  const { store, project, call, get } = await setup(t, { 'report.md': 'original' });
  const url = `/api/projects/${project.id}/editions/artifact`;
  const first = { kind: 'artifact', source: 'report.md', version: 0, content: 'original', note: '', created: 1 };
  fs.appendFileSync(join(store.dir(project.id), 'editions.jsonl'), JSON.stringify(first) + '\n{"version":');
  const saved = await call(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'report.md', content: 'revised', base_version: 0 }) });
  assert.equal(saved.status, 200);
  const { versions } = await get<{ versions: (typeof first)[] }>(`${url}?source=report.md`);
  assert.deepEqual(versions.map(row => [row.version, row.content]), [[0, 'original'], [1, 'revised']]);
  assert.deepEqual(versions[0], first);
});

test("a result's editions are saved beside it, never over it, and a result delivered again shows what changed", async t => {
  const report = '# Sales\n\nNorth 10\n';
  const { store, project, call, get } = await setup(t, { 'report.md': report, 'plot.png': 'PNG\0', 'big.md': 'x'.repeat(512 * 1024 + 1) });
  const P = `/api/projects/${project.id}`;
  type Editions = { original: string; versions: { version: number; content: string; note: string }[] };
  const editions = (kind: string, source: string) => get<Editions>(`${P}/editions/${kind}?${new URLSearchParams({ source })}`);
  const save = (kind: string, body: unknown) =>
    call(`${P}/editions/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const saved = (versions: Editions['versions']) => versions.map(({ version, content, note }) => [version, content, note]);

  assert.deepEqual(await editions('artifact', 'report.md'), { original: report, versions: [] });
  assert.deepEqual(await (await save('artifact', { source: 'report.md', content: '# Sales\n\nNorth 12\n', base_version: 0 })).json(),
    { version: 1, content: '# Sales\n\nNorth 12\n' });
  // A save after a version it never saw is refused.
  assert.equal((await save('artifact', { source: 'report.md', content: 'stale', base_version: 0 })).status, 409);
  // A preceding interrupted write must not hide an edition the server acknowledges as saved.
  fs.appendFileSync(join(store.dir(project.id), 'editions.jsonl'), '{"kind":"artifact"');
  assert.equal((await save('artifact', { source: 'report.md', content: '# Sales\n', note: 'shorter', base_version: 1 })).status, 200);
  // The first edition was saved with the file as it was, as version 0, and the file is still as it was.
  const { original, versions } = await editions('artifact', 'report.md');
  assert.equal(original, report);
  assert.deepEqual(saved(versions), [[0, report, ''], [1, '# Sales\n\nNorth 12\n', ''], [2, '# Sales\n', 'shorter']]);
  // What an edition, saved or not, changes in the file as it is.
  assert.deepEqual(await (await save('artifact/diff', { source: 'report.md', content: '# Sales\n\nNorth 12\n' })).json(),
    { diff: '--- a/report.md\n+++ b/report.md\n@@ -1,3 +1,3 @@\n # Sales\n \n-North 10\n+North 12\n', truncated: false });
  assert.deepEqual(await (await save('artifact/diff', { source: 'report.md', content: report })).json(), { diff: '', truncated: false });
  // Only a text result of the workdir, small enough to edit in the page, has editions.
  for (const [source, status] of [['plot.png', 422], ['big.md', 413], ['missing.md', 404], [join(store.dir(project.id), 'project.json'), 404]] as const) {
    assert.equal((await call(`${P}/editions/artifact?${new URLSearchParams({ source })}`)).status, status, source);
  }
  // Conversation rewrites are new messages; there is no version endpoint for them.
  assert.equal((await save('conversation', { source: 'm0-operator', content: 'Another answer', base_version: 0 })).status, 404);
  assert.equal((await call(`${P}/editions/conversation?source=m0-operator`)).status, 404);

  const dir = store.dir(project.id);
  const [first] = keep(project, dir, ['report.md']);
  await writeFile(join(project.workdir, 'report.md'), '# Sales\n\nNorth 12\nSouth 7\n');
  const [second] = keep(project, dir, ['report.md']);
  const diff = (before: string, after: string) => get(`${P}/delivery-diff?${new URLSearchParams({ path: 'report.md', before, after })}`);
  assert.deepEqual(await diff(first!.version, second!.version), {
    path: 'report.md', available: true, truncated: false,
    diff: '--- a/report.md\n+++ b/report.md\n@@ -1,3 +1,4 @@\n # Sales\n \n-North 10\n+North 12\n+South 7\n',
  });
  // A file keeps its last ten copies: an older one, or anything but a copy, is no longer there to compare.
  for (let n = 0; n < 9; n++) {
    await writeFile(join(project.workdir, 'report.md'), `# Sales\n\nNorth ${n}\n`);
    keep(project, dir, ['report.md']);
  }
  assert.equal(project.delivered?.['report.md']?.length, 10);
  for (const before of [first!.version, '../project.json']) {
    assert.deepEqual(await diff(before, second!.version), { path: 'report.md', available: false, diff: '', truncated: false });
  }
});

test('what changed between two deliveries reads as a unified diff, changes far apart in hunks of their own', () => {
  const lines = (line: (n: number) => string) => `${Array.from({ length: 20 }, (_, n) => line(n)).join('\n')}\n`;
  assert.equal(unified('a.txt', lines(String), lines(n => n === 2 || n === 15 ? `${n}!` : String(n))), '--- a/a.txt\n+++ b/a.txt\n'
    + '@@ -1,6 +1,6 @@\n 0\n 1\n-2\n+2!\n 3\n 4\n 5\n@@ -13,7 +13,7 @@\n 12\n 13\n 14\n-15\n+15!\n 16\n 17\n 18\n');
  assert.equal(unified('a.txt', 'same\n', 'same\n'), '');
  // A change too long to match line by line reads as all removed, then all added.
  const many = (mark: string) => Array.from({ length: 5000 }, (_, n) => `${mark}${n}`).join('\n');
  const rows = unified('big.txt', many('a'), many('b')).split('\n');
  assert.deepEqual([rows[2], rows[3], rows[5003], rows.length], ['@@ -1,5000 +1,5000 @@', '-a0', '+b0', 10004]);
});

test('a task in full and a search of every project\'s record', async t => {
  const { store, project, call, get } = await setup(t);
  const { id } = project;
  const end = (role: 'manager' | 'engineer' | 'reviewer', task: string | undefined, error: string | null) => store.append(id, {
    type: 'call.end', role, ...(task ? { task } : {}), callId: `c-${role}`, threadId: null, completed: !error, error, model: null, usage: null, ms: 5,
  });
  const chart: Task = { id: 't1', title: 'Sales chart', from: 'manager', objective: 'Plot sales per region into chart.png.', status: 'open', holder: 'engineer', note: null };
  const years: Task = { id: 't2', title: 'Years', from: 'manager', objective: 'Split the chart by year.', status: 'open', holder: 'engineer', note: null };
  store.append(id, { type: 'message', from: 'operator', text: 'Chart the sales by region.' });
  end('manager', undefined, null);
  store.append(id, { type: 'handoff', role: 'manager', to: 'engineer', letter: chart.objective });
  store.append(id, { type: 'task.added', task: chart });
  end('engineer', 't1', 'The turn ended without the hand-off form.');
  end('engineer', 't1', null);
  store.append(id, { type: 'handoff', role: 'engineer', task: 't1', to: 'reviewer', letter: 'chart.png drawn from sales.csv' });
  end('reviewer', 't1', null);
  store.append(id, { type: 'handoff', role: 'reviewer', task: 't1', to: 'manager', letter: 'The chart matches the data.' });
  store.append(id, { type: 'handoff', role: 'planner', to: 'manager', letter: 'Totals:\n\n| region | sales |\n| - | - |\n| north | 4 |\n\nDone.' });
  store.append(id, { type: 'task.closed', task: 't1' });
  store.append(id, { type: 'task.added', task: years });
  end('engineer', 't2', 'codex exited with code 1');
  const { questions, ...record } = store.load(id);
  // A record from before there could be several questions holds its one as `question`.
  const question = { role: 'engineer' as const, task: 't2', question: 'Which years?' };
  await writeFile(join(store.dir(id), 'project.json'), JSON.stringify({
    ...record, name: chart.title, status: 'asking', question, failures: [{ role: 'engineer', task: 't2', error: 'codex exited with code 1' }], tasks: [{ ...chart, status: 'closed', note: { from: 'reviewer', text: 'The chart matches the data.' } }, years],
  }));
  assert.deepEqual([questions, store.load(id).questions], [[], [question]]);
  const P = `/api/projects/${id}`;

  const { item: done } = await get<{ item: BacklogItem }>(`${P}/backlog/t1`);
  assert.equal(done.title, 'Sales chart');
  assert.equal(done.status, 'done');
  assert.equal(done.objective, chart.objective);
  assert.ok(typeof done.started_ts === 'number' && typeof done.finished_ts === 'number' && done.finished_ts >= done.started_ts);
  assert.deepEqual(done.letters, [{ role: 'engineer', to: 'reviewer', text: 'chart.png drawn from sales.csv' },
    { role: 'reviewer', to: 'manager', text: 'The chart matches the data.' }]);
  assert.equal(done.last_error, '');
  const { item: asking } = await get<{ item: BacklogItem }>(`${P}/backlog/t2`);
  assert.deepEqual([asking.status, 'pending_question' in asking, asking.last_error, asking.finished_ts], ['blocked', false, 'codex exited with code 1', null]);
  assert.equal((await call(`${P}/backlog/t9`)).status, 404);

  assert.equal((await call(`${P}/work-log/download?role=engineer&task_id=t1`)).status, 404);

  // Every word asked, in the request, the conversation (the Manager's letters are its replies) and the team's letters.
  const { results } = await get<{ results: Record<string, unknown>[] }>('/api/search?q=CHART%20sales');
  assert.deepEqual(results.map(({ sid, kind, role, snippet }) => [sid, kind, role, snippet]), [
    [id, 'conversation', 'operator', 'Chart the sales by region.'],
    [id, 'conversation', 'argus', chart.objective],
    [id, 'project', 'engineer', 'chart.png drawn from sales.csv'],
  ]);
  assert.equal(results[0]!.message_id, 'm0-operator');
  assert.equal(results[2]!.task_id, 't1');
  // A project is named as the project list names it; a match is quoted with the table it is in, whole.
  assert.equal(results[0]!.title, 'Sales chart');
  assert.equal((await get<{ results: { snippet: string }[] }>('/api/search?q=north')).results[0]!.snippet,
    '| region | sales |\n| - | - |\n| north | 4 |');
  assert.equal((await call('/api/search?q=%20')).status, 422);
});

test('the resources panel reads the CPUs and memory, and the GPUs nvidia-smi lists, when asked', async t => {
  const { store, get } = await setup(t);
  type Accelerator = { kind: string; status: string; device_count: number; detail?: string; load_average: number; used_memory_gib: number; total_memory_gib: number; devices: Record<string, unknown>[] };
  const accelerators = async () => (await get<{ enforcement: string; accelerators: Accelerator[] }>('/api/system/resources')).accelerators;
  const bin = join(store.home, 'bin');
  await mkdir(bin);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = bin;
  // Without nvidia-smi there is no GPU to tell of.
  const [cpu, ...rest] = await accelerators();
  assert.deepEqual(rest, []);
  assert.equal(cpu!.kind, 'cpu');
  assert.ok(cpu!.device_count > 0);
  assert.equal(cpu!.detail, undefined);
  assert.ok(cpu!.load_average >= 0);
  assert.ok(cpu!.total_memory_gib > 0);
  assert.ok(cpu!.used_memory_gib >= 0 && cpu!.used_memory_gib <= cpu!.total_memory_gib);
  if (process.platform === 'win32') return;
  await writeFile(join(bin, 'nvidia-smi'), '#!/bin/sh\nprintf "0, NVIDIA A100, 81920, 1024, 37\\n1, NVIDIA A100, 81920, [N/A], 0\\n"\n');
  await chmod(join(bin, 'nvidia-smi'), 0o755);
  assert.deepEqual((await accelerators()).slice(1), [{
    kind: 'cuda', status: 'available', device_count: 2, detail: '', devices: [
      { index: '0', name: 'NVIDIA A100', total_memory_mib: 81920, used_memory_mib: 1024, utilization_percent: 37 },
      { index: '1', name: 'NVIDIA A100', total_memory_mib: 81920, used_memory_mib: 0, utilization_percent: 0 },
    ],
  }]);
  await writeFile(join(bin, 'nvidia-smi'), '#!/bin/sh\necho "NVIDIA-SMI has failed" >&2\nexit 9\n');
  const [, failed] = await accelerators();
  assert.deepEqual([failed!.kind, failed!.status], ['cuda', 'inaccessible']);
  assert.match(failed!.detail!, /NVIDIA-SMI has failed/);
});

test('disk resources follow the selected workdir, report available bytes, and never stop work for low space or a read failure', async t => {
  const { store, project, get, call } = await setup(t);
  const route = `/api/system/resources?sid=${project.id}`;
  type Disk = { workdir: string; total_bytes: number | null; available_bytes: number | null; low_space: boolean; detail: string };
  const original = fs.promises.statfs;
  t.after(() => { fs.promises.statfs = original; syncBuiltinESMExports(); });
  fs.promises.statfs = (async (path: unknown) => {
    assert.equal(path, project.workdir);
    return { blocks: 10 * 1024 ** 2, bavail: 6 * 1024 ** 2, bfree: 8 * 1024 ** 2, bsize: 1024 };
  }) as typeof fs.promises.statfs;
  syncBuiltinESMExports();
  const initial = await get<{ disk: Disk }>(route);
  assert.deepEqual(initial.disk, { workdir: project.workdir, total_bytes: 10 * 1024 ** 3, available_bytes: 6 * 1024 ** 3, low_space: false, detail: '' });
  assert.equal((await get('/api/system/resources')).disk, undefined);
  assert.equal((await call('/api/system/resources?sid=p-00000000')).status, 404);

  const other = store.create({ workdir: join(store.home, 'other'), request: '', backend: 'codex', model: null });
  store.save({ ...other, status: 'working' });
  fs.promises.statfs = (async (path: unknown) => {
    assert.equal(path, other.workdir);
    return { blocks: 10 * 1024 ** 2, bavail: 1024 ** 2, bsize: 1024 };
  }) as typeof fs.promises.statfs;
  syncBuiltinESMExports();
  const low = await get<{ disk: Disk }>(`/api/system/resources?sid=${other.id}`);
  assert.deepEqual(low.disk, { workdir: other.workdir, total_bytes: 10 * 1024 ** 3, available_bytes: 1024 ** 3, low_space: true, detail: '' });
  assert.equal(store.load(other.id).status, 'working');
  fs.promises.statfs = (async () => { throw new Error('disk inaccessible'); }) as typeof fs.promises.statfs;
  syncBuiltinESMExports();
  const failed = await get<{ disk: Disk }>(route);
  assert.deepEqual(failed.disk, { workdir: project.workdir, total_bytes: null, available_bytes: null, low_space: false, detail: 'disk inaccessible' });
  assert.equal(store.load(other.id).status, 'working');
});

// Captured from the served cockpit: the request was returned three times and its path
// began "mponent/". The Manager really repeated the words, so that speaker stays.
test('search quotes complete paths and keeps one hit per recorded message', async t => {
  const { store, project, get } = await setup(t);
  const fixture = JSON.parse(await readFile(new URL('./fixtures/search-path-record.json', import.meta.url), 'utf8'));
  project.request = fixture.request;
  store.save(project);
  await writeFile(join(store.dir(project.id), 'events.jsonl'), fixture.events.map((event: unknown) => JSON.stringify(event)).join('\n') + '\n');
  type Hit = { sid: string; kind: string; role: string; snippet: string; message_id?: string };
  const search = () => get<{ results: Hit[]; partial: boolean }>('/api/search?q=needle');
  const first = await search();
  assert.deepEqual(first.results.map(hit => [hit.role, hit.kind]), [['operator', 'conversation'], ['argus', 'conversation']]);
  assert.ok(first.results.every(hit => hit.snippet.startsWith('/research/complete-path-component/')));
  assert.ok(first.results.every(hit => hit.snippet.includes('/needle/report.md')));
  assert.equal(first.results[0]!.message_id, 'm0-operator');
  // Identical words later, from another role, or in another project are independent hits.
  store.append(project.id, { type: 'message', from: 'operator', request_id: 'r2', text: fixture.request });
  store.append(project.id, { type: 'handoff', role: 'engineer', task: 't1', to: 'reviewer', letter: fixture.request });
  const other = store.create({ request: fixture.request, workdir: project.workdir, backend: 'codex', model: null });
  const next = await search();
  assert.equal(next.results.length, 5);
  assert.equal(next.results.filter(hit => hit.sid === project.id && hit.role === 'operator').length, 2);
  assert.ok(next.results.some(hit => hit.sid === other.id && hit.role === 'operator' && hit.kind === 'project'));
  assert.ok(next.results.some(hit => hit.role === 'engineer'));
  assert.equal(next.partial, false);
});

// Reviewer reproduction: a space inside an inline-code path was treated as the excerpt boundary.
test('search keeps a backtick-quoted path with spaces whole', async t => {
  const { store, project, get } = await setup(t);
  const fixture = JSON.parse(await readFile(new URL('./fixtures/search-spaced-path-record.json', import.meta.url), 'utf8'));
  project.request = fixture.request;
  store.save(project);
  await writeFile(join(store.dir(project.id), 'events.jsonl'), fixture.events.map((event: unknown) => JSON.stringify(event)).join('\n') + '\n');
  const { results } = await get<{ results: { snippet: string }[] }>('/api/search?q=spaceneedle');
  assert.equal(results.length, 1);
  assert.ok(results[0]!.snippet.startsWith('`/research/My Project/'), results[0]!.snippet);
  const path = fixture.request.slice(fixture.request.indexOf('`'), fixture.request.lastIndexOf('`') + 1);
  assert.ok(results[0]!.snippet.includes(path), results[0]!.snippet);
});

// Reviewer reproduction: a hit inside a long run without spaces quoted the whole 790,000-character letter,
// and a search past its last result read every older project still.
test('search quotes near the hit and stops reading once its results are full', async t => {
  const { store, project, get } = await setup(t);
  // The project set up first is the older, searched last; its record cannot be read.
  rmSync(join(store.dir(project.id), 'events.jsonl'), { force: true });
  mkdirSync(join(store.dir(project.id), 'events.jsonl'));
  const newer = store.create({ request: 'newer', workdir: project.workdir, backend: 'codex', model: null });
  const blob = JSON.stringify({ rows: Array.from({ length: 5_000 }, (_, i) => ({ id: i, tag: i === 2_500 ? 'needle' : 'hay' })) });
  for (let i = 0; i < 51; i += 1) store.append(newer.id, { type: 'handoff', role: 'engineer', task: 't1', to: 'reviewer', letter: blob });
  const { results, partial, errors } = await get<{ results: { snippet: string }[]; partial: boolean; errors: string[] }>('/api/search?q=needle');
  assert.equal(results.length, 50);
  assert.ok(results.every(hit => hit.snippet.length <= 2_000 && hit.snippet.includes('needle')));
  assert.deepEqual([partial, errors], [true, []]);
});

test('recorded deliveries count occurrences per file and preview their saved text through every result route', async t => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/delivery-versions/record.json', import.meta.url), 'utf8')) as {
    text: { events: import('../src/serve/views.js').Recorded[]; copies: Record<string, string> };
  };
  const { store, project, get, call } = await setup(t, { 'report.md': '# 版本报告\n\n第二版数值：20\n', 'data.csv': 'value\n20\n' });
  const dir = store.dir(project.id);
  await mkdir(join(dir, 'delivered'));
  for (const [version, content] of Object.entries(fixture.text.copies)) await writeFile(join(dir, 'delivered', version), content);
  const eventsFile = join(dir, 'events.jsonl');
  // Read once, then append: the same fold drives initial pages, the live stream and later pages.
  const { follow } = await import('../src/serve/views.js');
  const next = follow(store, project.id);
  await writeFile(eventsFile, fixture.text.events.slice(0, 2).map(event => JSON.stringify(event)).join('\n') + '\n');
  const firstBatch = next();
  await writeFile(eventsFile, fixture.text.events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const rest = next();
  const receipts = [...firstBatch, ...rest].flatMap(event => event.delivery ? [event.delivery as import('@argus/contracts').DeliveryReceipt] : []);
  assert.deepEqual(receipts.map(receipt => receipt.targets.map(file => [file.path, file.delivery_number])), [
    [['report.md', 1]], [['report.md', 2], ['data.csv', 1]], [['report.md', 3], ['data.csv', 2]],
  ]);
  assert.equal(receipts[1]!.snapshots![0]!.version, receipts[2]!.snapshots![0]!.version, 'unchanged content reuses its copy but counts as another delivery');
  const P = `/api/projects/${project.id}`;
  const page = await get<import('@argus/contracts').ConversationPage>(`${P}/conversation?limit=1`);
  assert.equal((page.rows[0]!.delivery as import('@argus/contracts').DeliveryReceipt).targets[0]!.delivery_number, 3, 'a page does not reset occurrence counts');
  for (const [index, value] of [[0, 10], [1, 20], [2, 20]] as const) {
    const delivery = receipts[index]!.delivery_id;
    const q = new URLSearchParams({ path: 'report.md', delivery });
    const info = await get<import('@argus/contracts').ArtifactInfo>(`${P}/artifact?${q}`);
    assert.equal(info.kind, 'markdown');
    assert.match(info.preview!, new RegExp(`数值：${value}`));
    const raw = await call(`${P}/artifact/raw?${q}&download=true`);
    assert.match(raw.headers.get('content-disposition')!, /report.md/);
    assert.match(await raw.text(), new RegExp(`数值：${value}`));
    const bundle = await call(`${P}/artifacts/bundle`, { method: 'POST', body: JSON.stringify({ paths: ['report.md'], delivery }) });
    assert.equal(bundle.status, 200);
    assert.match(unzip(Buffer.from(await bundle.arrayBuffer()))['report.md']!, new RegExp(`数值：${value}`));
  }
  await rm(join(project.workdir, 'report.md'));
  assert.match((await get<{ preview: string }>(`${P}/artifact?path=report.md&delivery=${receipts[0]!.delivery_id}`)).preview, /数值：10/);
  // A file the delivery kept no copy of is read as it is now: one the report links to, say.
  assert.match((await get<{ preview: string }>(`${P}/artifact?path=data.csv&delivery=${receipts[0]!.delivery_id}`)).preview, /20/);
  // Its copy gone and the file deleted, there is nothing to show.
  await rm(join(dir, 'delivered', receipts[0]!.snapshots![0]!.version));
  for (const route of ['artifact', 'artifact/raw']) assert.equal((await call(`${P}/${route}?path=report.md&delivery=${receipts[0]!.delivery_id}`)).status, 404);
});

test('delivered HTML, nested resources, model assets and downloads use their own copies where kept, else the files as they are now', async t => {
  const { store, project, call, get } = await setup(t, {
    'index.html': '<h1>Old page</h1><link rel="stylesheet" href="style.css"><img src="unlisted.png">',
    'style.css': 'body { color: red }', 'unlisted.png': 'current image', 'data.bin': 'old\0',
    'robot.urdf': '<robot name="old"/>', 'mesh.obj': 'v 0 0 1\n', 'legacy.md': 'now',
  });
  const paths = ['index.html', 'style.css', 'data.bin', 'robot.urdf', 'mesh.obj'];
  const first = keep(project, store.dir(project.id), paths);
  store.append(project.id, { type: 'handoff', role: 'manager', to: 'operator', letter: 'Old page', open: paths, snapshots: first });
  const P = `/api/projects/${project.id}`;
  assert.equal(await (await call(`${P}/artifact/raw?path=data.bin&delivery=d0`)).text(), 'old\0');
  await writeFile(join(project.workdir, 'index.html'), '<h1>New page</h1>');
  await writeFile(join(project.workdir, 'style.css'), 'body { color: blue }');
  await writeFile(join(project.workdir, 'data.bin'), 'updated binary\0');
  await writeFile(join(project.workdir, 'mesh.obj'), 'v 9 9 9\n');
  const second = keep(project, store.dir(project.id), paths);
  store.append(project.id, { type: 'handoff', role: 'manager', to: 'operator', letter: 'New page', open: paths, snapshots: second });
  const old = await get<{ url: string }>(`${P}/artifact/preview?path=index.html&delivery=d0`);
  const current = await get<{ url: string }>(`${P}/artifact/preview?path=index.html&delivery=d1`);
  assert.notEqual(old.url, current.url);
  assert.match(await (await previewFetch(old.url)).text(), /Old page/);
  assert.match(await (await previewFetch(current.url)).text(), /New page/);
  assert.equal(await (await previewFetch(new URL('style.css', old.url))).text(), 'body { color: red }');
  assert.equal(await (await previewFetch(new URL('style.css', current.url))).text(), 'body { color: blue }');
  assert.equal(await (await previewFetch(new URL('unlisted.png', old.url))).text(), 'current image');
  const files = unzip(Buffer.from(await (await call(`${P}/artifact/bundle?path=index.html&delivery=d0`)).arrayBuffer()));
  assert.match(files['index.html']!, /Old page/);
  assert.equal(files['style.css'], 'body { color: red }');
  assert.equal(files['unlisted.png'], 'current image');
  const model = await call(`${P}/artifact/model-asset?path=robot.urdf&ref=package://robot/mesh.obj&delivery=d0`);
  assert.equal(model.status, 200);
  assert.equal(await model.text(), 'v 0 0 1\n');
  // A binary file is not copied: every delivery of it reads it as it is now, as does one recorded before deliveries kept copies.
  for (const delivery of ['d0', 'd1']) assert.equal(await (await call(`${P}/artifact/raw?path=data.bin&delivery=${delivery}`)).text(), 'updated binary\0');
  store.append(project.id, { type: 'handoff', role: 'manager', to: 'operator', letter: 'No snapshot', open: ['legacy.md'] });
  assert.equal(await (await call(`${P}/artifact/raw?path=legacy.md&delivery=d2`)).text(), 'now');
});

test('a delivered model reads its first mesh candidate that is there', async t => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/delivery-versions/model-candidates.json', import.meta.url), 'utf8')) as {
    events: import('../src/serve/views.js').Recorded[];
    copies: Record<string, string>;
    files: Record<string, { base64: string; mtime: number }>;
  };
  const { store, project, call } = await setup(t);
  const dir = store.dir(project.id);
  await mkdir(join(dir, 'delivered'));
  for (const [version, content] of Object.entries(fixture.copies)) await writeFile(join(dir, 'delivered', version), content);
  for (const [path, file] of Object.entries(fixture.files)) {
    await mkdir(dirname(join(project.workdir, path)), { recursive: true });
    await writeFile(join(project.workdir, path), Buffer.from(file.base64, 'base64'));
    await utimes(join(project.workdir, path), file.mtime, file.mtime);
  }
  await writeFile(join(dir, 'events.jsonl'), fixture.events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const { webEvents } = await import('../src/serve/views.js');
  const receipt = webEvents(fixture.events).find(event => event.delivery)!.delivery as import('@argus/contracts').DeliveryReceipt;
  const P = `/api/projects/${project.id}`;
  const raw = (path: string) => call(`${P}/artifact/raw?${new URLSearchParams({ path, delivery: receipt.delivery_id })}`);
  const asset = () => call(`${P}/artifact/model-asset?${new URLSearchParams({ path: 'robot/robot.urdf', ref: 'package://robot/mesh.stl', delivery: receipt.delivery_id })}`);
  assert.equal((await raw('robot/mesh.stl')).status, 200);
  const found = await asset();
  assert.equal(found.status, 200);
  assert.deepEqual(Buffer.from(await found.arrayBuffer()), Buffer.from(fixture.files['robot/mesh.stl']!.base64, 'base64'));
});
