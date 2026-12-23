#!/usr/bin/env node
// A project from the outside, as a person runs one: start `argus`, give it a request through
// the web cockpit's API as the page does, and wait until the work rests. Prints the Manager's
// letters to the operator and the project's status from its record.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [request, workdir, installed] = process.argv.slice(2);
const windows = process.platform === 'win32';
const root = mkdtempSync(join(dirname(resolve(workdir)), 'argus-e2e-'));
const bin = join(root, 'bin'), home = join(root, 'home'), state = join(root, 'state');
mkdirSync(bin);
mkdirSync(home);
// Never let an absent fixture select a signed-in provider, or share a running server's state.
const fake = join(bin, 'fake-codex.mjs');
copyFileSync(new URL('./fake-codex.mjs', import.meta.url), fake);
if (windows) writeFileSync(join(bin, 'codex.cmd'), '@node "%~dp0\\fake-codex.mjs" %*\r\n');
else {
  symlinkSync(fake, join(bin, 'codex'));
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const command of ['bwrap', 'git', 'ps', 'true']) {
    const file = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => resolve(dir, command)).find(existsSync);
    if (file) symlinkSync(file, join(bin, command));
  }
}
// The CI runner installs globally. Verify the installed entry against the build before running it.
const prefix = installed ?? execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8', shell: windows }).trim();
const cli = join(resolve(prefix), windows ? '' : 'lib', 'node_modules', '@lbx154', 'argus', 'dist', 'argus.mjs');
assert.ok(readFileSync(cli).equals(readFileSync(new URL('../../dist/argus.mjs', import.meta.url))), 'Installed CLI differs from this build');
const argus = spawn(process.execPath, [cli, '--port', '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env: { PATH: bin, HOME: home, USERPROFILE: home, ARGUS_HOME: state, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root },
});
const ended = once(argus, 'exit');
let url, token;
for await (const chunk of argus.stdout) {
  [, url, token] = /Argus is at (http\S+?)\/\?token=(\S+)/.exec(String(chunk)) ?? [];
  if (url) break;
}
if (!url) throw new Error('The installed CLI exited before announcing its address.');
const api = async (path, body) => {
  const headers = { authorization: `Bearer ${decodeURIComponent(token)}`, ...body ? { 'content-type': 'application/json' } : {} };
  const response = await fetch(`${url}${path}`, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};
try {
  const { sid } = await api('/api/daemons', { workdir });
  const controller = new AbortController();
  const stream = await fetch(`${url}/api/projects/${sid}/stream?replay=40&view=ui`, {
    headers: { authorization: `Bearer ${decodeURIComponent(token)}` }, signal: controller.signal,
  });
  if (!stream.ok) throw new Error(`Event stream: ${stream.status}`);
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of stream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const data = buffer.slice(0, end).split('\n').find(line => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (data) {
          const event = JSON.parse(data.slice(6));
          if (event.type === 'ui.argus') console.log(event.text);
        }
      }
    }
  })();
  try {
    await api(`/api/projects/${sid}/message`, { text: request });
    while ((await api('/api/projects')).projects.find(row => row.id === sid).daemon_alive) await sleep(200);
  } finally {
    controller.abort();
    await reading.catch(error => { if (error.name !== 'AbortError') throw error; });
  }
  const dir = join(state, 'projects', sid);
  const letters = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(event => event.type === 'handoff');
  assert.deepEqual(letters.map(({ role, to }) => [role, to]), [
    ['manager', 'engineer'], ['engineer', 'reviewer'], ['reviewer', 'manager'], ['manager', 'operator'],
  ]);
  if (request === 'Write hello.txt that says hello') {
    assert.equal(readFileSync(join(workdir, 'hello.txt'), 'utf8'), 'hello\n');
    assert.equal(letters[2].letter, 'Verified hello.txt.');
  }
  const project = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
  assert.equal(project.status, 'idle');
  console.log(`status: ${project.status}`);
} finally {
  argus.kill();
  await ended;
}
