/** Shared transcript discovery, streaming and index-cache operations for CLI usage readers. */

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tryReadFile } from '../../../lib/fileUtils.js';

// A run is attributed only to transcripts whose cwd matches. A CoS agent works
// in a git worktree under the install's data dir, so the worktree path — not the
// install root — is what the CLI records; matching is therefore exact on the
// recorded `workspacePath`, with a prefix allowance for a CLI invoked in a
// subdirectory of the workspace (`server/`, `client/`).
export const cwdMatches = (transcriptCwd, workspacePath) => {
  if (!transcriptCwd || !workspacePath) return false;
  if (transcriptCwd === workspacePath) return true;
  return transcriptCwd.startsWith(`${workspacePath}/`);
};

/** List a directory, returning [] when it doesn't exist or can't be read. */
export const listDir = async (dir) => readdir(dir).catch(() => []);

/**
 * Subdirectory names only, returning [] when `dir` doesn't exist or can't be
 * read. Grok drops a flat `prompt_history.jsonl` file directly inside a
 * cwd-keyed folder, as a SIBLING of the per-session-id directories — a plain
 * `listDir` there hands that filename to callers expecting a session id, which
 * then fails `ENOTDIR` trying to read `<file>/summary.json` (#6218).
 */
export const listSubdirs = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
};

/**
 * A transcript last written before the run window cannot hold a line inside it
 * (the same rule `codexUsageSources.js` applies with `modifiedSince`), so the
 * caller skips it without opening it. Null `from` keeps the full read, and a
 * stat failure is "not stale" so the read itself reports a missing file.
 * Also reports `size` so an empty file stays skipped as before.
 */
export async function transcriptStat(path, from) {
  const info = await stat(path).catch(() => null);
  if (!info) return { stale: false, empty: false };
  return {
    stale: Number.isFinite(from) && info.mtimeMs < from,
    empty: info.size === 0
  };
}

// Streams a transcript through `parseLines`, so its prompt and tool text is
// never held in the heap. Each key is claimed the moment it is counted, because
// the stream awaits between lines and a claim deferred to the end would let a
// concurrent run read the same message unclaimed (the race `reserveFrom` closes
// for the whole-file readers). Overlapping readers of one file may split its
// keys between them unless the caller serializes them; each is billed once.
// `parsed` is null when unreadable mid-stream;
// `release` hands the claims back when nothing is billed.
export async function parseClaimed(path, parseLines, { from, to, claim, releaseClaim, excludeFor }) {
  const counted = [];
  const release = () => { for (const key of counted) releaseClaim(path, key); };
  const parsed = await parseLines(readLines(path), {
    from,
    to,
    exclude: excludeFor(path),
    onCount: (key) => { claim(path, key); counted.push(key); }
  }).catch(() => null);
  return { parsed, release };
}

// Append-only index files (agy history, kimi session index) grow for the life
// of the install and are re-read on every run completion; parse once per
// (mtimeMs, size). Callers receive the cached array and must not mutate it.
const indexParseCache = new Map();
const INDEX_CACHE_MAX = 16;

export async function parseIndexMemoized(path, parse) {
  const info = await stat(path).catch(() => null);
  if (!info) return [];
  const cached = indexParseCache.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.parsed;
  const text = await tryReadFile(path);
  const parsed = text ? parse(text) : [];
  indexParseCache.delete(path);
  indexParseCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, parsed });
  if (indexParseCache.size > INDEX_CACHE_MAX) indexParseCache.delete(indexParseCache.keys().next().value);
  return parsed;
}

export function __resetUsageIndexCache() { indexParseCache.clear(); }

const STAT_CONCURRENCY = 32;

// Sequential lstat of every historical transcript dominates reconcile latency;
// stat in bounded batches instead. Result order matches `paths`.
export async function transcriptStats(paths, from) {
  const out = new Array(paths.length);
  for (let i = 0; i < paths.length; i += STAT_CONCURRENCY) {
    const batch = paths.slice(i, i + STAT_CONCURRENCY);
    const results = await Promise.all(batch.map((path) => transcriptStat(path, from)));
    results.forEach((result, j) => { out[i + j] = result; });
  }
  return out;
}

// A file's lines, closing the stream however the consumer stops.
export async function* readLines(path) {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    yield* lines;
  } finally {
    lines.close();
    input.destroy();
  }
}
