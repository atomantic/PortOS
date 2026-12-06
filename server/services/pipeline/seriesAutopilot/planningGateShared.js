/**
 * Series Autopilot — shared helpers for the arc-verify and foundation planning gates.
 */

import { AUTOPILOT_DISCARDED_MAX } from '../series.js';

export const MAX_PLANNING_GATE_HANDOFFS = 6;

// A rewound round's own findings, reported alongside the (better) set that was
// restored. The rollback guards compare blocking COUNTS and are deliberately
// blind to finding identity, so they can fire on a round that genuinely closed
// what it was handed and merely exposed latent defects — without both sets the
// user sees only a number and cannot tell those cases apart. Bounded here, not
// just in the marker sanitizer, so the live SSE frame carries the same set the
// record keeps rather than every finding a many-volume verify produced.
export const discardedSet = (blocking) => blocking.slice(0, AUTOPILOT_DISCARDED_MAX);

export function finishPlanningMutation(record, peerLatch) {
  record.runState[peerLatch] = false;
  record.runState.planningGateHandoffs = (record.runState.planningGateHandoffs || 0) + 1;
  return record.runState.planningGateHandoffs <= MAX_PLANNING_GATE_HANDOFFS;
}
