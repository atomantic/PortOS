/**
 * The Node.js interpreter PortOS's own pm2 apps are pinned to (`PORTOS_NODE_INTERPRETER`), with usability, PATH and rollback helpers.
 *
 * a missing or non-`node` path falls back to PATH), `isUsableNodeInterpreter`, and `withNodeBinOnPath` for scripts that must run on that runtime. CJS twin in `ecosystem.config.cjs` (it can't import ESM): keep the two rules identical. `ecosystem.config.cjs` once launched every app with `interpreter: 'node'`, which pm2 resolves against the DAEMON's PATH, so PortOS ran on whichever `node` came first there (often Homebrew's), not nvm's or the terminal's; an absolute `.env` path makes the runtime an explicit choice the Node runtime panel can change and report. Precedence follows `portosEnv.js` (exported value wins over saved). A candidate that isn't an absolute path to an existing `node` binary is skipped (an nvm version removed after pinning must fall back to PATH resolution, never leave pm2 unable to start the server).
 */

import { existsSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute } from 'node:path';
import { atomicWrite } from './fileUtils.js';
import { readPortosEnvValue, upsertPortosEnvLine } from './portosEnv.js';

export const NODE_INTERPRETER_ENV_KEY = 'PORTOS_NODE_INTERPRETER';

const NODE_BINARY_NAMES = new Set(['node', 'node.exe']);

export function isUsableNodeInterpreter(candidate, exists = existsSync) {
  return typeof candidate === 'string'
    && isAbsolute(candidate)
    && NODE_BINARY_NAMES.has(basename(candidate).toLowerCase())
    && exists(candidate);
}

/**
 * The pinned interpreter in effect, or null when PortOS runs on PATH's `node`.
 * @param {{ env?: object, envPath?: string, exists?: (path: string) => boolean }} [options]
 */
export function resolvePinnedNodeInterpreter({ env = process.env, envPath, exists = existsSync } = {}) {
  const exported = env[NODE_INTERPRETER_ENV_KEY];
  if (isUsableNodeInterpreter(exported, exists)) return exported;
  const saved = readPortosEnvValue(NODE_INTERPRETER_ENV_KEY, envPath);
  return isUsableNodeInterpreter(saved, exists) ? saved : null;
}

/** `env` with the interpreter's bin directory first on PATH, so a script calling bare `node`/`npm` (update.sh) runs on the pinned runtime and rebuilds native modules for it; unchanged when nothing is pinned. */
export function withNodeBinOnPath(env, interpreter) {
  if (!interpreter) return env;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
  return { ...env, [pathKey]: [dirname(interpreter), env[pathKey]].filter(Boolean).join(delimiter) };
}

/**
 * Put back the runtime a Node.js update's restore record names (`scripts/lib/nodePinRestore.js` reads the same
 * one). Runs outside the request lifecycle too, so it logs each failed step and never rejects.
 *
 * This process's exported pin and the files are checked apart: an update launched by another process may have
 * put the files back already.
 */
export async function restoreNodePin({ pinned, saved, exported, launchAgent }) {
  const warn = (what) => (error) => console.warn(`⚠️ Could not restore ${what}: ${error.message}`);
  if (process.env[NODE_INTERPRETER_ENV_KEY] === pinned) {
    if (exported) process.env[NODE_INTERPRETER_ENV_KEY] = exported;
    else delete process.env[NODE_INTERPRETER_ENV_KEY];
  }
  // A later update may have pinned another Node since; its pin and boot script stay.
  if (readPortosEnvValue(NODE_INTERPRETER_ENV_KEY) !== pinned) return;
  await upsertPortosEnvLine(NODE_INTERPRETER_ENV_KEY, saved ?? '').catch(warn('the previous Node pin'));
  if (launchAgent) await atomicWrite(launchAgent.file, launchAgent.contents).catch(warn('the pm2 LaunchAgent'));
}
