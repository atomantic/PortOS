/**
 * `checkSpotlightIndexing({ dirs })` asks macOS Spotlight how many items it has indexed under each code, data or harness folder, plus an optional shared parent for the code folders.
 *
 * The index itself is the only trustworthy read. The Search Privacy list lives in a root-only plist
 * (`/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist`) that PortOS cannot read, and the
 * `.metadata_never_index` marker `scripts/lib/spotlightExclude.js` writes is not honored on regular
 * folders by current macOS (measured on macOS 27: marked worktrees were fully indexed). The fixes that
 * do work are a Search Privacy entry, a `.noindex` folder suffix or a dot-prefixed name; only the first
 * keeps paths stable, so the check points the operator at System Settings rather than renaming.
 *
 * Spotlight keeps two kinds of entries, and each single-attribute query misses one of them (measured
 * on macOS 27): ordinary folders get full metadata, which `kMDItemContentType == "*"` counts while
 * `kMDItemFSName == "*"` reads 0; dot-folders such as `~/.claude` are indexed by name only, with
 * generated `dyn.*` types, which only the name query counts. The OR of the two counts both. A failed
 * or timed-out query reports `null` (unknown), never 0, so an mdfind failure cannot read as
 * "excluded".
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { runCliBounded } from './runCliBounded.js';

export const SPOTLIGHT_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Spotlight-Settings.extension';

const MDFIND_TIMEOUT_MS = 30_000;
const INDEXED_ITEMS_QUERY = 'kMDItemFSName == "*" || kMDItemContentType == "*"';

/**
 * Home-relative folders each coding harness writes its sessions, transcripts and caches to, keyed by
 * harness id (`PROVIDER_HARNESSES`). Agent runs rewrite these constantly, so they belong out of the
 * index as much as code checkouts do. A harness with no local state (the direct API) maps to [].
 */
export const HARNESS_STATE_DIRS = Object.freeze({
  claude: ['.claude'],
  opencode: ['.local/share/opencode', '.config/opencode', '.cache/opencode'],
  kilo: ['.local/share/kilo', '.config/kilo', '.kilocode'],
  openchamber: ['.local/share/openchamber', '.config/openchamber'],
  codex: ['.codex'],
  antigravity: ['.antigravity', '.gemini'],
  cursor: ['.cursor'],
  grok: ['.grok'],
  kimi: ['.kimi'],
  pi: ['.pi'],
  hermes: ['.hermes'],
  direct: [],
});

/** Env vars a harness reads to move its whole state folder (the CLIs' own overrides). */
export const HARNESS_HOME_ENV = Object.freeze({ claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' });

// XDG base-directory overrides for the `.local/share`, `.config` and `.cache` defaults.
const XDG_BASES = [['.local/share/', 'XDG_DATA_HOME'], ['.config/', 'XDG_CONFIG_HOME'], ['.cache/', 'XDG_CACHE_HOME']];

function resolveStateDir(rel, home, env) {
  for (const [prefix, name] of XDG_BASES) {
    if (rel.startsWith(prefix) && env[name]) return join(env[name], rel.slice(prefix.length));
  }
  return join(home, rel);
}

/**
 * One `{ path, label, kind: 'tool' }` entry per state folder of each listed harness, at the place the
 * harness actually writes: an env override (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, XDG bases) is checked
 * alongside the default, since a folder used before the override was set can still be indexed.
 * Folders that don't exist are dropped later by the check.
 */
export function harnessStateDirs(harnesses, { home = homedir(), env = process.env } = {}) {
  return harnesses.flatMap((harness) => {
    const label = harness.label || harness.id;
    const paths = (HARNESS_STATE_DIRS[harness.id] || []).map((rel) => resolveStateDir(rel, home, env));
    const override = env[HARNESS_HOME_ENV[harness.id]];
    if (override && !paths.includes(override)) paths.push(override);
    return paths.map((path) => ({ path, label, kind: 'tool' }));
  });
}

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
 * @param {{ dirs: Array<{ path: string, label: string, kind?: 'code'|'tool' }>, platform?: string, home?: string, run?: Function, exists?: Function }} options
 * @returns {Promise<{ supported: false } | { supported: true, checkedAt: string, settingsUrl: string, coverPath: string|null, dirs: Array<{ path: string, label: string, kind: 'code'|'tool', indexedCount: number|null }> }>}
 */
export async function checkSpotlightIndexing({ dirs, platform = process.platform, home = homedir(), run = runCliBounded, exists = existsSync }) {
  if (platform !== 'darwin') return { supported: false };
  // A missing folder would count 0 and read as "excluded", so it is left out instead.
  const checked = collapseNestedDirs(dirs.filter((entry) => entry?.path && exists(entry.path)));
  const results = [];
  // Sequential: each query walks a large slice of the index, and running them together only
  // competes with mds for the same disk.
  for (const entry of checked) {
    results.push({ path: entry.path, label: entry.label, kind: entry.kind || 'code', indexedCount: await countIndexedItems(entry.path, run) });
  }
  return {
    supported: true,
    checkedAt: new Date().toISOString(),
    settingsUrl: SPOTLIGHT_SETTINGS_URL,
    // Harness folders sit directly in home, so only code folders can share a parent below it.
    coverPath: coveringFolder(checked.filter((entry) => entry.kind !== 'tool').map((entry) => entry.path), home),
    dirs: results,
  };
}
