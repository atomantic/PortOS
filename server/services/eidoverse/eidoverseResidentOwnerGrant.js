/** Enroll the managed resident and make sure it is an Owner of its world, with no manual step. */
import { createMutex } from '../../lib/asyncMutex.js';
import { MANAGED_RESIDENT_PATH, readPrivateResidentRecord, validManagedResident } from '../../lib/eidoverse/eidoverseManagedResident.js';
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
import { getEidoversePaths } from './eidoverse.js';
import { findImportedNamesake } from './eidoverseImportedOwner.js';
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
let lastGrant = null;

const skipped = (reason, extra = {}) => ({ status: 'skipped', reason, ...extra });
const unavailable = (error) => skipped(`unavailable: ${error?.message || 'unknown error'}`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readImportedNamesake = (world, name) => findImportedNamesake(getEidoversePaths().worldData, world, name);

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
    // A guest answer (no TRUST_NAMES) is a member, never an owner.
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
 * Bind before mint, and recognize a mint that already happened. The human's
 * first typed-name join mints a fresh identity for its account, after which
 * the runtime's `bind` refuses to hand that account an imported owner's
 * identity. When an imported, account-less identity named like the human still
 * owns the world, PortOS does not join as the human. That includes the
 * shadowed install, where the account already wears a fresh identity that is
 * not itself an owner: `willRelease` tells the notice reclaim would drop that
 * recordless identity. The roles are read from the resident's own spectator
 * view, which mints nothing for the human. The worn id stays here.
 */
async function unboundImportedOwner(config, actor, { connect, findNamesake, signal }) {
  const { worn, wornId, candidates } = await findNamesake(config.world, config.human.name);
  if (!candidates.length) return null;
  const spectator = connect({ world: config.world, id: config.cos?.id, avatar: config.cos?.avatar, v4: true, spectate: true });
  try {
    await spectator.waitForSnapshot({ signal });
    const role = (id) => id && v4Component(spectator.getReplica(), '@world', `roles:${id}`)?.role;
    if (role(actor) === 'owner') return { status: 'already-owner' };
    const owner = candidates.find(({ id }) => role(id) === 'owner');
    if (!owner || role(wornId) === 'owner') return null;
    return skipped('imported-owner-unbound', {
      importedName: owner.name,
      ...(worn || wornId ? { willRelease: true } : {}),
    });
  } finally {
    await spectator.close();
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
    findNamesake = readImportedNamesake,
  } = deps;
  const config = await readConfig();
  if (!config.human?.name) return skipped('no-sign-in');
  let found;
  try { found = await resident(config.world); }
  catch (error) { return unavailable(error); }
  if (!found) return skipped('not-enrolled');
  const key = `${config.world}:${found.id}`;
  if (ownerObserved.has(key)) return { status: 'already-owner' };
  let actor;
  try { ({ actor } = await identify(config.world, found.token)); }
  catch (error) { return unavailable(error); }
  const join = (spectate) => connect({
    world: config.world, id: config.human?.name, avatar: config.human?.avatar, v4: true, asName: true,
    ...(spectate ? { spectate: true } : {}),
  });
  let outcome;
  try {
    outcome = await unboundImportedOwner(config, actor, { connect, findNamesake, signal })
      ?? await grantAsHuman(join, actor, { signal, sleep, settleMs });
  }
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
  const skip = grant.status === 'skipped' ? `${grant.reason}${enrollment.reason ? `: ${enrollment.reason}` : ''}` : null;
  if (skip && skip !== lastSkip) console.log(`⏭️ Eidoverse resident Owner grant waits (${skip})`);
  lastSkip = skip;
  lastGrant = grantSummary(grant);
  return { enrollment, grant };
});

/** What a client may show about a grant outcome: the skip reason without its
 * detail text and, for an imported owner, only its display name. */
function grantSummary(grant) {
  if (grant.status !== 'skipped') return { status: grant.status };
  const reason = grant.reason.startsWith('unavailable') ? 'unavailable' : grant.reason;
  return {
    status: 'skipped',
    reason,
    ...(grant.importedName ? { importedName: grant.importedName } : {}),
    ...(grant.willRelease === true ? { willRelease: true } : {}),
  };
}

/** The last reconcile's grant outcome in this process (null before the first), for world status. */
export const getResidentGrantStatus = () => lastGrant;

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
    if (result?.grant.status === 'skipped') error.context = { ...error.context, residentGrant: grantSummary(result.grant) };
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
