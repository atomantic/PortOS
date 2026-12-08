/** Use only the reviewed Worlds CLI; PortOS never assigns a legacy world owner. */
import { lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
import { ServerError } from '../../lib/errorHandler.js';
import { dataPath } from '../../lib/fileUtils.js';
import { sha256File } from '../../lib/fileCore.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { configuredEidoverseDirectories, inspectEidoverseWorldSaves, readSelectedEidoverseWorld } from './eidoverseWorldUpgradePreflight.js';
import { eidoverseRecoveryHeld, hasEidoverseRecoveryHold, holdEidoverseRecovery } from './eidoverseRecoveryFence.js';
import { MANAGED_RECOVERY_COMMIT, withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';

const TAG = 'managed-recovery-json ';
const SHA256 = /^[a-f0-9]{64}$/;
const SESSION = /^[a-f0-9]{64}$/;
const SCOPED_RESIDENT = /^portos-resident-1\.[a-f0-9]{64}$/;
const TIMEOUT = 5 * 60_000;
const refused = (reason, message) => ({ status: 'unavailable', reason, message });

export async function recoveryPaths(app, selection) {
  const one = async (variable, fallback) => {
    const dirs = await configuredEidoverseDirectories(app, process.env[variable], variable, fallback);
    if (dirs.length !== 1) throw new Error('Ambiguous Eidoverse environment');
    return dirs[0];
  };
  const [root, sessions, opt, library, patches] = await Promise.all([
    one('WORLDS_DIR', 'worlds'),
    one('SESSIONS_PATH', await one('HN_SESSIONS_FILE', '.sessions.json')),
    one('OPT_DIR', 'assets/opt'),
    one('EIDOVERSE_DIR', '../eidoverse-video'),
    one('PATCH_DIR', 'patched'),
  ]);
  const canonicalRoot = await realpath(root);
  if (canonicalRoot !== selection.worldsRoot || !((await lstat(root)).isDirectory())) throw new Error('World root changed');
  if (opt !== resolve(app.repoPath, 'assets/opt') || patches !== resolve(app.repoPath, 'patched')
    || !app.companionRepoPaths?.some(path => resolve(path) === library)) throw new Error('Unsupported asset directories');
  return { WORLDS_DIR: canonicalRoot, SESSIONS_PATH: sessions, OPT_DIR: opt, EIDOVERSE_DIR: library, PATCH_DIR: patches };
}

// `proof` is stdin only. Callers pass an account or a credential there; this
// function never logs, returns, or puts that text on argv or in the environment.
export async function runManagedCli(target, paths, verb, world, proof, backups, { command = 'managed-recovery', tag = TAG } = {}) {
  const scratch = dirname(target.checkout);
  const env = {
    ...paths, BACKUPS_DIR: backups, HOME: scratch, TMPDIR: scratch, PATH: dirname(target.git),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'no-config'),
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    AGENT_TOKENS_PATH: join(scratch, 'no-legacy-agent-tokens.json'),
    BUN_INSTALL_CACHE_DIR: join(scratch, 'bun-cache'),
  };
  const result = await bufferedSpawn(target.bun, [
    '--no-env-file', '--no-install', join(target.checkout, 'tools', 'world.ts'), command, verb,
    ...(world ? [world] : []),
  ], { cwd: scratch, env: withSpawnCwdEnv(env, scratch), shell: false, processGroup: true, timeoutMs: TIMEOUT, ...(proof ? { stdin: JSON.stringify(proof) } : {}) });
  if (result.timedOut || result.aborted) return null;
  const rows = result.stdout.split(/\r?\n/).filter(row => row.startsWith(tag));
  if (rows.length !== 1) return null;
  try {
    const receipt = JSON.parse(rows[0].slice(tag.length));
    // Exit 2 is the identity CLI's incomplete apply. The process code overwrites
    // a receipt `code` string; keep that string for the caller that needs it.
    if (receipt?.v !== 1 || ![0, 1, 2].includes(result.code)) return null;
    const runtimeCode = typeof receipt.code === 'string' ? receipt.code : undefined;
    return { ...receipt, ok: result.success === true, code: result.code, ...(runtimeCode ? { runtimeCode } : {}) };
  } catch { return null; }
}

function recoveryRefusal(receipt) {
  const reason = receipt?.ok === false && receipt.status === 'refused' ? receipt.reason : '';
  if (typeof reason === 'string' && /no verified account binding/i.test(reason)) {
    return refused('ownership-unbound', 'An existing owner has no account binding. Recovery will not infer or change ownership.');
  }
  if (typeof reason === 'string' && /does not prove an existing bound owner|No current Worlds credential/.test(reason)) {
    return refused('owner-proof', 'Sign in to Eidoverse as an existing world owner in this browser, reload PortOS, and retry.');
  }
  return refused('managed-review-refused', 'The reviewed Worlds importer could not verify a clean, ownership-preserving conversion.');
}

function matchesSource(actual, expected) {
  return actual?.file === 'log.jsonl' && actual.size === expected.size && actual.sha256 === expected.sha256
    && actual.unparsedLines === 0
    && (expected.poses ? actual.poses?.size === expected.poses.size && actual.poses?.sha256 === expected.poses.sha256
      : actual.poses === null);
}

const sourcePin = rehearsal => ({ ...rehearsal.source, poses: rehearsal.poses ?? null });

export async function prepareManagedRecovery(app, selection, target, rehearsal, session) {
  if (target.commit !== MANAGED_RECOVERY_COMMIT || !target.branch) return refused('unsupported-contract', 'This deployment does not yet publish the reviewed managed-recovery contract.');
  if (rehearsal.entries?.unparsed !== 0 || rehearsal.entries?.divergences !== 0 || !rehearsal.originalModels
    || rehearsal.originalModels.requested !== rehearsal.originalModels.verified
    || rehearsal.missingModelCount !== 0 || !SHA256.test(rehearsal.source?.sha256)) {
    return refused('unverified-rehearsal', 'The copied save or its referenced originals did not verify; no conversion was attempted.');
  }
  const credential = SESSION.test(session ?? '') ? { session } : (() => {
    const agentToken = readEidoverseResidentCredential('agent', process.env, undefined, selection.world);
    return SCOPED_RESIDENT.test(agentToken ?? '') ? { agentToken } : null;
  })();
  if (!credential) return recoveryRefusal({ ok: false, status: 'refused', reason: 'No current Worlds credential' });

  const paths = await recoveryPaths(app, selection).catch(() => null);
  if (!paths) return refused('unsupported-environment', 'World, model or session paths could not be matched to the managed Eidoverse deployment.');
  const descriptor = await runManagedCli(target, paths, 'describe', null, null, join(dirname(target.checkout), 'unused-backups'));
  if (!descriptor?.ok || descriptor.status !== 'available' || descriptor.review !== 'existing-world-owner'
    || descriptor.apply !== 'exclusive-local-root' || descriptor.verification !== 'eager-replay' || descriptor.credentials !== 'stdin') {
    return refused('unsupported-contract', 'The managed-recovery CLI did not advertise the reviewed contract.');
  }
  const review = await runManagedCli(target, paths, 'review', selection.world, credential, join(dirname(target.checkout), 'unused-backups'));
  const source = sourcePin(rehearsal);
  if (!review?.ok || review.status !== 'reviewed' || review.world !== selection.world
    || review.target !== `git:sha1:${target.commit}` || !SHA256.test(review.approval ?? '') || !matchesSource(review.source, source)
    || review.report?.founderKey !== null || review.report?.ownerWarning || Object.hasOwn(review.report ?? {}, 'claim')
    || review.report?.models?.unhashed?.length !== 0 || review.report.models.hashed !== rehearsal.originalModels.verified) return recoveryRefusal(review);

  // In-memory only. Nothing in this plan is emitted as a progress event or history record.
  const { world, worldsRoot } = selection;
  return {
    status: 'ready',
    plan: { world, worldsRoot, paths, commit: target.commit, branch: target.branch, source, approval: review.approval, credential },
  };
}

async function privateBackupDirectory(worldsRoot) {
  const directory = dataPath('eidoverse', 'managed-recovery-backups');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  const root = await lstat(directory);
  if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077)
    || canonical === worldsRoot || isPathInsideDir(worldsRoot, canonical)) throw new Error('Unsafe backup directory');
  return realpath(await mkdtemp(join(canonical, 'update-')));
}

async function verifiedApply(receipt, plan, backups) {
  if (!receipt?.ok || receipt.status !== 'applied' || receipt.world !== plan.world || receipt.target !== `git:sha1:${plan.commit}`
    || !matchesSource(receipt.source, plan.source) || receipt.replay?.role !== 'owner'
    || !Number.isSafeInteger(receipt.replay.ownerCount) || receipt.replay.ownerCount < 1
    || typeof receipt.backup !== 'string' || dirname(receipt.backup) !== backups) return false;
  const log = join(receipt.backup, 'log.jsonl');
  return await realpath(receipt.backup) === receipt.backup && (await lstat(log)).isFile()
    && (await lstat(log)).size === plan.source.size && await sha256File(log) === plan.source.sha256;
}

export async function applyEidoverseManagedRecovery(app, plan, stopWriter, { inspect = inspectEidoverseWorldSaves, backupDirectory = privateBackupDirectory, readSelection = readSelectedEidoverseWorld } = {}) {
  const result = await withEidoverseUpgradeTarget(app.repoPath, async target => {
    const { rehearsal: selection } = await inspect(app);
    if (selection.status !== 'legacy-candidate' || selection.world !== plan.world || selection.worldsRoot !== plan.worldsRoot
      || JSON.stringify(await recoveryPaths(app, selection)) !== JSON.stringify(plan.paths)) return refused('changed-selection');
    const backups = await backupDirectory(plan.worldsRoot);
    const release = await holdEidoverseRecovery(plan.worldsRoot);
    if (!await stopWriter().catch(() => false)) {
      await release();
      return refused('writer-not-stopped');
    }
    const currentOwnerTarget = await readSelection().catch(() => null);
    const currentPaths = await recoveryPaths(app, selection).catch(() => null);
    if (currentOwnerTarget !== plan.world || JSON.stringify(currentPaths) !== JSON.stringify(plan.paths)) {
      await release();
      return refused('changed-selection');
    }
    const receipt = await runManagedCli(target, plan.paths, 'apply', plan.world, { ...plan.credential, approved: plan.approval }, backups);
    if (await verifiedApply(receipt, plan, backups)) {
      await release();
      return { status: 'applied' };
    }
    // These are the only exit/receipt combinations the reviewed CLI says left
    // the original intact. Independently check it before withdrawing our hold.
    if (receipt?.code === 1 && ['refused', 'rolled-back'].includes(receipt.status)) {
      const log = join(plan.worldsRoot, plan.world, 'log.jsonl');
      if ((await lstat(log)).isFile() && await sha256File(log) === plan.source.sha256) {
        await release();
        return refused(receipt.status);
      }
    }
    return refused('ambiguous');
  }, { expectedCommit: plan.commit });
  if (result.status === 'applied') return;
  if (await hasEidoverseRecoveryHold(plan.worldsRoot)) {
    throw eidoverseRecoveryHeld();
  }
  throw new ServerError(result.reason === 'writer-not-stopped'
    ? 'Could not confirm all managed Eidoverse writers stopped. No conversion was attempted.'
    : 'Eidoverse recovery did not complete. No verified conversion was available to start. Use Resolve with agent to inspect the update.',
  { status: 409, code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED' });
}
