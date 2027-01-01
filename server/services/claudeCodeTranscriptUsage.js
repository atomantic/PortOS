import { walkTree } from '../lib/walkTree.js';
import { constants, createReadStream } from 'node:fs';
import { lstat, open, opendir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createRevisionCache, revisionFromStat } from '../lib/fileRevisionCache.js';
import { PATHS } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { POLLUTING_KEYS, bucketFor } from '../lib/objects.js';
import { createNativeUsageStore } from './nativeUsageDayStore.js';

/**
 * Per-model token usage for EVERY Claude Code session on this machine —
 * including ones PortOS never spawned — read from the CLI's own transcripts
 * (`~/.claude/projects/**\/*.jsonl`, subagent sidechains included).
 *
 * The CLI has no structured usage endpoint, but each assistant line carries
 * `timestamp`, `message.model`, and `message.usage`. Two hazards:
 *  - a streamed response is logged on several lines with growing counts, and
 *    resumed/forked sessions replay earlier history into a new file, so lines
 *    are de-duplicated by `message.id` + `requestId` (the largest output wins,
 *    with a stopped emission preferred when output counts tie);
 *  - the CLI prunes old transcripts. So the scan is folded into a persisted
 *    per-day, per-model store (`data/claude-code-transcript-usage.json`) that
 *    keeps history the CLI has since deleted.
 *
 * That store is what federates: `peerUsage.js` publishes it on the `usage` sync
 * category so a fleet report can total tokens per model across machines and
 * price them at API rates. It carries model ids, day buckets and token counts
 * only — never prompts, paths or session ids.
 *
 * Scans are user- or timer-triggered file reads (no provider calls). Days are
 * the store's days: the user's configured timezone (see `nativeUsageDayStore.js`).
 */

export const TRANSCRIPT_USAGE_FILE = join(PATHS.data, 'claude-code-transcript-usage.json');

const SYNTHETIC_MODEL = '<synthetic>';
const FIELDS = ['messages', 'input', 'output', 'cacheRead', 'cacheWrite'];
// An incremental refresh re-reads recent days only; a first run reads all.
const REFRESH_LOOKBACK_DAYS = 3;
const REFRESH_STALE_MS = 5 * 60_000;
const STAT_CONCURRENCY = 32;

export const claudeProjectsRoot = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
const zeroCounts = () => Object.fromEntries(FIELDS.map((f) => [f, 0]));

async function listTranscripts(root, fromMs) {
  // Read transcripts stored in the project tree, without following linked directories.
  const entries = await walkTree(root).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
  // One stat per transcript serves both the age filter and the cache revision.
  const files = await mapWithConcurrency(paths, STAT_CONCURRENCY,
    async (path) => ({ path, info: await stat(path).catch(() => null) }));
  if (fromMs == null) return files;
  // A file last written before `from` cannot hold a line in range.
  return files.filter(({ info }) => info && info.mtimeMs >= fromMs);
}

// Per-file candidates (before cross-file de-duplication), valid while the file revision and `fromMs` are unchanged.
const fileCache = createRevisionCache();

function keepBest(seen, key, candidate) {
  const previous = seen.get(key);
  if (!previous
    || candidate.output > previous.output
    || (candidate.output === previous.output && candidate.stopped && !previous.stopped)) {
    seen.set(key, candidate);
  }
}

async function collectFile(path, fromMs, { input = createReadStream(path, { encoding: 'utf8' }), strict = false, signal } = {}) {
  const seen = new Map();
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    signal?.throwIfAborted();
    if (!line.trim() || (!strict && !line.includes('"usage"'))) continue;
    let row;
    try { row = JSON.parse(line); } catch (error) {
      if (strict) throw error;
      continue;
    }
    const message = row.message;
    const usage = message?.usage;
    if (row.type !== 'assistant' || !usage || !message.model || message.model === SYNTHETIC_MODEL || POLLUTING_KEYS.has(message.model)) continue;
    const ms = Date.parse(row.timestamp);
    if (strict && !Number.isFinite(ms)) throw new Error('invalid_usage_day');
    if (!Number.isFinite(ms) || (fromMs != null && ms < fromMs)) continue;
    const key = message.id ? `${message.id}:${row.requestId || ''}` : row.uuid;
    if (strict && (!key || ![usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]
      .every(value => value == null || (Number.isSafeInteger(value) && value >= 0)))) throw new Error('invalid_usage_counters');
    if (!key) continue;
    keepBest(seen, key, {
      ms,
      model: message.model,
      input: usage.input_tokens || 0,
      output: usage.output_tokens || 0,
      cacheRead: usage.cache_read_input_tokens || 0,
      cacheWrite: usage.cache_creation_input_tokens || 0,
      stopped: Boolean(message.stop_reason)
    });
  }
  return seen;
}

/**
 * Scan transcript lines dated at or after `fromMs` (null = everything on disk) into
 * `{ days: { <dayOf(ms)>: { <model>: counts } }, filesScanned }`.
 */
async function scanTranscriptDays({ fromMs, dayOf, root = claudeProjectsRoot() }) {
  const files = await listTranscripts(root, fromMs);
  const seen = new Map();
  for (const { path: file, info } of files) {
    // Non-strict: a transcript deleted or truncated mid-scan drops out of the
    // report rather than failing the whole read.
    const revision = `${fromMs ?? ''}|${revisionFromStat(info)}`;
    let candidates = fileCache.get(file, revision);
    if (!candidates) {
      candidates = await collectFile(file, fromMs).catch((err) => {
        console.warn(`⚠️ Skipped unreadable Claude Code transcript: ${err.message}`);
        return null;
      });
      if (candidates) fileCache.set(file, revision, candidates);
    }
    for (const [key, candidate] of candidates ?? []) keepBest(seen, key, candidate);
  }
  return { days: claudeDays(seen, dayOf), filesScanned: files.length };
}

function claudeDays(seen, dayOf) {
  const days = {};
  for (const entry of seen.values()) {
    if (POLLUTING_KEYS.has(entry.model)) continue;
    const dayBucket = bucketFor(days, dayOf(entry.ms), () => ({}));
    if (!dayBucket) continue;
    const row = bucketFor(dayBucket, entry.model, zeroCounts);
    if (!row) continue;
    row.messages += 1;
    for (const f of FIELDS) if (f !== 'messages') row[f] += entry[f];
  }
  return days;
}

// This opt-in reader must not silently skip unreadable or changing files as
// the background sampler does. Never persist transcripts or preview results.
export async function previewClaudeUsageDays({ roots, dayOf, signal }) {
  const deadline = AbortSignal.timeout(25_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const seen = new Map();
  let entries = 0;
  let filesScanned = 0;
  let bytes = 0;
  const problem = code => Object.assign(new Error(code), { code });
  async function visit(root, depth) {
    stop.throwIfAborted();
    if (depth > 16 || !(await lstat(root)).isDirectory()) throw problem('unsupported_entry');
    for await (const entry of await opendir(root)) {
      stop.throwIfAborted();
      if (++entries > 100_000) throw problem('entry_limit');
      if (entry.isSymbolicLink()) throw problem('unsupported_entry');
      const path = join(root, entry.name);
      if (entry.isDirectory()) { await visit(path, depth + 1); continue; }
      if (!/\.jsonl(?:\..+)?$/.test(entry.name)) continue;
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) throw problem('unsupported_entry');
      if (++filesScanned > 10_000) throw problem('file_limit');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const before = await handle.stat();
        if (!before.isFile()) throw problem('unsupported_entry');
        bytes += before.size;
        if (before.size > 32 * 1024 ** 2 || bytes > 2 * 1024 ** 3) throw problem('byte_limit');
        if (!before.size) continue;
        const input = handle.createReadStream({ autoClose: false, encoding: 'utf8', end: before.size - 1, signal: stop });
        const candidates = await collectFile(path, null, { input, strict: true, signal: stop }).finally(() => input.destroy());
        const after = await lstat(path);
        if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw problem('source_changed');
        for (const [key, candidate] of candidates) keepBest(seen, key, candidate);
        if (seen.size > 250_000) throw problem('record_limit');
      } finally {
        await handle.close();
      }
    }
  }
  try {
    const before = filesScanned;
    await visit(roots[0], 0);
    if (filesScanned === before) return { incomplete: 'empty_backup', filesScanned };
    for (const root of roots.slice(1)) await visit(root, 0);
  } catch (error) {
    const reasons = ['unsupported_entry', 'entry_limit', 'file_limit', 'byte_limit', 'source_changed', 'record_limit'];
    return { incomplete: stop.aborted ? 'scan_stopped' : reasons.includes(error.code) ? error.code : 'unreadable_or_invalid_source', filesScanned };
  }
  return { days: claudeDays(seen, dayOf), filesScanned };
}

const store = createNativeUsageStore({
  family: 'claude',
  file: TRANSCRIPT_USAGE_FILE,
  fields: FIELDS,
  // Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30).
  retentionDays: 30,
  lookbackDays: REFRESH_LOOKBACK_DAYS,
  staleMs: REFRESH_STALE_MS,
  scan: scanTranscriptDays,
});
export const claudeNativeUsageStore = store;

/**
 * Rebuild a day → model → counts map to the known shape, dropping anything
 * else. Used for both the stored file and peer-supplied digests, so depth and
 * size are fixed by construction.
 */
export const sanitizeTranscriptDays = (raw) => store.sanitize(raw);

/**
 * The persisted local store: `{ days, updatedAt, coverageStart, dayZone }` (`updatedAt`
 * null before the first scan). Throws when the file exists but is unreadable.
 */
export const readLocalTranscriptUsage = () => store.read();

/**
 * Fold a fresh scan into the persisted store. The first run reads every
 * transcript on disk; later runs re-read only the last few days. Skipped when
 * the store is younger than `staleMs` unless `force`.
 */
export const refreshLocalTranscriptUsage = (options) => store.refresh(options);
