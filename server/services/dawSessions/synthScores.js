/** Match a bounce's browser-compiled Synth scores to the session lanes that render them, and refuse unusable ones. */
import { ServerError } from '../../lib/errorHandler.js';
import { selectDawLanes } from '../../lib/daw/dawMixGraph.js';
import { checkDawSynthScore } from '../../lib/songSynth/songSynthDawScore.js';

const isSynthLane = (session) => (lane) => !session.importedCodeInert && lane.kind === 'synth' && Boolean(lane.synthSource?.trim());

/** Resolve a Synth lane's per-track fader, mute, solo and intensity overrides into engine render options. */
export function resolveSynthLaneMix(lane, score) {
  const mix = lane.synthMix;
  if (!mix) return { levels: null, intensity: 1 };
  const muted = new Set(mix.muted ?? []);
  const solo = new Set(mix.solo ?? []);
  const anySolo = solo.size > 0;
  const levels = {};
  for (const track of score.tracks ?? []) {
    if (muted.has(track.name) || (anySolo && !solo.has(track.name))) {
      levels[track.name] = 0;
    } else if (typeof mix.levels?.[track.name] === 'number') {
      levels[track.name] = mix.levels[track.name];
    }
  }
  return {
    levels: Object.keys(levels).length ? levels : null,
    intensity: typeof mix.intensity === 'number' ? mix.intensity : 1,
  };
}

/**
 * The Synth lanes a bounce renders, each with its score and effective mix. Every
 * key of `options.synthScores` must name a live Synth lane of the session; a
 * score for a lane the bounce leaves silent (muted, unsoloed, unselected) is
 * ignored. Throws a request error naming the lane for a missing or unusable score.
 */
export function dawBounceSynthLanes(session, options) {
  const match = isSynthLane(session);
  const scores = options.synthScores ?? {};
  for (const id of Object.keys(scores)) {
    if (!session.lanes.some((lane) => lane.id === id && match(lane))) {
      throw new ServerError('A Synth score names a lane that is not a Synth lane of the session', { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  return selectDawLanes(session, options.laneIds).filter(match).map((lane) => {
    if (!Object.hasOwn(scores, lane.id)) {
      throw new ServerError(`Synth lane "${lane.name}" has no compiled score. Let it compile in the DAW, then bounce again.`, { status: 422, code: 'DAW_SYNTH_SCORE_MISSING' });
    }
    const checked = checkDawSynthScore(scores[lane.id], lane.synthSource);
    if (!checked.ok) throw new ServerError(`Synth lane "${lane.name}": ${checked.error}`, { status: 422, code: 'DAW_SYNTH_SCORE_INVALID' });
    return { lane, score: scores[lane.id], ...resolveSynthLaneMix(lane, checked.score) };
  });
}
