/**
 * Per-model in-flight guard shared by the rig and retarget lanes.
 *
 * A rig and a retarget both open the same record's mesh in Blender and rewrite its
 * `rig`/`retarget` fields, so they must never overlap on one model. One map keyed by
 * modelId (value = the lane holding it) covers both. A re-entrancy guard against one
 * human's double-click, not a multi-actor lock (AGENTS.md single-user trust model).
 */
import { ServerError } from '../../lib/errorHandler.js';
import { trackedRenderMap } from '../renderActivity.js';

// Tracked so Live Activity, the idle verdict and the update preflight see a multi-minute
// Blender run and don't restart the server through it (a restart strands the record).
const held = trackedRenderMap('rigging', { noun: 'rigging run', link: (modelId) => `/3d/${encodeURIComponent(modelId)}` });

const BUSY_MESSAGES = {
  rig: 'This model is already being rigged.',
  retarget: 'This model is already being animated.',
};

// Runtime install/removal holds this so no rig or retarget starts while the Blender env
// is being replaced or deleted; separate model lanes otherwise run side by side.
let maintenance = null;
const idleWaiters = new Set();

/** Claim the model for `lane` and return its cancel signal, or throw 409 RIGGING_IN_FLIGHT naming who holds it. */
export function acquireRigLane(modelId, lane) {
  if (maintenance) {
    throw new ServerError('The rigging runtime is being installed or removed. Try again when it finishes.', { status: 409, code: 'RIGGING_RUNTIME_BUSY' });
  }
  const holder = held.get(modelId)?.lane;
  if (holder) {
    throw new ServerError(BUSY_MESSAGES[holder] || BUSY_MESSAGES[lane], { status: 409, code: 'RIGGING_IN_FLIGHT' });
  }
  const controller = new AbortController();
  held.set(modelId, { lane, controller });
  return controller.signal;
}

export function releaseRigLane(modelId, lane) {
  if (held.get(modelId)?.lane === lane) held.delete(modelId);
  if (held.size === 0) for (const resolve of idleWaiters) resolve();
  if (held.size === 0) idleWaiters.clear();
}

/**
 * Abort the rig/retarget worker holding `modelId` (model deletion). Returns whether a
 * lane was held; the lane's own `finally` releases it once the worker settles.
 */
export function cancelRiggingForModel(modelId) {
  const entry = held.get(modelId);
  if (!entry) return false;
  entry.controller.abort();
  return true;
}

/** Throw 409 RIGGING_CANCELLED when the lane was aborted (the model was deleted mid-run). */
export function throwIfCancelled(signal) {
  if (signal?.aborted) {
    throw new ServerError('Rigging was cancelled because the model was deleted.', { status: 409, code: 'RIGGING_CANCELLED' });
  }
}

/**
 * Reserve the runtime for install or removal: new rig/retarget runs are refused (409) until
 * `release()`, and `idle` resolves once every run already holding a model has finished.
 * Throws 409 when another maintenance job holds it.
 */
export function reserveRiggingMaintenance() {
  if (maintenance) {
    throw new ServerError('The rigging runtime is already being installed or removed.', { status: 409, code: 'RIGGING_RUNTIME_BUSY' });
  }
  const token = {};
  maintenance = token;
  const idle = held.size === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.add(resolve));
  return {
    activeRuns: held.size,
    idle,
    release() { if (maintenance === token) maintenance = null; },
  };
}
