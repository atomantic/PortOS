/**
 * Conda environment resolution: where a NAMED conda environment's interpreter lives.
 *
 * Separate from `pythonSetup.js` to avoid its module-load-time work.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Ordered conda install roots: `CONDA_PREFIX`/`CONDA_ROOT` first, then standard
 * locations, including Homebrew's Miniforge cask (what PortOS itself installs on
 * macOS). Under another conda env `CONDA_PREFIX` is `<root>/envs/<that-env>`, so it
 * is walked up two levels to recover the root.
 *
 * @param {{env?: object}} [opts]
 * @returns {string[]}
 */
export function condaRoots({ env = process.env } = {}) {
  return [
    env.CONDA_PREFIX && /[/\\]envs[/\\][^/\\]+$/.test(env.CONDA_PREFIX)
      ? join(env.CONDA_PREFIX, '..', '..')
      : env.CONDA_PREFIX,
    env.CONDA_ROOT,
    join(homedir(), 'miniconda3'),
    join(homedir(), 'anaconda3'),
    join(homedir(), 'miniforge3'),
    join(homedir(), 'mambaforge'),
    '/opt/homebrew/Caskroom/miniforge/base',
    '/usr/local/Caskroom/miniforge/base',
    '/opt/conda',
  ].filter(Boolean);
}

/**
 * Ordered candidate paths for a named CONDA environment's python. POSIX only (`bin/python`).
 *
 * @param {string} envName the conda environment name (e.g. `trellis2`).
 * @param {{env?: object}} [opts]
 * @returns {string[]}
 */
export function condaEnvPythonCandidates(envName, { env = process.env } = {}) {
  return condaRoots({ env }).map((root) => join(root, 'envs', envName, 'bin', 'python'));
}

/**
 * The first existing candidate, or null; `exists` is injectable for tests.
 * @param {string} envName
 * @param {{exists?: (p: string) => boolean, env?: object}} [opts]
 * @returns {string|null}
 */
export function resolveCondaEnvPython(envName, { exists = existsSync, env } = {}) {
  return condaEnvPythonCandidates(envName, { env }).find((p) => exists(p)) || null;
}

/**
 * The `conda` executable PortOS can run: `CONDA_EXE`, then each known root's
 * `bin/conda`. PATH is the caller's concern (pm2 often starts without a shell's conda
 * PATH, which is why the roots are probed directly). `exists` is injectable for tests.
 *
 * @param {{exists?: (p: string) => boolean, env?: object}} [opts]
 * @returns {string|null}
 */
export function resolveCondaExecutable({ exists = existsSync, env = process.env } = {}) {
  const candidates = [env.CONDA_EXE, ...condaRoots({ env }).map((root) => join(root, 'bin', 'conda'))].filter(Boolean);
  return candidates.find((p) => exists(p)) || null;
}
