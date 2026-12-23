/**
 * Read snapshot migration ledgers and adopt legacy ledger and CoS configuration during restore.
 */

import { rename, stat } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { PATHS, readJSONFileStrict } from '../../lib/fileUtils.js';
import { APPLIED_LEDGER_RELPATH, LEGACY_APPLIED_LEDGER_RELPATH } from '../../../scripts/lib/migrationLedger.js';

async function readMigrationLedger(path) {
  const { ok, value } = await readJSONFileStrict(path, null, { logError: false });
  return ok && Array.isArray(value) ? value.filter(name => typeof name === 'string') : null;
}

const ledgerPaths = (dataDir) => ({ current: join(dataDir, APPLIED_LEDGER_RELPATH), legacy: join(dataDir, LEGACY_APPLIED_LEDGER_RELPATH) });
const fileExists = (path) => stat(path).then(info => info.isFile(), error => { if (error.code === 'ENOENT') return false; throw error; });

/**
 * The snapshot's migration ledger: `data/migrations.applied.json`, or the
 * `data/migrations/.applied.json` a snapshot from before the May 2026 move of
 * migrations out of `data/` still carries. Null when neither is readable.
 */
export async function readSnapshotMigrationLedger(srcDir) {
  const { current, legacy } = ledgerPaths(srcDir);
  return (await readMigrationLedger(current)) ?? (await readMigrationLedger(legacy));
}

/**
 * Whether a full restore of this snapshot must adopt its ledger by hand: the
 * snapshot carries the ledger only at the legacy path. rsync lands that file
 * beside the live `migrations.applied.json` instead of over it, and the runner
 * then keeps the live ledger (a current ledger is authoritative over a legacy
 * one), so nothing would re-run over the restored records (#12355 assumed the
 * two paths coincide). Null when the snapshot carries a current ledger or none.
 * A legacy ledger that does not parse as a list is reported `unreadable` and
 * never adopted: the live ledger is worth more than a broken one, which the
 * runner would rename aside and rebuild from scratch.
 */
export async function snapshotLegacyLedger(srcDir, subdirFilter) {
  if (subdirFilter) return null;
  const { current, legacy } = ledgerPaths(srcDir);
  if (await fileExists(current) || !await fileExists(legacy)) return null;
  return { status: await readMigrationLedger(legacy) ? 'pending' : 'unreadable', parkedAs: null };
}

/**
 * Install the restored legacy ledger as the live one, after the transfer and
 * before cache reconciliation: the live ledger is parked beside it (evidence,
 * like a parked split store), and the next migration run starts from the
 * snapshot's list, exactly as a full restore with a current-path ledger does.
 */
export async function adoptRestoredLegacyLedger(legacyLedger) {
  if (legacyLedger.status !== 'pending') {
    console.warn(`⚠️ Restore left the live migration ledger in place: the snapshot's ${LEGACY_APPLIED_LEDGER_RELPATH} is unreadable`);
    return legacyLedger;
  }
  const { current, legacy } = ledgerPaths(PATHS.data);
  // Confirmed on the transferred copy before the live ledger moves: parking it
  // and then failing would leave no ledger (or a broken one), which the next
  // boot reads as a fresh install: every migration re-runs and purge migrations
  // are disarmed.
  if (!await readMigrationLedger(legacy)) {
    throw new Error(`Restore transferred no readable ${LEGACY_APPLIED_LEDGER_RELPATH}; the live migration ledger was left unchanged`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const parkedAs = `${basename(current)}.pre-restore-${stamp}`;
  const parkedPath = join(dirname(current), parkedAs);
  const parked = await rename(current, parkedPath).then(
    () => true,
    error => { if (error.code === 'ENOENT') return false; throw error; },
  );
  try {
    await rename(legacy, current);
  } catch (error) {
    if (parked) {
      await rename(parkedPath, current).catch(rollbackError => {
        console.error(`❌ Restore could not roll back the live migration ledger from ${parkedAs}: ${rollbackError.code ?? 'unknown error'}`);
      });
    }
    throw error;
  }
  console.log(`📦 Restore adopted the snapshot's pre-May-2026 migration ledger${parked ? `; previous ledger parked as ${parkedAs}` : ''}`);
  return { status: 'adopted', parkedAs: parked ? parkedAs : null };
}

/**
 * Migrations the live install has applied that the snapshot's ledger lacks:
 * files a folder restore installs from that snapshot may predate them, and no
 * runner revisits a migration the live ledger already records. `null` means
 * unknown — the snapshot (or the live install) has no readable ledger.
 */
export async function migrationLedgerGap(srcDir) {
  const snapshotLedger = await readSnapshotMigrationLedger(srcDir);
  const liveLedger = snapshotLedger && await readMigrationLedger(ledgerPaths(PATHS.data).current);
  if (!snapshotLedger || !liveLedger) return null;
  const recorded = new Set(snapshotLedger);
  const names = liveLedger.filter(name => !recorded.has(name));
  return { count: names.length, names };
}

/**
 * The CoS config a restore of `scope` installs from a snapshot taken before the
 * #6182 split: such a snapshot has no cos/config.json and keeps the settings in
 * the `config` slice of cos/state.json. Null when the snapshot carries its own
 * config.json or the scope leaves cos/state.json alone.
 */
export async function snapshotLegacyCosConfig(srcDir, scope, filter) {
  if (scope && scope !== 'cos' && scope !== 'cos/state.json') return null;
  const cosDir = filter?.split('/')[0] ?? 'cos';
  const carriesConfigFile = await stat(join(srcDir, cosDir, 'config.json')).then(
    info => info.isFile(),
    error => { if (error.code === 'ENOENT') return false; throw error; },
  );
  if (carriesConfigFile) return null;
  const stateFile = scope === 'cos/state.json' ? filter : `${cosDir}/state.json`;
  const { ok, value } = await readJSONFileStrict(join(srcDir, stateFile), null, { logError: false });
  const config = ok ? value?.config : null;
  return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
}

/**
 * A snapshot taken before the #6182 split keeps the CoS config inside
 * state.json and carries no config.json. Restored over an upgraded install, the
 * live config.json is newer than the snapshot yet wins every read (and migration
 * 339 no-ops on its presence), so the restored settings were silently discarded
 * and then stripped by the next save. After a transfer that completed and
 * installed the snapshot's slice, move config.json aside, kept for manual
 * recovery and never deleted, so the first read of the config completes the split
 * from the restored slice.
 */
export async function supersedeConfigForRestoredLegacySlice(snapshotLegacyConfig) {
  const cosDir = join(PATHS.data, 'cos');
  const { ok, value } = await readJSONFileStrict(join(cosDir, 'state.json'), null, { logError: false });
  if (!ok || JSON.stringify(value?.config) !== JSON.stringify(snapshotLegacyConfig)) return;
  const parkedAs = `config.pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const parked = await rename(join(cosDir, 'config.json'), join(cosDir, parkedAs)).then(
    () => true,
    error => { if (error.code === 'ENOENT') return false; throw error; },
  );
  if (parked) console.log(`📦 Restored snapshot predates config.json; moved the newer CoS config aside to ${parkedAs}`);
}

/**
 * A folder restore keeps the live ledger, which already records migration 359, so a quota-burn plan
 * from before it would stay in a form nothing can run. The migration leaves a converted plan alone.
 */
export async function convertRestoredQuotaBurnPlan(scope) {
  if (scope && scope !== 'cos' && scope !== 'cos/quota-burn.json') return;
  const { default: migration } = await import('../../../scripts/migrations/359-quota-burn-task-references.js');
  await migration.up({ rootDir: dirname(PATHS.data) });
}
