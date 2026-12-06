/** Rehearse a bounded snapshot for the managed update and return only actionable diagnostic facts. */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { MAX_LOG_BYTES, MAX_POSE_BYTES, rehearseEidoverseLegacyWorld } from './eidoverseWorldScratchRehearsal.js';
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
  'source-changed': 'The selected world or its input files changed or could not be read as bounded regular files.',
  'scratch-cleanup-failed': 'Private rehearsal files could not be removed.',
  'scratch-world-changed': 'The dry run unexpectedly changed its input copies.',
  'report-invalid': 'The importer report did not match the versioned schema, hash or source.',
  'ownerless-save': 'The importer found no legacy owner and requires assigning ownership to a new account. Resolve ownership before conversion.',
  'report-missing': 'The importer produced no verifiable report without an ownership claim.',
  'importer-failed': 'The isolated importer failed before producing a verified result.',
  timeout: 'The isolated importer timed out.',
};

const stable = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
const optionalStat = path => lstat(path, { bigint: true }).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function copyInput(path, limit, optional) {
  const before = await optionalStat(path);
  if (!before && optional) return { path, before };
  if (!before?.isFile() || before.nlink !== 1n || before.size < 1n || before.size > limit) throw new Error('Invalid input');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!stable(before, await file.stat({ bigint: true }))) throw new Error('Input changed');
    const bytes = Buffer.alloc(Number(before.size));
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw new Error('Input shortened');
      pos += bytesRead;
    }
    if (!stable(before, await file.stat({ bigint: true }))) throw new Error('Input changed');
    return { path, before, bytes };
  } finally {
    await file.close();
  }
}

async function runSnapshot(selection, target, inspect) {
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
    if (!await currentSelection() || !stable(directory, await lstat(dir, { bigint: true }))) return changed;
    const result = await rehearseEidoverseLegacyWorld({ target, world, log: log.bytes, poses: poses.bytes });
    if (!await currentSelection() || !stable(directory, await lstat(dir, { bigint: true }))) return changed;
    for (const { path, before } of [log, poses]) {
      const after = await optionalStat(path);
      if (before ? !after || !stable(before, after) : after !== null) return changed;
    }
    return { ...result, targetCommit: target.commit };
  } catch {
    return changed;
  }
}

export async function prepareEidoverseUpdateRehearsal(app, selection, inspect, syncFork) {
  if (syncFork) return { reason: 'fork-sync-pending', message: 'The requested fork sync can change the deployment target. Its resulting commit must be known before rehearsal.' };
  const temp = await realpath(tmpdir()).catch(() => null);
  const repo = await realpath(app.repoPath).catch(() => null);
  if (!temp || !repo || [selection.worldsRoot, repo].some(path => path === temp || isPathInsideDir(path, temp))) {
    return { reason: 'unsafe-scratch', message: 'Choose a system temporary directory outside the save root and managed checkout before rehearsal.' };
  }
  const result = await withEidoverseUpgradeTarget(app.repoPath, target => runSnapshot(selection, target, inspect));
  const target = result.targetCommit ? `Target ${result.targetCommit}. ` : '';
  if (result.status === 'unavailable') {
    return { reason: result.reason, targetCommit: result.targetCommit, message: target + (reasons[result.reason] || 'The isolated importer could not verify the save.') };
  }
  const { old, projected, divergences, unparsed } = result.entries;
  const report = `Private rehearsal: ${old} source entries, ${projected} projected, ${divergences} divergences and ${unparsed} unparsed. `
    + `Owners without an account mapping in scratch: ${result.unmappedOwners}. `
    + (result.missingModelCount === null ? 'Asset counts unavailable. ' : `${result.missingModelCount} models absent from the scratch asset index. `);
  let blocker;
  if (result.status === 'refused') blocker = 'The importer refused the copied save.';
  else if (result.unmappedOwners) blocker = 'At least one legacy owner has no proven account in this rehearsal. Verify the original account bindings before accepting any role changes.';
  else if (unparsed || divergences) blocker = 'The copied source did not translate cleanly. Resolve its unparsed entries or replay differences.';
  else blocker = 'The importer cannot attest a founder. Applying requires account-bound review, a verified backup, a writer fence and isolated permission replay.';
  return { reason: result.status, targetCommit: result.targetCommit, message: target + report + blocker };
}
