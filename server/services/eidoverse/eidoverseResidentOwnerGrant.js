/** Enroll the managed resident and grant it Owner as the signed-in human, with no manual step. */
import { createMutex } from '../../lib/asyncMutex.js';
import { MANAGED_RESIDENT_PATH, readPrivateResidentRecord, validManagedResident } from '../../lib/eidoverse/eidoverseManagedResident.js';
import { EIDOVERSE_PORT } from '../../lib/eidoverse/eidoversePort.js';
import { ensureManagedResidentEnrolled, verifyResidentIdentity } from './eidoverseResidentEnrollment.js';
import { createWorldConnection, readEidoverseWorldConfig } from './eidoverseWorldConnection.js';
import { v4Component } from './eidoverseWorldV4Replica.js';

const base = `http://127.0.0.1:${EIDOVERSE_PORT}`;
const lock = createMutex();
// `world:residentId` pairs already seen holding Owner in this process. A
// revocation inside Eidoverse is the owner's call; PortOS does not re-grant
// until it restarts and observes the resident without the role again.
const ownerObserved = new Set();
let lastSkip = null;

const skipped = (reason) => ({ status: 'skipped', reason });

async function readManagedResident(world) {
  const local = readPrivateResidentRecord(MANAGED_RESIDENT_PATH);
  return validManagedResident(local) && local.active === true && local.world === world ? local : null;
}

// An embodied join by the human's account takes over their open world tab
// (close 4002, "reload to take over"), so the grant waits until they are out.
async function humanState(fetchImpl, session, world) {
  const get = async (path) => {
    const response = await fetchImpl(base + path, {
      headers: { cookie: `ew_sess=${session}` }, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    return response.ok ? response.json() : null;
  };
  const who = await get('/whoami');
  if (typeof who?.name !== 'string' || !who.name) return 'signed-out';
  const listing = await get('/worlds');
  const entry = listing?.worlds?.find((candidate) => candidate.name === world);
  // An unreadable listing could hide the human: treat it as present.
  if (!Array.isArray(listing?.worlds) || (entry && !Array.isArray(entry.people))) return 'human-present';
  return entry?.people.some((person) => person.id === who.name) ? 'human-present' : 'ready';
}

/**
 * Grant the enrolled resident Owner through Eidoverse's own role component,
 * only after Eidoverse reports the signed-in human as an owner. The sign-in
 * stays in memory for one loopback request; never log, persist or echo it.
 */
export async function ensureResidentOwnerGrant({ sessions = [], signal, deps = {} } = {}) {
  const {
    fetchImpl = fetch, connect = createWorldConnection,
    readConfig = readEidoverseWorldConfig, resident = readManagedResident, identify = verifyResidentIdentity,
  } = deps;
  const config = await readConfig();
  const found = await resident(config.world);
  if (!found) return skipped('not-enrolled');
  const key = `${config.world}:${found.id}`;
  if (ownerObserved.has(key)) return { status: 'already-owner' };
  if (!sessions.length) return skipped('no-sign-in');
  const { actor } = await identify(config.world, found.token);
  let reason = 'not-owner';
  for (const session of new Set(sessions)) {
    const state = await humanState(fetchImpl, session, config.world);
    if (state !== 'ready') { reason = state; continue; }
    const connection = connect({
      world: config.world, id: config.human?.id, avatar: config.human?.avatar, v4: true, ownerSession: session,
    });
    try {
      const snapshot = await connection.waitForSnapshot({ signal });
      if (snapshot?.yourRights?.role !== 'owner') { reason = 'not-owner'; continue; }
      const component = `roles:${actor}`;
      const current = v4Component(connection.getReplica(), '@world', component);
      if (current?.role !== 'owner') {
        // Owner grants never expire; keep any note or exceptions, drop `until`.
        const { until: _until, ...kept } = current ?? {};
        await connection.request('set', { id: '@world', component, value: { ...kept, role: 'owner' } }, { signal });
        ownerObserved.add(key);
        return { status: 'granted' };
      }
      ownerObserved.add(key);
      return { status: 'already-owner' };
    } finally {
      await connection.close();
    }
  }
  return skipped(reason);
}

/** Enroll (when possible) and then grant Owner. One run at a time. */
export const reconcileManagedResident = ({ sessions = [], signal, waitMs = 0, deps = {} } = {}) => lock(async () => {
  const enroll = deps.enroll ?? (() => ensureManagedResidentEnrolled({ waitMs }));
  const enrollment = await enroll();
  if (enrollment.status === 'enrolled') console.log('🪪 Eidoverse resident enrolled');
  const grant = enrollment.status === 'not-ready'
    ? skipped('not-enrolled')
    : await ensureResidentOwnerGrant({ sessions, signal, deps });
  if (grant.status === 'granted') console.log('👑 Eidoverse resident granted Owner by the signed-in world owner');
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
export async function retryAfterResidentSetup(error, retry, { sessions, reconcile = reconcileManagedResident }) {
  if (!RESIDENT_SETUP_CODES.has(error?.code)) throw error;
  const { enrollment, grant } = await reconcile({ sessions });
  if (enrollment.status !== 'enrolled' && grant.status !== 'granted') throw error;
  return retry();
}

/** Socket-connect trigger for a same-origin handshake carrying the sign-in. */
export async function reconcileResidentOnConnect(session, { featureEnabled, deps } = {}) {
  const enabled = featureEnabled ?? (await import('../instanceFeatures.js')).isInstanceFeatureEnabled;
  if (!await enabled('eidoverse')) return null;
  return reconcileManagedResident({ sessions: [session], deps });
}
