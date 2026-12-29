import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executeProcess, type ProcessExit } from '../src/process.js';

test('a process group receives TERM and KILL even while descendant discovery is blocked', { skip: process.platform !== 'linux', timeout: 10_000 }, async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'argus-slow-process-scan-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  const scanStarted = deferred<void>();
  const scanReleased = deferred<void>();
  const readdir = t.mock.method(fs, 'readdir', async (path: string) => {
    assert.equal(path, '/proc');
    scanStarted.resolve();
    await scanReleased.promise;
    return [];
  });
  syncBuiltinESMExports();
  t.after(() => { readdir.mock.restore(); syncBuiltinESMExports(); });

  const ready = deferred<void>();
  const exit = deferred<string | null>();
  const run = (async () => {
    let result: ProcessExit | undefined;
    const child = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => { fs.writeFileSync('descendant-stopped', 'TERM'); process.exit(0); });
      fs.writeFileSync('descendant-ready', '');
      setInterval(() => {}, 1000);
    `;
    const parent = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' });
      const waiting = setInterval(() => {
        if (fs.existsSync('descendant-ready')) { console.log('ready'); clearInterval(waiting); }
      }, 10);
      setInterval(() => {}, 1000);
    `;
    for await (const event of executeProcess({
      executable: process.execPath, args: ['-e', parent], cwd: home, input: '', wallTimeoutMs: 1000, terminateGraceMs: 500,
      onExit: (_code, signal) => exit.resolve(signal),
    })) {
      if (event.type === 'line' && event.line === 'ready') ready.resolve();
      else if (event.type === 'exit') result = event;
    }
    return result;
  })();
  const deadline = new AbortController();
  try {
    const stopped = await Promise.race([
      Promise.all([ready.promise, scanStarted.promise, exit.promise]),
      delay(3200, null, { signal: deadline.signal }),
    ]);
    assert.ok(stopped, 'the process group must stop before the scan is released');
    assert.equal(stopped[2], 'SIGKILL');
    assert.equal(await fs.readFile(join(home, 'descendant-stopped'), 'utf8'), 'TERM');
  } finally {
    deadline.abort();
    scanReleased.resolve();
    assert.equal((await run)?.stopKind, 'wall_timeout');
  }
});

test('thousands of short lines plus the final response fit within their byte budget', { timeout: 10_000 }, async () => {
  const lines: string[] = [];
  let result: ProcessExit | undefined;
  const output = 'a\n'.repeat(2048) + '\nok\n';
  for await (const event of executeProcess({
    executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(output)})`],
    cwd: process.cwd(), input: '', maxBufferedBytes: Buffer.byteLength(output),
  })) {
    if (event.type === 'line') lines.push(event.line);
    else result = event;
  }
  assert.equal(result?.stopKind, null);
  assert.deepEqual(lines, output.split('\n').slice(0, -1));
});

const cases = [
  { name: 'empty output', text: '', limit: 8, lines: [] },
  { name: 'empty lines and no phantom final line', text: '\n\r\n\n', limit: 8, lines: ['', '', ''] },
  { name: 'exact limit and per-line reset', text: '12345678\nabcdefgh\nABCDEFGH', limit: 8,
    lines: ['12345678', 'abcdefgh', 'ABCDEFGH'] },
  { name: 'CRLF at the byte limit', text: '1234567\r\nlast\r', limit: 8, lines: ['1234567', 'last'] },
  // A line past the limit is dropped and the run goes on.
  { name: 'CR counts toward the byte limit', text: '12345678\r\n', limit: 8, lines: [] },
  { name: 'terminated overflow', text: '123456789\n', limit: 8, lines: [] },
  { name: 'unterminated overflow', text: '123456789', limit: 8, lines: [] },
  { name: 'the line after an overflow', text: 'ok\n123456789abc\nnext\n', limit: 8, lines: ['ok', 'next'] },
  { name: 'split UTF-8 at exact limit', text: 'A\u20ac\ud83c\udf0d\nA\u20ac\ud83c\udf0d', limit: 8,
    lines: ['A\u20ac\ud83c\udf0d', 'A\u20ac\ud83c\udf0d'] },
  { name: 'UTF-8 bytes rather than character count', text: 'A\u20ac\ud83c\udf0d', limit: 7, lines: [] },
  { name: 'decoder EOF replacement at limit', bytes: [0x61, 0xe2, 0x82], limit: 4, lines: ['a\ufffd'] },
  { name: 'decoder EOF replacement exceeds limit', bytes: [0x61, 0xe2, 0x82], limit: 3, lines: [] },
];

for (const stream of ['stdout', 'stderr'] as const) {
  for (const scenario of cases) {
    test(`${stream}: ${scenario.name}`, { timeout: 10_000 }, async () => {
      const bytes = scenario.bytes ?? [...Buffer.from(scenario.text!)];
      const source = `
        for (const byte of ${JSON.stringify(bytes)}) {
          process.${stream}.write(Buffer.from([byte]));
          await new Promise(resolve => setTimeout(resolve, 2));
        }
      `;
      const lines: string[] = [];
      let result: ProcessExit | undefined;
      for await (const event of executeProcess({
        executable: process.execPath, args: ['--input-type=module', '-e', source],
        cwd: process.cwd(), input: '', maxLineBytes: scenario.limit, maxBufferedBytes: 64,
        wallTimeoutMs: 5_000, idleTimeoutMs: 3_000, terminateGraceMs: 100,
      })) {
        if (event.type === 'line') {
          assert.equal(event.stream, stream);
          lines.push(event.line);
        } else result = event;
      }
      assert.deepEqual(lines, scenario.lines);
      assert.ok(result);
      assert.equal(result.stopKind, null);
      assert.equal(result.code, 0);
    });
  }

  for (const scenario of [
    { name: 'a line of exactly the limit passes', text: 'A€🌍\n12345678', limit: 8, lines: ['A€🌍', '12345678'], overflow: false },
    { name: 'a longer line stops the run', text: 'ok\n123456789\nnext\n', limit: 8, lines: ['ok'], overflow: true },
  ]) {
    test(`${stream}, stopping on overflow: ${scenario.name}`, { timeout: 10_000 }, async () => {
      const bytes = [...Buffer.from(scenario.text)];
      const source = `
        for (const byte of ${JSON.stringify(bytes)}) {
          process.${stream}.write(Buffer.from([byte]));
          await new Promise(resolve => setTimeout(resolve, 2));
        }
        ${scenario.overflow ? 'setInterval(() => {}, 1_000);' : ''}
      `;
      const lines: string[] = [];
      let result: ProcessExit | undefined;
      for await (const event of executeProcess({
        executable: process.execPath, args: ['--input-type=module', '-e', source],
        cwd: process.cwd(), input: '', maxLineBytes: scenario.limit, stopOnLineOverflow: true,
        maxBufferedBytes: 64, wallTimeoutMs: 5_000, idleTimeoutMs: 3_000, terminateGraceMs: 100,
      })) {
        if (event.type === 'line') {
          assert.equal(event.stream, stream);
          lines.push(event.line);
        } else result = event;
      }
      assert.deepEqual(lines, scenario.lines);
      assert.ok(result);
      assert.equal(result.stopKind, scenario.overflow ? 'output_limit' : null);
      if (!scenario.overflow) assert.equal(result.code, 0);
    });
  }
}
