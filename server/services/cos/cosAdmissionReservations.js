/**
 * In-process admission reservations shared by CoS agents and direct autonomous
 * provider turns. They bridge the await window before a durable agent/usage
 * record exists, so every admission path observes the same pending work.
 */

import { remainingActionBudget } from '../../lib/domainBudgets.js';
import {
  isNativeClaimCoordinator, loadNativeClaimLane, nativeClaimClassificationHoldReason, nativeClaimLaneHoldReason,
  resumesAfterGithubWait, waitsForNativeLane,
} from './cosNativeClaimAdmission.js';

const globalReservations = new Map();
const actionReservations = new Map();
let reservationSequence = 0;

const _noopRelease = () => {};

function reserve(map, reservationId) {
  const token = ++reservationSequence;
  map.set(token, reservationId || null);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    map.delete(token);
  };
}

function runningAgentEntries(agents) {
  return Object.values(agents || {}).filter((agent) => agent.status === 'running');
}

// `excludeIds` are task ids a caller already counts elsewhere (the in-flight
// spawn set), so a reservation held by one of those spawns is not subtracted twice.
export function pendingCosGlobalReservations(agents = {}, excludeIds = []) {
  const countedIds = new Set(runningAgentEntries(agents).map((agent) => agent.taskId).filter(Boolean));
  for (const id of excludeIds) countedIds.add(id);
  let count = 0;
  for (const { reservationId } of globalReservations.values()) {
    if (!reservationId || !countedIds.has(reservationId)) count += 1;
  }
  return count;
}

/** Count the registered native coordinators and their pre-registration
 * reservations once. The existing global token bridges the asynchronous
 * dispatch window; restarting the process reconstructs occupancy from agents.
 */
export function nativeClaimOccupancy(agents = {}, nativeAppIds = new Set()) {
  const registered = runningAgentEntries(agents).filter(agent => isNativeClaimCoordinator(agent, nativeAppIds));
  // Do not discard a pending reservation merely because an agent with the
  // same task id exists: its native classification must actually be present.
  const registeredTaskIds = new Set(registered.map(agent => agent.taskId).filter(Boolean));
  const pending = [...globalReservations.values()].filter(({ reservationId, nativeClaim }) =>
    nativeClaim && !registeredTaskIds.has(reservationId)).length;
  return registered.length + pending;
}

/**
 * The native lane as one scheduler pass sees it. `admit` counts the picks of
 * this pass, which hold no reservation yet; `acquireCosGlobalSlot` decides again
 * at dispatch. `inOrder` puts claims that resume after a GitHub wait first, so
 * claims that have not started cannot keep a published one waiting for ever.
 */
export async function openNativeClaimLane({ agents, config }, tasks) {
  const lane = tasks.some(waitsForNativeLane)
    ? await loadNativeClaimLane(config) : { limit: Infinity, nativeAppIds: new Set() };
  const isNative = task => isNativeClaimCoordinator(task, lane.nativeAppIds);
  const occupied = nativeClaimOccupancy(agents, lane.nativeAppIds);
  let picks = 0;
  const rank = task => (isNative(task) && resumesAfterGithubWait(task) ? 0 : 1);
  return {
    inOrder: tasks.toSorted((a, b) => rank(a) - rank(b)),
    admit(task) {
      if (isNative(task)) picks++;
    },
    hold(task) {
      if (!waitsForNativeLane(task)) return null;
      return nativeClaimClassificationHoldReason(task, lane)
        || (isNative(task) ? nativeClaimLaneHoldReason(occupied + picks, lane.limit) : null);
    },
  };
}

export function acquireCosGlobalSlot({
  agents = {}, limit, reservationId = null,
  nativeClaim = false, nativeClaimLimit = Infinity, nativeAppIds = new Set(),
} = {}) {
  const max = Number(limit);
  const running = runningAgentEntries(agents).length;
  const pending = pendingCosGlobalReservations(agents);
  if (Number.isSafeInteger(max) && max > 0 && running + pending >= max) {
    return { ok: false, reason: `CoS agent capacity exhausted (${running + pending}/${max})` };
  }
  if (nativeClaim) {
    const reason = nativeClaimLaneHoldReason(nativeClaimOccupancy(agents, nativeAppIds), nativeClaimLimit);
    if (reason) return { ok: false, reason };
  }
  return { ok: true, release: reserve(globalReservations, { reservationId, nativeClaim }) };
}

export function pendingCosActionReservations() {
  return actionReservations.size;
}

export function acquireCosActionReservation({ budget, usage, inFlight = 0, reservationId = null } = {}) {
  const pending = pendingCosActionReservations();
  if (remainingActionBudget(budget, usage, inFlight + pending) < 1) {
    return { ok: false, reason: 'CoS actions budget exhausted' };
  }
  return { ok: true, release: reserve(actionReservations, reservationId) };
}

export function __resetCosAdmissionReservations() {
  globalReservations.clear();
  actionReservations.clear();
}
