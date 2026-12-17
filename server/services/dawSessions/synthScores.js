/** Match a bounce's browser-compiled Synth scores to the session lanes that render them, and refuse unusable ones. */
import { ServerError } from '../../lib/errorHandler.js';
import { selectDawLanes } from '../../lib/daw/dawMixGraph.js';
import { checkDawSynthScore } from '../../lib/songSynth/songSynthDawScore.js';

const isSynthLane = (lane) => lane.kind === 'synth' && !lane.clips.length;

/**
 * The Synth lanes a bounce renders, each with its score. Every key of
 * `options.synthScores` must name a clip-less Synth lane of the session; a
 * score for a lane the bounce leaves silent (muted, unsoloed, unselected) is
 * ignored. Throws a request error naming the lane for a missing or unusable score.
 */
export function dawBounceSynthLanes(session, options) {
  const scores = options.synthScores ?? {};
  for (const id of Object.keys(scores)) {
    if (!session.lanes.some((lane) => lane.id === id && isSynthLane(lane))) {
      throw new ServerError('A Synth score names a lane that is not a Synth lane of the session', { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  return selectDawLanes(session, options.laneIds).filter(isSynthLane).map((lane) => {
    if (!Object.hasOwn(scores, lane.id)) {
      throw new ServerError(`Synth lane "${lane.name}" has no compiled score. Let it compile in the DAW, then bounce again.`, { status: 422, code: 'DAW_SYNTH_SCORE_MISSING' });
    }
    const checked = checkDawSynthScore(scores[lane.id], lane.synthSource);
    if (!checked.ok) throw new ServerError(`Synth lane "${lane.name}": ${checked.error}`, { status: 422, code: 'DAW_SYNTH_SCORE_INVALID' });
    return { lane, score: scores[lane.id] };
  });
}
