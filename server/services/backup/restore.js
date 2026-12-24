/**
 * Check, preview and apply a snapshot file restore.
 *
 * A running PortOS only previews a restore and checks one before it is staged (restoreStaging.js).
 * bootRestore.js applies it while PortOS starts, before any store has loaded its file, so nothing here
 * may import a store: the copy would then replace files that this process already holds in memory.
 */

import { randomUUID } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, PATHS, sha256File } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isSafeSubdirFilter } from '../../lib/sharedSchemas.js';
import { BRANCH_POLICY_REVISION_FILE } from '../../lib/cos/branchPolicyArchiveRows.js';
import { acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { BRAIN_STORE_SCHEMA_VERSION } from '../brain/brainEvents.js';
import {
  convertRestoredLegacySplitStores, describeLegacySplitStores, hasUnrestorableScopedInbox, snapshotLegacySplitStores,
} from '../backupLegacyStores.js';
import { assertExplicitSnapshotSourceSafe, assertSnapshotRestorable, resolveSnapshotPath, withSnapshotRead } from './snapshots.js';
import {
  IDENTITY_FILE, OS_METADATA_RSYNC_EXCLUDES, PRIVATE_DIRECTORY_RSYNC_EXCLUDE,
  RESTORE_CREDENTIAL_RSYNC_EXCLUDES, RESTORE_PRESERVED_RSYNC_EXCLUDES, restoreScopeIsPreservedFile, restoreScopeTouchesDirectory,
} from './excludes.js';
import { runRsync } from './rsync.js';
import { readSnapshotCredentials, scopeTouchesPrivateDirectory, transferWithCredentials } from './restoreCredentials.js';
import { planRestoreTypeConflicts, removeRestoreTypeConflicts } from './restoreTypeConflicts.js';
import {
  resolveIdentityRestore, identityChangedError, verifySnapshotFiles, restoreIdleTimeoutMs, snapshotFilterSpelling, transferWithIdentityFence,
} from './restoreVerify.js';
import {
  adoptRestoredLegacyLedger, convertRestoredQuotaBurnPlan, migrationLedgerGap, readSnapshotMigrationLedger, snapshotLegacyCosConfig,
  snapshotLegacyLedger, supersedeConfigForRestoredLegacySlice,
} from './restoreMigrations.js';

/**
 * Preview (`dryRun`, the default) or apply a restore of a snapshot into PATHS.data.
 * Apply only while PortOS starts: a loaded store would write its old records over the restored file.
 * @param {string} destPath - Path to external drive backup root
 * @param {string} snapshotId - Snapshot ID to restore
 * @param {object} options
 * @param {boolean} [options.dryRun=true] - If true, do not write any files
 * @param {string|null} [options.subdirFilter=null] - Limit restore to a subdirectory
 * @param {boolean} [options.adoptIdentity=false] - Install a snapshot's different
 *   federation identity (instances.json) over the live one; only for replacing a
 *   retired machine. Without it the live identity is preserved (`identityPreserved`).
 * @param {string|null} [options.expectedManifest] - The `manifestSha256` checkRestore
 *   returned: refuse a snapshot whose manifest is a different one now.
 */
export function restoreSnapshot(destPath, snapshotId, { dryRun = true, ...options } = {}) {
  // The step that applies a restore runs before the server admits any work, and a
  // reservation of a start that is killed would block updates until someone clears it.
  if (!dryRun) return withRestorePlan(destPath, snapshotId, options, applyRestore);
  return whileServing(snapshotId, () => withRestorePlan(destPath, snapshotId, options, previewRestore));
}

/**
 * Run every check of a restore without the comparison of the live files, for the
 * request that a start of PortOS will apply. Resolves the scope and the manifest checked.
 */
export function checkRestore(destPath, snapshotId, options) {
  return whileServing(snapshotId, () => withRestorePlan(destPath, snapshotId, options, async plan => {
    await planRestoreTypeConflicts(plan.srcDir, PATHS.data, plan.filter);
    return { subdirFilter: plan.subdirFilter, manifestSha256: plan.manifestSha256 };
  }));
}

const whileServing = (snapshotId, work) => maintenance.run('backup', `restore:${String(snapshotId).slice(0, 240)}`, work);

async function withRestorePlan(destPath, snapshotId, { subdirFilter: requestedFilter = null, source, adoptIdentity = false, expectedManifest }, use) {
  // Canonicalize once: manifest selection, the inventory and the rsync include
  // chain each spell the filter differently, so `brain/` or `./brain` would
  // select nothing yet verify clean. An all-dot/empty filter means no filter.
  const subdirFilter = typeof requestedFilter === 'string'
    ? requestedFilter.split('/').filter(part => part && part !== '.').join('/') || null
    : requestedFilter;
  const resolved = resolveSnapshotPath(destPath, snapshotId, source);
  await assertExplicitSnapshotSourceSafe(resolved, snapshotId);

  // Defense-in-depth for non-route callers (the route already validates via
  // subdirFilterSchema). subdirFilter is interpolated into an rsync include arg,
  // so a `*` would override the filter chain (restoring everything) and `..`
  // would traverse out of the snapshot subdir. Reuse the same predicate the
  // schema does so the two can't drift — see issue #1822.
  if (requestedFilter != null && (String(requestedFilter).startsWith('/') || (subdirFilter != null && !isSafeSubdirFilter(subdirFilter)))) {
    throw new Error(`Invalid subdirFilter: ${requestedFilter}`);
  }
  // Refused for previews too, before any verification or transfer, so a preview
  // never promises a restore that execution would silently skip.
  if (restoreScopeIsPreservedFile(subdirFilter)) {
    throw new ServerError(
      'The selected path is machine-local authority, recovery data or unpublished scratch and is excluded from restore. Select a backed-up application record or directory. Reconcile local authority and unresolved owners on this machine (see docs/STORAGE.md#workflow-maintenance-journal).',
      { status: 400, code: 'BACKUP_RESTORE_MACHINE_LOCAL' },
    );
  }

  // Hold the source from before the restorability and integrity preflight
  // until rsync has closed, so neither explicit deletion nor retention can
  // remove verified bytes while rsync still reads them (#10898).
  return withSnapshotRead(resolved.snapshotDir, snapshotId, async () =>
    use(await planRestore(resolved, snapshotId, { subdirFilter, adoptIdentity: adoptIdentity === true, expectedManifest })));
}

const readManifestHash = snapshotDir => sha256File(join(snapshotDir, 'manifest.json')).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function planRestore({ snapshotDir, currentSource }, snapshotId, { subdirFilter, adoptIdentity, expectedManifest }) {
  await assertSnapshotRestorable(snapshotDir, snapshotId, currentSource);
  const manifestSha256 = await readManifestHash(snapshotDir);
  if (expectedManifest !== undefined && expectedManifest !== manifestSha256) {
    throw new ServerError(
      `Snapshot ${snapshotId} changed after you confirmed the restore: it has a different integrity manifest.`,
      { status: 409, code: 'BACKUP_RESTORE_SNAPSHOT_CHANGED' },
    );
  }
  const srcDir = join(snapshotDir, 'data');
  // Older snapshots stored media collections in one JSON file. The folder
  // alias remains useful for those snapshots, but the file must be the scope
  // verified and transferred so conversion 059 receives the restored bytes.
  let effectiveFilter = await snapshotFilterSpelling(srcDir, subdirFilter);
  if (effectiveFilter === 'media-collections') {
    const [legacyFile, currentDirectory] = await Promise.all([
      lstat(join(srcDir, 'media-collections.json')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)),
      lstat(join(srcDir, 'media-collections')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)),
    ]);
    if (legacyFile?.isFile() && !currentDirectory) effectiveFilter = 'media-collections.json';
  }

  // Run the preflight independently for preview and execution. A preview is an
  // aid to confirmation, not an integrity lease: snapshot bytes may change
  // between requests, especially on removable or network-backed destinations.
  const credentials = await readSnapshotCredentials(srcDir, subdirFilter);
  // Decide adoption from the same bytes integrity verification and publication
  // use. The identity fence rechecks the live side against those staged bytes.
  const snapshotIdentity = credentials.get(IDENTITY_FILE);
  const identity = await resolveIdentityRestore(snapshotIdentity, adoptIdentity);
  if (!identity.installs) credentials.delete(IDENTITY_FILE);
  const { verification, restoresCosFiles } = await verifySnapshotFiles(snapshotDir, srcDir, snapshotId, effectiveFilter, { preserveIdentity: !identity.installs, credentials });
  // A full restore installs the snapshot's ledger too, so the next boot re-runs
  // whatever it lacks; only a folder restore can leave restored files behind
  // migrations the live ledger already records.
  const ledgerGap = effectiveFilter ? await migrationLedgerGap(srcDir) : undefined;
  // Split migrations gate on their output, so neither ledger re-runs them over
  // a restored monolith; restore converts those stores itself (#12626). A full
  // restore installs the snapshot's ledger, so the migrations it lacks before a
  // split are replayed with that split, in order (#12813).
  const installedLedger = effectiveFilter ? null : await readSnapshotMigrationLedger(srcDir);
  const legacyStores = await snapshotLegacySplitStores(srcDir, effectiveFilter, { ledger: installedLedger });
  if (await hasUnrestorableScopedInbox(srcDir, effectiveFilter, legacyStores, BRAIN_STORE_SCHEMA_VERSION)) {
    throw new ServerError(
      'The selected scope contains brain/inbox_log.jsonl without a usable newer Brain inbox. '
      + 'A scoped restore keeps the live migration ledger, so it cannot convert these captures. '
      + 'If the snapshot has a readable ledger with migrations 081 and 200 pending, preview a full file restore to replay them in order. '
      + 'For a scoped recovery, upgrade a disposable copy of the snapshot first, then restore from a fresh snapshot of that copy.',
      { status: 409, code: 'BACKUP_RESTORE_LEGACY_BRAIN_INBOX' },
    );
  }
  const legacyLedger = await snapshotLegacyLedger(srcDir, effectiveFilter);

  // Restore must compare destination bytes even when size and mtime match.
  // Rsync's default quick-check would otherwise report a successful no-op for
  // equal-length edits that retain the snapshot timestamp.
  //
  // `-ii` is what keeps that affordable. `--checksum` makes rsync digest BOTH
  // copies of every file in scope, and a file that turns out to match emits
  // nothing under plain `--itemize-changes`/`--progress` — those report only
  // transferring files. A preview of a large unchanged tree therefore runs
  // silent for as long as the digest takes, and runRsync's idle watchdog
  // (BACKUP_PROCESS_IDLE_TIMEOUT_MS) SIGKILLs a perfectly healthy restore.
  // Doubling itemize makes rsync report unchanged entries too (`.f <path>`),
  // one line per file digested, which is what keeps the watchdog fed. The
  // changed-file count runRsync returns skips unchanged entries.
  //
  // It must be the SHORT `-ii`, and it is deliberately not `--info=progress2`:
  // macOS ships openrsync, where the long `--itemize-changes` does NOT stack
  // when repeated and `--info=progress2` is rejected outright as an unknown
  // option (it arrived in rsync 3.1). `-ii` behaves identically on openrsync
  // and rsync 3.x, so no version probe is needed. See issue #7299.
  //
  // Before the include chain below: rsync takes the FIRST matching rule, so an
  // exclude placed after `--include=/<filter>/***` would never be consulted.
  // The inventory skips preserved paths. Credential records stay in the
  // inventory and are excluded here because they have their own writer.
  const flags = ['-ii', '--checksum', ...OS_METADATA_RSYNC_EXCLUDES, ...RESTORE_PRESERVED_RSYNC_EXCLUDES,
    ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES,
    // The directory-wide include for a selective restore also matches parent
    // metadata. Keep private directory permissions outside unrelated scopes.
    ...(!scopeTouchesPrivateDirectory(effectiveFilter) ? [PRIVATE_DIRECTORY_RSYNC_EXCLUDE] : [])];
  if (effectiveFilter) {
    // Anchored with a leading `/` — rsync matches an unanchored pattern against
    // the END of every path, so a bare `youtube/***` would also restore
    // `data/brain/youtube/**` over live files the user never selected. The
    // integrity preflight above scopes itself to `data/<filter>/**` only, so an
    // unanchored transfer overwrites bytes it never verified.
    // Exact files need their own rule: rsync 3 excludes a file from the directory-only /*** pattern.
    const parts = effectiveFilter.split('/');
    for (let i = 1; i < parts.length; i++) flags.push(`--include=/${parts.slice(0, i).join('/')}/`);
    flags.push(`--include=/${effectiveFilter}`);
    flags.push(`--include=/${effectiveFilter}/***`);
    flags.push('--exclude=*');
  }

  // The preflight just walked the scope, so its largest file is free — one
  // file whose digest outlasts the default deadline emits no `-ii` heartbeat
  // until it finishes (#7302), so this restore's idle floor scales to it.
  const idleTimeoutMs = restoreIdleTimeoutMs(verification.largestFileBytes);
  return {
    snapshotId, srcDir, subdirFilter, filter: effectiveFilter, manifestSha256, verification, restoresCosFiles, flags, idleTimeoutMs,
    credentials, identity, legacyStores, legacyLedger, ledgerGap, migratesOnStart: installedLedger !== null,
    readIdentity: () => resolveIdentityRestore(snapshotIdentity, adoptIdentity),
  };
}

const restoreReport = (plan, { changedFiles, typeConflicts, restoredLegacy, restoredLegacyLedger, dryRun }) => ({
  dryRun,
  snapshotId: plan.snapshotId,
  subdirFilter: plan.subdirFilter,
  changedFiles,
  verification: plan.verification,
  ...(typeConflicts.length > 0 && { typeConflicts: typeConflicts.map(({ finding }) => finding) }),
  ...(plan.ledgerGap !== undefined && { ledgerGap: plan.ledgerGap }),
  ...(restoredLegacy.stores.length > 0 && { restoredLegacyStores: restoredLegacy.stores }),
  ...(restoredLegacy.migrations && { restoredLegacyMigrations: restoredLegacy.migrations }),
  ...(restoredLegacyLedger && { restoredLegacyLedger }),
  ...(plan.identity.preserved && { identityPreserved: plan.identity.preserved }),
  ...(plan.identity.adopted && { identityAdopted: plan.identity.adopted }),
});

async function previewRestore(plan) {
  const { srcDir, filter, credentials, idleTimeoutMs } = plan;
  const typeConflicts = await planRestoreTypeConflicts(srcDir, PATHS.data, filter);
  // GNU rsync needs --force to model a non-empty directory replacement even in
  // dry-run mode. A real transfer removes only the checked paths.
  const flags = [...plan.flags, '--dry-run', ...(typeConflicts.length ? ['--force'] : [])];
  const changedFiles = await transferWithCredentials(credentials, PATHS.data,
    () => runRsync(srcDir, PATHS.data, flags, { idleTimeoutMs }), { dryRun: true, scope: filter });
  return restoreReport(plan, {
    changedFiles, typeConflicts, restoredLegacy: describeLegacySplitStores(plan.legacyStores), restoredLegacyLedger: plan.legacyLedger, dryRun: true,
  });
}

// PostgreSQL keeps a lookup table of the policies in the CoS archive, bound to the archive index
// and this revision. A new revision makes the next reader rebuild it from the restored files.
async function renewArchivePolicyRevision() {
  const agentsDir = join(PATHS.data, 'cos', 'agents');
  if (await stat(join(agentsDir, 'index.json')).catch(() => null)) {
    await atomicWrite(join(agentsDir, BRANCH_POLICY_REVISION_FILE), randomUUID());
  }
}

async function applyRestore(plan) {
  const { snapshotId, srcDir, filter, credentials, identity, idleTimeoutMs } = plan;
  const scope = filter?.toLowerCase();
  console.log(`💾 Restore starting: snapshot ${snapshotId}${filter ? ` (filter ${filter})` : ''}`);
  const legacyCosConfig = await snapshotLegacyCosConfig(srcDir, scope, filter);
  // The CoS runner is another process and keeps its agents over a restart. The
  // cut waits for the files it is writing and holds new ones until the copy ends.
  const releaseSnapshotCut = await acquireBackupSnapshotCut({ purpose: 'restore' });
  let writing = false;
  try {
    try {
      if (scope === 'cos' || restoreScopeTouchesDirectory(scope, 'cos/agents')) await renewArchivePolicyRevision();
      let typeConflicts = [];
      const changedFiles = await transferWithIdentityFence({
        installsIdentity: identity.installs,
        assertIdentityUnchanged: async () => {
          if (JSON.stringify(await plan.readIdentity()) !== JSON.stringify(identity)) throw identityChangedError();
        },
        transferFiles: async () => {
          typeConflicts = await planRestoreTypeConflicts(srcDir, PATHS.data, filter);
          writing = true;
          return transferWithCredentials(credentials, PATHS.data, async () => {
            await removeRestoreTypeConflicts(PATHS.data, typeConflicts);
            return runRsync(srcDir, PATHS.data, plan.flags, { idleTimeoutMs });
          }, { dryRun: false, scope: filter });
        },
      });
      if (plan.restoresCosFiles) await markRestoredMind(plan, scope);
      // Conversion moves live stores aside, so it runs only after a complete copy. It
      // follows ledger adoption, so a replay reads the ledger this start will read.
      const restoredLegacyLedger = plan.legacyLedger && await adoptRestoredLegacyLedger(plan.legacyLedger);
      const restoredLegacy = await convertRestoredLegacySplitStores(plan.legacyStores);
      if (legacyCosConfig) await supersedeConfigForRestoredLegacySlice(legacyCosConfig);
      // Otherwise the migrations of this start convert the plan, in their order.
      if (!plan.migratesOnStart) await convertRestoredQuotaBurnPlan(scope);
      console.log(`💾 Restore complete: snapshot ${snapshotId}, ${changedFiles.length} files changed`);
      return restoreReport(plan, { changedFiles, typeConflicts, restoredLegacy, restoredLegacyLedger, dryRun: false });
    } finally {
      releaseSnapshotCut();
    }
  } catch (error) {
    if (!writing || error.beforeTransfer) throw error;
    throw Object.assign(new Error(
      `${error.message}. Some files may already have been overwritten because file restore is not transactional.`, { cause: error },
    ), { partial: true, ...(error.code && { code: error.code }) });
  }
}

// The restored Persistent Mind history ends at the snapshot. Say so in it before the mind reads it.
async function markRestoredMind({ snapshotId }, scope) {
  const { appendMindEvent } = await import('../agent/agentRunEventLog.js');
  const marker = await appendMindEvent({
    kind: 'mind.checkpoint.restored',
    data: { snapshotId, scope: scope ? 'data/cos' : 'data' },
  });
  if (!marker.appended && !marker.duplicate) {
    throw new Error('The Persistent Mind checkpoint marker could not be recorded', { cause: new Error(marker.error) });
  }
}
