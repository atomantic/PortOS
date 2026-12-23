/**
 * Build a Plan coverage request (#25122) from a Music Video project or a Film script plan, for a selected range.
 *
 * Pure and shared with the client, so both editors send the API the same shape. Times measured from real
 * media (aligned lyric words, rendered voice lines, beats, marks a director places on a clip) are
 * `observed`; times PortOS only estimates (interpolated words, script lines spread across their shot) are
 * `suggested`. A take is listed only where its alignment to the timeline is known; a clip played at
 * another speed or in reverse is left out rather than mapped wrongly, and named in `excluded` with the reason.
 */
import { SHOT_TYPES, normalizeShotType } from '../shotGrammar.js';
import { cameraMovementFromText, getCameraMovement } from '../cameraMovements.js';
import { clipAudioOffsetSec, selectedPerformanceInstruction } from '../musicVideo/musicVideoShotTiming.js';
import { clipOffsetSec, clipReversed, clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { filmSpeakerName } from '../film/filmScript.js';
import { filmShotCamera } from '../film/camera/filmCameraSetups.js';

const timed = (n) => typeof n === 'number' && Number.isFinite(n);
const overlaps = (start, end, window) => end > window.startSec && start < window.endSec;
const SHOT_TYPE_WORDS = [...SHOT_TYPES].sort((a, b) => b.length - a.length);

/** The shot size named in free-text direction ("close-up on the hands"), or null. */
export function framingFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const lower = text.toLowerCase();
  const exact = normalizeShotType(lower);
  if (exact) return exact;
  for (const phrase of ['extreme close-up', 'extreme closeup', 'medium close-up', 'close-up', 'closeup', 'over the shoulder', 'two shot', 'establishing']) {
    if (lower.includes(phrase)) return normalizeShotType(phrase);
  }
  return SHOT_TYPE_WORDS.find((type) => new RegExp(`(?:^|[^a-z-])${type}(?:$|[^a-z-])`).test(lower)) || null;
}

/** Director-placed marks (a glance, a held reaction, an action) are observed on the media they were marked on. */
const markCues = (marks, window) => (marks || [])
  .filter((mark) => timed(mark.startSec) && overlaps(mark.startSec, timed(mark.endSec) ? mark.endSec : mark.startSec + 1e-3, window))
  .map((mark) => ({ ...mark, source: 'observed' }));

const cutsInside = (starts, window) => [...new Set(starts.filter((t) => timed(t) && t > window.startSec && t < window.endSec))].sort((a, b) => a - b).map((atSec) => ({ atSec }));

/** Why a shot's speed or direction leaves its takes without a 1x source mapping, or null when they have one. */
function retimeReason(speed, reversed) {
  const changes = [clipSpeedRate(speed) !== 1 ? 'plays at another speed' : null, reversed ? 'plays in reverse' : null].filter(Boolean);
  return changes.length ? `The shot ${changes.join(' and ')}, so the take's frames have no 1x place on the timeline.` : null;
}

const hasClip = (scene) => Boolean(scene?.videoHistoryId) && timed(scene.startSec) && timed(scene.endSec) && scene.endSec > scene.startSec;
const sceneTakeId = (scene) => ({ id: `scene:${scene.sceneId}`, label: scene.label || scene.sceneId });

function musicVideoTake(scene) {
  if (!hasClip(scene) || retimeReason(scene, clipReversed(scene))) return null;
  const sheet = scene.shotSheet || {};
  const base = {
    ...sceneTakeId(scene),
    cameraId: sheet.cameraId || null,
    framing: framingFromText(sheet.view) || getCameraMovement(scene.camera?.move)?.startFraming || null,
    move: getCameraMovement(scene.camera?.move) ? scene.camera.move : null,
    ...(sheet.characters?.length ? { subjects: sheet.characters.slice(0, 20) } : {}),
  };
  const instruction = selectedPerformanceInstruction(scene);
  if (instruction) {
    // Clip time t plays song time audioWindow.startSec + t - offset: the performance is locked to the master.
    const window = instruction.audioWindow;
    if (!timed(window?.startSec) || !timed(window?.endSec)) return null;
    const offset = clipAudioOffsetSec(instruction);
    return { ...base, syncSec: window.startSec - offset, inSec: 0, outSec: window.endSec - window.startSec + offset };
  }
  const offset = clipOffsetSec(scene);
  const span = scene.endSec - scene.startSec;
  const length = Math.max(span + Math.max(0, offset), timed(scene.clipLengthSec) ? scene.clipLengthSec : 0);
  return { ...base, syncSec: scene.startSec - offset, inSec: Math.max(0, offset), outSec: length };
}

/**
 * A Plan coverage request for `window` of a Music Video project: its shots' selected clips as takes, its
 * cameras, the shot boundaries inside the range as authored cuts, and its lyric lines, words, phrases and beats.
 */
export function musicVideoCoverageInput(project, window, { marks = [], holds = [], preferences, locks, fps = 24 } = {}) {
  const scenes = (project?.scenes || []).filter((scene) => timed(scene.startSec) && timed(scene.endSec) && overlaps(scene.startSec, scene.endSec, window));
  const cues = [];
  for (const cue of project?.lyricCues || []) {
    if (!timed(cue.startSec) || !timed(cue.endSec) || !overlaps(cue.startSec, cue.endSec, window)) continue;
    const voice = cue.voice ? { speaker: cue.voice } : {};
    cues.push({ kind: 'line', startSec: cue.startSec, endSec: cue.endSec, text: cue.text || '', ...voice, source: cue.unconfirmed || cue.suspect ? 'suggested' : 'observed' });
    for (const word of cue.words || []) {
      if (timed(word.startSec) && timed(word.endSec) && word.endSec > word.startSec) {
        cues.push({ kind: 'word', startSec: word.startSec, endSec: word.endSec, text: word.w || '', ...voice, source: word.conf === 'interpolated' ? 'suggested' : 'observed' });
      }
    }
  }
  for (const phrase of project?.phrases || []) {
    if (timed(phrase.startSec) && timed(phrase.endSec) && overlaps(phrase.startSec, phrase.endSec, window)) {
      cues.push({ kind: 'phrase', startSec: phrase.startSec, endSec: phrase.endSec, ...(phrase.intent ? { text: String(phrase.intent).slice(0, 500) } : {}), source: 'suggested' });
    }
  }
  for (const beat of project?.audioAnalysis?.beats || []) {
    if (timed(beat) && beat >= window.startSec && beat <= window.endSec) cues.push({ kind: 'beat', startSec: beat, source: 'observed' });
  }
  return {
    editor: 'music-video',
    revision: String(project?.updatedAt || project?.id || 'unsaved'),
    fps,
    window: { startSec: window.startSec, endSec: window.endSec },
    takes: scenes.map(musicVideoTake).filter(Boolean),
    excluded: scenes.filter(hasClip).flatMap((scene) => {
      const reason = retimeReason(scene, clipReversed(scene));
      return reason ? [{ ...sceneTakeId(scene), reason }] : [];
    }),
    cameras: (project?.cameras || []).map((camera) => ({ id: camera.id, ...(camera.name ? { label: camera.name } : {}) })),
    holds,
    cues: [...cues, ...markCues(marks, window)],
    cuts: cutsInside(scenes.map((scene) => scene.startSec), window),
    ...(preferences ? { preferences } : {}),
    ...(locks?.length ? { locks } : {}),
  };
}

// Script lines in a shot are not timed: spread them across the shot by length, as suggestions.
function estimatedFilmLines(shot) {
  const spoken = (shot.blocks || []).filter((block) => block.name).map((block) => ({
    speaker: filmSpeakerName(block.name),
    text: block.text.split('\n').filter((line) => !/^\(.*\)$/.test(line)).join(' ').trim(),
  })).filter((line) => line.text);
  const total = spoken.reduce((sum, line) => sum + line.text.length, 0);
  let at = shot.startSec;
  return spoken.map((line) => {
    const endSec = at + ((shot.endSec - shot.startSec) * line.text.length) / total;
    const cue = { kind: 'line', startSec: at, endSec, text: line.text.slice(0, 500), speaker: line.speaker.slice(0, 120), source: 'suggested' };
    at = endSec;
    return cue;
  });
}

/** A Film shot whose finishing retimes or reverses its clip: its takes have no 1x source mapping to plan against. */
export const filmShotRetimed = (finish) => clipSpeedRate(finish) !== 1 || finish?.reverse === true;

/**
 * A Plan coverage request for `window` of a parsed Film script (`filmScript(body)`): each shot's usable
 * clip takes (playing from the shot's clip start; a retimed or reversed shot's takes are listed in `excluded`), the shot boundaries as authored cuts, and dialogue lines —
 * measured from the rendered Dialogue track when it is current, else estimated from the script. Opted-in
 * `transcript` words (local Whisper on the takes) are observed word cues. A draft's camera setups (#25113)
 * are the cameras: each take carries its shot's setup, shot size and move, which outrank the direction text.
 */
export function filmCoverageInput(plan, window, {
  revision, dialogue = null, clipSeconds = {}, clipStarts = {}, finishing = null, transcript = [], marks = [], holds = [], preferences, locks, fps = 24,
} = {}) {
  const shots = (plan?.scenes || []).filter((shot) => overlaps(shot.startSec, shot.endSec, window));
  const setups = finishing?.cameras?.setups || [];
  const excluded = [];
  const takes = shots.flatMap((shot) => {
    const speakers = [...new Set((shot.blocks || []).filter((block) => block.name).map((block) => filmSpeakerName(block.name)))];
    const camera = filmShotCamera(finishing, shot.sceneId);
    const setupMove = camera?.fields.motion?.move;
    const clipStart = timed(clipStarts[shot.sceneId]) ? clipStarts[shot.sceneId] : 0;
    // A retimed or reversed shot has no 1x source mapping, so Apply must not move its clip start from one.
    const finish = finishing?.shots?.[shot.sceneId];
    const usable = (shot.takes || []).filter((take) => take.video && take.review !== 'rejected')
      .map((take) => ({ take, id: `${shot.sceneId}:${take.filename}`, label: `${shot.sceneId} · ${take.label || take.name}` }));
    if (filmShotRetimed(finish)) {
      const reason = retimeReason(finish, finish.reverse === true);
      excluded.push(...usable.map(({ id, label }) => ({ id, label, reason })));
      return [];
    }
    return usable.map(({ take, id, label }) => ({
      id,
      label,
      cameraId: camera?.setup ? camera.setupId : null,
      framing: camera?.fields.shotSize || framingFromText(shot.direction),
      move: setupMove || cameraMovementFromText(shot.direction) || null,
      ...(speakers.length ? { subjects: speakers.slice(0, 20) } : {}),
      // Source second clipStart plays at the shot's start; earlier frames are handles a moved cut can use.
      syncSec: shot.startSec - clipStart,
      inSec: 0,
      outSec: timed(clipSeconds[take.src]) && clipSeconds[take.src] > 0 ? clipSeconds[take.src] : clipStart + shot.endSec - shot.startSec,
    }));
  });
  const measured = dialogue?.current && Array.isArray(dialogue.lines) && dialogue.lines.length;
  const lines = measured
    ? dialogue.lines.map((line) => ({
      kind: 'line', startSec: line.startSec + (dialogue.offsetSec || 0), endSec: line.startSec + (dialogue.offsetSec || 0) + line.durationSec,
      text: String(line.text || '').slice(0, 500), ...(line.speaker ? { speaker: String(line.speaker).slice(0, 120) } : {}), source: 'observed',
    }))
    : shots.flatMap(estimatedFilmLines);
  const words = measured ? [] : (transcript || []).filter((word) => timed(word.startSec) && timed(word.endSec) && word.endSec > word.startSec)
    .map((word) => ({ kind: 'word', startSec: word.startSec, endSec: word.endSec, text: String(word.text || '').slice(0, 500), source: 'observed' }));
  return {
    editor: 'film',
    revision,
    fps,
    window: { startSec: window.startSec, endSec: window.endSec },
    takes,
    excluded,
    cameras: setups.map((setup) => ({ id: setup.id, label: setup.name })),
    holds,
    cues: [...[...lines, ...words].filter((cue) => overlaps(cue.startSec, cue.endSec, window)), ...markCues(marks, window)],
    cuts: cutsInside(shots.map((shot) => shot.startSec), window),
    ...(preferences ? { preferences } : {}),
    ...(locks?.length ? { locks } : {}),
  };
}
