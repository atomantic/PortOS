/** List a directory tree's entries without descending through child symlinks. */
import { readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const treeEntryPath = entry => join(entry.parentPath, entry.name);

// An explicitly chosen root can itself be a link, such as a cached checkpoint.
function appendEntries(children, entries, pending) {
  for (const entry of children) {
    entries.push(entry);
    if (entry.isDirectory()) pending.push(treeEntryPath(entry));
  }
}

export async function walkTree(root) {
  const pending = [root];
  const entries = [];
  while (pending.length) {
    appendEntries(await readdir(pending.pop(), { withFileTypes: true }), entries, pending);
  }
  return entries;
}

export function walkTreeSync(root) {
  const pending = [root];
  const entries = [];
  while (pending.length) {
    appendEntries(readdirSync(pending.pop(), { withFileTypes: true }), entries, pending);
  }
  return entries;
}
