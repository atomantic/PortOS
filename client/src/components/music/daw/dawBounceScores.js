/**
 * The compiled Synth scores a bounce sends with its request, so the server
 * renders exactly what plays in the browser and never runs song code itself.
 * A Synth lane the bounce renders needs its current source compiled; until
 * then `problem` names the lane, and the bounce waits.
 */

import { audibleLaneIds } from './dawArrangement.js';

/** `{ synthScores, problem }` for the lanes a bounce of `laneIds` (default: all) renders, mirroring the server's lane selection. */
export function bounceSynthScores(session, live = {}, laneIds = null) {
  const audible = audibleLaneIds(session);
  const selected = laneIds && new Set(laneIds);
  const synthScores = {};
  if (session.importedCodeInert) return { synthScores, problem: '' };
  for (const lane of session.lanes) {
    if (lane.kind !== 'synth' || !lane.synthSource?.trim()) continue;
    if (!audible.has(lane.id) || (selected && !selected.has(lane.id))) continue;
    const entry = live[lane.id];
    if (entry?.raw && entry.source === lane.synthSource) {
      synthScores[lane.id] = entry.raw;
      continue;
    }
    const problem = entry?.status === 'error'
      ? `Synth lane “${lane.name}” does not compile: ${entry.error}`
      : `Synth lane “${lane.name}” is still compiling.`;
    return { synthScores: null, problem: `${problem} The bounce renders the compiled lane, so fix or wait for it first.` };
  }
  return { synthScores, problem: '' };
}
