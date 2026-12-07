/** Enroll the managed resident and make sure it is an Owner of its world, with no manual step. */
import { createMutex } from '../../lib/asyncMutex.js';
import { MANAGED_RESIDENT_PATH, readPrivateResidentRecord, validManagedResident } from '../../lib/eidoverse/eidoverseManagedResident.js';
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
import { ensureManagedResidentEnrolled, verifyResidentIdentity } from './eidoverseResidentEnrollment.js';
import { createWorldConnection, readEidoverseWorldConfig } from './eidoverseWorldConnection.js';
import { v4Component } from './eidoverseWorldV4Replica.js';

// The Eidoverse page mounts the world while it starts a projection, so the
// human's own join can be seconds behind PortOS's first look.
const SETTLE_MS = 8000;
const RETRY_MS = 2000;
const lock = createMutex();
// `world:residentId` pairs already seen holding Owner in this process. A
// revocation inside Eidoverse is the owner's call; PortOS does not re-grant
// until it restarts and observes the resident without the role again.
const ownerObserved = new Set();
let lastSkip = null;
let lastGrantSkip = null;

const skipped = (reason, extra = null) => ({ status: 'skipped', reason, ...(extra || {}) });
const unavailable = (error) => skipped(`unavailable: ${error?.message || 'unknown error'}`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function grantSkipContext(grant) {
  if (!grant || grant.status !== 'skipped' || typeof grant.reason !== 'string') return null;
  if (grant.reason === 'imported-owner-unbound') {
    return {
      reason: 'imported-owner-unbound',
      importedName: typeof grant.importedName === 'string' ? grant.importedName : null,
      willRelease: Boolean(grant.willRelease),
      reclaimAvailable: Boolean(grant.reclaimAvailable),
    };
  }
  return { reason: grant.reason };
}

/** Last observed resident Owner grant skip reason for world status copy. */
export const getResidentOwnerGrantSkip = () => (lastGrantSkip ? { ...lastGrantSkip } : null);

export const __resetResidentOwnerGrantForTests = () => {
  ownerObserved.clear();
  lastSkip = null;
  lastGrantSkip = null;
};

/** The managed record only when it is the credential PortOS would actually
 * use: a configured token or a custom endpoint keeps setup manual. */
async function readManagedResident(world) {
  const local = readPrivateResidentRecord(MANAGED_RESIDENT_PATH);
  if (!validManagedResident(local) || local.active !== true || local.world !== world) return null;
  return readEidoverseResidentCredential('agent', process.env, undefined, world) === local.token ? local : null;
}

/**
 * Look first as a spectator, which never takes over the human's open world
 * tab. Only when the resident lacks Owner, the human is an owner and is not
 * (and does not become) present, join embodied as them to grant it.
 */
async function grantAsHuman(join, actor, { signal, sleep, settleMs }) {
  const component = `roles:${actor}`;
  const spectator = join(true);
  try {
    const snapshot = await spectator.waitForSnapshot({ signal });
    if (v4Component(spectator.getReplica(), '@world', component)?.role === 'owner') return { status: 'already-owner' };
    // A guest answer (no TRUST_NAMES) is a member with no sign-in, never an owner.
    if (snapshot?.yourRights?.guest === true) return skipped('no-sign-in');
    if (snapshot?.yourRights?.role !== 'owner') return skipped('not-owner');
    if (spectator.hasPresentActor(snapshot.actor)) return skipped('human-present');
    await sleep(settleMs);
    if (spectator.hasPresentActor(snapshot.actor)) return skipped('human-present');
  } finally {
    await spectator.close();
  }
  const embodied = join(false);
  try {
    await embodied.waitForSnapshot({ signal });
    const current = v4Component(embodied.getReplica(), '@world', component);
    if (current?.role === 'owner') return { status: 'already-owner' };
    // Owner grants never expire; keep any note or exceptions, drop `until`.
    const { until: _until, ...kept } = current ?? {};
    await embodied.request('set', { id: '@world', component, value: { ...kept, role: 'owner' } }, { signal });
    return { status: 'granted' };
  } finally {
    await embodied.close();
  }
}

/**
 * Grant the enrolled resident Owner through Eidoverse's own role component,
 * for a world the resident did not found, acting as the configured human's
 * typed-name account and only after Eidoverse reports it as an owner. An
 * unreachable runtime or a lost join is a handled skip.
 */
export async function ensureResidentOwnerGrant({ signal, deps = {} } = {}) {
  const {
    connect = createWorldConnection, readConfig = readEidoverseWorldConfig,
    resident = readManagedResident, identify = verifyResidentIdentity, sleep = delay, settleMs = SETTLE_MS,
    checkImportedOwner = async (args) => (await import('./eidoverseManagedIdentity.js')).inspectImportedOwnerCandidate(args),
  } = deps;
  const config = await readConfig();
  let found;
  try { found = await resident(config.world); }
  catch (error) { return unavailable(error); }
  if (!found) return skipped('not-enrolled');
  const key = `${config.world}:${found.id}`;
  if (ownerObserved.has(key)) return { status: 'already-owner' };
  if (!config.human?.name) return skipped('no-sign-in');
  let actor;
  try { ({ actor } = await identify(config.world, found.token)); }
  catch (error) { return unavailable(error); }
  // Bind before mint: before PortOS's first typed-name join as the human in
  // this world, check for an unbound imported owner matching config.human.name
  // so PortOS never mints a shadow `local:<name>` identity.
  const candidate = await checkImportedOwner({ world: config.world, humanName: config.human.name }).catch(() => null);
  if (candidate?.status === 'unbound') {
    return skipped('imported-owner-unbound', {
      importedName: candidate.importedName ?? config.human.name,
      willRelease: Boolean(candidate.willRelease),
      reclaimAvailable: Boolean(candidate.reclaimAvailable),
    });
  }
  const join = (spectate) => connect({
    world: config.world, id: config.human?.name, avatar: config.human?.avatar, v4: true, asName: true,
    ...(spectate ? { spectate: true } : {}),
  });
  let outcome;
  try { outcome = await grantAsHuman(join, actor, { signal, sleep, settleMs }); }
  catch (error) {
    if (signal?.aborted) throw error;
    return unavailable(error);
  }
  if (outcome.status !== 'skipped') ownerObserved.add(key);
  return outcome;
}

/** Enroll (when possible) and then grant Owner. One run at a time; an
 * unreachable runtime is retried for up to `waitMs` (after an update). */
export const reconcileManagedResident = ({ signal, waitMs = 0, deps = {} } = {}) => lock(async () => {
  const enroll = deps.enroll ?? (() => ensureManagedResidentEnrolled({ waitMs }));
  const sleep = deps.sleep ?? delay;
  const enrollment = await enroll();
  if (enrollment.status === 'enrolled') console.log('🪪 Eidoverse resident enrolled');
  let grant = skipped('not-enrolled');
  if (enrollment.status !== 'not-ready') {
    const deadline = Date.now() + waitMs;
    for (;;) {
      grant = await ensureResidentOwnerGrant({ signal, deps });
      if (!grant.reason?.startsWith('unavailable') || Date.now() + RETRY_MS > deadline) break;
      await sleep(RETRY_MS);
    }
  }
  if (grant.status === 'granted') console.log('👑 Eidoverse resident granted Owner by the human world owner');
  lastGrantSkip = grantSkipContext(grant);
  const skip = grant.status === 'skipped' ? `${grant.reason}${enrollment.reason ? `: ${enrollment.reason}` : ''}` : null;
  if (skip && skip !== lastSkip) console.log(`⏭️ Eidoverse resident Owner grant waits (${skip})`);
  lastSkip = skip;
  return { enrollment, grant };
});

export const RESIDENT_SETUP_CODES = new Set([
  'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED', 'EIDOVERSE_WORLD_GRANT_REQUIRED', 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED',
]);

/** Run resident setup for an enrollment or grant refusal and retry once if it
 * changed anything; otherwise surface the original refusal unchanged. */
export async function retryAfterResidentSetup(error, retry, { reconcile = reconcileManagedResident } = {}) {
  if (!RESIDENT_SETUP_CODES.has(error?.code)) throw error;
  const result = await reconcile().catch((setupError) => {
    console.log(`⏭️ Eidoverse resident setup could not run: ${setupError.message}`);
    return null;
  });
  if (result?.enrollment.status !== 'enrolled' && result?.grant.status !== 'granted') {
    const context = grantSkipContext(result?.grant);
    if (context && error && typeof error === 'object') {
      error.context = { ...(error.context && typeof error.context === 'object' ? error.context : {}), ...context };
    }
    throw error;
  }
  return retry();
}

/** Trigger entry point after an update; inert while the Eidoverse instance feature is off. */
export async function reconcileResidentIfEnabled({ featureEnabled, ...options } = {}) {
  const enabled = featureEnabled ?? (await import('../instanceFeatures.js')).isInstanceFeatureEnabled;
  if (!await enabled('eidoverse')) return null;
  return reconcileManagedResident(options);
}
