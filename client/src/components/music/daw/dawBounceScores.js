/**
 * The compiled Synth scores a bounce sends with its request, so the server
 * renders exactly what plays in the browser and never runs song code itself.
 * A Synth lane the bounce renders needs its current source compiled; until
 * then `problem` names the lane, and the bounce waits.
 */

import { audibleLaneIds } from './dawArrangement.js';

/** `{ synthScores, problem }` for the lanes a bounce of `laneIds` (default: all) renders, mirroring the server's lane selection. */
export function bounceSynthScores(session, live = {}, laneIds = null) {
  if (session.importedCodeInert) return { synthScores: {}, problem: '' };
  const synthLanes = session.lanes.filter((lane) => lane.kind === 'synth' && lane.synthSource?.trim());
  const currentEntries = new Map(synthLanes
    .filter((lane) => live[lane.id]?.source === lane.synthSource && live[lane.id]?.raw)
    .map((lane) => [lane.id, live[lane.id]]));
  const audible = audibleLaneIds(session, (id) => (
    currentEntries.get(id)?.validated?.engineScore?.tracks?.map((track) => track.name) ?? []
  ));
  const selected = laneIds && new Set(laneIds);
  const synthScores = {};
  for (const lane of synthLanes) {
    const entry = currentEntries.get(lane.id);
    const renders = audible.has(lane.id) && (!selected || selected.has(lane.id));
    // Track solos are session-wide even when their lane is outside the bounce selection.
    if (entry && (renders || lane.synthMix?.solo?.length)) {
      synthScores[lane.id] = entry.raw;
    }
    if (!renders || entry) continue;
    const problem = live[lane.id]?.status === 'error'
      ? `Synth lane “${lane.name}” does not compile: ${live[lane.id].error}`
      : `Synth lane “${lane.name}” is still compiling.`;
    return { synthScores: null, problem: `${problem} The bounce renders the compiled lane, so fix or wait for it first.` };
  }
  return { synthScores, problem: '' };
}
