/**
 * Drop-in `child_process` replacement with scrubbed ambient env and default `windowsHide: true`
 * (`CREATE_NO_WINDOW`), so a console-less PM2 fork never makes Windows allocate a visible console for
 * a child.
 *
 * Explicit child environments and `windowsHide: false` are preserved.
 *
 * Server runtime code must import from here rather than `child_process`;
 * `server/test/guards/runtime/childProcess.test.js` enforces that. Why a wrapper instead of another
 * per-call-site sweep, what the console handoff actually is, and what is out of
 * scope: docs/WINDOWS_CONSOLE.md.
 *
 * Note `CREATE_NO_WINDOW` is ignored for `detached: true` spawns — those are
 * safe because `DETACHED_PROCESS` gives the child no console at all, not
 * because this default is doing the work.
 */

import {
  ChildProcess,
  exec as nodeExec,
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  execSync as nodeExecSync,
  fork as nodeFork,
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
} from 'node:child_process';
import { promisify } from 'node:util';
import { withoutServerSecretsEnv } from './serverSecretEnv.js';

export { ChildProcess };

function withDefaults(options) {
  return { windowsHide: true, ...options, env: options?.env || withoutServerSecretsEnv() };
}

/**
 * Normalize node's `(…[, args][, options][, callback])` overloads, classifying by type
 * rather than position, with `windowsHide` injected.
 * @param {Array} rest - every argument after the command/file/module
 * @returns {Array}
 */
function normalize(rest) {
  let args;
  let options;
  let callback;
  for (const value of rest) {
    if (Array.isArray(value)) args = value;
    else if (typeof value === 'function') callback = value;
    else if (value && typeof value === 'object') options = value;
  }
  return [...(args ? [args] : []), withDefaults(options), ...(callback ? [callback] : [])];
}

/** `child_process.spawn` with `windowsHide` defaulted on. */
export const spawn = (command, ...rest) => nodeSpawn(command, ...normalize(rest));

/** `child_process.spawnSync` with `windowsHide` defaulted on. */
export const spawnSync = (command, ...rest) => nodeSpawnSync(command, ...normalize(rest));

/** `child_process.fork` with `windowsHide` defaulted on. */
export const fork = (modulePath, ...rest) => nodeFork(modulePath, ...normalize(rest));

/** `child_process.execSync` with `windowsHide` defaulted on. */
export const execSync = (command, options) => nodeExecSync(command, withDefaults(options));

/** `child_process.execFileSync` with `windowsHide` defaulted on. */
export const execFileSync = (file, ...rest) => nodeExecFileSync(file, ...normalize(rest));

/**
 * `child_process.exec` with `windowsHide` defaulted on. The `promisify.custom` hook
 * delegates to the native promisified `exec` so `promisify(exec)` still resolves to
 * `{ stdout, stderr }` (with `.child`) instead of `stdout` alone. Both hooks promisify at
 * call time so a test that partially mocks child_process can't crash importers.
 * @returns {ChildProcess}
 */
export const exec = Object.assign(
  function exec(command, ...rest) {
    return nodeExec(command, ...normalize(rest));
  },
  { [promisify.custom]: (command, options) => promisify(nodeExec)(command, withDefaults(options)) }
);

/** `child_process.execFile` with `windowsHide` defaulted on; same `promisify.custom` delegation as `exec`. */
export const execFile = Object.assign(
  function execFile(file, ...rest) {
    return nodeExecFile(file, ...normalize(rest));
  },
  { [promisify.custom]: (file, ...rest) => promisify(nodeExecFile)(file, ...normalize(rest)) }
);
