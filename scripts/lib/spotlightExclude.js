/**
 * Apply macOS indexing exclusions to PortOS worktrees, checkout archives, browser profiles, and
 * runtime directories.
 *
 * Spotlight and fseventsd would otherwise churn through thousands of files per agent run. The
 * .metadata_never_index marker goes on machinery directories only, so user media stays searchable.
 * Current macOS does not honor the marker on regular folders (marked worktrees measured fully
 * indexed on macOS 27); it is kept for the volumes and versions that still read it, and the
 * System Resources → Storage Spotlight check (server/lib/spotlightIndexing.js) reports what the
 * index actually holds. This module uses only builtins.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SPOTLIGHT_MARKER = '.metadata_never_index';

/** `data/`-relative directories that hold checkouts, archives, profiles or runtimes, never user media. */
export const SPOTLIGHT_EXCLUDED_DIRS = [
  'browser-profile',
  'cos/branch-retirement-archives',
  'cos/held-checkout-archives',
  'cos/initialized-checkout-fixtures',
  'cos/initialized-checkout-retirements',
  'cos/worktrees',
  'python',
  'repos',
  'training-runs',
];

/** @returns {'created'|'present'|'unsupported'} 'created' when any marker was newly written. */
export function excludeFromSpotlight(dataDir, { platform = process.platform, dirs = SPOTLIGHT_EXCLUDED_DIRS } = {}) {
  if (platform !== 'darwin') return 'unsupported';
  let created = false;
  for (const rel of dirs) {
    const dir = join(dataDir, rel);
    const marker = join(dir, SPOTLIGHT_MARKER);
    if (existsSync(marker)) continue;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, '');
    created = true;
  }
  return created ? 'created' : 'present';
}
