/**
 * CoS Agent Index Module
 *
 * The date-bucket index + on-disk archive layout for CoS agents. Extracted from
 * the former monolithic cosAgents.js (issue #2530) so the index/migration/archive
 * concerns live in one focused module. Owns the lazy `agentIndex` singleton and
 * the directory-resolution helper the lifecycle/feedback/archive modules share.
 *
 * The `cosAgents.js` barrel that used to re-export this module is retired
 * (#3450) — callers import from here directly.
 */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { rename, readdir, rm, stat, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AGENTS_DIR, withStateLock } from './cosState.js';
import { atomicWrite, ensureDir, safeJSONParse, tryReadFileStrict } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { agentMatchesHistorySearch } from '../../lib/cos/cosAgentListProjection.js';
import { isPlainObject } from '../../lib/objects.js';
import { repairCodexTaskSummary } from '../codexSummaryRepair.js';
import {
  loadCompletionOrderIndex,
  projectArchivedAgent,
  pruneCompletionOrderIndex,
  recordArchivedCompletions,
} from './cosAgentCompletionIndex.js';

const INDEX_FILE = join(AGENTS_DIR, 'index.json');

// Parsed archive records for the branch-completion policy read, keyed by agent id
// and bucket date. Archive writers call invalidateArchivedRecord after each
// metadata.json write so the next read sees it; the epoch stops a read that
// started before a write from caching the superseded content.
const MAX_ARCHIVED_RECORDS = 500;
const MAX_ARCHIVED_RECORD_INVALIDATIONS = 256;
const archivedRecordCache = new Map();
const archivedRecordInvalidations = [];
let archivedRecordEpoch = 0;
let archivedRecordResetEpoch = 0;

export const archivedRecordCacheEpoch = () => archivedRecordEpoch;
export function archivedRecordInvalidationsSince(sinceEpoch) {
  if (!Number.isInteger(sinceEpoch) || sinceEpoch < archivedRecordResetEpoch || sinceEpoch > archivedRecordEpoch) {
    return { reset: true, ids: [] };
  }
  if (sinceEpoch === archivedRecordEpoch) return { reset: false, ids: [] };
  const ids = new Set();
  for (const entry of archivedRecordInvalidations) {
    if (entry.epoch > sinceEpoch) ids.add(entry.agentId);
  }
  return { reset: false, ids: [...ids] };
}
export const getCachedArchivedRecord = (id, date) => {
  const hit = archivedRecordCache.get(id);
  if (!hit || hit.date !== date) return null;
  archivedRecordCache.delete(id);
  archivedRecordCache.set(id, hit);
  return hit;
};
export function cacheArchivedRecord(id, date, agent, epoch) {
  if (epoch !== archivedRecordEpoch) return;
  archivedRecordCache.delete(id);
  archivedRecordCache.set(id, { date, agent });
  if (archivedRecordCache.size > MAX_ARCHIVED_RECORDS) archivedRecordCache.delete(archivedRecordCache.keys().next().value);
}
export function pruneArchivedRecordCache(liveIds) {
  for (const id of archivedRecordCache.keys()) {
    if (!liveIds.has(id)) archivedRecordCache.delete(id);
  }
}
/** Drop one record, or every record when called without an id. */
export function invalidateArchivedRecord(agentId) {
  archivedRecordEpoch++;
  if (agentId === undefined) {
    archivedRecordCache.clear();
    archivedRecordResetEpoch = archivedRecordEpoch;
    archivedRecordInvalidations.length = 0;
  } else {
    archivedRecordCache.delete(agentId);
    archivedRecordInvalidations.push({ epoch: archivedRecordEpoch, agentId });
    if (archivedRecordInvalidations.length > MAX_ARCHIVED_RECORD_INVALIDATIONS) {
      const evicted = archivedRecordInvalidations.shift();
      archivedRecordResetEpoch = Math.max(archivedRecordResetEpoch, evicted.epoch);
    }
  }
}

const descOrder = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
const mapHas = Map.prototype.has;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapClear = Map.prototype.clear;

/**
 * Create a Map<agentId, YYYY-MM-DD> that keeps a secondary Map<day, Set<agentId>>
 * and a lazily cached descending day list in sync across set/delete/clear.
 * External callers mutate the Map directly; keeping synchronization inside the
 * Map methods guarantees the secondary index never drifts while preserving the
 * exact Map prototype/constructor contract (including Vitest `toEqual(new Map(...))`).
 */
export function createAgentIndexMap(entries) {
  const map = new Map();
  const byDay = new Map();
  let sortedDaysDesc = null;

  const set = (agentId, day) => {
    const had = mapHas.call(map, agentId);
    const prevDay = had ? mapGet.call(map, agentId) : undefined;
    if (had && prevDay === day) return map;
    if (had) {
      const prevBucket = byDay.get(prevDay);
      if (prevBucket) {
        prevBucket.delete(agentId);
        if (prevBucket.size === 0) {
          byDay.delete(prevDay);
          sortedDaysDesc = null;
        }
      }
    }
    mapSet.call(map, agentId, day);
    let bucket = byDay.get(day);
    if (!bucket) {
      bucket = new Set();
      byDay.set(day, bucket);
      sortedDaysDesc = null;
    }
    bucket.add(agentId);
    return map;
  };

  const del = (agentId) => {
    if (!mapHas.call(map, agentId)) return false;
    const prevDay = mapGet.call(map, agentId);
    mapDelete.call(map, agentId);
    const bucket = byDay.get(prevDay);
    if (bucket) {
      bucket.delete(agentId);
      if (bucket.size === 0) {
        byDay.delete(prevDay);
        sortedDaysDesc = null;
      }
    }
    return true;
  };

  const clear = () => {
    mapClear.call(map);
    byDay.clear();
    sortedDaysDesc = null;
  };

  const getDayBucket = (day) => byDay.get(day);

  // Cached descending list of non-empty indexed days. Callers must not mutate.
  const getSortedDaysDesc = () => {
    if (!sortedDaysDesc) {
      sortedDaysDesc = [...byDay.keys()].sort(descOrder);
    }
    return sortedDaysDesc;
  };

  Object.defineProperties(map, {
    set: { value: set, writable: true, configurable: true },
    delete: { value: del, writable: true, configurable: true },
    clear: { value: clear, writable: true, configurable: true },
    getDayBucket: { value: getDayBucket, writable: true, configurable: true },
    getSortedDaysDesc: { value: getSortedDaysDesc, writable: true, configurable: true },
  });

  if (entries) {
    for (const [agentId, day] of entries) {
      set(agentId, day);
    }
  }

  return map;
}

// Lightweight index mapping agentId → YYYY-MM-DD date bucket (~50KB vs 16MB full cache)
// Lazy-loaded from data/cos/agents/index.json on first access
let agentIndex = null;
let agentIndexPromise = null;

// Load agent index from disk (lazy init, singleton promise prevents concurrent migrations)
export async function loadAgentIndex() {
  if (agentIndex) return agentIndex;
  // Acquire before sharing the lazy-init promise. Otherwise an already-admitted
  // publisher could await a cold reader queued behind the cut it must drain.
  return withBackupAssetPublication(loadAgentIndexLeased);
}

async function loadAgentIndexLeased() {
  if (agentIndex) return agentIndex;
  if (agentIndexPromise) return agentIndexPromise;

  agentIndexPromise = (async () => {
    if (!existsSync(AGENTS_DIR)) {
      await ensureDir(AGENTS_DIR);
    }

    const { ok, value: content } = existsSync(INDEX_FILE)
      ? await tryReadFileStrict(INDEX_FILE)
      : { ok: true, value: null };
    if (content !== null || !ok) {
      const parsed = ok ? safeJSONParse(content, null, { allowArray: false }) : null;
      if (isPlainObject(parsed)) {
        agentIndex = createAgentIndexMap(Object.entries(parsed));
        console.log(`📂 Loaded agent index: ${agentIndex.size} entries`);
      } else {
        // Present but unreadable or malformed is not an empty index: saving that
        // would orphan every archived run. The date buckets are authoritative, so
        // rebuild in memory; the next save persists the full map, never an empty one.
        agentIndex = await scanDateBucketIndex();
        console.error(`❌ Agent index is unreadable or malformed; rebuilt ${agentIndex.size} entries from date buckets: ${INDEX_FILE}`);
      }
    } else {
      // No index yet — run migration from flat dirs to date buckets
      agentIndex = await migrateAgentsToDateBuckets();
    }

    return agentIndex;
  })().catch(err => {
    agentIndexPromise = null;
    throw err;
  });

  return agentIndexPromise;
}

// Persist agent index to disk via the shared atomicWrite helper (temp file + rename,
// with Windows backup-swap fallback). Without atomic semantics a mid-write crash
// truncates index.json and on next boot the date-bucket migration would silently
// re-run (or worse, drop already-archived agents from the lookup).
export async function saveAgentIndex() {
  if (!agentIndex) return;
  const obj = Object.fromEntries(agentIndex);
  const { publishArchivePolicyChange } = await import('./cosBranchPolicyArchive.js');
  await publishArchivePolicyChange(AGENTS_DIR, () => atomicWrite(INDEX_FILE, obj), { index: obj }).catch(err => {
    console.error(`❌ Failed to save agent index: ${err.message}`);
    throw err;
  });
  // The completion-order projection is a subset of this keyspace, so every
  // delete / retention prune / clear-completed sweep drops its rows here rather
  // than in a call site of its own.
  await pruneCompletionOrderIndex(new Set(agentIndex.keys()));
}

/**
 * Record the completion-order projection for runs that just landed in the
 * archive. Archive sites call this right after `idx.set(...)` and before
 * `saveAgentIndex()`, which would otherwise prune an entry whose id the legacy
 * index does not yet own.
 */
export async function recordArchivedAgentOrder(agents) {
  const pairs = [];
  for (const agent of agents) {
    const agentId = agent?.id;
    if (typeof agentId === 'string' && agentId) pairs.push([agentId, projectArchivedAgent(agent)]);
  }
  return recordArchivedCompletions(pairs);
}

/**
 * Merge a batch of {agentId, date} pairs into the agent index. Used by the
 * peer-sync CoS-history receiver (#1650): after pulling a peer's completed-agent
 * archives onto local disk, the date-bucket index must learn the new agentIds so
 * the history UI lists them. Idempotent union — only valid YYYY-MM-DD-bucketed
 * pairs are accepted. Returns the number of NEW entries added.
 *
 * A pre-existing agentId is treated as already-owned and is NEVER overwritten,
 * even when the incoming `date` differs: agent ids are generated independently
 * per instance, so an id collision (or a restored local archive) must not be able
 * to repoint a local agent's bucket at a peer's date — that would make
 * `getAgent()` read the wrong (or non-existent) directory and hide the local
 * agent's own history. First write wins; the local entry is authoritative.
 */
export async function addAgentArchivesToIndex(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return 0;
  const idx = await loadAgentIndex();
  let added = 0;
  let valid = false;
  for (const pair of pairs) {
    const agentId = pair?.agentId;
    const date = pair?.date;
    if (typeof agentId !== 'string' || !agentId) continue;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    valid = true;
    if (idx.has(agentId)) continue; // already owned — never overwrite (id is authoritative)
    idx.set(agentId, date);
    added += 1;
  }
  // A failed prior save can leave a valid pair in memory only. Persist again
  // before the peer receiver may mark that manifest reconciled.
  if (valid) await saveAgentIndex();
  return added;
}

/**
 * Drop index rows whose `<date>/<id>/` archive directory no longer exists
 * (legacy rows left by retired whole-run age deletion). Absence is rechecked
 * under the state lock against the live mapping, because archive writers create
 * the directory before indexing it. Returns the number of rows removed.
 */
export async function removeDanglingAgentIndexEntries(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  return withBackupAssetPublication(() => withStateLock(async () => {
    const idx = await loadAgentIndex();
    const removed = [];
    for (const id of new Set(ids)) {
      const date = idx.get(id);
      if (typeof date !== 'string' || existsSync(join(AGENTS_DIR, date, id))) continue;
      idx.delete(id);
      removed.push([id, date]);
    }
    if (!removed.length) return 0;
    try { await saveAgentIndex(); }
    catch (err) { for (const [id, date] of removed) idx.set(id, date); throw err; }
    return removed.length;
  }, 'removeDanglingAgentIndexEntries'));
}

// Resolve the correct directory for an agent (running = flat, completed = date bucket)
export function getAgentDir(agentId, dateString) {
  if (dateString) return join(AGENTS_DIR, dateString, agentId);
  // Check index for date bucket
  const date = agentIndex?.get(agentId);
  if (date) return join(AGENTS_DIR, date, agentId);
  // Fallback to flat dir (running agents or pre-migration)
  return join(AGENTS_DIR, agentId);
}

/**
 * Move an agent's run directory (output, prompt, metadata, raw.txt.gz) to `targetDir`.
 *
 * `rename` is atomic but can fail (EXDEV across mounts, EPERM/EBUSY on Windows
 * while a handle is open). The fallback copies BYTES (`cp`, so the gzip
 * recording is not re-encoded as UTF-8 text and subdirectories survive) and
 * removes the source only after the whole copy succeeded. A failed copy rolls
 * back the partial target that this call created — `existsSync(targetDir)` is
 * what every later archive attempt reads as "already archived", so leaving it
 * would strand the rest of the run's files — and rethrows with the source
 * intact. Callers guarantee `targetDir` did not exist before the call.
 */
export async function moveAgentDir(flatDir, targetDir) {
  const { publishArchivePolicyChange } = await import('./cosBranchPolicyArchive.js');
  const id = basename(targetDir);
  return publishArchivePolicyChange(AGENTS_DIR, async () => {
    try {
      await moveAgentDirUncached(flatDir, targetDir);
    } finally {
      invalidateArchivedRecord(id);
    }
  }, { ids: [id] });
}

/** Replace an archive record and update its policy projection from the same bytes. */
export async function writeArchivedAgentMetadata(agentDir, agent) {
  const { publishArchivePolicyChange } = await import('./cosBranchPolicyArchive.js');
  const id = basename(agentDir);
  return publishArchivePolicyChange(dirname(dirname(agentDir)), async () => {
    await atomicWrite(join(agentDir, 'metadata.json'), agent);
    invalidateArchivedRecord(id);
  }, { ids: [id] });
}

async function moveAgentDirUncached(flatDir, targetDir) {
  try {
    await rename(flatDir, targetDir);
    return;
  } catch {
    // Fall through to the copy-then-remove path.
  }
  const targetExisted = existsSync(targetDir);
  try {
    await cp(flatDir, targetDir, { recursive: true, force: false, errorOnExist: true });
  } catch (err) {
    if (!targetExisted) {
      await rm(targetDir, { recursive: true, force: true })
        .catch(rmErr => console.error(`❌ Failed to roll back partial archive ${targetDir}: ${rmErr.message}`));
    }
    throw err;
  }
  await rm(flatDir, { recursive: true, force: true });
}

async function migrateAgentDir(flatDir, targetDir) {
  const stage = join(dirname(targetDir), `.migration-${basename(targetDir)}`);
  const copying = join(stage, 'copying');
  const ready = join(stage, 'ready');
  if (!existsSync(ready)) {
    await rm(stage, { recursive: true, force: true });
    if (!existsSync(targetDir)) {
      try {
        await rename(flatDir, targetDir);
        return;
      } catch (err) {
        if (!['EXDEV', 'EPERM', 'EBUSY'].includes(err.code)) throw err;
      }
    }

    await ensureDir(stage);
    const copyOptions = { recursive: true, verbatimSymlinks: true };
    try {
      // Keep target-only files and replace incomplete legacy copies with the source bytes.
      if (existsSync(targetDir)) await cp(targetDir, copying, copyOptions);
      await cp(flatDir, copying, copyOptions);
      await rename(copying, ready);
    } catch (err) {
      await rm(stage, { recursive: true, force: true })
        .catch(cleanupErr => console.error(`❌ Failed to clean up agent migration stage: ${cleanupErr.message}`));
      throw err;
    }
  }

  // Both trees are represented in ready before the old target can disappear.
  // If interrupted here, the next attempt publishes ready without recopying.
  await rm(targetDir, { recursive: true, force: true });
  await rename(ready, targetDir);
  await rm(stage, { recursive: true, force: true });
  await rm(flatDir, { recursive: true, force: true });
}

// Migrate flat agent-* directories into YYYY-MM-DD date buckets
// Runs once when index.json doesn't exist. Idempotent — no-op if already migrated.
async function migrateAgentsToDateBuckets() {
  return withBackupAssetPublication(migrateAgentsToDateBucketsLeased);
}

// Index every agent already archived under a YYYY-MM-DD bucket directory.
async function scanDateBucketIndex(entries) {
  const index = createAgentIndexMap();
  const dirEntries = entries ?? await readdir(AGENTS_DIR, { withFileTypes: true });
  const dateDirPattern = /^\d{4}-\d{2}-\d{2}$/;
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || !dateDirPattern.test(entry.name)) continue;
    const dateStr = entry.name;
    const dateDir = join(AGENTS_DIR, dateStr);
    // A listing failure other than a vanished bucket must not read as an empty
    // bucket: the caller may persist this map as the authoritative index.
    const agentDirs = await readdir(dateDir, { withFileTypes: true }).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const agentEntry of agentDirs) {
      if (agentEntry.isDirectory() && agentEntry.name.startsWith('agent-')) {
        index.set(agentEntry.name, dateStr);
      }
    }
  }
  return index;
}

async function migrateAgentsToDateBucketsLeased() {
  if (!existsSync(AGENTS_DIR)) {
    await ensureDir(AGENTS_DIR);
    await atomicWrite(INDEX_FILE, {});
    console.log('📂 Created empty agent index (no agents to migrate)');
    return createAgentIndexMap();
  }

  const entries = await readdir(AGENTS_DIR, { withFileTypes: true });

  // Also scan existing date-bucket dirs to include them in the index
  const index = await scanDateBucketIndex(entries);

  // Find flat agent-* dirs that need migration
  const flatAgentDirs = entries.filter(e => e.isDirectory() && e.name.startsWith('agent-'));

  if (flatAgentDirs.length === 0) {
    await atomicWrite(INDEX_FILE, Object.fromEntries(index));
    console.log(`📂 Agent index built: ${index.size} entries (no flat dirs to migrate)`);
    return index;
  }

  console.log(`📦 Migrating ${flatAgentDirs.length} agents into date buckets...`);
  let migrated = 0;
  let skipped = 0;

  for (const entry of flatAgentDirs) {
    const agentId = entry.name;
    const agentDir = join(AGENTS_DIR, agentId);
    const metaPath = join(agentDir, 'metadata.json');

    let dateStr = index.get(agentId) ?? null;

    // Try to get date from metadata
    if (!dateStr && existsSync(metaPath)) {
      const { ok, value: content } = await tryReadFileStrict(metaPath);
      if (!ok) throw new Error(`Cannot read legacy agent metadata for ${agentId}`);
      if (content) {
        const raw = safeJSONParse(content, null);
        if (raw?.completedAt) {
          dateStr = raw.completedAt.slice(0, 10); // YYYY-MM-DD
        }
      }
    }

    // Fallback: directory mtime
    if (!dateStr) {
      const dirStat = await stat(agentDir).catch(() => null);
      if (dirStat?.mtime) {
        dateStr = dirStat.mtime.toISOString().slice(0, 10);
      }
    }

    if (!dateStr) {
      console.log(`⚠️ Cannot determine date for ${agentId}, skipping`);
      skipped++;
      continue;
    }

    // Move into date bucket
    const bucketDir = join(AGENTS_DIR, dateStr);
    await ensureDir(bucketDir);
    const targetDir = join(bucketDir, agentId);

    await migrateAgentDir(agentDir, targetDir);

    index.set(agentId, dateStr);
    migrated++;
  }

  // Persist index
  await atomicWrite(INDEX_FILE, Object.fromEntries(index));
  const uniqueDates = new Set(index.values()).size;
  const parts = [`📦 Migrated ${migrated} agents into date buckets (${uniqueDates} unique dates)`];
  if (skipped > 0) parts.push(`skipped ${skipped} undatable`);
  console.log(parts.join(', '));

  return index;
}

// Get available agent date buckets with counts, sorted descending
export async function getAgentDates() {
  const idx = await loadAgentIndex();
  return idx.getSortedDaysDesc().map(date => ({
    date,
    count: idx.getDayBucket(date).size,
  }));
}

// Read one archived record from its date bucket, normalized the way every
// archive reader expects: the transcript is dropped (it is hydrated on demand by
// GET /agents/:id), a missing id falls back to the directory name, and a record
// written before `status` was persisted reads as completed.
export async function readArchivedAgentMetadata(date, agentDirName, { repairSummaries = true } = {}) {
  const agentDir = join(AGENTS_DIR, date, agentDirName);
  const { ok, value: content } = await tryReadFileStrict(join(agentDir, 'metadata.json'));
  if (!ok || !content) return null;
  const raw = safeJSONParse(content, null);
  if (!raw) return null;
  const { output, ...rest } = raw;
  const agent = { ...rest, id: raw.id || raw.agentId || agentDirName, status: raw.status || 'completed' };
  const repaired = repairSummaries && await repairCodexTaskSummary(agentDir, agent);
  if (repaired) agent.metadata = { ...agent.metadata, taskSummary: repaired };
  return agent;
}

// Get completed agents for a specific date bucket
export async function getAgentsByDate(date, { repairSummaries = true } = {}) {
  const dateDir = join(AGENTS_DIR, date);
  if (!existsSync(dateDir)) return [];

  const entries = await readdir(dateDir, { withFileTypes: true });
  const agentDirs = entries.filter(e => e.isDirectory() && e.name.startsWith('agent-'));
  const agents = [];

  // Batch reads in chunks of 50 to avoid fd exhaustion on large date buckets
  const BATCH_SIZE = 50;
  for (let i = 0; i < agentDirs.length; i += BATCH_SIZE) {
    const batch = agentDirs.slice(i, i + BATCH_SIZE);
    const reads = batch.map(async (entry) => {
      const agent = await readArchivedAgentMetadata(date, entry.name, { repairSummaries });
      if (agent) agents.push(agent);
    });
    await Promise.allSettled(reads);
  }

  return agents.sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0));
}

const DAY_SCAN_CONCURRENCY = 8;

/**
 * Archived runs matching the supplied dates, task IDs and/or app, newest completion first,
 * answered from the completion-order projection without reading any metadata.json (#17309).
 *
 * A day owning an id the projection does not know (a fresh federation import, a version-1 sidecar)
 * is read ONCE with repair off and backfilled, then selected again — the same repair
 * `getCompletedAgentPage` uses. The legacy id→date index stays authoritative for which runs exist.
 *
 * @returns {Promise<Array<{id: string, day: string, projection: object}>>} completed runs, or every
 * archived status with `includeIncomplete` (the daily report counted any archived record).
 */
export async function selectArchivedCompletions({ dates, taskIds, app, includeIncomplete = false } = {}) {
  const wanted = dates && new Set(dates);
  const taskIdSet = taskIds ? new Set(taskIds) : null;
  const idx = await loadAgentIndex();
  const order = await loadCompletionOrderIndex();
  const daysToScan = wanted ? [...wanted] : idx.getSortedDaysDesc();

  const unprojectedDays = [];
  for (const day of daysToScan) {
    const bucket = idx.getDayBucket(day);
    if (!bucket) continue;
    for (const agentId of bucket) {
      if (!order.has(agentId)) {
        unprojectedDays.push(day);
        break;
      }
    }
  }
  if (unprojectedDays.length > 0) {
    const learnedBatches = await mapWithConcurrency(
      unprojectedDays,
      DAY_SCAN_CONCURRENCY,
      async (day) => (await getAgentsByDate(day, { repairSummaries: false }))
        .map(agent => [agent.id, projectArchivedAgent(agent)]),
    );
    const learned = learnedBatches.flat();
    if (learned.length > 0) await recordArchivedCompletions(learned);
  }

  const selected = [];
  for (const day of daysToScan) {
    const bucket = idx.getDayBucket(day);
    if (!bucket) continue;
    for (const agentId of bucket) {
      const projection = order.get(agentId);
      if (!projection || (!includeIncomplete && !projection.completed)) continue;
      if (taskIdSet && !taskIdSet.has(projection.taskId)) continue;
      if (app && projection.app !== app && projection.taskApp !== app) continue;
      selected.push({ id: agentId, day, projection });
    }
  }
  // A dateless record stays on its archive day rather than sinking below every dated run.
  const sortKey = ({ day, projection }) => projection.completedAt || day;
  return selected.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
}

const completionKey = (day, completedAt, id) => `${day}|${completedAt || ''}|${id}`;
const newestFirst = (a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

// Scan descending day buckets in bounded concurrent windows, skipping days
// strictly newer than the cursor and stopping once limit + 1 matches are found.
// Keep descriptions out of the durable ordering projection and retain only a page.
async function searchCompletedAgentPage(idx, liveById, query, limit, cursor) {
  const liveByDay = Map.groupBy(liveById.values(), agent =>
    idx.get(agent.id) || (agent.completedAt || agent.startedAt || '1970-01-01').slice(0, 10));
  const archiveDays = new Set(idx.getSortedDaysDesc());
  const allDays = [...new Set([...archiveDays, ...liveByDay.keys()])].sort(descOrder);
  const cursorDay = cursor ? cursor.slice(0, 10) : null;
  const days = cursorDay ? allDays.filter(day => day <= cursorDay) : allDays;
  const skippedNewerDays = days.length < allDays.length;
  const selected = [];
  let total = 0;
  let stoppedEarly = false;

  for (let i = 0; i < days.length; i += DAY_SCAN_CONCURRENCY) {
    const windowDays = days.slice(i, i + DAY_SCAN_CONCURRENCY);
    const windowResults = await mapWithConcurrency(
      windowDays,
      DAY_SCAN_CONCURRENCY,
      day => (archiveDays.has(day) ? getAgentsByDate(day, { repairSummaries: false }) : []),
    );
    const hasMoreWindows = i + DAY_SCAN_CONCURRENCY < days.length;

    for (let j = 0; j < windowDays.length; j += 1) {
      const day = windowDays[j];
      const archived = windowResults[j];
      const candidates = archived.filter(agent => idx.get(agent.id) === day && !liveById.has(agent.id));
      const matches = [...candidates, ...(liveByDay.get(day) ?? [])]
        .filter(agent => agent.status === 'completed' && agentMatchesHistorySearch(agent, query));
      total += matches.length;
      if (selected.length > limit) continue;
      const pageEntries = matches
        .map(agent => ({ agent, key: completionKey(day, agent.completedAt, agent.id) }))
        .filter(entry => !cursor || entry.key < cursor)
        .sort(newestFirst);
      selected.push(...pageEntries.slice(0, limit + 1 - selected.length));
      if (selected.length > limit && hasMoreWindows) {
        stoppedEarly = true;
        break;
      }
    }
    if (stoppedEarly) break;
  }

  return {
    items: selected.slice(0, limit).map(entry => entry.agent),
    total: stoppedEarly || skippedNewerDays ? null : total,
    nextCursor: selected.length > limit ? selected[limit - 1].key : null,
  };
}

/**
 * One bounded page of completed runs, newest first.
 *
 * The cursor is still `archive day | completion timestamp | id`, byte-identical
 * to what the route round-trips, so a page taken before this projection existed
 * still resolves after it. What changed is where the ordering comes from: the
 * completion-order projection holds every archived run's timestamp in memory, so
 * a warm index answers a page with at most `limit + 1` metadata reads however
 * many runs share the day — instead of re-reading the whole day for every page
 * inside it.
 *
 * A day that still owns an unprojected id (a fresh federation import, an install
 * that has not run the backfill) is read in full exactly as before, and only if
 * the walk actually reaches it; that read backfills the projection so the next
 * page skips it. The legacy id→date index stays authoritative for WHICH archived
 * runs exist — it already is for `total`, `getAgentDir`, and every feedback and
 * report reader — so an archive directory missing from it is repaired by the
 * date-bucket migration, not discovered here.
 */
export async function getCompletedAgentPage({ liveAgents = [], limit = 25, cursor, q } = {}) {
  const idx = await loadAgentIndex();
  const live = liveAgents.filter(agent => agent.status === 'completed');
  const liveById = new Map(live.map(agent => [agent.id, agent]));
  const query = q?.trim().toLowerCase();
  if (query) return searchCompletedAgentPage(idx, liveById, query, limit, cursor);

  const order = await loadCompletionOrderIndex();
  const dayOf = agent => (agent.completedAt || agent.startedAt || '1970-01-01').slice(0, 10);
  const cursorDay = cursor ? cursor.slice(0, 10) : null;

  // Group live runs by day and compute total in O(live) without scanning idx.
  const liveByDay = new Map();
  let liveOnlyCount = 0;
  for (const agent of liveById.values()) {
    const archivedDay = idx.get(agent.id);
    if (!archivedDay) liveOnlyCount += 1;
    const day = archivedDay || dayOf(agent);
    let list = liveByDay.get(day);
    if (!list) liveByDay.set(day, list = []);
    list.push(agent);
  }
  const total = idx.size + liveOnlyCount;

  // Walk descending day buckets starting at cursorDay, allocating entries only
  // for days actually reached by queueNextDay.
  const archivedDays = idx.getSortedDaysDesc();
  let archivedIdx = 0;
  if (cursorDay) {
    let lo = 0;
    let hi = archivedDays.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (archivedDays[mid] > cursorDay) lo = mid + 1;
      else hi = mid;
    }
    archivedIdx = lo;
  }
  const liveOnlyDays = [];
  for (const day of liveByDay.keys()) {
    if (!idx.getDayBucket(day) && (!cursorDay || day <= cursorDay)) liveOnlyDays.push(day);
  }
  liveOnlyDays.sort(descOrder);
  let liveIdx = 0;

  const nextDay = () => {
    const hasArchived = archivedIdx < archivedDays.length;
    const hasLive = liveIdx < liveOnlyDays.length;
    if (!hasArchived && !hasLive) return null;
    if (!hasLive) return archivedDays[archivedIdx++];
    if (!hasArchived) return liveOnlyDays[liveIdx++];
    return archivedDays[archivedIdx] > liveOnlyDays[liveIdx]
      ? archivedDays[archivedIdx++]
      : liveOnlyDays[liveIdx++];
  };

  const hydrateDay = async (day, entries) => {
    const learned = [];
    for (const agent of await getAgentsByDate(day, { repairSummaries: false })) {
      learned.push([agent.id, projectArchivedAgent(agent)]);
      const existing = entries.get(agent.id);
      if (existing) { existing.agent ||= agent; continue; }
      if (agent.status !== 'completed' || !idx.has(agent.id)) continue;
      entries.set(agent.id, { id: agent.id, day, agent, key: completionKey(day, agent.completedAt, agent.id) });
    }
    await recordArchivedCompletions(learned);
  };

  let queued = [];
  const queueNextDay = async () => {
    while (queued.length === 0) {
      const day = nextDay();
      if (day === null) break;
      const entries = new Map();
      let unprojected = false;
      const archivedIds = idx.getDayBucket(day);
      if (archivedIds) {
        for (const agentId of archivedIds) {
          if (liveById.has(agentId)) continue; // the live record is fresher — added below
          const projected = order.get(agentId);
          if (!projected) { unprojected = true; continue; }
          if (!projected.completed) continue;
          entries.set(agentId, { id: agentId, day, key: completionKey(day, projected.completedAt, agentId) });
        }
      }
      const liveForDay = liveByDay.get(day);
      if (liveForDay) {
        for (const agent of liveForDay) {
          entries.set(agent.id, { id: agent.id, day, agent, key: completionKey(day, agent.completedAt, agent.id) });
        }
      }
      if (unprojected) await hydrateDay(day, entries);
      queued = [...entries.values()].filter(entry => !cursor || entry.key < cursor).sort(newestFirst);
    }
    return queued.length > 0;
  };

  // limit + 1 rows prove whether another page exists. A row whose metadata went
  // missing or unparseable between the index read and now is skipped and refilled
  // from the same ordered queue, so a corrupt archive shortens no page.
  const selected = [];
  while (selected.length <= limit && (queued.length > 0 || await queueNextDay())) {
    const batch = queued.splice(0, limit + 1 - selected.length);
    const hydrated = await Promise.all(batch.map(async (entry) => (entry.agent ? entry : {
      ...entry,
      agent: await readArchivedAgentMetadata(entry.day, entry.id, { repairSummaries: false }),
    })));
    for (const entry of hydrated) {
      if (entry.agent?.status === 'completed') selected.push(entry);
    }
  }

  return {
    items: selected.slice(0, limit).map(entry => entry.agent),
    total,
    nextCursor: selected.length > limit ? selected[limit - 1].key : null,
  };
}
