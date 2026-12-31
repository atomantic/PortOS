/**
 * "Free up space" for System Resources: one list of the reclaimable categories PortOS can clear
 * itself, each cleared on its own after the user confirms it, plus explanations for space only
 * macOS or the user can release.
 *
 * Every id names an entry in a server-side allowlist and is never used as a path. Clearing reuses
 * the existing guarded cleanups: host-cache clearing, Data Manager purges (which keep their busy
 * checks and purge filters), the orphaned-download sweep, and simulator deletion.
 */

import { stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dirSize } from '../../lib/fileCore.js';
import { PATHS } from '../../lib/fileUtils.js';
import { resolveHostCaches } from '../../lib/hostCaches.js';
import { parseHealthCapacity, readMacAvailableCapacity } from '../../lib/volumeCapacity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { collectPartialFiles, isAnyDownloadInFlight, ORPHANED_PARTIAL_MAX_AGE_MS } from '../../lib/downloadPreflight.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { isTopLevelEntryName } from '../../lib/pathSafety.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { getCategoryDetail, getDataOverview, purgeCategory } from '../dataManager.js';
import { collectPartialSweepDirs, sweepOrphanedDownloadPartials } from '../orphanedPartialGc.js';
import { clearHostCache, listHostCaches } from './hostCacheCleanup.js';
import { clearSimulatorStorage, isSimulatorStorageId, listSimulatorStorage } from './simulatorStorage.js';

// PortOS data categories whose whole-category purge only removes regenerable scratch, caches or
// previews. Deliberately absent: the conflict journal (it keeps the losing
// local snapshot of a sync conflict, which Sharing can restore), SuperCollider scratch and code-animation
// export staging (a running or queued job can hold them, and neither has a busy check), backups and DB dumps (recovery copies), cloned repos, AI runs,
// screenshots, browser downloads and profile (user or session data), and the Python runtime.
// Also absent: video-thumbnails. It holds cover art, YouTube thumbnails and video posters that
// nothing rebuilds on request, so a whole-folder purge would delete them for good.
export const RECLAIMABLE_DATA_CATEGORIES = Object.freeze([
  'image-clean-tmp',
  'federated-media-inbox',
  'video-poster-thumbnails',
  'image-thumbnails',
  'image-covers',
  'dev-artifact-previews',
  'composition-proofs',
  'photoreal-blends',
  'photoreal-textures',
  'model-tests',
  'jira-reports',
  'local-llm',
  'update-detached',
]);

const PARTIALS_ID = 'partials:orphaned';
// Below this a category is not worth a row.
const MIN_BYTES = 1024 * 1024;
const inReclaim = createMutex();
const scans = createSingleFlight();
// Bumped after every clear, so no later scan joins one that started before it.
let scanGeneration = 0;

const SOURCE_LABELS = new Map([
  ['caches', 'Host caches'],
  ['portos-data', 'PortOS data'],
  ['portos-cache', 'PortOS cache'],
  ['partial-downloads', 'Partial downloads'],
  ['simulators', 'Simulators'],
]);

async function readVolume() {
  const [stats, available] = await Promise.all([
    statfs('/').catch(() => null),
    readMacAvailableCapacity(['/']).then(([value]) => value),
  ]);
  const parsed = stats && parseHealthCapacity(stats, available);
  if (!parsed) return null;
  const immediateFreeBytes = parsed.immediateFree ?? parsed.freeBytes;
  return {
    totalBytes: parsed.totalBytes,
    freeBytes: parsed.freeBytes,
    immediateFreeBytes,
    macosManagedBytes: parsed.capacityKind ? Math.max(0, parsed.freeBytes - immediateFreeBytes) : null,
    capacityKind: parsed.capacityKind ?? 'statfs',
  };
}

const sourceOr = async (source, read, failed) => {
  try {
    return await read();
  } catch (error) {
    console.log(`⚠️ Free up space could not list ${source}: ${error.message}`);
    failed.add(source);
    return [];
  }
};

async function listDataCategories() {
  const overview = await getDataOverview({ strict: true });
  return overview.categories
    .filter((category) => RECLAIMABLE_DATA_CATEGORIES.includes(category.key)
      && category.deletable && category.purgeScope === 'category' && category.size >= MIN_BYTES)
    .map((category) => ({
      id: `data:${category.key}`,
      label: category.label,
      kind: 'portos-data',
      group: 'safe',
      estimatedBytes: category.size,
      busy: Boolean(category.busy),
      busyReason: category.busy ? category.busyReason || 'In use right now.' : null,
      reason: category.description,
      consequence: `Deletes the regenerable contents of data/${category.key}. PortOS rebuilds them when they are needed.`,
    }));
}

async function listDataCacheEntries() {
  const detail = await getCategoryDetail('cache');
  if (!detail) return [];
  return detail.items
    .filter((item) => item.canPurge && item.size >= MIN_BYTES)
    .map((item) => ({
      id: `data-cache:${item.name}`,
      label: item.label || item.name,
      kind: 'portos-data',
      group: 'safe',
      estimatedBytes: item.size,
      busy: Boolean(detail.busy),
      busyReason: detail.busy ? detail.busyReason || 'In use right now.' : null,
      reason: item.description,
      consequence: `Deletes data/cache/${item.name}. PortOS rebuilds it when it is needed.`,
    }));
}

async function measureOrphanedPartials() {
  const now = Date.now();
  let bytes = 0;
  let count = 0;
  for (const dir of await collectPartialSweepDirs()) {
    for (const file of (await collectPartialFiles(dir)) ?? []) {
      const info = await stat(file).catch(() => null);
      if (!info || now - info.mtimeMs < ORPHANED_PARTIAL_MAX_AGE_MS) continue;
      if (isAnyDownloadInFlight(file)) continue;
      bytes += info.size;
      count += 1;
    }
  }
  return { bytes, count };
}

async function listPartials() {
  const { bytes, count } = await measureOrphanedPartials();
  if (bytes < MIN_BYTES) return [];
  return [{
    id: PARTIALS_ID,
    label: 'Abandoned model downloads',
    kind: 'partials',
    group: 'safe',
    estimatedBytes: bytes,
    busy: false,
    busyReason: null,
    reason: `${count} partial download file(s) untouched for over 7 days. A download still running is never removed.`,
    consequence: 'Deletes partial download files older than 7 days. Those downloads can no longer resume and start over.',
  }];
}

const hostCacheRow = (cache) => ({
  id: cache.id,
  label: cache.label,
  kind: 'host-cache',
  group: 'safe',
  estimatedBytes: cache.estimatedBytes,
  busy: Boolean(cache.busy),
  busyReason: cache.busy ? 'Its tool may be running. Try again when it finishes.' : null,
  reason: cache.reason,
  consequence: `Empties the ${cache.label} folder. ${cache.reason}`,
});

const simulatorRow = (item) => ({
  id: item.id,
  label: item.label,
  kind: 'simulator',
  group: 'review',
  estimatedBytes: item.estimatedBytes,
  busy: false,
  busyReason: null,
  reason: item.reason,
  consequence: item.confirmPrompt || `Deletes ${item.label}. Testing on this version again needs a new download.`,
});

function explanations(volume) {
  const notes = [];
  if (volume?.capacityKind === 'macos-important') {
    notes.push({
      id: 'macos-purgeable',
      label: 'macOS purgeable space',
      estimatedBytes: volume.macosManagedBytes,
      explanation: 'The difference between "available incl. reclaimable" and "immediately free" is space macOS manages itself: local Time Machine snapshots and caches it purges when an app needs room. PortOS cannot release it directly, and macOS frees it on demand.',
      links: [{ label: 'Time Machine exclusions on the Storage tab', to: '/system-resources/storage' }],
    });
  }
  notes.push({
    id: 'models',
    label: 'Downloaded models',
    estimatedBytes: null,
    explanation: 'Model weights are removed one model at a time, so a model in use is never deleted by a bulk action.',
    links: [{ label: 'Models Status', to: '/models/status' }],
  });
  notes.push({
    id: 'user-data',
    label: 'Generated media, projects and other PortOS data',
    estimatedBytes: null,
    explanation: 'Images, videos, projects and backups are your content. Data Manager deletes them one item at a time.',
    links: [{ label: 'Data Manager', to: '/data' }],
  });
  return notes;
}

const listCacheRows = async (id) => (await listHostCaches({ minBytes: MIN_BYTES, id })).map(hostCacheRow);
const listSimulatorRows = async () => (await listSimulatorStorage()).map(simulatorRow);

/** The one source that can offer `id` as `[source, read]`, or `null` for an id no source ever offers. No I/O. */
function owningSource(id) {
  if (id === PARTIALS_ID) return ['partial-downloads', listPartials];
  if (/^simulators:(?:shutdown|runtime):./.test(id)) return ['simulators', listSimulatorRows];
  if (resolveHostCaches({ home: homedir() }).some((cache) => cache.id === id)) return ['caches', () => listCacheRows(id)];
  const [prefix, ...rest] = id.split(':');
  const name = rest.join(':');
  if (prefix === 'data-cache' && isTopLevelEntryName(name)) return ['portos-cache', listDataCacheEntries];
  if (prefix === 'data' && RECLAIMABLE_DATA_CATEGORIES.includes(name)) return ['portos-data', listDataCategories];
  return null;
}

/** The categories the Free up space controls list, with sizes. Runs bounded scans, so only on request. */
export function listDiskReclaim() {
  return scans.run(scanGeneration, scanDiskReclaim);
}

async function scanDiskReclaim() {
  const failed = new Set();
  const [volume, caches, dataCategories, cacheEntries, partials, simulators] = await Promise.all([
    readVolume(),
    sourceOr('caches', listCacheRows, failed),
    sourceOr('portos-data', listDataCategories, failed),
    sourceOr('portos-cache', listDataCacheEntries, failed),
    sourceOr('partial-downloads', listPartials, failed),
    sourceOr('simulators', listSimulatorRows, failed),
  ]);
  const categories = [
    ...caches,
    ...dataCategories,
    ...cacheEntries,
    ...partials,
    ...simulators,
  ].sort((a, b) => (b.estimatedBytes ?? 0) - (a.estimatedBytes ?? 0));
  const unavailable = [...SOURCE_LABELS.keys()].filter((id) => failed.has(id));
  const unavailableSources = unavailable.map((id) => ({
    id,
    label: SOURCE_LABELS.get(id) ?? id,
  }));
  return {
    generatedAt: new Date().toISOString(),
    volume,
    categories,
    safeBytes: categories
      .filter((category) => category.group === 'safe' && !category.busy)
      .reduce((sum, category) => sum + (category.estimatedBytes ?? 0), 0),
    explanations: explanations(volume),
    unavailable,
    unavailableSources,
  };
}

async function measureCategory(category) {
  if (category.id.startsWith('cache:')) {
    const cache = resolveHostCaches({ home: homedir() }).find((entry) => entry.id === category.id);
    return cache ? dirSize(cache.path, { strict: true }).catch(() => null) : null;
  }
  if (category.id.startsWith('data-cache:')) return dirSize(join(PATHS.data, 'cache', category.id.slice('data-cache:'.length))).catch(() => null);
  if (category.id.startsWith('data:')) return dirSize(join(PATHS.data, category.id.slice('data:'.length))).catch(() => null);
  if (category.id === PARTIALS_ID) return measureOrphanedPartials().then((value) => value.bytes).catch(() => null);
  return null;
}

async function clearCategory(category) {
  const { id } = category;
  if (id.startsWith('cache:')) return clearHostCache(id);
  if (isSimulatorStorageId(id)) return clearSimulatorStorage(id);
  if (id === PARTIALS_ID) {
    const { deleted } = await sweepOrphanedDownloadPartials();
    return { id, label: category.label, status: 'cleared', reason: deleted ? null : 'Nothing old enough to remove.' };
  }
  try {
    if (id.startsWith('data-cache:')) await purgeCategory('cache', { subPath: id.slice('data-cache:'.length) });
    else await purgeCategory(id.slice('data:'.length));
    return { id, label: category.label, status: 'cleared', reason: null };
  } catch (error) {
    if (error instanceof ServerError && error.status < 500) return { id, label: category.label, status: 'skipped', reason: error.message };
    throw error;
  }
}

/**
 * Clear one listed category. The id is matched against a fresh lookup from its owning source alone, so
 * an id that is not offered now (already cleared, or never listed) is refused rather than acted on.
 */
export function freeDiskReclaimCategory(id) {
  return inReclaim(async () => {
    const source = owningSource(id);
    const [volumeBefore, offered] = source
      ? await Promise.all([readVolume(), sourceOr(...source, new Set())])
      : [null, []];
    const category = offered.find((entry) => entry.id === id);
    if (!category) {
      throw new ServerError('This item is no longer listed. Refresh and review the list again.', { status: 409, code: 'RECLAIM_NOT_LISTED' });
    }
    // Host caches and partials were just sized the same way `measureCategory` sizes them after the
    // clear. The data/ sources are not reused: the overview may be a cached measurement, and a cache
    // entry that is a single file is sized by length rather than disk use.
    const justMeasured = (id.startsWith('cache:') || id === PARTIALS_ID) && Number.isFinite(category.estimatedBytes);
    const sizeBefore = justMeasured ? category.estimatedBytes : await measureCategory(category);
    let outcome;
    if (category.busy) {
      outcome = { id, label: category.label, status: 'skipped', reason: category.busyReason };
    } else {
      outcome = await clearCategory(category).catch((error) => {
        console.error(`❌ Free up space failed for ${id}: ${error.message}`);
        return { id, label: category.label, status: 'failed', reason: 'Could not be cleared. See the server log.' };
      });
    }
    scanGeneration += 1;
    const sizeAfter = await measureCategory(category);
    const catalog = await listDiskReclaim();
    const measured = Number.isFinite(sizeBefore) && Number.isFinite(sizeAfter);
    const volumeGain = Number.isFinite(volumeBefore?.immediateFreeBytes) && Number.isFinite(catalog.volume?.immediateFreeBytes)
      ? catalog.volume.immediateFreeBytes - volumeBefore.immediateFreeBytes : null;
    const freedBytes = measured ? Math.max(0, sizeBefore - sizeAfter)
      : volumeGain !== null ? Math.max(0, volumeGain) : null;
    return {
      result: { ...outcome, freedBytes, estimatedBytes: category.estimatedBytes },
      catalog,
    };
  });
}
