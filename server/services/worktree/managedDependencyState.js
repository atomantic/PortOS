/** Read installed dependency state for a managed app without invoking project tools. */

import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LOCKFILES, receiptFiles, inspectClaimDependencyLock, frozenInstalls } from '../claimDependencyLock.js';
import { worktreeDependencyPaths } from './dependencyPaths.js';
import { pathsEqual } from './paths.js';
import { PATHS, expandHome } from '../../lib/paths.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';

const cache = new Map();
const inputs = [...Object.values(LOCKFILES), 'package.json', 'node_modules', 'node_modules/.pnpm', ...Object.values(receiptFiles)];

async function metadata(file) {
  return lstat(file).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  });
}

async function inspectDirectory(directory, path) {
  const stats = {};
  for (const input of inputs) {
    // A repository-supplied link cannot be used as evidence of a local install.
    const parent = dirname(input);
    stats[input] = parent !== '.' && !stats[parent]?.isDirectory()
      ? null : await metadata(join(directory, input));
  }
  if (!Object.values(LOCKFILES).some(file => stats[file])) return null;
  const key = inputs.map(input => {
    const stat = stats[input];
    return stat && [stat.mode, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join('/');
  }).join('|');
  const cached = cache.get(directory);
  if (cached?.key === key) return { path, ...cached.value };
  const lockManagers = Object.entries(LOCKFILES).filter(([, file]) => stats[file]);
  const unsafe = inputs.some(input => stats[input]?.isSymbolicLink());
  const lock = unsafe ? { manager: lockManagers.length === 1 ? lockManagers[0][0] : null, status: 'unverified' }
    : await inspectClaimDependencyLock(directory, directory);
  const receipt = stats[receiptFiles[lock?.manager]];
  const value = { manager: lock?.manager ?? null, status: lock?.status ?? 'unverified', receiptAt: receipt?.isFile() ? receipt.mtime.toISOString() : null };
  if (cache.size >= 512) cache.delete(cache.keys().next().value);
  cache.set(directory, { key, value });
  return { path, ...value };
}

export function managedDependencyCheckout(app) {
  const dir = app?.repoPath && expandHome(app.repoPath);
  return dir && app.id !== PORTOS_APP_ID && !pathsEqual(dir, PATHS.root) ? dir : null;
}

export async function readManagedDependencyState(app) {
  const dir = managedDependencyCheckout(app);
  if (!dir) return [];
  const paths = await worktreeDependencyPaths(dir, dir);
  const rows = await Promise.all(paths.map(path => inspectDirectory(join(dir, dirname(path)), dirname(path))));
  return rows.filter(Boolean);
}

export function dependencyCheckGuidance(state) {
  const pending = state?.filter(row => row.status !== 'matching') ?? [];
  if (!pending.length) return '';
  const paths = pending.map(row => `${JSON.stringify(row.path)} (${frozenInstalls[row.manager]?.join(' ') ?? 'resolve the lockfile manager first'})`);
  return `Dependency state: ${paths.join(', ')}. Preserve the installed packages in this checkout. For tests, type checks and builds that need packages, create a detached worktree for this run, use the indicated frozen install in each package there, and remove the detached worktree before finishing. In your summary list the checks you ran there and any checks you could not run.`;
}
