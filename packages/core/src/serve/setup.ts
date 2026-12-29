// Facts requested by Settings: executable discovery, CLI versions, the same working-bubblewrap
// probe the agent launcher uses, and addresses on the interfaces this server listens on.
import { networkInterfaces } from 'node:os';
import { executeProcess } from '@argus/runtime';
import { agentEnv, launcher, notInstalled, sandboxed, unsandboxedReason } from '../agent/sandbox.js';
import { BACKENDS } from '../types.js';

const VERSION_TIMEOUT_MS = 5_000;
const VERSION_OUTPUT_BYTES = 64 * 1024;

export async function setupStatus() {
  const backends = await Promise.all(BACKENDS.map(async backend => {
    const missing = notInstalled(backend);
    if (missing) return { backend, installed: false, version: null, detail: missing };
    const [file, ...args] = launcher(backend);
    try {
      const output = { stdout: '', stderr: '' };
      const bytes = { stdout: 0, stderr: 0 };
      for await (const event of executeProcess({
        executable: file!, args: [...args, '--version'], cwd: process.cwd(), input: '', env: agentEnv(backend),
        wallTimeoutMs: VERSION_TIMEOUT_MS, maxLineBytes: VERSION_OUTPUT_BYTES, stopOnLineOverflow: true,
      })) {
        if (event.type === 'line') {
          const { stream, line } = event;
          bytes[stream] += Buffer.byteLength(line) + 1;
          if (bytes[stream] > VERSION_OUTPUT_BYTES) throw new Error('The version command exceeded its output limit.');
          output[stream] += line + '\n';
        } else if (event.stopKind === 'wall_timeout') {
          throw new Error(`The version command timed out after ${VERSION_TIMEOUT_MS / 1000} seconds.`);
        } else if (event.stopKind || event.code !== 0) {
          throw new Error(event.error || output.stderr.trim() || `The version command ended with ${event.signal ?? `exit ${event.code}`}.`);
        }
      }
      const version = output.stdout.trim();
      return { backend, installed: true, version: version || null, detail: version ? '' : 'The version command returned no output.' };
    } catch (error) {
      return { backend, installed: true, version: null, detail: error instanceof Error ? error.message : String(error) };
    }
  }));
  const sandbox = await sandboxed().then(bubblewrap => ({ bubblewrap, platform: process.platform }),
    (error: Error) => ({ bubblewrap: false, platform: process.platform, detail: error.message }));
  return { backends, sandbox: { ...sandbox, ...unsandboxedReason
    ? { required: false, unsandboxed: true, detail: unsandboxedReason }
    : process.platform === 'linux' && { required: true } } };
}

export function mobileOrigins(host: string, port: number): string[] {
  if (/^(localhost|127(\.\d+){3}|::1)$/.test(host)) return [];
  const addresses = host === '0.0.0.0' || host === '::'
    ? Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
      .filter(entry => !entry.internal && (host === '::' || entry.family === 'IPv4') && !entry.address.startsWith('fe80:'))
      .map(entry => entry.address)
    : [host];
  return [...new Set(addresses)].map(address => `http://${address.includes(':') ? `[${address}]` : address}:${port}`);
}
