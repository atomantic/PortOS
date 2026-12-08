/** Reclaim an unbound imported Eidoverse owner for the configured human, via the pinned managed-identity CLI. */
// Review runs while the sequencer is up. Apply runs only after the recovery
// fence is held and the writer is confirmed stopped, then the fence is released
// and the runtime restarted. The typed-name account is stdin for that CLI and
// is never logged, returned, or placed on argv. Receipts are not copied out:
// a success is the display name, whether a recordless identity was released,
// and the resident grant summary.
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createMutex } from '../../lib/asyncMutex.js';
import { EIDOVERSE_PORT } from '../../lib/eidoverse/eidoversePort.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getAllApps } from '../apps.js';
import { findManagedApp } from './eidoverse.js';
import { typedNameAccount } from './eidoverseImportedOwner.js';
import { restartEidoverseProcess } from './eidoverseLaunch.js';
import { recoveryPaths, runManagedCli } from './eidoverseManagedRecovery.js';
import { holdEidoverseRecovery } from './eidoverseRecoveryFence.js';
import { reconcileManagedResident } from './eidoverseResidentOwnerGrant.js';
import { MANAGED_RECOVERY_COMMIT, withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';
import { readEidoverseWorldConfig } from './eidoverseWorldConnection.js';
import { eidoverseWorldEvents } from './eidoverseWorldEvents.js';
import { stopEidoverseWriter } from './eidoverseWorldFounding.js';
import { configuredEidoverseDirectories } from './eidoverseWorldUpgradePreflight.js';

const IDENTITY_TAG = 'managed-identity-json ';
const IDENTITY_COMMAND = 'managed-identity';
const WORLD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const IDENTITY_ID = /^u-[A-Za-z0-9_-]{1,80}$/;
const APPROVAL = /^[a-f0-9]{64}$/;
const RUNTIME_CODE = /^[a-z0-9-]{1,64}$/;
const READY_TIMEOUT_MS = 30_000;
const READY_INTERVAL_MS = 500;
const UPDATE = 'Update Eidoverse Worlds, then try again.';
const HELD = 'Owner reclaim did not verify. The Eidoverse runtime was left stopped so a partial change is not served. Use Resolve with agent before starting Worlds.';
const lock = createMutex();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const STAGE_HINTS = {
  'not-installed': 'Eidoverse Worlds is not installed on this PortOS. Install it, then try again.',
  'unreviewed-target': `This Eidoverse Worlds update is not a reviewed reclaim runtime. ${UPDATE}`,
  'target-changed': `The Eidoverse Worlds branch changed while reclaim was checking it. ${UPDATE}`,
  'checkout-unverified': `The installed Eidoverse Worlds checkout does not match the reviewed runtime. ${UPDATE}`,
  'stage-failed': `PortOS could not stage the reviewed Eidoverse Worlds checkout. ${UPDATE}`,
  'unreviewed-origin': `This Eidoverse Worlds checkout is not the reviewed PortOS runtime. ${UPDATE}`,
  'unknown-target': `PortOS could not read the reviewed Eidoverse Worlds branch. ${UPDATE}`,
  'verb-missing': `This Eidoverse Worlds runtime does not offer owner reclaim yet. ${UPDATE}`,
  'unsupported-contract': `This Eidoverse Worlds runtime does not offer owner reclaim yet. ${UPDATE}`,
  'review-unverified': `The Eidoverse Worlds reclaim command did not return a review PortOS can trust. ${UPDATE}`,
  'scratch-cleanup-failed': `PortOS could not remove the private Eidoverse Worlds staging directory after reclaim. ${UPDATE}`,
  'unsupported-platform': 'Owner reclaim is not available on this platform.',
  'git-unavailable': 'Git is not available, so PortOS could not stage the reviewed Eidoverse Worlds checkout.',
  'bun-unavailable': 'Bun is not available, so PortOS could not run the Eidoverse Worlds reclaim command.',
  'unsupported-environment': 'World, model or session paths could not be matched to the managed Eidoverse deployment. Nothing was changed.',
};

const unavailable = (reason) => {
  throw new ServerError(`Eidoverse owner reclaim unavailable (${reason})`, {
    status: 409,
    code: 'EIDOVERSE_MANAGED_IDENTITY_UNAVAILABLE',
    responseMessage: STAGE_HINTS[reason] || `Owner reclaim is not available (${reason}). ${UPDATE}`,
  });
};

// The log line keeps the code. The operator's response carries the runtime's
// reason, with the typed-name account removed if a receipt ever echoed it.
const refuse = (runtimeCode, reason) => {
  throw new ServerError(`Eidoverse owner reclaim refused (${runtimeCode})`, {
    status: 409,
    code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED',
    responseMessage: reason,
  });
};

const held = (reason) => {
  console.error('❌ Eidoverse owner reclaim left the runtime stopped');
  throw new ServerError('Eidoverse owner reclaim left the runtime stopped', {
    status: 409,
    code: 'EIDOVERSE_OWNER_RECLAIM_HELD',
    responseMessage: reason,
  });
};

function publicReason(reason, account) {
  const text = String(reason ?? '').split(account).join('the account').trim();
  if (!text) return 'The Eidoverse runtime refused owner reclaim.';
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

function publicName(name) {
  const text = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return text.slice(0, 80);
}

function publicGrant(grant) {
  if (!grant || typeof grant !== 'object') return { status: 'unknown' };
  if (grant.status !== 'skipped') {
    return { status: grant.status === 'granted' || grant.status === 'already-owner' ? grant.status : 'unknown' };
  }
  const reason = typeof grant.reason === 'string' && grant.reason.startsWith('unavailable') ? 'unavailable' : grant.reason;
  return {
    status: 'skipped',
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof grant.importedName === 'string' ? { importedName: publicName(grant.importedName) } : {}),
    ...(grant.willRelease === true ? { willRelease: true } : {}),
  };
}

function identityDescribed(receipt) {
  return Boolean(receipt?.ok && receipt.status === 'available' && receipt.code === 0
    && Array.isArray(receipt.verbs) && receipt.verbs.includes('review') && receipt.verbs.includes('apply')
    && receipt.adopts === 'unbound-imported-owner' && receipt.accounts === 'local' && receipt.input === 'stdin');
}

function identityRefusal(receipt) {
  if (!receipt || receipt.ok !== false || receipt.status !== 'refused' || receipt.code !== 1) return null;
  if (typeof receipt.reason !== 'string' || !receipt.reason.trim()) return null;
  const runtimeCode = RUNTIME_CODE.test(receipt.runtimeCode ?? '') ? receipt.runtimeCode : 'refused';
  return { status: 'refused', runtimeCode, reason: receipt.reason.trim() };
}

function reviewedIdentity(receipt, world) {
  if (!receipt?.ok || receipt.status !== 'reviewed' || receipt.code !== 0 || receipt.world !== world) return null;
  const imported = receipt.imported;
  if (!imported || typeof imported !== 'object' || Array.isArray(imported)) return null;
  if (!IDENTITY_ID.test(imported.id) || typeof imported.name !== 'string' || !imported.name.trim()) return null;
  if (!APPROVAL.test(receipt.approval ?? '')) return null;
  if (receipt.willRelease !== null && receipt.willRelease !== undefined && !IDENTITY_ID.test(receipt.willRelease)) return null;
  return {
    id: imported.id,
    name: imported.name.trim(),
    approval: receipt.approval,
    willRelease: typeof receipt.willRelease === 'string',
  };
}

function appliedIdentity(receipt, world, importedId) {
  return Boolean(receipt?.ok && receipt.status === 'applied' && receipt.code === 0 && receipt.world === world
    && receipt.replay?.role === 'owner' && receipt.replay?.identity === importedId);
}

function identityFailed(receipt) {
  return Boolean(receipt?.status === 'failed' && receipt.code === 2 && typeof receipt.reason === 'string' && receipt.reason.trim());
}

async function managedPaths(app) {
  const dirs = await configuredEidoverseDirectories(app, process.env.WORLDS_DIR, 'WORLDS_DIR', 'worlds');
  if (dirs.length !== 1) return null;
  try {
    return await recoveryPaths(app, { worldsRoot: await realpath(dirs[0]) });
  } catch {
    return null;
  }
}

async function waitForEidoverseRuntime() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const ready = await fetch(`http://127.0.0.1:${EIDOVERSE_PORT}/version`, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      .then((response) => response.ok, () => false);
    if (ready) return;
    if (Date.now() + READY_INTERVAL_MS > deadline) throw new Error('runtime-not-ready');
    await delay(READY_INTERVAL_MS);
  }
}

async function releaseHold(release) {
  try {
    await release();
    return true;
  } catch (error) {
    if (error?.code !== 'EIDOVERSE_WORLD_UPGRADE_REQUIRED') {
      console.error(`❌ Eidoverse owner reclaim could not release the recovery fence (${error?.code || 'error'})`);
    }
    return false;
  }
}

async function bringRuntimeBack(app, deps) {
  try {
    const restarted = await deps.restart(app);
    if (restarted?.success === false) return false;
    await deps.waitReady();
    return true;
  } catch (error) {
    console.error(`❌ Eidoverse runtime did not restart after owner reclaim (${error?.code || 'error'})`);
    return false;
  }
}

async function finishApplied(app, deps, reviewed) {
  if (!await bringRuntimeBack(app, deps)) {
    return { status: 'refused', runtimeCode: 'restart-failed', reason: 'Ownership was reclaimed, but the Eidoverse runtime did not come back.' };
  }
  let reconciled;
  try {
    reconciled = await deps.reconcile({ waitMs: READY_TIMEOUT_MS });
  } catch (error) {
    console.error(`❌ Eidoverse resident grant did not finish after owner reclaim (${error?.code || 'error'})`);
    return { status: 'refused', runtimeCode: 'grant-failed', reason: 'Ownership was reclaimed, but PortOS could not grant its resident Owner.' };
  }
  deps.emit();
  console.log('👑 Eidoverse reclaimed an imported owner for the configured name');
  return { status: 'applied', importedName: reviewed.name, released: reviewed.willRelease, grant: publicGrant(reconciled?.grant) };
}

async function reclaimAtTarget(app, target, account, world, deps) {
  if (target.commit !== MANAGED_RECOVERY_COMMIT || !target.branch) return { status: 'unavailable', reason: 'unsupported-contract' };
  const paths = await deps.pathsFor(app, world);
  if (!paths?.WORLDS_DIR) return { status: 'unavailable', reason: 'unsupported-environment' };
  const backups = join(dirname(target.checkout), 'unused-backups');
  const run = (verb, proof) => deps.cli(target, paths, verb, verb === 'describe' ? null : world, proof, backups, {
    command: IDENTITY_COMMAND, tag: IDENTITY_TAG,
  });
  if (!identityDescribed(await run('describe', null))) return { status: 'unavailable', reason: 'verb-missing' };
  const review = await run('review', { account });
  const reviewRefusal = identityRefusal(review);
  if (reviewRefusal) return reviewRefusal;
  const reviewed = reviewedIdentity(review, world);
  if (!reviewed) return { status: 'unavailable', reason: 'review-unverified' };

  let release;
  try {
    release = await deps.hold(paths.WORLDS_DIR);
  } catch (error) {
    console.error(`❌ Eidoverse owner reclaim could not hold the recovery fence (${error?.code || 'error'})`);
    return { status: 'refused', runtimeCode: 'fence', reason: 'PortOS could not hold the Eidoverse recovery fence. Nothing was changed.' };
  }
  if (!await deps.stop(app).catch(() => false)) {
    if (!await releaseHold(release)) return { status: 'held', reason: HELD };
    return { status: 'refused', runtimeCode: 'writer-not-stopped', reason: 'Could not confirm the managed Eidoverse writer stopped. Nothing was changed.' };
  }
  let receipt;
  try {
    receipt = await run('apply', { account, imported: reviewed.id, approved: reviewed.approval });
  } catch (error) {
    console.error(`❌ Eidoverse owner reclaim apply failed (${error?.code || 'error'})`);
    return { status: 'held', reason: HELD };
  }
  if (appliedIdentity(receipt, world, reviewed.id)) {
    if (!await releaseHold(release)) {
      return { status: 'held', reason: 'Ownership was reclaimed, but the recovery hold could not be released. The Eidoverse runtime was left stopped.' };
    }
    return finishApplied(app, deps, reviewed);
  }
  const applyRefusal = identityRefusal(receipt);
  if (applyRefusal) {
    if (!await releaseHold(release)) {
      return { status: 'held', reason: 'Owner reclaim was refused, but the recovery hold could not be released. The Eidoverse runtime was left stopped.' };
    }
    if (!await bringRuntimeBack(app, deps)) {
      return { status: 'refused', runtimeCode: applyRefusal.runtimeCode, reason: `${applyRefusal.reason} The Eidoverse runtime did not restart.` };
    }
    return applyRefusal;
  }
  if (identityFailed(receipt)) {
    if (!await releaseHold(release)) {
      return { status: 'held', reason: 'Owner reclaim did not finish, and the recovery hold could not be released. The Eidoverse runtime was left stopped.' };
    }
    const restarted = await bringRuntimeBack(app, deps);
    const reason = receipt.reason.trim();
    return {
      status: 'refused', runtimeCode: 'apply-incomplete',
      reason: restarted ? reason : `${reason} The Eidoverse runtime did not restart.`,
    };
  }
  return { status: 'held', reason: HELD };
}

async function defaultReadApp() {
  return findManagedApp(await getAllApps());
}

function resolveDeps(deps) {
  return {
    readApp: deps.readApp ?? defaultReadApp,
    readConfig: deps.readConfig ?? readEidoverseWorldConfig,
    stage: deps.stage ?? withEidoverseUpgradeTarget,
    cli: deps.cli ?? runManagedCli,
    pathsFor: deps.pathsFor ?? managedPaths,
    hold: deps.hold ?? holdEidoverseRecovery,
    stop: deps.stop ?? stopEidoverseWriter,
    restart: deps.restart ?? restartEidoverseProcess,
    waitReady: deps.waitReady ?? waitForEidoverseRuntime,
    reconcile: deps.reconcile ?? ((options) => reconcileManagedResident(options)),
    emit: deps.emit ?? (() => { eidoverseWorldEvents.emit('updated'); }),
  };
}

async function runReclaim(deps) {
  const resolved = resolveDeps(deps);
  const config = await resolved.readConfig();
  const name = typeof config?.human?.name === 'string' ? config.human.name.trim() : '';
  if (!name) return refuse('no-sign-in', 'Set My Eidoverse name in World controls, then try again.');
  const world = typeof config?.world === 'string' ? config.world.trim() : '';
  if (!WORLD_NAME.test(world)) return refuse('world', 'PortOS has no selected Eidoverse world to reclaim.');
  const account = typedNameAccount(name);
  const app = await resolved.readApp();
  if (!app?.repoPath) return unavailable('not-installed');
  let staged;
  try {
    staged = await resolved.stage(app.repoPath, async (target) => {
      try {
        return await reclaimAtTarget(app, target, account, world, resolved);
      } catch (error) {
        console.error(`❌ Eidoverse owner reclaim failed (${error?.code || error?.name || 'error'})`);
        return { status: 'error', message: 'Owner reclaim failed before it could change the world.' };
      }
    }, { expectedCommit: MANAGED_RECOVERY_COMMIT });
  } catch (error) {
    console.error(`❌ Eidoverse owner reclaim could not stage the runtime (${error?.code || 'error'})`);
    return unavailable('stage-failed');
  }
  if (staged?.status === 'applied') {
    const importedName = publicName(staged.importedName);
    return {
      status: 'applied',
      ...(importedName ? { importedName } : {}),
      released: staged.released === true,
      grant: publicGrant(staged.grant),
    };
  }
  if (staged?.status === 'refused') return refuse(staged.runtimeCode || 'refused', publicReason(staged.reason, account));
  if (staged?.status === 'held') return held(publicReason(staged.reason, account));
  if (staged?.status === 'error') return refuse('error', publicReason(staged.message, account));
  return unavailable(staged?.reason || 'stage-failed');
}

/** One reclaim at a time. A second click waits, then reviews the world as it is. */
export function reclaimEidoverseWorldOwner(deps = {}) {
  return lock(() => runReclaim(deps));
}
