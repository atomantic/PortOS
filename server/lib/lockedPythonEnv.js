/**
 * Create an isolated Python virtual environment with a verified uv and sync it to a hash-pinned lock.
 *
 * The verified uv comes from `installPinnedAppleUv` (`services/mkserveRuntimeInstall.js`); each runtime
 * installer names its Python, its lock and any extra venv flags, and gets the same two locked steps.
 */
import { join } from 'node:path';
import { runInstallStep } from './runtimeInstallJob.js';

const PYPI = 'https://pypi.org/simple';

/**
 * @param {object} options
 * @param {string} options.uv - verified uv binary
 * @param {string} options.dir - the virtual environment to create
 * @param {string} options.python - uv Python request, e.g. `cpython-3.12-macos-aarch64-none`
 * @param {string} options.lockFile - hash-pinned requirements lock
 * @param {AbortSignal} options.signal
 * @param {string} options.cwd - working directory for both steps
 * @param {object} [options.env] - step environment (defaults to the scrubbed install environment)
 * @param {string} [options.interpreter] - the venv's Python, when not `bin/python3`
 * @param {string[]} [options.venvFlags] - extra `uv venv` flags (`--allow-existing`, `--relocatable`)
 * @param {(detail: string) => void} [options.report]
 * @param {{venv?: string, sync?: string}} [options.messages] - failure messages shown to the operator
 * @param {Function} [options.fail] - failure factory passed to each step (`runInstallStep`'s default when omitted)
 * @param {Function} [options.run] - step runner (`runInstallStep` signature)
 * @returns {Promise<string>} the environment's Python interpreter
 */
export async function ensureLockedVenv({
  uv, dir, python, lockFile, signal, cwd, env, interpreter = join(dir, 'bin', 'python3'), venvFlags = [],
  report = () => {}, messages = {}, fail, run = runInstallStep,
}) {
  const step = (args, message) => run(uv, ['--no-config', ...args], { signal, cwd, env, message, fail });
  report('Preparing isolated Python…');
  await step(['venv', '--python', python, '--managed-python', ...venvFlags, dir],
    messages.venv || 'Could not prepare the isolated Python environment.');
  report('Installing verified Python wheels…');
  await step(['pip', 'sync', '--python', interpreter, '--require-hashes', '--only-binary', ':all:', '--default-index', PYPI, lockFile],
    messages.sync || 'Could not install the verified Python wheels.');
  return interpreter;
}
