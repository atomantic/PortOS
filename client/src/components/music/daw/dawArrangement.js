/**
 * Pure DAW arrangement math: tempo grid, snapping, clip edits, audibility and
 * edit history. The server (`server/lib/daw/dawValidation.js`) owns the
 * session schema; every edit here returns a shape that schema accepts, so the
 * timeline can save each change as it is made.
 */

import { uuidv4 } from '../../../lib/uuid.js';
import { DAW_AUTOMATION_MAX_POINTS, DAW_MAX_CLIPS_PER_LANE, DAW_MAX_SECONDS, DAW_SAMPLE_RATE } from '../../../../../server/lib/daw/dawLimits.js';

const MIN_SPAN = 1 / DAW_SAMPLE_RATE;
export const HISTORY_LIMIT = 100;
export const AUTOMATION_TARGETS = {
  lane: ['gainDb', 'pan', 'muted'],
  group: ['gainDb', 'pan', 'muted'],
  master: ['gainDb', 'pan'],
};
export const AUTOMATION_META = {
  gainDb: { label: 'Gain', min: -60, max: 12, busMin: -24, defaultValue: 0, holdOnly: false },
  pan: { label: 'Pan', min: -1, max: 1, busMin: -1, defaultValue: 0, holdOnly: false },
  muted: { label: 'Mute', min: 0, max: 1, busMin: 0, defaultValue: 0, holdOnly: true },
};
export const SNAP_MODES = [
  { id: 'bar', label: 'Bar' },
  { id: 'beat', label: 'Beat' },
  { id: 'sixteenth', label: '1/4 beat' },
  { id: 'off', label: 'Off' },
];
export const LANE_KIND_LABELS = {
  audio: 'Audio', synth: 'Synth', supercollider: 'SuperCollider', tonejs: 'Tone.js', strudel: 'Strudel', ai: 'AI Gen', midi: 'MIDI', lyrics: 'Lyrics',
};
const CODE_LANE_KINDS = ['synth', 'supercollider', 'tonejs', 'strudel'];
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

const fitClipDuration = (startSec, seconds) => Math.max(MIN_SPAN, Math.min(DAW_MAX_SECONDS - startSec, round(seconds)));

export const moveClip = (clip, startSec) => Number.isFinite(startSec)
  ? { ...clip, startSec: Math.min(DAW_MAX_SECONDS - clip.durationSec, Math.max(0, round(startSec))) }
  : clip;

/** Drag the left edge to `startSec`: the source start moves with it, the right edge stays put. */
export function trimClipStart(clip, startSec) {
  if (!Number.isFinite(startSec)) return clip;
  const end = clip.startSec + clip.durationSec;
  const earliest = Math.max(0, clip.loop ? 0 : clip.startSec - clip.inSec / clip.playbackRate);
  const latestEnd = clip.loop ? end : Math.min(end, clip.startSec + clipPassSeconds(clip));
  const latest = Math.max(clip.startSec, latestEnd - MIN_SPAN);
  const next = Math.min(latest, Math.max(earliest, round(startSec)));
  const durationSec = fitClipDuration(next, end - next);
  if (clip.loop) {
    // A looped clip keeps its loop region; its span just begins earlier or later.
    return fitFades({ ...clip, startSec: next, durationSec });
  }
  const inSec = Math.max(0, round(clip.inSec + (next - clip.startSec) * clip.playbackRate));
  // Leave room for a full sample even when subtracting fractional source offsets.
  const lastIn = Math.max(clip.inSec, clip.outSec - MIN_SPAN - Number.EPSILON * clip.outSec);
  return fitFades({ ...clip, startSec: next, durationSec, inSec: Math.min(inSec, lastIn) });
}

/**
 * Drag the right edge so the clip ends at `endSec`. A one-shot cannot outrun
 * its source (`sourceSeconds`, when the decoded file is known); a looped clip
 * can be stretched as far as the session allows.
 */
export function trimClipEnd(clip, endSec, sourceSeconds = null) {
  if (!Number.isFinite(endSec)) return clip;
  if (clip.loop) return fitFades({ ...clip, durationSec: fitClipDuration(clip.startSec, endSec - clip.startSec) });
  const sourceEnd = Number.isFinite(sourceSeconds) && sourceSeconds > clip.inSec
    ? Math.min(DAW_MAX_SECONDS, sourceSeconds) : clip.outSec;
  const durationSec = fitClipDuration(clip.startSec, Math.min(endSec - clip.startSec, (sourceEnd - clip.inSec) / clip.playbackRate));
  const outSec = Math.min(sourceEnd, round(clip.inSec + durationSec * clip.playbackRate));
  const firstOut = Math.min(clip.outSec, clip.inSec + MIN_SPAN + Number.EPSILON * (clip.inSec + MIN_SPAN));
  return fitFades({ ...clip, durationSec, outSec: Math.max(firstOut, outSec) });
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
  if (!Number.isFinite(atSec) || clip.loop || offset < MIN_SPAN || offset > clip.durationSec - MIN_SPAN) return null;
  const cut = round(clip.inSec + offset * clip.playbackRate);
  const passEnd = clip.startSec + clipPassSeconds(clip);
  const rightStart = round(atSec);
  const rightDuration = round(clip.durationSec - offset);
  if (atSec >= passEnd || cut - clip.inSec < MIN_SPAN || clip.outSec - cut < MIN_SPAN
    || rightDuration < MIN_SPAN || rightStart + rightDuration > DAW_MAX_SECONDS) return null;
  const left = { ...clip, durationSec: offset, outSec: cut, fadeOutSec: 0, fadeInSec: Math.min(clip.fadeInSec, offset) };
  const right = {
    ...clip, id: idFor(), startSec: rightStart, durationSec: rightDuration, inSec: cut,
    fadeInSec: 0, fadeOutSec: Math.min(clip.fadeOutSec, rightDuration),
  };
  return [left, right];
}

export function duplicateClip(clip, idFor = () => newDawId('clip')) {
  const startSec = round(clip.startSec + clip.durationSec);
  if (startSec + clip.durationSec > DAW_MAX_SECONDS) return null;
  return { ...clip, id: idFor(), startSec };
}

/** Turning loop on keeps the span; turning it off ends the clip with its source. */
export function toggleClipLoop(clip) {
  if (clip.loop) return fitFades({ ...clip, loop: false, durationSec: fitClipDuration(clip.startSec, Math.min(clip.durationSec, clipPassSeconds(clip))) });
  return { ...clip, loop: true };
}

/** Change speed: the clip keeps its source region and its length follows the new rate. */
export function setClipRate(clip, playbackRate) {
  if (!Number.isFinite(playbackRate)) return clip;
  const rate = Math.min(4, Math.max(0.25, playbackRate));
  const durationSec = clip.loop ? clip.durationSec : fitClipDuration(clip.startSec, (clip.outSec - clip.inSec) / rate);
  return fitFades({ ...clip, playbackRate: rate, durationSec });
}

// A tiny tolerance keeps adjacent floating-point endpoints from colliding.
const overlaps = (start, end, range) => start < range.endSec - 1e-9 && end > range.startSec + 1e-9;

function clipsInRange(lane, range) {
  return lane.clips.filter((clip) => overlaps(clip.startSec, clip.startSec + clipPlaySeconds(clip), range));
}

function hasRangeCollision(lanes, range) {
  return lanes.some((lane) => lane.clips.some((clip) => overlaps(clip.startSec, clip.startSec + clip.durationSec, range)));
}

function copyClipRange(clip, range, destination, idFor) {
  const start = Math.max(range.startSec, clip.startSec);
  const originalEnd = clip.startSec + clipPlaySeconds(clip);
  const end = Math.min(range.endSec, originalEnd);
  const sourceSpan = clip.outSec - clip.inSec;
  const elapsed = (start - clip.startSec) * clip.playbackRate;
  let phase = clip.loop ? elapsed % sourceSpan : elapsed;
  if (clip.loop && (phase < 1e-9 || sourceSpan - phase < 1e-9)) phase = 0;

  const piece = (from, until, inSec, outSec, loop) => {
    const startSec = destination + (from - range.startSec);
    const durationSec = until - from;
    if (durationSec < MIN_SPAN || outSec - inSec < MIN_SPAN) return null;
    return fitFades({
      ...clip, id: idFor(), startSec, durationSec, inSec, outSec, loop,
      fadeInSec: Math.max(0, clip.fadeInSec - (from - clip.startSec)),
      fadeOutSec: Math.max(0, clip.fadeOutSec - (originalEnd - until)),
    });
  };

  if (clip.loop && phase > 0) {
    // Start with the remainder of the current pass, then loop the original source region.
    const nextPass = Math.min(end, start + (sourceSpan - phase) / clip.playbackRate);
    return [
      piece(start, nextPass, clip.inSec + phase, Math.min(clip.outSec, clip.inSec + phase + (nextPass - start) * clip.playbackRate), false),
      piece(nextPass, end, clip.inSec, clip.outSec, true),
    ].filter(Boolean);
  }
  const out = clip.loop ? clip.outSec : Math.min(clip.outSec, clip.inSec + elapsed + (end - start) * clip.playbackRate);
  return [piece(start, end, clip.inSec + phase, out, clip.loop)].filter(Boolean);
}

/** Plan a single undoable copy. The destination must be free on every selected lane. */
export function duplicateTimeRange(session, range, idFor = () => newDawId('clip')) {
  const span = range.endSec - range.startSec;
  const nextRange = { ...range, startSec: range.endSec, endSec: round(range.endSec + span) };
  if (span < MIN_SPAN || nextRange.endSec > DAW_MAX_SECONDS) return { error: 'The duplicated range exceeds the DAW time limit.' };
  const selected = session.lanes.filter((lane) => range.laneIds.includes(lane.id));
  if (hasRangeCollision(selected, nextRange)) return { error: 'The destination range already contains clips on a selected lane.' };
  const copies = new Map(selected.map((lane) => [lane.id, clipsInRange(lane, range).flatMap((clip) => copyClipRange(clip, range, nextRange.startSec, idFor))]));
  if (![...copies.values()].some((clips) => clips.length)) return { error: 'The selected range has no clips to duplicate.' };
  if (selected.some((lane) => lane.clips.length + copies.get(lane.id).length > DAW_MAX_CLIPS_PER_LANE)) {
    return { error: 'Duplicating this range would exceed the clip limit on a selected lane.' };
  }
  return {
    range: nextRange,
    session: { ...session, lanes: session.lanes.map((lane) => {
      const added = copies.get(lane.id);
      return added?.length ? { ...lane, clips: [...lane.clips, ...added] } : lane;
    }) },
  };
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
export function audibleLaneIds({ lanes, groups, importedCodeInert }, synthTrackNames = () => []) {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const laneSolo = (lane) => lane.solo || (!importedCodeInert && lane.kind === 'synth' && lane.synthSource?.trim()
    && lane.synthMix?.solo?.length && synthTrackNames(lane.id).some((name) => lane.synthMix.solo.includes(name)));
  const soloLanes = new Set(lanes.filter(laneSolo).map((lane) => lane.id));
  const anySolo = soloLanes.size > 0 || groups.some((group) => group.solo);
  const staticallyMuted = (owner) => {
    const muteCurve = hasActiveAutomation(owner, 'muted') ? owner.automation.muted : null;
    if (muteCurve) return muteCurve.points.every((point) => point.value === 1);
    return Boolean(owner?.muted);
  };
  return new Set(lanes.filter((lane) => {
    const group = byId.get(lane.groupId);
    return !staticallyMuted(lane) && !staticallyMuted(group) && (!anySolo || soloLanes.has(lane.id) || group?.solo);
  }).map((lane) => lane.id));
}

export function automationRange(target, ownerKind = 'lane') {
  const meta = AUTOMATION_META[target];
  if (!meta) return { min: 0, max: 1 };
  return { min: ownerKind === 'lane' ? meta.min : meta.busMin, max: meta.max };
}

export const automationCurveOf = (owner, target) => owner?.automation?.[target] ?? null;

export const hasActiveAutomation = (owner, target) => {
  const curve = automationCurveOf(owner, target);
  return Boolean(curve?.enabled && curve.points?.length > 0);
};

export const hasOverriddenAutomation = (owner, target) => {
  const curve = automationCurveOf(owner, target);
  return Boolean(curve && !curve.enabled && curve.points?.length > 0);
};

export function clampAutomationValue(value, target, ownerKind = 'lane') {
  if (target === 'muted') return value >= 0.5 ? 1 : 0;
  const { min, max } = automationRange(target, ownerKind);
  const clamped = Math.min(max, Math.max(min, Number.isFinite(value) ? value : 0));
  return Math.round(clamped * 1000) / 1000;
}

/** Evaluate an enabled piecewise linear/hold automation curve at `atSec`, extending endpoints to boundaries. */
export function evaluateAutomationCurve(curve, atSec, fallbackValue = 0) {
  if (!curve?.enabled || !curve.points?.length) return fallbackValue;
  const pts = curve.points;
  if (atSec <= pts[0].atSec) return pts[0].value;
  if (atSec >= pts[pts.length - 1].atSec) return pts[pts.length - 1].value;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].atSec <= atSec) lo = mid;
    else hi = mid;
  }
  const p0 = pts[lo];
  const p1 = pts[lo + 1];
  if (p0.shape === 'hold' || p1.atSec <= p0.atSec) return p0.value;
  const t = (atSec - p0.atSec) / (p1.atSec - p0.atSec);
  return p0.value + (p1.value - p0.value) * t;
}

/** Insert or replace a breakpoint while maintaining strictly increasing `atSec` and native value bounds. */
export function upsertAutomationPoint(curve, point, target, ownerKind = 'lane') {
  const atSec = Math.min(DAW_MAX_SECONDS, Math.max(0, round(point.atSec)));
  const value = clampAutomationValue(point.value, target, ownerKind);
  const shape = target === 'muted' ? 'hold' : (point.shape === 'hold' ? 'hold' : 'linear');
  const nextPoint = { atSec, value, shape };
  const existing = curve?.points ? [...curve.points] : [];
  const replaceIdx = existing.findIndex((p) => Math.abs(p.atSec - atSec) < MIN_SPAN);
  if (replaceIdx !== -1) {
    existing[replaceIdx] = nextPoint;
    return { enabled: curve ? curve.enabled : true, points: existing };
  }
  if (existing.length >= DAW_AUTOMATION_MAX_POINTS) return curve;
  const insertAt = existing.findIndex((p) => p.atSec > atSec);
  if (insertAt === -1) existing.push(nextPoint);
  else existing.splice(insertAt, 0, nextPoint);
  return { enabled: curve ? curve.enabled : true, points: existing };
}

/** Move breakpoint `index`, clamping its time strictly between neighbors so ordering stays valid. */
export function moveAutomationPoint(curve, index, next, target, ownerKind = 'lane') {
  if (!curve?.points || index < 0 || index >= curve.points.length) return curve;
  const pts = [...curve.points];
  const prev = pts[index - 1];
  const after = pts[index + 1];
  const minTime = prev ? prev.atSec + MIN_SPAN : 0;
  const maxTime = after ? after.atSec - MIN_SPAN : DAW_MAX_SECONDS;
  if (minTime > maxTime) return curve;
  const atSec = Math.min(maxTime, Math.max(minTime, round(next.atSec)));
  const value = clampAutomationValue(next.value, target, ownerKind);
  const shape = target === 'muted' ? 'hold' : pts[index].shape;
  pts[index] = { ...pts[index], atSec, value, shape };
  return { ...curve, points: pts };
}

/** Remove breakpoint `index`; returns null when no points remain so the lane clears cleanly. */
export function deleteAutomationPoint(curve, index) {
  if (!curve?.points || index < 0 || index >= curve.points.length) return curve;
  const points = curve.points.filter((_, i) => i !== index);
  return points.length ? { ...curve, points } : null;
}

/** Flip a breakpoint's segment shape between `linear` and `hold` (`muted` stays `hold`). */
export function toggleAutomationPointShape(curve, index, target) {
  if (!curve?.points || index < 0 || index >= curve.points.length || target === 'muted') return curve;
  const points = curve.points.map((pt, i) => (i === index ? { ...pt, shape: pt.shape === 'hold' ? 'linear' : 'hold' } : pt));
  return { ...curve, points };
}

/** Return the updated `automation` field for a lane/group/master after replacing or clearing one target curve. */
export function setOwnerAutomation(owner, target, nextCurve) {
  const current = { ...(owner?.automation ?? {}) };
  if (!nextCurve || !nextCurve.points?.length) delete current[target];
  else current[target] = nextCurve;
  return { automation: current };
}

/** Enable or disable an existing automation curve on an owner without losing its breakpoints. */
export function setAutomationEnabled(owner, target, enabled) {
  const curve = automationCurveOf(owner, target);
  if (!curve) return {};
  return setOwnerAutomation(owner, target, { ...curve, enabled: Boolean(enabled) });
}

/**
 * Apply a manual strip edit (`gainDb`, `pan`, `muted`): any matching enabled
 * automation lane is disabled in the same undo step while keeping its points.
 */
export function applyManualStripEdit(owner, fields) {
  let automation = null;
  for (const target of ['gainDb', 'pan', 'muted']) {
    if (!Object.hasOwn(fields, target)) continue;
    const curve = owner?.automation?.[target];
    if (curve?.enabled) {
      automation ??= { ...(owner.automation ?? {}) };
      automation[target] = { ...curve, enabled: false };
    }
  }
  return automation ? { ...fields, automation } : fields;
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
  const anySolo = trackNames.some((name) => soloSet.has(name));
  return trackNames.filter((name) => mutedSet.has(name) || (anySolo && !soloSet.has(name)));
}

/** Apply an undoable change to a Synth lane's per-track mix, omitting default values. */
export function updateSynthTrackMix(session, laneId, change, trackNames) {
  const names = trackNames && new Set(trackNames);
  const keep = (name) => !names || names.has(name);
  return mapLane(session, laneId, (lane) => {
    const prev = synthTrackMixOf(lane);
    const raw = typeof change === 'function' ? change(prev) : { ...prev, ...change };
    const levels = Object.fromEntries(
      Object.entries(raw.levels ?? {}).filter(([name, val]) => keep(name) && typeof val === 'number' && Number.isFinite(val) && Math.abs(val - 1) > 0.001),
    );
    const muted = [...new Set(raw.muted ?? [])].filter(keep);
    const solo = [...new Set(raw.solo ?? [])].filter(keep);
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

export function setDawSend(owner, target, gain) {
  const { [target]: _prior, ...sends } = owner.sends ?? {};
  return { sends: gain > 0 ? { ...sends, [target]: gain } : sends };
}

/** Remove incoming sends as part of the same history entry as the deleted return. */
export function removeDawReturn(session, id) {
  const disconnect = (owner) => Object.hasOwn(owner.sends ?? {}, id)
    ? { ...owner, ...setDawSend(owner, id, 0) } : owner;
  return {
    ...session,
    lanes: session.lanes.map(disconnect),
    groups: session.groups.map(disconnect),
    returns: (session.returns ?? []).filter((bus) => bus.id !== id).map(disconnect),
  };
}

const EDITABLE_FIELDS = ['title', 'trackId', 'bpm', 'timeSignature', 'key', 'bars', 'loopRange', 'sections', 'master', 'groups', 'lanes', 'ingredients', 'returns'];

/** The PATCH body for a session: every field the server lets a client edit. */
export const sessionPatch = (session) => ({
  // An undo can restore a legacy snapshot from before its first return was created.
  returns: [],
  ...Object.fromEntries(EDITABLE_FIELDS.filter((key) => key in session).map((key) => [key, session[key]])),
});
