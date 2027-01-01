/** Bound consecutive drain dispatches and park reconciliation when its actionable set stops changing. */

import { emitLog } from './cosEvents.js';

/**
 * The ONE consecutive-dispatch cap for every perpetual or on-demand
 * reconciliation drain, checked at the choke point all four spawn engines funnel
 * through.
 *
 * Every perpetual drain re-issues itself the moment its run completes, so
 * "keeps finding work" and "is stuck in a loop" look identical one cycle at a
 * time. The bound is per type (`interval.drainDispatchCap`, from
 * DEFAULT_TASK_INTERVALS) rather than global because the right number differs by
 * an order of magnitude: the reconcile scans finish a handful of branches a day
 * and cap at 5, while a healthy claim-issue drain should keep going all night —
 * so an absent/null cap means UNBOUNDED and leaves that drain's behavior alone.
 *
 * Runs BEFORE the work detector and the reconcile scans, so a capped drain parks
 * without paying for a `gh`/`git` scan it is going to discard. That also means the
 * cap now preempts the reconcile gate's `no-progress` brake once the budget is
 * spent; both are terminal parks on the same recheck cadence, so the only
 * difference is which reason is recorded.
 *
 * @returns {Promise<{skip:boolean}>}
 */
export async function applyPerpetualDrainCap(app, taskType, interval, taskSchedule, { onDemand = false, manualSweep = false } = {}) {
  if (interval.perpetual !== true && !(onDemand && taskType === 'branch-reconcile')) return { skip: false };
  // Coerce before validating: this key is not on the schedule route's allowlist, so
  // the only way it arrives non-numeric is a hand-edited schedule.json, where `"5"`
  // is the likeliest shape and reading it as "no cap" would silently unbound the
  // runaway guard. Anything that still isn't a positive finite number — absent,
  // null, `""`, `"soon"`, 0, negative — means UNBOUNDED, i.e. exactly the behavior
  // of a type that never configured the key.
  let cap = Number(interval.drainDispatchCap ?? NaN);
  if (!Number.isFinite(cap) || cap <= 0) return { skip: false };
  const { dispatchCount, sweepBatches } = await taskSchedule.getPerpetualDrainState(taskType, app.id);
  // Leave room for the final verification scan after the last batch.
  if (manualSweep && Number.isSafeInteger(sweepBatches)) cap = Math.max(cap, sweepBatches + 1);
  if (dispatchCount < cap) return { skip: false };
  // One write lands the park, the cleared signature, and the zeroed budget — a
  // terminal park must never leave a stale count for the next window.
  await taskSchedule.parkPerpetual(taskType, app.id, { reason: 'drain-cap', signature: null });
  emitLog('info', `Perpetual ${taskType} parked for ${app.name}: ${dispatchCount} consecutive dispatches reached the drain cap of ${cap} — will re-drive on next recheck`, { appId: app.id });
  return { skip: true };
}

/**
 * Shared convergence gate for the reconcile perpetual drains (branch + issue).
 * Both have the same shape — a deterministic scan produced a non-empty actionable
 * set and now has to decide whether driving it AGAIN is progress or a loop — so
 * both get the same brake:
 *
 *   `no-progress` — the set is byte-identical to the one the last dispatch was
 *   handed, so another identical coordinator would do exactly what the last one
 *   already failed to accomplish.
 *
 * The second brake — `drain-cap`, for a set that keeps CHANGING but never empties,
 * which this one cannot see because each cycle looks like honest progress — is NOT
 * here: it lives in `applyPerpetualDrainCap` at the shared choke point, so every
 * perpetual drain gets it rather than only these two (#3848). Having it in both
 * places was two implementations of one rule.
 *
 * The park clears the signature and the counter, so the next recheck starts a
 * clean window and nothing is dropped — the work is still there to be found.
 *
 * @param {object} taskSchedule - the taskSchedule module (injected, as the callers do)
 * @param {string} taskType
 * @param {{id:string, name:string}} app
 * @param {{ signature:string, actionableCount:number, label:string, unit:string }} ctx
 *   `label` prefixes the log lines (emoji + type); `unit` names the items ("branch(es)").
 * @returns {Promise<boolean>} true to dispatch; false when the drain was parked
 */
export async function resolveReconcileDrainGate(taskSchedule, taskType, app, { signature, actionableCount, label, unit, branchAttempts, sweepBatches }) {
  const { signature: lastSignature } = await taskSchedule.getPerpetualDrainState(taskType, app.id);
  if (signature === lastSignature) {
    // The park fields, the cleared signature, and the zeroed dispatch budget land
    // in ONE write (the budget by parkPerpetual's default), so no terminal park
    // can leave a stale count behind for the next drain window to trip over.
    await taskSchedule.parkPerpetual(taskType, app.id, { reason: 'no-progress', actionableCount, signature: null });
    emitLog('info', `${label} parked for ${app.name}: ${actionableCount} ${unit} unchanged since last run (no progress — will re-drive on next recheck)`, { appId: app.id });
    return false;
  }

  // Progress within budget — resume the drain, record the signature, and spend one
  // dispatch, so the drain runs back-to-back without the post-completion cooldown.
  await taskSchedule.recordPerpetualDispatch(taskType, app.id, signature, ...(branchAttempts ? [{ branchAttempts, ...(sweepBatches && { sweepBatches }) }] : []));
  return true;
}
