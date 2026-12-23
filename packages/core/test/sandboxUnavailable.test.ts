import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { callAgent } from '../src/agent/call.js';
import { cliEnvironment } from './helpers/cliEnvironment.js';
import { sandboxed } from '../src/agent/sandbox.js';

test('a timed-out Linux sandbox probe fails explicitly and never starts an unconfined backend', { skip: process.platform !== 'linux' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'argus-sandbox-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'bwrap'), `#!/bin/sh\necho "${process.version}"\nexec /bin/sleep 1\n`, { mode: 0o755 });
  writeFileSync(join(root, 'copilot'), '#!/bin/sh\necho ran > started\n', { mode: 0o755 });
  cliEnvironment(root, root);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const checking = Promise.resolve(sandboxed());
  const pending = callAgent({
    backend: 'copilot', role: 'engineer', form: 'engineer', prompt: 'test', cwd: root, access: 'write',
    callsDir: join(root, 'calls'), usageFile: join(root, 'usage'),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(join(root, 'started')), false);
  t.mock.timers.tick(10_001);
  await Promise.all([checking, pending].map(promise => assert.rejects(promise, /bubblewrap.*timed out/i)));
  assert.equal(existsSync(join(root, 'started')), false);
});
