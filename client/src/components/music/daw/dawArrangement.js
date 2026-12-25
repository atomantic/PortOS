/**
 * Pure DAW arrangement math: tempo grid, snapping, clip edits, audibility and
 * edit history. The server (`server/lib/daw/dawValidation.js`) owns the
 * session schema; every edit here returns a shape that schema accepts, so the
 * timeline can save each change as it is made.
 */

import { uuidv4 } from '../../../lib/uuid.js';

export const DAW_SAMPLE_RATE = 48000;
const MIN_SPAN = 1 / DAW_SAMPLE_RATE;
export const HISTORY_LIMIT = 100;
export const SNAP_MODES = [
  { id: 'bar', label: 'Bar' },
  { id: 'beat', label: 'Beat' },
  { id: 'sixteenth', label: '1/4 beat' },
  { id: 'off', label: 'Off' },
];
export const LANE_KIND_LABELS = {
  audio: 'Audio', synth: 'Synth', supercollider: 'SuperCollider', tonejs: 'Tone.js', strudel: 'Strudel', ai: 'AI Gen', midi: 'MIDI', lyrics: 'Lyrics',
};
export const CODE_LANE_KINDS = ['synth', 'supercollider', 'tonejs', 'strudel'];
export const isCodeLane = (lane) => Boolean(lane && CODE_LANE_KINDS.includes(lane.kind));
export const laneCodeField = (kind) => (kind === 'synth' ? 'synthSource' : kind === 'supercollider' ? 'scSource' : 'codeSource');

export const newDawId = (prefix) => `${prefix}-${uuidv4()}`;

/** A track's active take: the one a generator or an upload just made. */
export const activeRenderId = (track) => track?.renders?.findLast((render) => render.audioFilename === track.audioFilename)?.id ?? null;

/** The DAW's handoff address for one track take. */
export const dawTrackProjectPath = (trackId) => `/music/daw/track/${encodeURIComponent(trackId)}`;
export const dbToGain = (db) => 10 ** (db / 20);
const round = (seconds) => Math.round(seconds * DAW_SAMPLE_RATE) / DAW_SAMPLE_RATE;

export const beatSeconds = ({ bpm, timeSignature }) => (60 / bpm) * (4 / timeSignature[1]);
export const barSeconds = (session) => beatSeconds(session) * session.timeSignature[0];
// Bar lines are stored rounded to a sample, so a time that sits on one can read a hair beside it.
export const BAR_SLOP = 1e-3;
/** The number of the bar at `seconds`, counted from 1. */
export const barNumberAt = (seconds, session) => Math.floor(seconds / barSeconds(session) + BAR_SLOP) + 1;

/** Where audio stops: the session's bars or its last clip, whichever ends later. */
export function arrangementSeconds(session, synthSeconds = {}) {
  let end = session.bars * barSeconds(session);
  for (const lane of session.lanes) {
    if (synthSeconds[lane.id]) end = Math.max(end, synthSeconds[lane.id]);
    for (const clip of lane.clips) end = Math.max(end, clip.startSec + clip.durationSec);
  }
  return end;
}

export function snapSeconds(seconds, session, mode) {
  if (mode === 'off') return Math.max(0, round(seconds));
  const step = mode === 'bar' ? barSeconds(session) : beatSeconds(session) / (mode === 'sixteenth' ? 4 : 1);
  return Math.max(0, round(Math.round(seconds / step) * step));
}

/** How long one pass through a clip's trimmed source lasts on the timeline. */
export const clipPassSeconds = (clip) => (clip.outSec - clip.inSec) / clip.playbackRate;

/** The seconds a clip actually sounds: a looped clip fills its span, a one-shot ends with its source. */
export const clipPlaySeconds = (clip) => (clip.loop ? clip.durationSec : Math.min(clip.durationSec, clipPassSeconds(clip)));

const fitFades = (clip) => ({
  ...clip,
  fadeInSec: Math.min(clip.fadeInSec, clip.durationSec),
  fadeOutSec: Math.min(clip.fadeOutSec, clip.durationSec),
});

export const moveClip = (clip, startSec) => ({ ...clip, startSec: Math.max(0, round(startSec)) });

/** Drag the left edge to `startSec`: the source start moves with it, the right edge stays put. */
export function trimClipStart(clip, startSec) {
  const end = clip.startSec + clip.durationSec;
  const earliest = Math.max(0, clip.loop ? 0 : clip.startSec - clip.inSec / clip.playbackRate);
  const latest = clip.loop ? end : Math.min(end, clip.startSec + clipPassSeconds(clip));
  const next = round(Math.min(latest - MIN_SPAN, Math.max(earliest, startSec)));
  const shift = next - clip.startSec;
  const inSec = clip.inSec + shift * clip.playbackRate;
  if (clip.loop) {
    // A looped clip keeps its loop region; its span just begins earlier or later.
    return fitFades({ ...clip, startSec: next, durationSec: round(end - next) });
  }
  return fitFades({ ...clip, startSec: next, durationSec: round(end - next), inSec: Math.max(0, round(inSec)) });
}

/**
 * Drag the right edge so the clip ends at `endSec`. A one-shot cannot outrun
 * its source (`sourceSeconds`, when the decoded file is known); a looped clip
 * can be stretched as far as the session allows.
 */
export function trimClipEnd(clip, endSec, sourceSeconds = null) {
  let durationSec = Math.max(MIN_SPAN, endSec - clip.startSec);
  if (!clip.loop) {
    const sourceEnd = Number.isFinite(sourceSeconds) && sourceSeconds > clip.inSec ? sourceSeconds : clip.outSec;
    durationSec = Math.min(durationSec, (sourceEnd - clip.inSec) / clip.playbackRate);
    const outSec = round(clip.inSec + durationSec * clip.playbackRate);
    return fitFades({ ...clip, durationSec: round(durationSec), outSec: Math.max(clip.inSec + MIN_SPAN, outSec) });
  }
  return fitFades({ ...clip, durationSec: round(durationSec) });
}

export const setClipFades = (clip, { fadeInSec = clip.fadeInSec, fadeOutSec = clip.fadeOutSec }) => fitFades({
  ...clip,
  fadeInSec: Math.max(0, round(fadeInSec)),
  fadeOutSec: Math.max(0, round(fadeOutSec)),
});

/**
 * Cut a clip at timeline second `atSec` into two clips that sound exactly like
 * the original. Returns null when the cut is outside the clip. A looped clip
 * cannot be cut into an equivalent pair (each half would restart its loop), so
 * it returns null too.
 */
export function splitClip(clip, atSec, idFor = () => newDawId('clip')) {
  const offset = round(atSec - clip.startSec);
  if (clip.loop || offset < MIN_SPAN || offset > clip.durationSec - MIN_SPAN) return null;
  const cut = round(clip.inSec + offset * clip.playbackRate);
  const passEnd = clip.startSec + clipPassSeconds(clip);
  if (atSec >= passEnd) return null;
  const left = { ...clip, durationSec: offset, outSec: cut, fadeOutSec: 0, fadeInSec: Math.min(clip.fadeInSec, offset) };
  const right = {
    ...clip, id: idFor(), startSec: round(atSec), durationSec: round(clip.durationSec - offset), inSec: cut,
    fadeInSec: 0, fadeOutSec: Math.min(clip.fadeOutSec, round(clip.durationSec - offset)),
  };
  return [left, right];
}

export const duplicateClip = (clip, idFor = () => newDawId('clip')) => ({
  ...clip, id: idFor(), startSec: round(clip.startSec + clip.durationSec),
});

/** Turning loop on keeps the span; turning it off ends the clip with its source. */
export function toggleClipLoop(clip) {
  if (clip.loop) return fitFades({ ...clip, loop: false, durationSec: round(Math.min(clip.durationSec, clipPassSeconds(clip))) });
  return { ...clip, loop: true };
}

/** Change speed: the clip keeps its source region and its length follows the new rate. */
export function setClipRate(clip, playbackRate) {
  const rate = Math.min(4, Math.max(0.25, playbackRate));
  const durationSec = clip.loop ? clip.durationSec : round((clip.outSec - clip.inSec) / rate);
  return fitFades({ ...clip, playbackRate: rate, durationSec });
}

export const mapLane = (session, laneId, change) => ({
  ...session,
  lanes: session.lanes.map((lane) => (lane.id === laneId ? { ...lane, ...change(lane) } : lane)),
});

export function moveLane(session, laneId, delta) {
  const index = session.lanes.findIndex((lane) => lane.id === laneId);
  const target = index + delta;
  if (index === -1 || target < 0 || target >= session.lanes.length) return session;
  const lanes = [...session.lanes];
  [lanes[index], lanes[target]] = [lanes[target], lanes[index]];
  return { ...session, lanes };
}

export const mapClip = (session, laneId, clipId, change) => mapLane(session, laneId, (lane) => ({
  clips: lane.clips.map((clip) => (clip.id === clipId ? change(clip) : clip)),
}));

/** The lanes that sound, by the same rules as the server bounce (`selectDawLanes`). */
export function audibleLaneIds({ lanes, groups }) {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const anySolo = lanes.some((lane) => lane.solo || lane.synthMix?.solo?.length > 0) || groups.some((group) => group.solo);
  return new Set(lanes.filter((lane) => {
    const group = byId.get(lane.groupId);
    const laneSolo = lane.solo || lane.synthMix?.solo?.length > 0;
    return !lane.muted && !group?.muted && (!anySolo || laneSolo || group?.solo);
  }).map((lane) => lane.id));
}

/** Normalize a Synth lane's per-track mix overrides. */
export function synthTrackMixOf(lane) {
  const mix = lane?.synthMix;
  return {
    intensity: typeof mix?.intensity === 'number' ? mix.intensity : 1,
    levels: mix?.levels ?? {},
    muted: Array.isArray(mix?.muted) ? mix.muted : [],
    solo: Array.isArray(mix?.solo) ? mix.solo : [],
  };
}

/** Track names silenced by a Synth lane's per-track mute and solo switches. */
export function synthTrackSilentNames(lane, trackNames = []) {
  const { muted, solo } = synthTrackMixOf(lane);
  const mutedSet = new Set(muted);
  const soloSet = new Set(solo);
  const anySolo = soloSet.size > 0;
  return trackNames.filter((name) => mutedSet.has(name) || (anySolo && !soloSet.has(name)));
}

/** Apply an undoable change to a Synth lane's per-track mix, omitting default values. */
export function updateSynthTrackMix(session, laneId, change) {
  return mapLane(session, laneId, (lane) => {
    const prev = synthTrackMixOf(lane);
    const raw = typeof change === 'function' ? change(prev) : { ...prev, ...change };
    const levels = Object.fromEntries(
      Object.entries(raw.levels ?? {}).filter(([, val]) => typeof val === 'number' && Number.isFinite(val) && Math.abs(val - 1) > 0.001),
    );
    const muted = [...new Set(raw.muted ?? [])];
    const solo = [...new Set(raw.solo ?? [])];
    const intensity = typeof raw.intensity === 'number' && Number.isFinite(raw.intensity) ? Math.min(1, Math.max(0, raw.intensity)) : 1;
    const next = {
      ...(intensity < 0.999 ? { intensity } : {}),
      ...(Object.keys(levels).length ? { levels } : {}),
      ...(muted.length ? { muted } : {}),
      ...(solo.length ? { solo } : {}),
    };
    return { synthMix: Object.keys(next).length ? next : undefined };
  });
}

/**
 * Gain points for one clip, relative to the moment its audio starts at
 * `elapsed` seconds into the clip: `[[seconds from start, gain], …]`, ready
 * for `setValueAtTime` / `linearRampToValueAtTime`.
 */
export function clipEnvelope(clip, elapsed = 0) {
  const gain = dbToGain(clip.gainDb);
  const length = clipPlaySeconds(clip);
  const fadeOutAt = Math.max(0, length - clip.fadeOutSec);
  const at = (time) => {
    let value = gain;
    if (clip.fadeInSec > 0 && time < clip.fadeInSec) value *= time / clip.fadeInSec;
    if (clip.fadeOutSec > 0 && time > fadeOutAt) value *= Math.max(0, (length - time) / clip.fadeOutSec);
    return value;
  };
  const points = [[0, at(elapsed)]];
  for (const time of [clip.fadeInSec, fadeOutAt, length]) {
    if (time > elapsed && time <= length) points.push([time - elapsed, at(time)]);
  }
  return points.sort((a, b) => a[0] - b[0]);
}

export const emptyHistory = (present) => ({ past: [], present, future: [] });

export function pushHistory(history, next) {
  if (next === history.present) return history;
  return { past: [...history.past, history.present].slice(-HISTORY_LIMIT), present: next, future: [] };
}

export function undoHistory(history) {
  if (!history.past.length) return history;
  return { past: history.past.slice(0, -1), present: history.past.at(-1), future: [history.present, ...history.future] };
}

/** Apply `change` (returns the session itself when there is nothing to do) to every undo step. */
export const rewriteHistory = ({ past, present, future }, change) => ({
  past: past.map(change), present: change(present), future: future.map(change),
});

export function redoHistory(history) {
  if (!history.future.length) return history;
  return { past: [...history.past, history.present], present: history.future[0], future: history.future.slice(1) };
}

const EDITABLE_FIELDS = ['title', 'trackId', 'bpm', 'timeSignature', 'key', 'bars', 'loopRange', 'sections', 'master', 'groups', 'lanes', 'ingredients'];

/** The PATCH body for a session: every field the server lets a client edit. */
export const sessionPatch = (session) => Object.fromEntries(EDITABLE_FIELDS.filter((key) => key in session).map((key) => [key, session[key]]));
