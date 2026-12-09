/**
 * `checkSpotlightIndexing({ dirs })` asks macOS Spotlight how many items it has indexed under each code or data folder, plus an optional shared parent one Search Privacy entry could cover.
 *
 * The index itself is the only trustworthy read. The Search Privacy list lives in a root-only plist
 * (`/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist`) that PortOS cannot read, and the
 * `.metadata_never_index` marker `scripts/lib/spotlightExclude.js` writes is not honored on regular
 * folders by current macOS (measured on macOS 27: marked worktrees were fully indexed). The fixes that
 * do work are a Search Privacy entry, a `.noindex` folder suffix or a dot-prefixed name; only the first
 * keeps paths stable, so the check points the operator at System Settings rather than renaming.
 *
 * `mdfind -count` with `kMDItemContentType == "*"` counts indexed items; `kMDItemFSName == "*"` can
 * return 0 under indexed folders, so it is not used. A failed or timed-out query reports `null`
 * (unknown), never 0, so an mdfind failure cannot read as "excluded".
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { runCliBounded } from './runCliBounded.js';

export const SPOTLIGHT_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Spotlight-Settings.extension';

const MDFIND_TIMEOUT_MS = 30_000;
const INDEXED_ITEMS_QUERY = 'kMDItemContentType == "*"';

function isInside(parent, child) {
  const rel = relative(parent, child);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/** Drop duplicates and folders already inside another listed folder, keeping the first label seen. */
export function collapseNestedDirs(dirs) {
  const unique = [];
  for (const entry of dirs) {
    if (!entry?.path) continue;
    const path = resolve(entry.path);
    if (unique.some((kept) => isInside(kept.path, path))) continue;
    for (let i = unique.length - 1; i >= 0; i -= 1) {
      if (isInside(path, unique[i].path)) unique.splice(i, 1);
    }
    unique.push({ ...entry, path });
  }
  return unique;
}

/**
 * The deepest folder holding every path, when it sits strictly below the home folder. It is only an
 * optional shortcut: being below home does not make it a code folder (`~/Documents` can hold two
 * checkouts), so the panel offers it beside the exact folders with a warning about what else it
 * hides. At or above home nothing is offered.
 */
export function coveringFolder(paths, home = homedir()) {
  if (!paths.length) return null;
  let common = resolve(paths[0]);
  for (const path of paths.slice(1)) {
    while (!isInside(common, resolve(path))) {
      const parent = dirname(common);
      if (parent === common) return null;
      common = parent;
    }
  }
  const rel = relative(resolve(home), common);
  return rel && isInside(resolve(home), common) ? common : null;
}

export function parseMdfindCount(stdout) {
  const match = String(stdout ?? '').trim().match(/^(\d+)$/m);
  return match ? Number(match[1]) : null;
}

async function countIndexedItems(dir, run) {
  const { code, stdout } = await run('mdfind', ['-count', '-onlyin', dir, INDEXED_ITEMS_QUERY], { timeoutMs: MDFIND_TIMEOUT_MS });
  return code === 0 ? parseMdfindCount(stdout) : null;
}

/**
 * @param {{ dirs: Array<{ path: string, label: string }>, platform?: string, home?: string, run?: Function, exists?: Function }} options
 * @returns {Promise<{ supported: false } | { supported: true, checkedAt: string, settingsUrl: string, coverPath: string|null, dirs: Array<{ path: string, label: string, indexedCount: number|null }> }>}
 */
export async function checkSpotlightIndexing({ dirs, platform = process.platform, home = homedir(), run = runCliBounded, exists = existsSync }) {
  if (platform !== 'darwin') return { supported: false };
  // A missing folder would count 0 and read as "excluded", so it is left out instead.
  const checked = collapseNestedDirs(dirs.filter((entry) => entry?.path && exists(entry.path)));
  const results = [];
  // Sequential: each query walks a large slice of the index, and running them together only
  // competes with mds for the same disk.
  for (const entry of checked) {
    results.push({ path: entry.path, label: entry.label, indexedCount: await countIndexedItems(entry.path, run) });
  }
  return {
    supported: true,
    checkedAt: new Date().toISOString(),
    settingsUrl: SPOTLIGHT_SETTINGS_URL,
    coverPath: coveringFolder(checked.map((entry) => entry.path), home),
    dirs: results,
  };
}
