/** Manage persisted run directories, metadata, and cached history. */
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../../fileCore.js';
import { PRIVATE_RUN_DIR_MODE, PRIVATE_RUN_FILE_MODE } from './createRun.js';

// A run id arrives from an HTTP route param (`DELETE /api/runs/:id`), and
// Express decodes `%2F`, so `..%2Fbrain` would otherwise `join` out of
// runsPath and `rm -r` a sibling data directory. Minted ids are UUIDs; accept
// only a single plain segment and treat anything else as "no such run".
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function matchesRunSource(source, matcher) {
  if (typeof source !== 'string') return false;
  if (typeof matcher === 'function') return Boolean(matcher(source));
  if (matcher instanceof RegExp) return matcher.test(source);
  return source === matcher;
}

// A `subjectRef` key narrows a purge to the runs made about that one record. A key
// with no usable value matches nothing, so it can never widen to the whole source.
function matchesSubjectRef(metadata, filter) {
  return !('subjectRef' in filter) || (Boolean(filter.subjectRef) && metadata.subjectRef === filter.subjectRef);
}

/**
 * Remove persisted run directories under `runsPath` whose `metadata.json`
 * `source` matches `sourceMatcher` (string, RegExp, or predicate), narrowed to
 * one `subjectRef` when that key is passed. Used both
 * directly when the toolkit is not initialized and through `createRunStore`.
 */
export async function purgeRunsDirectoryBySource(runsPath, sourceMatcher, { withAssetPublication = work => work(), ...filter } = {}) {
  if (typeof runsPath !== 'string' || !runsPath) return 0;
  const entries = await readdir(runsPath, { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  let deletedCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_RUN_ID.test(entry.name)) continue;
    const runDir = join(runsPath, entry.name);
    const metadata = safeJsonParse(await readFile(join(runDir, 'metadata.json'), 'utf-8').catch(() => '{}'));
    if (!matchesRunSource(metadata.source, sourceMatcher) || !matchesSubjectRef(metadata, filter)) continue;
    await withAssetPublication(() => rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
    deletedCount++;
  }
  return deletedCount;
}

export function safeJsonParse(str, fallback = {}) {
  if (typeof str !== 'string' || !str.trim()) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(str);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

const INVALID_START_TIME_MS = Number.NEGATIVE_INFINITY;
const MAX_DATE_MS = 8.64e15;

export function parseStartTimeMs(startTime) {
  if (typeof startTime === 'number') {
    if (!Number.isFinite(startTime) || Math.abs(startTime) > MAX_DATE_MS) {
      return INVALID_START_TIME_MS;
    }
    return Math.trunc(startTime) || 0;
  }
  if (typeof startTime === 'string' && startTime.length > 0) {
    const ms = Date.parse(startTime);
    return Number.isFinite(ms) ? ms : INVALID_START_TIME_MS;
  }
  return INVALID_START_TIME_MS;
}

export function compareRunRecords(a, b) {
  if (a.startTimeMs !== b.startTimeMs) {
    return a.startTimeMs > b.startTimeMs ? -1 : 1;
  }
  return a.idStr.localeCompare(b.idStr);
}

// Strict total order for bounded heap entries: matches stable sort by breaking
// equal (startTimeMs, idStr) ties using ascending scan ordinal.
function compareHeapEntry(a, b) {
  return compareRunRecords(a.record, b.record) || (a.ordinal - b.ordinal);
}

// Max-heap under compareHeapEntry so heap[0] is always the worst entry kept
// in the top-K window (oldest timestamp, latest id, or largest scan ordinal).
function siftUpWorst(heap, index) {
  let i = index;
  const item = heap[i];
  while (i > 0) {
    const parent = (i - 1) >>> 1;
    if (compareHeapEntry(item, heap[parent]) <= 0) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = item;
}

function siftDownWorst(heap, index) {
  let i = index;
  const len = heap.length;
  const item = heap[i];
  let left = i * 2 + 1;
  while (left < len) {
    const right = left + 1;
    let worst = left;
    if (right < len && compareHeapEntry(heap[right], heap[left]) > 0) {
      worst = right;
    }
    if (compareHeapEntry(heap[worst], item) <= 0) break;
    heap[i] = heap[worst];
    i = worst;
    left = i * 2 + 1;
  }
  heap[i] = item;
}

// A run marked `outcome: 'waiting'` ended in a wait on an external result: it
// has no verdict yet, whatever its `success` field says.
const runStatusOf = ({ outcome, success }) => outcome === 'waiting' ? 'waiting'
  : success === true ? 'success' : success === false ? 'failed' : 'running';

export function selectRunPage(records, limit = 50, offset = 0, source = 'all', status = 'all') {
  const safeOffset = Number.isNaN(offset) || offset < 0 ? 0 : Math.floor(offset);
  const safeLimit = Number.isNaN(limit) || limit <= 0
    ? 0
    : (Number.isFinite(limit) ? Math.floor(limit) : Number.POSITIVE_INFINITY);

  const checkSource = source !== 'all';
  const checkStatus = status !== 'all';

  if (safeLimit === 0 || !Number.isFinite(safeOffset)) {
    let total = 0;
    for (let i = 0; i < records.length; i++) {
      const metadata = records[i].metadata;
      if (checkSource && (metadata.source || 'devtools') !== source) continue;
      if (checkStatus && runStatusOf(metadata) !== status) continue;
      total++;
    }
    return { total, runs: [] };
  }

  const windowSize = safeOffset + safeLimit;
  const useBoundedHeap = windowSize < records.length;

  let total = 0;
  const selected = [];

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const metadata = record.metadata;
    if (checkSource && (metadata.source || 'devtools') !== source) continue;
    if (checkStatus && runStatusOf(metadata) !== status) continue;
    total++;

    if (!useBoundedHeap) {
      selected.push(record);
    } else if (selected.length < windowSize) {
      selected.push({ record, ordinal: i });
      siftUpWorst(selected, selected.length - 1);
    } else if (compareRunRecords(record, selected[0].record) < 0) {
      // Since scan ordinal i is strictly greater than any ordinal already in
      // the heap, a tie (=== 0) is strictly worse and cannot displace heap[0].
      selected[0].record = record;
      selected[0].ordinal = i;
      siftDownWorst(selected, 0);
    }
  }

  if (safeOffset >= total) {
    return { total, runs: [] };
  }

  if (useBoundedHeap) {
    selected.sort(compareHeapEntry);
  } else {
    selected.sort(compareRunRecords);
  }

  // Copies, so a caller that decorates a page cannot edit the cached records.
  const end = Math.min(selected.length, safeOffset + safeLimit);
  const runs = new Array(end - safeOffset);
  for (let i = safeOffset; i < end; i++) {
    const entry = useBoundedHeap ? selected[i].record : selected[i];
    runs[i - safeOffset] = structuredClone(entry.metadata);
  }
  return { total, runs };
}

export function createRunStore({ runsPath, withAssetPublication }) {
  const existingRunDir = (runId) => {
    if (typeof runId !== 'string' || !SAFE_RUN_ID.test(runId)) return null;
    const runDir = join(runsPath, runId);
    return existsSync(runDir) ? runDir : null;
  };

  async function ensureRunsDir() {
    if (!existsSync(runsPath)) {
      await mkdir(runsPath, { recursive: true });
    }
  }

  // Parsed run records keyed by id, each tagged with the stat signature of the
  // metadata.json it came from. The run store is unbounded, so listing re-reads
  // only records whose file changed since the last scan. Validation is by
  // stat, not by "terminal records never change": host services outside this
  // toolkit (usage reconcile, agent run tracking, migrations in another
  // process) patch finished records, and a cache that trusted them would serve
  // stale fields. atomicWrite renames a new file into place, so every rewrite
  // changes the inode as well as the mtime.
  const runRecordCache = new Map();
  const RUN_SCAN_CONCURRENCY = 64;
  const statSignature = (info) => `${info.ino}:${info.size}:${info.mtimeNs}`;

  async function readRunRecord(runId) {
    const metadataPath = join(runsPath, runId, 'metadata.json');
    const info = await stat(metadataPath, { bigint: true }).catch(() => null);
    if (!info) {
      runRecordCache.delete(runId);
      return null;
    }
    const signature = statSignature(info);
    const cached = runRecordCache.get(runId);
    if (cached?.signature === signature) return cached;
    const metadata = safeJsonParse(await readFile(metadataPath, 'utf-8').catch(() => '{}'));
    // A record caught mid-write parses as {} and is not cached, so the next
    // scan reads it again instead of hiding the run until its next rewrite.
    if (!metadata.id) {
      runRecordCache.delete(runId);
      return null;
    }
    const entry = {
      signature,
      runId,
      metadata,
      startTimeMs: parseStartTimeMs(metadata.startTime),
      idStr: String(metadata.id),
    };
    runRecordCache.set(runId, entry);
    return entry;
  }

  // Every run record on disk as { signature, runId, metadata, startTimeMs, idStr },
  // in directory order. One readdir per call picks up directories created by
  // other processes; ids that vanished are evicted.
  async function scanRunRecords() {
    await ensureRunsDir();
    const entries = await readdir(runsPath, { withFileTypes: true });
    const runIds = entries.filter(e => e.isDirectory()).map(e => e.name);
    const present = new Set(runIds);
    for (const runId of runRecordCache.keys()) if (!present.has(runId)) runRecordCache.delete(runId);
    const records = [];
    for (let i = 0; i < runIds.length; i += RUN_SCAN_CONCURRENCY) {
      const batch = runIds.slice(i, i + RUN_SCAN_CONCURRENCY);
      const parsed = await Promise.all(batch.map(readRunRecord));
      for (let j = 0; j < parsed.length; j++) {
        if (parsed[j]) records.push(parsed[j]);
      }
    }
    return records;
  }

  // Execution ownership is best-effort tracking, like the host's metadata patch.
  async function patchRunMetadata(runId, patch) {
    return withAssetPublication(async () => {
      const metadataPath = join(runsPath, runId, 'metadata.json');
      const metadata = safeJsonParse(await readFile(metadataPath, 'utf8').catch(() => null), null);
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return;
      const merged = { ...metadata, ...patch };
      const write = merged.persistContent === false
        ? atomicWrite(metadataPath, merged, { mode: PRIVATE_RUN_FILE_MODE, dirMode: PRIVATE_RUN_DIR_MODE })
        : atomicWrite(metadataPath, merged);
      await write.catch(() => {});
    });
  }

  return {
    ensureRunsDir,
    patchRunMetadata,
    async getRun(runId) {
      const runDir = existingRunDir(runId);
      if (!runDir) return null;

      const metadata = safeJsonParse(await readFile(join(runDir, 'metadata.json'), 'utf-8').catch(() => '{}'));
      return metadata;
    },

    async getRunOutput(runId) {
      const runDir = existingRunDir(runId);
      if (!runDir) return null;

      return readFile(join(runDir, 'output.txt'), 'utf-8');
    },

    async getRunPrompt(runId) {
      const runDir = existingRunDir(runId);
      if (!runDir) return null;

      return readFile(join(runDir, 'prompt.txt'), 'utf-8');
    },

    async listRuns(limit = 50, offset = 0, source = 'all', status = 'all') {
      return selectRunPage(await scanRunRecords(), limit, offset, source, status);
    },

    async removeRun(runId) {
      const runDir = existingRunDir(runId);
      if (!runDir) return false;

      // A live run's finalizer can still be flushing a file into the directory
      // when the recursive remove lists it; ENOTEMPTY then means "retry", not
      // "the delete failed" (flaked the live-delete cancellation test, #16657).
      await withAssetPublication(() => rm(runDir, { recursive: true, maxRetries: 5, retryDelay: 20 }));
      runRecordCache.delete(runId);
      return true;
    },

    async deleteFailedRuns() {
      let deletedCount = 0;
      for (const { runId, metadata } of await scanRunRecords()) {
        if (runStatusOf(metadata) !== 'failed') continue;
        await withAssetPublication(() => rm(join(runsPath, runId), { recursive: true }));
        runRecordCache.delete(runId);
        deletedCount++;
      }

      return deletedCount;
    },

    async deleteRunsBySource(sourceMatcher, { onBeforeRemove, ...filter } = {}) {
      let deletedCount = 0;
      for (const { runId, metadata } of await scanRunRecords()) {
        if (!matchesRunSource(metadata.source, sourceMatcher) || !matchesSubjectRef(metadata, filter)) continue;
        await onBeforeRemove?.(runId);
        await withAssetPublication(() => rm(join(runsPath, runId), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
        runRecordCache.delete(runId);
        deletedCount++;
      }

      return deletedCount;
    },
  };
}
