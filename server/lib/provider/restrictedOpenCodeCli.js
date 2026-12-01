/** Capability check for the private, tool-free HTML Pages OpenCode recipe. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripAnsi } from '../ansiStrip.js';
import { bufferedSpawn, prepareCliSpawn } from '../bufferedSpawn.js';
import { ServerError } from '../errorHandler.js';
import { isolatedOpenCodeEnv } from '../opencodeConfig.js';
import { findCommandOnPath } from '../processEnv.js';
import { withSpawnCwdEnv } from '../spawnCwd.js';

export function incompatibleOpenCodeError() {
  return new ServerError('HTML Pages requires an OpenCode build that supports the restricted `opencode run --pure` recipe. Select an installed MTPLX model directly or configure a compatible CLI.', {
    status: 409, code: 'HTML_PAGES_OPENCODE_INCOMPATIBLE',
  });
}

/** Return the executable we checked so dispatch uses the same PATH resolution. */
export async function restrictedOpenCodeExecutable(command, cwd) {
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(), 'portos-opencode-help-'));
    const env = { ...isolatedOpenCodeEnv(process.env, directory), TMPDIR: directory, TMP: directory, TEMP: directory, OPENCODE_PURE: '1' };
    const executable = findCommandOnPath(command, { env, cwd });
    if (!executable) return null;
    // V1 writes help to stderr. Some releases accept any flag alongside
    // --help, so inspect the declared run flags rather than the exit code alone.
    const launch = prepareCliSpawn(executable, ['run', '--help'], env);
    const { success, stdout, stderr } = await bufferedSpawn(launch.command, launch.args, {
      cwd: directory, env: withSpawnCwdEnv(env, directory), processGroup: true, timeoutMs: 3_000, killGraceMs: 500,
    });
    const help = stripAnsi(`${stdout}\n${stderr}`);
    return success && /^[\t ]*--pure[\t ]+/m.test(help) && /^[\t ]*--variant[\t ]+/m.test(help) ? executable : null;
  } catch {
    return null;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
