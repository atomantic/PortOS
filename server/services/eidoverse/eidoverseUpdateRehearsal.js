/** Rehearse a bounded snapshot for the managed update and return only actionable diagnostic facts. */
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { MAX_LOG_BYTES, MAX_POSE_BYTES, rehearseEidoverseLegacyWorld } from './eidoverseWorldScratchRehearsal.js';
import { copyInput, optionalStat, stableInput } from './eidoverseRehearsalInput.js';
import { withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';

const reasons = {
  'unknown-target': 'The configured deployment branch could not be resolved to one immutable commit.',
  'unreviewed-origin': 'The configured origin has no reviewed rehearsal importer.',
  'unreviewed-target': 'The deployment commit has no reviewed rehearsal importer.',
  'checkout-unverified': 'The managed checkout is dirty, on a different branch, or cannot prove a fast-forward to the target.',
  'stage-failed': 'The reviewed target could not be staged in a clean private checkout.',
  'target-changed': 'The staged checkout or the advertised deployment target changed during rehearsal.',
  'unsupported-platform': 'The rehearsal adapter has no verified Windows runtime.',
  'git-unavailable': 'Git is unavailable for target verification.',
  'bun-unavailable': 'Bun is unavailable for the reviewed importer.',
  'asset-roots': 'The model directories do not resolve to unambiguous managed deployment paths.',
  'asset-input': 'A referenced original model is unsafe, invalid, or exceeds the private rehearsal limits.',
  'asset-changed': 'The model inputs or deployment paths changed during the rehearsal.',
  'asset-report': 'The importer could not verify the model inventory against the copied originals.',
  'source-changed': 'The selected world or its input files changed or could not be read as bounded regular files.',
  'scratch-cleanup-failed': 'Private rehearsal files could not be removed.',
  'scratch-world-changed': 'The dry run unexpectedly changed its input copies.',
  'report-invalid': 'The importer report did not match the versioned schema, hash or source.',
  'ownerless-save': 'The importer found no legacy owner and requires assigning ownership to a new account. Resolve ownership before conversion.',
  'report-missing': 'The importer produced no verifiable report without an ownership claim.',
  'importer-failed': 'The isolated importer failed before producing a verified result.',
  timeout: 'The isolated importer timed out.',
};

async function runSnapshot(app, selection, target, inspect) {
  const { worldsRoot, world } = selection;
  const dir = join(worldsRoot, world);
  const changed = { status: 'unavailable', reason: 'source-changed', targetCommit: target.commit };
  try {
    const currentSelection = async () => {
      const { rehearsal } = await inspect();
      return rehearsal.status === 'legacy-candidate' && rehearsal.world === world
        && rehearsal.worldsRoot === worldsRoot && await realpath(dir) === dir;
    };
    if (!await currentSelection()) return changed;
    const directory = await lstat(dir, { bigint: true });
    const log = await copyInput(join(dir, 'log.jsonl'), MAX_LOG_BYTES, false);
    const poses = await copyInput(join(dir, 'poses.json'), MAX_POSE_BYTES, true);
    if (!await currentSelection() || !stableInput(directory, await lstat(dir, { bigint: true }))) return changed;
    const result = await rehearseEidoverseLegacyWorld({ target, world, log: log.bytes, poses: poses.bytes }, { assetApp: app });
    if (!await currentSelection() || !stableInput(directory, await lstat(dir, { bigint: true }))) return changed;
    for (const { path, before } of [log, poses]) {
      const after = await optionalStat(path);
      if (before ? !after || !stableInput(before, after) : after !== null) return changed;
    }
    return { ...result, targetCommit: target.commit };
  } catch {
    return changed;
  }
}

export async function prepareEidoverseUpdateRehearsal(app, selection, inspect, syncFork, { recover = false, session } = {}) {
  if (syncFork) return { reason: 'fork-sync-pending', message: 'The requested fork sync can change the deployment target. Its resulting commit must be known before rehearsal.' };
  const temp = await realpath(tmpdir()).catch(() => null);
  const repo = await realpath(app.repoPath).catch(() => null);
  const companions = await Promise.all((app.companionRepoPaths || []).map(path => realpath(path).catch(() => null)));
  if (!temp || !repo || [selection.worldsRoot, repo, ...companions].some(path => path === temp || isPathInsideDir(path, temp))) {
    return { reason: 'unsafe-scratch', message: 'Choose a system temporary directory outside the save root and managed checkout before rehearsal.' };
  }
  const result = await withEidoverseUpgradeTarget(app.repoPath, async target => {
    const rehearsal = await runSnapshot(app, selection, target, inspect);
    if (!recover || rehearsal.status !== 'rehearsed' || (rehearsal.originalModels && rehearsal.missingModelCount > 0)) return rehearsal;
    const { prepareManagedRecovery } = await import('./eidoverseManagedRecovery.js');
    const recovery = await prepareManagedRecovery(app, selection, target, rehearsal, session);
    return { ...recovery, targetCommit: target.commit };
  });
  if (result.status === 'ready') return result;
  const target = result.targetCommit ? `Target ${result.targetCommit}. ` : '';
  if (result.status === 'unavailable') {
    const detail = result.detail ? ` ${result.detail}` : '';
    return { reason: result.reason, targetCommit: result.targetCommit, message: target + (result.message || reasons[result.reason] || 'The isolated importer could not verify the save.') + detail };
  }
  const { old, projected, divergences, unparsed } = result.entries;
  const report = `Private rehearsal: ${old} source entries, ${projected} projected, ${divergences} divergences and ${unparsed} unparsed. `
    + `Owners without an account mapping in scratch: ${result.unmappedOwners}. `
    + (result.originalModels
      ? `Referenced original models verified: ${result.originalModels.verified} of ${result.originalModels.requested}. Missing: ${result.missingModelCount}. `
      : 'Original model bytes were not verified. ');
  let blocker;
  if (result.status === 'refused') blocker = 'The importer refused the copied save.';
  else if (result.originalModels && result.missingModelCount > 0) blocker = 'Restore the missing referenced originals to the managed model directories before conversion.';
  else if (result.unmappedOwners) blocker = 'At least one legacy owner has no proven account in this rehearsal. Verify the original account bindings before accepting any role changes.';
  else if (unparsed || divergences) blocker = 'The copied source did not translate cleanly. Resolve its unparsed entries or replay differences.';
  else blocker = 'The importer cannot attest a founder. Applying requires account-bound review, a verified backup, a writer fence and isolated permission replay.';
  return { reason: result.status, targetCommit: result.targetCommit, message: target + report + blocker };
}
