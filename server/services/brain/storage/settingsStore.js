/** Brain settings: one shared meta document. */
import { join } from 'path';
import { atomicWrite, ensureDir, readJSONFile, PATHS } from '../../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { brainEvents } from './recordStore.js';

const DATA_DIR = PATHS.brain;
const META_FILE = join(DATA_DIR, 'meta.json');

const NO_CACHE = { data: null, timestamp: 0 };
let cache = NO_CACHE;

const CACHE_TTL_MS = 2000;
// meta.json is one shared settings document, so serialize the complete
// read/merge/write cycle rather than only its final atomic write.
const queueWrite = createFileWriteQueue();
export const withLiveSettingsRestore = queueWrite;

// Default settings
const DEFAULT_META = {
  version: 1,
  confidenceThreshold: 0.6,
  defaultProvider: 'lmstudio',
  defaultModel: 'gptoss-20b'
};

/**
 * Ensure brain data directory exists
 */
export async function ensureBrainDir() {
  await ensureDir(DATA_DIR, { mode: 0o700 });
}

/**
 * Load brain settings
 */
export async function loadMeta() {
  if (cache.data && (Date.now() - cache.timestamp) < CACHE_TTL_MS) return cache.data;

  await ensureBrainDir();

  // Strict (#4115): `updateMeta` is `loadMeta → spread updates → saveMeta`, so a
  // swallowed unreadable meta.json writes DEFAULT_META over every brain setting
  // on the next update — and the result is cached for CACHE_TTL_MS, so the fake
  // default outlives the read that produced it.
  const loaded = await readJSONFile(META_FILE, null, { strict: true });
  const data = loaded ? { ...DEFAULT_META, ...loaded } : { ...DEFAULT_META };
  cache = { data, timestamp: Date.now() };
  return data;
}

/**
 * Save brain settings
 */
export const saveMeta = meta => queueWrite(() => persistMeta(meta));

async function persistMeta(meta) {
  await ensureBrainDir();
  await atomicWrite(META_FILE, meta, { mode: 0o600, dirMode: 0o700 });
  cache = { data: meta, timestamp: Date.now() };
  brainEvents.emit('meta:changed', meta);
}

/**
 * Update brain settings (partial update)
 */
export const updateMeta = updates => queueWrite(async () => {
  clearSettingsCache();
  const updated = { ...(await loadMeta()), ...updates };
  await persistMeta(updated);
  return updated;
});

export function clearSettingsCache() {
  cache = NO_CACHE;
}
