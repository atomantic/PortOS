/** Locate dependency directories in the checkout and its direct child packages. */

import { existsSync } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';

// Dependencies are linked from the source checkout for ordinary ephemeral
// worktrees. Dependency-update tasks opt out so package managers cannot mutate
// the source checkout's installed tree through these links.
export async function worktreeDependencyPaths(sourceWorkspace, worktreePath, { cleanup = false } = {}) {
  const entries = await readdir(worktreePath, { withFileTypes: true });
  const children = await Promise.all(entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map(async ({ name }) => {
      // Cleanup must still find owned links after a package or its source is removed.
      if (cleanup) return join(name, 'node_modules');
      const sourceDirectory = await lstat(join(sourceWorkspace, name)).catch(() => null);
      if (!sourceDirectory?.isDirectory()) return null;
      if (existsSync(join(sourceWorkspace, name, '.git')) || existsSync(join(worktreePath, name, '.git'))) return null;
      const manifest = await lstat(join(worktreePath, name, 'package.json')).catch(() => null);
      if (!manifest?.isFile()) return null;
      return join(name, 'node_modules');
    }));
  return ['node_modules', ...children.filter(Boolean)];
}
