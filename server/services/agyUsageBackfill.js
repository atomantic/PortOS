/**
 * Apply the Antigravity usage repair to the server's in-memory ledger.
 *
 * Reconcile on the Usage page calls this from the historical-backfill job, on
 * the same thread that owns the ledger. Repair ids already on the ledger make
 * a repeat a no-op. The on-disk ledger is copied before the first write of a
 * batch that has something to add.
 */

import { resolve } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { agyUsageProviderIdFromList } from './agyMediaUsage.js';
import { getUserTimezone } from './userTimezone.js';
import {
  galleryAgyImageUsageEvent,
  planAgyUsageRepair,
  summarizeAgyRepairAdditions,
} from './agyUsageRepair.js';
import { collectGallery, providerIdFromFile } from './usage/galleryUsageRepair.js';
import { addDatedUsageBatch, backupUsageRepairLedger, loadUsage, readUsageRepairLedger } from './usage/usage.js';

const LABEL = 'Antigravity';

const collectAgyGallery = (dataDir, timezone) => collectGallery(dataDir, {
  toEvent: (meta) => galleryAgyImageUsageEvent(meta, timezone), label: LABEL,
});

const providerIdFromAgyFile = (dataDir) => providerIdFromFile(dataDir, {
  family: 'agy', fromList: agyUsageProviderIdFromList, label: LABEL,
});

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
  const gallery = await collectAgyGallery(dataDir, await getUserTimezone());
  return planAgyUsageRepair({
    media: gallery,
    repairIds: Array.isArray(storedIds) ? storedIds : [],
    providerId: providerId || await providerIdFromAgyFile(dataDir),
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
    || (providers ? agyUsageProviderIdFromList(providers) : await providerIdFromAgyFile(dataDir));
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
