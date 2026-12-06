/**
 * Leftover data of removed features (`lib/retiredFeatures.js`): what remains, and its removal on request.
 *
 * Nothing here runs on its own. An upgrade leaves a retired feature's directories and tables in
 * place; the user reviews them under Data Manager → Retired feature data and deletes them there.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { ServerError } from '../lib/errorHandler.js';
import { PATHS, rmGuarded } from '../lib/fileUtils.js';
import { countRetiredTables, dropRetiredTables } from '../lib/retiredFeatureTables.js';
import { RETIRED_FEATURES, getRetiredFeature } from '../lib/retiredFeatures.js';
import { getDirSizeAndCount, invalidateOverviewScan } from './dataManager.js';

async function describeFeature(feature, db) {
  const dirs = [];
  for (const name of feature.dataDirs) {
    const dir = join(PATHS.data, name);
    if (!existsSync(dir)) continue;
    // Best-effort sizing, as the overview does: `du` is unavailable on some hosts.
    const { size, fileCount } = await getDirSizeAndCount(dir);
    dirs.push({ name, path: `data/${name}`, size, fileCount });
  }
  const tables = await countRetiredTables(feature.tables, db);
  const { dataDirs: _dirs, tables: _tables, ...meta } = feature;
  return { ...meta, dirs, tables, present: dirs.length > 0 || tables.length > 0 };
}

/** Every retired feature with whatever of its data is still on this install. */
export async function listRetiredFeatureData({ db } = {}) {
  const client = db ?? await import('../lib/db.js');
  const features = [];
  for (const feature of RETIRED_FEATURES) features.push(await describeFeature(feature, client));
  return { features };
}

/** Delete one retired feature's directories and tables (with their audit snapshots). */
export async function removeRetiredFeatureData(featureId, { db } = {}) {
  const feature = getRetiredFeature(featureId);
  if (!feature) throw new ServerError(`Unknown retired feature: ${featureId}`, { status: 404, code: 'NOT_FOUND' });
  try {
    return await withBackupAssetPublication(async () => {
      let tablesDropped = 0;
      let auditRowsRemoved = 0;
      if (feature.tables.length) {
        const { withTransaction } = db ?? await import('../lib/db.js');
        ({ tablesDropped, auditRowsRemoved } = await withTransaction((client) => dropRetiredTables(feature.tables, client)));
      }
      let dirsRemoved = 0;
      for (const name of feature.dataDirs) {
        const dir = join(PATHS.data, name);
        if (!existsSync(dir)) continue;
        await rmGuarded(dir, { recursive: true, force: true });
        dirsRemoved += 1;
      }
      console.log(`🧹 Removed retired ${feature.label} data: ${dirsRemoved} director${dirsRemoved === 1 ? 'y' : 'ies'}, ${tablesDropped} table(s), ${auditRowsRemoved} audit snapshot(s)`);
      return { featureId, dirsRemoved, tablesDropped, auditRowsRemoved };
    });
  } finally {
    invalidateOverviewScan();
  }
}
