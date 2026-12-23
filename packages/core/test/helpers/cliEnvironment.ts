import { join } from 'node:path';

/** Backend tests run in their own test process. Keep only OS settings, never the operator's CLI configuration or credentials. */
export function cliEnvironment(home: string, bin: string, state = join(home, 'argus')): void {
  for (const name of Object.keys(process.env)) {
    if (!/^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_ALL|NODE_TEST_CONTEXT)$/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { HOME: home, USERPROFILE: home, ARGUS_HOME: state, PATH: bin });
}
