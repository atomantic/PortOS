/** Match a bounce's compiled Synth scores to the session lanes that render them, compile absent ones and refuse unusable ones. */
import { ServerError } from '../../lib/errorHandler.js';
import { isActiveDawSynthLane, selectDawLanes } from '../../lib/daw/dawMixGraph.js';
import { checkDawSynthScore } from '../../lib/songSynth/songSynthDawScore.js';

const hasTrackSolo = (lane) => lane.synthMix?.solo?.length > 0;

/** Resolve a Synth lane's per-track fader, mute, solo and intensity overrides into engine render options. */
export function resolveSynthLaneMix(lane, score) {
  const mix = lane.synthMix;
  if (!mix) return { levels: null, intensity: 1 };
  const muted = new Set(mix.muted ?? []);
  const solo = new Set(mix.solo ?? []);
  const tracks = score.tracks ?? [];
  const anySolo = tracks.some(({ name }) => solo.has(name));
  const levels = {};
  for (const track of tracks) {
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

const scoreMissing = (lane, detail) => new ServerError(`Synth lane "${lane.name}" has no compiled score. ${detail}`, { status: 422, code: 'DAW_SYNTH_SCORE_MISSING' });

/**
 * Decide audibility from checked track names across the whole session.
 * Keep the validation results for reuse when resolving render options.
 */
function selectBounceLanes(session, laneIds, scores) {
  const checkedScores = new Map();
  const synthTrackNames = new Map();
  for (const lane of session.lanes) {
    if (!hasTrackSolo(lane) || !isActiveDawSynthLane(session, lane) || !Object.hasOwn(scores, lane.id)) continue;
    const checked = checkDawSynthScore(scores[lane.id], lane.synthSource);
    checkedScores.set(lane.id, checked);
    if (checked.ok) synthTrackNames.set(lane.id, checked.score.tracks.map(({ name }) => name));
  }
  return { lanes: selectDawLanes(session, laneIds, synthTrackNames), checkedScores };
}

/**
 * Compile absent scores for Synth lanes with track solos before choosing audible
 * lanes, then compile any other selected Synth lanes. Report compile errors for
 * lanes the bounce needs to render. Supplied scores are preserved for validation.
 */
export async function compileMissingSynthScores(session, options) {
  const synthScores = { ...options.synthScores };
  const synthLanes = session.lanes.filter((lane) => isActiveDawSynthLane(session, lane));
  const errors = new Map();
  const compile = async (lane) => {
    const { compileDawSynthSource } = await import('../../lib/songSynth/songSynthLocalRenderer.js');
    try {
      synthScores[lane.id] = await compileDawSynthSource(lane.synthSource);
    } catch (error) {
      errors.set(lane.id, error);
    }
  };

  for (const lane of synthLanes) {
    if (hasTrackSolo(lane) && !Object.hasOwn(synthScores, lane.id)) await compile(lane);
  }
  const { lanes } = selectBounceLanes(session, options.laneIds, synthScores);
  for (const lane of lanes) {
    if (!isActiveDawSynthLane(session, lane) || Object.hasOwn(synthScores, lane.id)) continue;
    if (!errors.has(lane.id)) await compile(lane);
    const error = errors.get(lane.id);
    if (error) {
      throw scoreMissing(lane, `The server could not compile it: ${error.message.replace(/\.?$/, '.')} It compiles declarative songs only. Let the DAW compile other code in the browser, then bounce from there.`);
    }
  }
  return Object.keys(synthScores).length ? { ...options, synthScores } : options;
}

/**
 * The audible bounce lanes and their checked Synth render options. Every score
 * must name an active Synth lane. Only lanes that render require a usable score.
 */
export function resolveDawBounceLanes(session, options) {
  const scores = options.synthScores ?? {};
  for (const id of Object.keys(scores)) {
    if (!session.lanes.some((lane) => lane.id === id && isActiveDawSynthLane(session, lane))) {
      throw new ServerError('A Synth score names a lane that is not a Synth lane of the session', { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  const { lanes, checkedScores } = selectBounceLanes(session, options.laneIds, scores);
  const synthLanes = new Map();
  for (const lane of lanes) {
    if (!isActiveDawSynthLane(session, lane)) continue;
    if (!Object.hasOwn(scores, lane.id)) throw scoreMissing(lane, 'Start the bounce again.');
    const checked = checkedScores.get(lane.id) ?? checkDawSynthScore(scores[lane.id], lane.synthSource);
    if (!checked.ok) throw new ServerError(`Synth lane "${lane.name}": ${checked.error}`, { status: 422, code: 'DAW_SYNTH_SCORE_INVALID' });
    synthLanes.set(lane.id, { score: scores[lane.id], ...resolveSynthLaneMix(lane, checked.score) });
  }
  return { lanes, synthLanes };
}
