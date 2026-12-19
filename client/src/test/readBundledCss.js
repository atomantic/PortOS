import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const LOCAL_IMPORT_RE = /^@import\s+["'](\.[^"']+)["']\s*;\s*$/gm;

/**
 * Read a CSS entry file with its local `@import "./..."` stylesheets inlined in source order.
 * Non-relative imports (e.g. `@import "tailwindcss"`) are left in place.
 */
export function readBundledCss(entryPath, seen = new Set()) {
  const fullPath = resolve(entryPath);
  if (seen.has(fullPath)) return '';
  seen.add(fullPath);
  const dir = dirname(fullPath);
  const source = readFileSync(fullPath, 'utf8');
  return source.replace(LOCAL_IMPORT_RE, (_match, relPath) => (
    readBundledCss(resolve(dir, relPath), seen)
  ));
}
