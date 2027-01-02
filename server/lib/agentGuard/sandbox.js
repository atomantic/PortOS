/**
 * Environment that keeps a sandboxed app's repository scripts from starting on the host.
 *
 * npm, pnpm and Yarn 1 hand every package script, dependency lifecycle script and npx command to
 * `contained-shell.sh`, which refuses the ones inside the repository. Yarn 2+ has no script-shell setting, so its
 * dependency build scripts are off. Git hooks are off because a repository can point them at its own files.
 *
 * A script shell is used instead of a PATH shim because a terminal session's login shell reorders PATH. Windows has
 * no POSIX shell to hand scripts to, so only the prompt guidance applies there.
 */

import { join } from 'node:path';
import { PATHS } from '../paths.js';

export const CONTAINED_SHELL = join(import.meta.dirname, 'contained-shell.sh');
export const CONTAINED_RUN_SCRIPT = join(PATHS.root, 'scripts', 'contained-run.js');

/**
 * @param {{ root: string, gitDir?: string|null }} checkout - real paths of the agent's checkout and its repository's shared .git directory
 * @param {Record<string,string>} [baseEnv] - the provider's own variables, whose git config entries are kept
 */
export function sandboxGuardEnv({ root, gitDir = null }, baseEnv = {}, platform = process.platform) {
  const count = Number.parseInt(baseEnv.GIT_CONFIG_COUNT, 10);
  const next = count > 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(next + 1),
    [`GIT_CONFIG_KEY_${next}`]: 'core.hooksPath',
    [`GIT_CONFIG_VALUE_${next}`]: platform === 'win32' ? 'NUL' : '/dev/null',
    YARN_ENABLE_SCRIPTS: 'false',
    ...(platform === 'win32' ? {} : {
      PORTOS_SANDBOX_ROOT: root,
      ...(gitDir ? { PORTOS_SANDBOX_GIT_DIR: gitDir } : {}),
      PORTOS_CONTAINED_RUN: CONTAINED_RUN_SCRIPT,
      npm_config_script_shell: CONTAINED_SHELL,
      pnpm_config_script_shell: CONTAINED_SHELL,
    }),
  };
}
