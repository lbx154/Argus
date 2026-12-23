import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkSandbox } from '../src/agent/sandbox.js';
import { cliEnvironment } from './helpers/cliEnvironment.js';

test('a successful Linux probe need not wait for a stale pipe after exit', { skip: process.platform !== 'linux' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'argus-probe-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cliEnvironment(root, root);
  const released = join(root, 'released');
  // The launcher exits successfully, but the kernel may keep its pipes open for much longer.
  writeFileSync(join(root, 'bwrap'), `#!/bin/sh
    (/bin/sleep 1; if test -d "$PATH"; then echo done > "$PATH/released"; fi) &
    echo "${process.version}"
  `, { mode: 0o755 });
  assert.deepEqual(await checkSandbox(), []);
  assert.equal(existsSync(released), false);
});
