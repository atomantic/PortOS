/**
 * Apply the Antigravity usage repair to the server's in-memory ledger.
 *
 * Reconcile on the Usage page calls this from the historical-backfill job, on
 * the same thread that owns the ledger. Repair ids already on the ledger make
 * a repeat a no-op. The on-disk ledger is copied before the first write of a
 * batch that has something to add.
 */

import { readdir, readFile } from 'fs/promises';
import { join, resolve } from 'path';
import { PATHS } from '../lib/fileUtils.js';
import { familyForProvider } from '../lib/provider/providerFamilies.js';
import { agyUsageProviderIdFromList } from './agyMediaUsage.js';
import {
  galleryAgyImageUsageEvent,
  planAgyUsageRepair,
  summarizeAgyRepairAdditions,
} from './agyUsageRepair.js';
import { addDatedUsageBatch, backupUsageRepairLedger, loadUsage, readUsageRepairLedger } from './usage/usage.js';

const faultLabel = (err) => {
  if (err?.code) return String(err.code);
  return String(err?.message || err?.name || 'error').replace(/[\r\n]+/g, ' ');
};

const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ');

async function readJson(path, fallback, { label = 'file' } = {}) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    console.warn(`⚠️ Antigravity usage repair skipped unreadable ${label} (${faultLabel(err)})`);
    return fallback;
  }
}

async function listNames(dir) {
  try {
    return await readdir(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`⚠️ Antigravity usage repair skipped a directory (${faultLabel(err)})`);
    }
    return [];
  }
}

async function collectGallery(dataDir) {
  const dir = join(dataDir, 'images');
  const media = [];
  for (const name of await listNames(dir)) {
    if (!name.endsWith('.metadata.json')) continue;
    try {
      const meta = await readJson(join(dir, name), null, { label: oneLine(name) });
      const event = galleryAgyImageUsageEvent(meta);
      if (event) media.push(event);
    } catch (err) {
      console.warn(`⚠️ Antigravity usage repair skipped gallery file ${oneLine(name)} (${faultLabel(err)})`);
    }
  }
  return media;
}

async function providerIdFromFile(dataDir) {
  const stored = await readJson(join(dataDir, 'providers.json'), null, { label: 'providers.json' });
  const list = Array.isArray(stored)
    ? stored
    : (Array.isArray(stored?.providers) ? stored.providers : Object.values(stored?.providers || {}));
  const agy = list.filter((provider) => provider && familyForProvider(provider) === 'agy');
  return agyUsageProviderIdFromList(agy.length ? list : []);
}

/**
 * Reconcile saved gallery outputs without touching the ledger. Transcript
 * requests are not completion evidence, so their files are never scanned.
 * Callers may still pass the legacy `home` option; it is intentionally ignored.
 */
export async function planAgyUsageRepairFromDisk({
  dataDir = PATHS.data,
  repairIds = null,
  providerId = null,
} = {}) {
  const storedIds = repairIds ?? (await readUsageRepairLedger(dataDir))?.grokRepairIds;
  const gallery = await collectGallery(dataDir);
  return planAgyUsageRepair({
    media: gallery,
    repairIds: Array.isArray(storedIds) ? storedIds : [],
    providerId: providerId || await providerIdFromFile(dataDir),
  });
}

/**
 * Plan against the in-memory repair ids and add any missing rows there.
 * Writes only PATHS.data, which is the file the running server will save.
 * @returns {Promise<{ added: number, images: number, backedUp: boolean, note: string|null, backupDir: string|null }>}
 */
export async function applyAgyUsageRepair({
  dataDir = PATHS.data,
  providers = null,
  providerId = null,
} = {}) {
  if (resolve(dataDir) !== resolve(PATHS.data)) {
    throw new Error('Antigravity usage repair writes only the active install ledger');
  }
  const ledger = await loadUsage({ includeRepairEvidence: true });
  const resolvedProviderId = providerId
    || (providers ? agyUsageProviderIdFromList(providers) : await providerIdFromFile(dataDir));
  const plan = await planAgyUsageRepairFromDisk({
    dataDir,
    repairIds: ledger.grokRepairIds || [],
    providerId: resolvedProviderId,
  });
  const note = plan.notes[0] || null;
  if (plan.additions.length === 0) {
    return { ...summarizeAgyRepairAdditions([]), backedUp: false, note, backupDir: null };
  }
  const backupDir = await backupUsageRepairLedger(dataDir, 'agy-usage', { includeWatermark: true });
  const written = await addDatedUsageBatch(plan.additions);
  return { ...summarizeAgyRepairAdditions(written), backedUp: true, note, backupDir };
}
