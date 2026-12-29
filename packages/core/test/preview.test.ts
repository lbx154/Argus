import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { truncateSync } from 'node:fs';
import { copyFile, mkdtemp, open, readFile, rm, stat, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.js';
import { launcher } from '../src/agent/sandbox.js';
import { hostPort, serve } from '../src/serve/index.js';
import { sendFile } from '../src/serve/files.js';
import { preview } from '../src/serve/preview.js';

async function setup(t: test.TestContext, options: { host?: string; previewUrl?: string; token?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'argus-preview-host-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  const project = store.create({ workdir: '', request: '', backend: 'codex', model: null });
  await writeFile(join(project.workdir, 'index.html'), '<p>preview</p>');
  await writeFile(join(home, 'index.html'), '<p>cockpit</p>');
  const server = await serve({ store, callAgent: () => assert.fail('no backend call'), backend: 'codex', model: null, port: 0, web: home, ...options });
  t.after(() => server.close());
  const path = `/api/projects/${project.id}/artifact/preview?path=index.html`;
  const request = (host: string, pathName = path, method = 'GET', headers = {}) =>
    send(server.url, host, pathName, method, { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...headers });
  return { server, path, request, store, project };
}

/** A request to the server at `base` for the hostname `host`. */
function send(base: string, host: string, path: string, method = 'GET', headers = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(base + path, { method, setHost: false, headers: { host, ...headers } }, response => {
      let body = '';
      response.on('data', chunk => { body += String(chunk); });
      response.on('end', () => resolve({ status: response.statusCode!, body }));
    });
    req.on('error', reject); req.end();
  });
}

for (const host of ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0', '[::]']) test(`cockpit Host ${host} without Origin retains cockpit and selects an isolated preview`, async t => {
  const { server, path, request, store, project } = await setup(t);
  const port = new URL(server.url).port;
  const plain = new URL(JSON.parse((await request(`${host}:${port}`)).body).url);
  assert.match(plain.hostname, /^[a-z0-9]{32}\.localhost$/);
  assert.equal(plain.protocol, 'http:');
  assert.equal(plain.port, port);
  assert.equal(plain.pathname, '/index.html');
  for (const cockpit of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.deepEqual(await request(`${cockpit}:${port}`, '/'), { status: 200, body: '<p>cockpit</p>' });
    assert.equal((await request(`${cockpit}:${port}`, '/api/meta')).status, 200);
    assert.equal(JSON.parse((await request(`${cockpit}:${port}`)).body).url, plain.href);
  }
  const proxy = new URL(JSON.parse((await request(`${host}:9000`, path, 'GET', { 'x-forwarded-proto': 'https' })).body).url);
  assert.equal(proxy.origin, `http://${plain.hostname}:9000`);
  assert.deepEqual(await request(plain.host, plain.pathname), { status: 200, body: '<p>preview</p>' });
  assert.equal((await request(plain.host, '/', 'HEAD')).status, 200);
  assert.equal((await request('unknown.localhost', '/api/meta')).status, 404);
  for (const endpoint of ['/api/meta', '/api/daemons', '/unknown/index.html']) {
    for (const method of ['GET', 'POST']) assert.equal((await request(plain.host, endpoint, method)).status, 404);
  }
  assert.equal((await request(`${host}:${port}`, '/api/meta', 'GET', { origin: plain.origin })).status, 403);
  const second = store.create({ workdir: '', request: '', backend: 'codex', model: null });
  await writeFile(join(second.workdir, 'index.html'), 'other');
  await writeFile(join(second.workdir, 'second.txt'), 'private');
  const secondUrl = new URL(JSON.parse((await request(`${host}:${port}`, `/api/projects/${second.id}/artifact/preview?path=index.html`)).body).url);
  assert.notEqual(secondUrl.origin, plain.origin);
  assert.equal((await request(plain.host, '/second.txt')).status, 404);
  assert.deepEqual(await request(secondUrl.host, '/second.txt'), { status: 200, body: 'private' });
  const delivery = new URL(JSON.parse((await request(`${host}:${port}`, path + '&delivery=d-new')).body).url);
  assert.notEqual(delivery.origin, plain.origin);
  assert.equal(project.id === second.id, false);
});

test('--preview-url preserves a template hostname on real reading requests; Origin uses the same matcher', async t => {
  const { request, server } = await setup(t, { previewUrl: 'https://js-trial1-*.argusbot.cn:9443' });
  const url = new URL(JSON.parse((await request('localhost')).body).url);
  assert.match(url.hostname, /^js-trial1-[a-z0-9]{32}\.argusbot\.cn$/);
  assert.equal(url.origin, `https://${url.hostname}:9443`);
  assert.equal(url.pathname, '/index.html');
  for (const host of [url.host, url.host.toUpperCase(), `${url.hostname}.:9443`, `${url.hostname}:${new URL(server.url).port}`]) {
    assert.deepEqual(await request(host, url.pathname), { status: 200, body: '<p>preview</p>' });
    for (const endpoint of ['/api/meta', '/missing.html']) assert.equal((await request(host, endpoint)).status, 404);
  }
  const unknown = 'js-trial1-' + 'a'.repeat(32) + '.argusbot.cn';
  assert.equal((await request(unknown, '/')).status, 404);
  assert.equal((await request('js-trial1-unknown.argusbot.cn', '/api/meta')).status, 404);
  assert.equal((await request('localhost', '/api/meta', 'GET', { origin: 'https://js-trial1-unknown.argusbot.cn' })).status, 403);
  for (const origin of [url.origin, `https://${url.hostname}.:9443`, `http://${unknown}:80`]) assert.equal((await request('localhost', '/api/meta', 'GET', { origin })).status, 403);
  for (const host of ['localhost', '127.0.0.1', 'cockpit.argusbot.cn']) assert.equal((await request(host, '/api/meta')).status, 200);
});

test('the preview hostname matcher accepts mixed-case DNS names', async t => {
  const { store } = await setup(t);
  const sites = preview(store, () => assert.fail('no project requested'), () => assert.fail('no file requested'),
    '127.0.0.1', 'https://P-*.Example.COM');
  t.after(() => sites.close());
  assert.equal(sites.isHost('P-AbC.eXample.COM.'), true);
  assert.equal(sites.isHost('P-AbC.eXample.COM.invalid'), false);
});

test('a file removed after its metadata was read returns 404 and the next file can still be sent', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-file-stream-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'result.txt');
  await writeFile(file, 'result');
  assert.equal((await stat(file)).size, 6);
  await rm(file);
  const server = createServer((request, response) => sendFile(request, response, file, { 'content-type': 'text/plain' }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/`;
  const missing = await fetch(url, { signal: AbortSignal.timeout(2000) });
  assert.equal(missing.status, 404);
  await missing.text();
  await writeFile(file, 'result');
  const found = await fetch(url, { headers: { range: 'bytes=1-3' }, signal: AbortSignal.timeout(2000) });
  assert.equal(found.status, 206);
  assert.equal(await found.text(), 'esu');
});

for (const status of [200, 206]) test(`a ${status} download uses the opened size and aborts a short read`, async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-file-size-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'result.txt');
  await writeFile(file, 'abcdef');
  assert.equal((await stat(file)).size, 6);
  const reference = await open(file);
  const prototype = Object.getPrototypeOf(reference) as Pick<FileHandle, 'createReadStream'>;
  await reference.close();
  const original = prototype.createReadStream;
  let shrinkOnRead = false;
  t.mock.method(prototype, 'createReadStream', function (this: FileHandle, options: Parameters<FileHandle['createReadStream']>[0]) {
    if (shrinkOnRead) truncateSync(file, 3);
    return original.call(this, options);
  });

  const server = createServer((request, response) => sendFile(request, response, file, { 'content-type': 'text/plain' }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const get = () => fetch(`http://127.0.0.1:${address.port}/`, {
    ...status === 206 ? { headers: { range: 'bytes=1-5' } } : {}, signal: AbortSignal.timeout(2000),
  });

  await writeFile(file, 'abcd');
  const found = await get();
  assert.equal(found.status, status);
  assert.equal(found.headers.get('content-length'), status === 206 ? '3' : '4');
  if (status === 206) assert.equal(found.headers.get('content-range'), 'bytes 1-3/4');
  assert.equal(await found.text(), status === 206 ? 'bcd' : 'abcd');

  await writeFile(file, 'abcdef');
  shrinkOnRead = true;
  await assert.rejects(async () => {
    const short = await get();
    assert.equal(short.status, status);
    assert.equal(short.headers.get('content-length'), status === 206 ? '5' : '6');
    await short.text();
  }, { name: 'TypeError' });
});

// The live audit of 2026-10-31: each deploy or restart of a hosted cockpit broke every preview open or shared.
test('a preview link outlives its server: after a restart the same project and delivery keep their key', async t => {
  const previewUrl = 'https://js-trial1-*.argusbot.cn';
  const { request, server, store, path, project } = await setup(t, { previewUrl });
  await writeFile(join(store.dir(project.id), 'previews.jsonl'), '{"key":');
  const links = [path, `${path}&delivery=d-new`];
  const granted = await Promise.all(links.map(async link => new URL(JSON.parse((await request('localhost', link)).body).url)));
  await server.close();
  const again = await serve({ store, callAgent: () => assert.fail('no backend call'), backend: 'codex', model: null, port: 0, web: store.home, previewUrl });
  t.after(() => again.close());
  for (const url of granted) assert.deepEqual(await send(again.url, url.host, url.pathname), { status: 200, body: '<p>preview</p>' });
  for (const [at, link] of links.entries()) assert.equal(JSON.parse((await send(again.url, 'localhost', link)).body).url, granted[at]!.href);
  assert.notEqual(granted[0]!.host, granted[1]!.host);
  assert.equal((await send(again.url, 'js-trial1-' + 'a'.repeat(32) + '.argusbot.cn', '/index.html')).status, 404);
});

test('malformed Host returns 400 without stack output and does not affect subsequent requests', async t => {
  const { request } = await setup(t);
  let errors = '';
  t.mock.method(process.stderr, 'write', (text: string | Uint8Array) => { errors += text; return true; });
  for (const host of ['[bad', 'localhost:bad', 'a/b', 'a@b', 'localhost:99999']) {
    assert.equal((await request(host, '/')).status, 400, host);
    assert.equal((await request(host, '/api/meta')).status, 400, host);
  }
  assert.equal(errors, '');
  assert.equal((await request('localhost', '/api/meta')).status, 200);
});

test('HTTP(S) templates support full and partial first-label wildcards up to the DNS limit', async t => {
  for (const previewUrl of ['http://*.localhost:8799', 'https://*.preview.example.com',
    'https://js-trial1-*.argusbot.cn', 'https://prefix*suffix.example.com',
    'https://*.' + [63, 63, 63, 28].map(n => 'a'.repeat(n)).join('.'), 'https://' + 'a'.repeat(31) + '*.example.com']) {
    const { request } = await setup(t, { previewUrl });
    const url = new URL(JSON.parse((await request('localhost')).body).url);
    assert.equal(url.hostname.split('.')[0]!.length <= 63, true);
    const [before, after] = new URL(previewUrl).hostname.split('*');
    const key = url.hostname.slice(before!.length, url.hostname.length - after!.length);
    assert.match(key, /^[a-f0-9]{32}$/);
    assert.equal(url.origin, new URL(previewUrl.replace('*', key)).origin);
    assert.deepEqual(await request(url.host, '/index.html'), { status: 200, body: '<p>preview</p>' });
  }
});

test('--preview-url rejects credentials, non-HTTP protocols, paths, queries and fragments', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-preview-invalid-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const previewUrl of ['', 'https://user:pass@*.example.com', 'https://user@*.example.com', 'file:///tmp/',
    'https://*.example.com/page', 'https://*.example.com/./', 'https://*.example.com/?', 'https://*.example.com/#',
    'https://*.example.com?key=secret', 'https://*.example.com#fragment', 'invalid', 'https://preview.example.com',
    'https://*.*.example.com', 'https://preview.*.example.com', 'https://**.example.com', 'https://*.example.com.',
    'https://foo_*.example.com', 'https://-*.example.com', 'https://*.example.com:99999', 'https://' + 'a'.repeat(32) + '*.example.com',
    'https://*.' + [63, 63, 63, 29].map(n => 'a'.repeat(n)).join('.'),
    'https://*-.example.com', 'https://%2a.example.com', 'http://*.localhost:', 'http://*.localhost:bad', 'https://*.example.com\t']) {
    await assert.rejects(serve({ store: new Store(home), callAgent: () => assert.fail('no backend call'), backend: 'codex', model: null, port: 0, web: home, previewUrl }), /--preview-url must be an HTTP\(S\) origin template with one \* in its first DNS label/);
  }
});

/** A host with no provider installed still needs the Linux sandbox to start. */
async function previewEnvironment(home: string): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'linux') await symlink(launcher('bwrap')[0]!, join(home, 'bwrap'));
  return { HOME: home, USERPROFILE: home, ARGUS_HOME: home, PATH: home, SystemRoot: process.env.SystemRoot };
}

test('the package smoke test refuses to start when its fake backend is missing', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-e2e-missing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const script = join(home, 'e2e.mjs');
  await copyFile(new URL('./fixtures/e2e.mjs', import.meta.url), script);
  const run = spawnSync(process.execPath, [script, 'Test', join(home, 'work'), join(home, 'installed')], {
    cwd: home, env: { HOME: home, USERPROFILE: home, ARGUS_HOME: home, PATH: home, SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /fake-codex\.mjs/);
  await assert.rejects(stat(join(home, 'projects')), { code: 'ENOENT' });
});

function stopAtReady(env: NodeJS.ProcessEnv) {
  // Deliver the signal at the write itself so the result is independent of parent scheduling.
  const stop = `const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      if (String(chunk).startsWith('Argus is at ')) process.kill(process.pid, 'SIGTERM');
      return write(chunk, ...args);
    };`;
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stop),
    'packages/core/dist/argus.mjs', '--port', '0'], {
    env, timeout: 20_000, encoding: 'utf8',
  });
}

test('stopping the CLI at its first ready message releases the state root', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-ready-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = stopAtReady({ ...await previewEnvironment(home), ARGUS_WEB_TOKEN: 'ready-test' });
  assert.equal(run.status, 0, run.stderr || String(run.signal));
  assert.match(run.stdout, /Argus is at/);
  await assert.rejects(stat(join(home, 'owner.json')), { code: 'ENOENT' });
});

test('the CLI replaces empty and whitespace-only saved tokens and keeps the new token across restarts', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-web-token-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = await previewEnvironment(home);
  const file = join(home, 'web-token');
  for (const empty of ['', ' \t\n']) {
    await writeFile(file, empty);
    const run = stopAtReady(env);
    assert.equal(run.status, 0, run.stderr || String(run.signal));
    const token = await readFile(file, 'utf8');
    assert.match(token, /^[a-f0-9]{32}$/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.ok(run.stdout.includes(`/?token=${token}\n`));
    assert.ok(stopAtReady(env).stdout.includes(`/?token=${token}\n`));
  }
});

test('the CLI accepts --preview-url and rejects that origin at the cockpit API, without a backend installed', { timeout: 15_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-preview-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = spawn(process.execPath, ['packages/core/dist/argus.mjs', '--port', '0', '--preview-url', 'https://js-trial1-*.argusbot.cn', '--web', home],
    { env: { ...await previewEnvironment(home), ARGUS_WEB_TOKEN: 'preview-test' } });
  const ended = once(cli, 'exit');
  t.after(async () => { cli.kill(); await ended; });
  let output = '';
  const url = await new Promise<string>((resolve, reject) => {
    cli.stdout.on('data', chunk => {
      output += String(chunk);
      const address = /Argus is at (http:\/\/[^/\s]+)/.exec(output)?.[1];
      if (address) resolve(address);
    });
    cli.stderr.on('data', chunk => { output += String(chunk); });
    cli.once('error', reject);
    cli.once('exit', () => reject(new Error(output)));
  });
  const headers = { authorization: 'Bearer preview-test' };
  const made = await fetch(url + '/api/daemons', { method: 'POST', headers });
  assert.equal(made.status, 200);
  const { sid } = await made.json() as { sid: string };
  const project = new Store(home).load(sid);
  assert.equal(project.model, null);
  await writeFile(join(project.workdir, 'index.html'), '<p>proxied preview</p>');
  const result = await fetch(`${url}/api/projects/${sid}/artifact/preview?path=index.html`, { headers });
  assert.equal(result.status, 200);
  const { url: preview } = await result.json() as { url: string };
  assert.match(new URL(preview).hostname, /^js-trial1-[a-z0-9]{32}\.argusbot\.cn$/);
  assert.equal(new URL(preview).pathname, '/index.html');
  assert.equal((await fetch(`${url}/api/projects/${sid}/daemon/stop`, { method: 'POST', headers: { ...headers, origin: new URL(preview).origin, 'content-type': 'text/plain' }, body: '{}' })).status, 403);
  assert.equal((await fetch(url + '/api/meta', { headers: { ...headers, origin: new URL(preview).origin } })).status, 403);
  assert.equal((await fetch(`${url}/api/projects/${sid}/daemon/stop`, { method: 'POST', headers: { ...headers, origin: 'https://cockpit.example.com' } })).status, 200);
});

// LAN access uses the cockpit port + 1, which nothing reserves: hold it before the cockpit asks,
// on another cockpit port whenever some other socket already has it.
async function holdingNextPort(t: test.TestContext) {
  for (;;) {
    const served = await setup(t, { token: 'preview-test' });
    const port = Number(new URL(served.server.url).port) + 1;
    const blocker = createServer();
    if (port < 65536 && await new Promise<boolean>(resolve => blocker.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)))) {
      t.after(() => blocker.close());
      return { ...served, port, blocker };
    }
  }
}

// r25 #3/#11 and its review: a real occupied P+1, then the same LAN requests after its release.
test('LAN access serves the keyed static port + 1 with no cockpit or API, and reports a port it cannot listen on', async t => {
  const { request, port, blocker } = await holdingNextPort(t);
  let errors = '';
  t.mock.method(process.stderr, 'write', (text: string | Uint8Array) => { errors += text; return true; });
  const failed = await Promise.all([request('192.168.1.2'), request('192.168.1.2')]);
  for (const reply of failed) {
    assert.equal(reply.status, 503);
    const body = JSON.parse(reply.body);
    assert.equal(body.code, 'preview_unavailable');
    assert.match(body.detail, new RegExp(`could not listen on 127\\.0\\.0\\.1:${port}: EADDRINUSE$`));
  }
  assert.equal(errors, '');
  assert.equal((await request('localhost')).status, 200);
  // The failed port is not classified as an active preview origin.
  assert.equal((await request('localhost', '/api/meta', 'GET', { origin: `http://localhost:${port}` })).status, 200);
  await new Promise<void>(resolve => blocker.close(() => resolve()));
  const url = new URL(JSON.parse((await request('192.168.1.2:9000')).body).url);
  assert.equal(url.host, `192.168.1.2:${port}`);
  assert.match(url.pathname, /^\/[a-z0-9]{32}\/index.html$/);
  const base = `http://127.0.0.1:${port}`;
  assert.equal(await (await fetch(base + url.pathname)).text(), '<p>preview</p>');
  for (const endpoint of ['/', '/api/meta', '/api/daemons']) assert.equal((await fetch(base + endpoint)).status, 404);
  assert.equal((await request('localhost', '/api/meta', 'GET', { origin: url.origin })).status, 403);
  assert.equal((await request('192.168.1.2', '/api/meta')).status, 200);
  // *.localhost resolves to 127.0.0.1 or ::1, not to a cockpit at another loopback address.
  assert.equal(new URL(JSON.parse((await request(`127.0.0.2:${port - 1}`)).body).url).host, `127.0.0.2:${port}`);
  assert.equal(hostPort('::', port), `[::]:${port}`);
});

// r25 review #1: a link from before a restart, a POST and a namespace host all get the same plain words.
test('a preview host with nothing to serve says in plain text that links end when Argus restarts', async t => {
  const { request } = await setup(t);
  const url = new URL(JSON.parse((await request('localhost')).body).url);
  const restarted = await setup(t);
  for (const reply of [await request(url.host, url.pathname, 'POST'), await restarted.request(`${url.hostname}:${new URL(restarted.server.url).port}`, url.pathname)]) {
    assert.equal(reply.status, 404);
    assert.match(reply.body, /^No preview here: open the result again in Argus/);
  }
});

// r25 #4/#12: reserve the whole namespace, including empty and non-label identifiers.
test('all matching preview hosts are static-only and say they only serve previews', async t => {
  for (const options of [{}, { previewUrl: 'https://js-trial1-*.argusbot.cn' }, { previewUrl: 'https://*.example.com' }]) {
    const { request } = await setup(t, options);
    const hosts = options.previewUrl?.includes('js-trial1-')
      ? ['js-trial1-.argusbot.cn', 'js-trial1-a.b.argusbot.cn', 'js-trial1-a_b.argusbot.cn']
      : options.previewUrl ? ['argus.example.com'] : ['argus.localhost', 'x.abc.localhost', 'a_b.localhost', '.localhost'];
    for (const host of hosts) {
      for (const path of ['/', '/api/meta', '/api/projects']) {
        const reply = await request(host, path);
        assert.equal(reply.status, 404, host);
        assert.match(reply.body, /^No preview here.*only serves previews\.$/);
      }
      assert.equal((await request('localhost', '/api/meta', 'GET', { origin: `http://${host}` })).status, 403);
    }
    assert.equal((await request('localhost', '/api/meta')).status, 200);
  }
});

// r25 #8: use the actual wire protocol so Node does not invent a Host header.
test('HTTP/1.0 probes without Host, and an empty Host, use the local socket; mapped IPv6 Host remains legal', async t => {
  const { server, request } = await setup(t);
  const port = Number(new URL(server.url).port);
  const raw = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write('GET /api/meta HTTP/1.0\r\n\r\n'));
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve(data)); socket.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 200/);
  assert.equal((await request('', '/api/meta')).status, 200);
  assert.equal((await request('[::ffff:192.168.1.2]', '/api/meta')).status, 200);
  const bad = await request('[::ffff:999.1.2.3]', '/api/meta');
  assert.equal(bad.status, 400);
  assert.match(bad.body, /invalid Host header/);
});

test('invalid --preview-url CLI arguments all return the same format explanation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'argus-preview-cli-invalid-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = await previewEnvironment(home);
  for (const value of ['', 'https//*.example.com', '://bad', 'https://*.example.com:99999', 'https://*.example.com/path']) {
    const cli = spawnSync(process.execPath, ['packages/core/dist/argus.mjs', '--preview-url', value], {
      env, encoding: 'utf8',
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /--preview-url must be an HTTP\(S\) origin template with one \* in its first DNS label/);
    assert.equal(cli.stderr.includes('Invalid URL'), false);
  }
});
