/**
 * Music Video render plan: resolve the master audio, every shot's clip, the
 * beat snap, the cold open and the sound bed into the clip list the final
 * render and the shot segment cache both cut from.
 *
 * Split out of render.js so shotSegment*.js can plan without importing the render orchestrator
 * (#17578).
 */
import { shotImageTreatmentAspect } from '../../../lib/musicVideo/musicVideoImageTreatments.js';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { PATHS } from '../../../lib/fileUtils.js';
import { createRevisionCache, revisionFromStat } from '../../../lib/fileRevisionCache.js';
import { pathExists as fileExists } from '../../../lib/fileCore.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { findFfmpeg, hasAudioStream, safeUnder, probeVideoDuration, probeVideoGeometryResult } from '../../../lib/ffmpeg.js';
import { assertMusicVideoMediaSelections } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { loadHistory } from '../../videoGen/history.js';
import { getTrack } from '../../tracks/index.js';
import { nameShots } from '../productionReview.js';
import { resolveMasterAudioPath } from '../masterAudioPath.js';
import { COVERAGE_TOLERANCE_SEC, MUSIC_VIDEO_FRAME_FITS, clipLoops, clipMirrored, clipNeedsMoreFootage, clipPlaybackWindow, clipReversed, sceneHasAuthoredSpan, sceneUsesAuthoredTiming, sceneVisualLayer, wordTimedScenes } from '../../../lib/musicVideo/musicVideoLayers.js';
import { assertSongAudioCurrent } from '../../../lib/musicVideo/musicVideoSongAudio.js';
import { musicVideoAspect } from '../../../lib/musicVideo/musicVideoAspect.js';
import { coldOpenPlan, withSongScenesOnly } from '../../../lib/musicVideo/musicVideoColdOpen.js';
import { selectedPerformanceInstruction } from '../../../lib/musicVideo/musicVideoShotTiming.js';
import { resolveSourceTake, scenePlayableClipId } from '../../../lib/musicVideo/musicVideoSourceTake.js';
import { assertCurrentPerformanceTakes, withDraftPerformanceFallbacks } from '../performanceShot.js';
import { songClipSound } from '../../../lib/musicVideo/musicVideoClipSound.js';
import { projectSoundBed } from '../soundBed.js';
import { audioLayerBeds } from '../audioLayers.js';
import { rendersIntercut, usesLoudTierEverywhere } from '../../../lib/musicVideo/musicVideoProductionMedium.js';
import { plannedTransitions, sceneCutEffect } from '../../../lib/musicVideo/musicVideoCutEffects.js';
import { applyCameraCutDefaults, sceneTransitions } from '../../../lib/musicVideo/musicVideoTransitions.js';
import { MUSIC_VIDEO_CAMERA_FRAME_ASPECTS, musicVideoOverscan, shotCamera } from '../../../lib/musicVideo/musicVideoFilmLook.js';
import { stillMoveForCamera } from '../../../lib/cameraMovements.js';
import { isEndFrameImageEffect, sceneImageEffect, scenePhotoSequence } from '../../../lib/musicVideo/musicVideoImageEffects.js';
import { osdDateText } from './renderFfmpegArgs.js';
import { round3 } from '../../../lib/primitives/roundNumber.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';

export const CLIP_PROBE_UNAVAILABLE = 'CLIP_PROBE_UNAVAILABLE';

const PROBE_CONCURRENCY = 4;
const pathExists = async (path) => Boolean(path) && fileExists(path);
const newProbeCache = () => ({ geometry: new Map(), audio: new Map() });
const hasRecordedGeometry = (entry) => entry && [entry.numFrames, entry.fps, entry.width, entry.height]
  .every(value => Number.isFinite(Number(value)) && Number(value) > 0);

async function loadRenderHistory() {
  const history = await loadHistory();
  return new Map((Array.isArray(history) ? history : []).map((entry) => [entry.id, entry]));
}

// Probe answers kept for the life of the process, each valid for one file
// revision. Only successful answers are kept: a busy machine or a half-written
// file must be checked again, and `hasAudioStream` also says `false` when the
// probe failed.
const keptGeometry = createRevisionCache();
const keptAudio = createRevisionCache();

// `revisions` maps a path to its file revision; a path without one is always probed.
async function cacheClipProbes(paths, cache, probe, { kept, revisions, succeeded }) {
  const pending = [...new Set(paths)].filter((path) => !cache.has(path));
  await mapWithConcurrency(pending, PROBE_CONCURRENCY, async (path) => {
    const revision = revisions.get(path);
    let answer = revision ? kept.get(path, revision) : undefined;
    if (answer === undefined) {
      answer = await probe(path);
      if (revision && succeeded(answer)) kept.set(path, revision, answer);
    }
    cache.set(path, answer);
  });
}

// #8977: a performance take is placed by the immutable shot instruction it was
// generated with — its footage starts `edit.inSec` into the clip (the audio
// window was padded to the provider minimum) and ends at `edit.outSec`. It
// never loops: repeating a sung take would desync the mouth from the song.
const performanceEdit = (scene) => selectedPerformanceInstruction(scene)?.edit ?? null;
// A shot's switched-on cut effect for its clip (else the one its storyboard row plans), or nothing.
const cutEffectOf = (scene, planned) => {
  const effect = sceneCutEffect(scene, planned.get(scene.sceneId));
  return effect?.enabled ? { cutEffect: effect } : {};
};

const COVERAGE_RESOLUTIONS = Object.freeze(['hold', 'trim', 'continue', 'replace', 'loop']);

/**
 * Pure: the snapped clips whose authored span needs more footage than their
 * non-looping source clip provides (one set to hold its last frame is covered). Returns
 * `[{ sceneId, spanSec, clipSec, shortBySec }]` (empty when every shot is covered).
 */
function findCoverageShortfalls(clips, { toleranceSec = COVERAGE_TOLERANCE_SEC } = {}) {
  const out = [];
  for (const clip of Array.isArray(clips) ? clips : []) {
    if (clip.layer) continue;
    const spanSec = clip.outSec - clip.inSec;
    const clipSec = clip.sourceSec ?? clip.duration;
    if (clipNeedsMoreFootage({ loop: clip.loop, holdLastFrame: clip.holdLastFrame, spanSec, clipSec }, toleranceSec)) {
      const round = (n) => Math.round(n * 100) / 100;
      out.push({ sceneId: clip.sceneId, spanSec: round(spanSec), clipSec: round(clipSec), shortBySec: round(spanSec - clipSec) });
    }
  }
  return out;
}

// #8988: resolve the project's explicitly chosen sound-design bed (a
// music-library track) to a verified path under data/music/, and the audio
// layers placed on the editor timeline (audioLayers.js) to bed-chain entries
// on song time. Null when the song is the sole audio master (the default).
// The answer is `{ path, volume, layers }`: `path` is null when only layers
// are set. Every caller hands it to buildSongAudioMix (clipSoundMix.js),
// which cuts each layer at the song's end.
export async function resolveSoundBedPath(project) {
  const bed = projectSoundBed(project);
  let path = null;
  // A (synced) record naming the song itself as its bed mixes nothing.
  if (bed && bed.trackId !== project.trackId) {
    const track = await getTrack(bed.trackId);
    path = track?.audioFilename ? safeUnder(PATHS.music, track.audioFilename) : null;
    if (!await pathExists(path)) {
      throw new ServerError('The sound-design bed track is missing — choose another bed or clear it', { status: 404, code: 'SOUND_BED_MISSING' });
    }
  }
  const layers = await audioLayerBeds(project, {
    resolvePath: async (filename) => {
      const safe = safeUnder(PATHS.music, filename);
      if (!await pathExists(safe)) {
        throw new ServerError('An audio layer\'s file is missing — remove that layer or upload it again', { status: 404, code: 'AUDIO_LAYER_MISSING' });
      }
      return safe;
    },
    durationOf: (_layer, assetPath) => probeVideoDuration(assetPath).catch(() => null),
  });
  if (!path && !layers.length) return null;
  return { path, volume: path ? bed.volume : null, layers };
}

// A still/card section has no source clip to measure, so its authored span IS
// its length. Null when the scene is not timed.
const authoredSpan = (scene) => (sceneHasAuthoredSpan(scene) ? round3(scene.endSec - scene.startSec) : null);

// A draft's stand-in for a shot with no picture: black for its authored span, like a blank card.
const blackHold = (scene) => {
  const spanSec = authoredSpan(scene);
  return { sceneId: scene.sceneId, layer: 'card', inSec: 0, outSec: spanSec, duration: spanSec, sourceSec: spanSec, cardText: '', cardColor: '#000000' };
};

// A composed render's non-footage section — a still, a card or a code shot —
// or the problem that keeps it out of the render: `untimed` (no authored span
// to take a length from) or `missing-still` (the selected reference frame is gone).
function sectionClip(scene, layer, planned, options) {
  const spanSec = authoredSpan(scene);
  if (spanSec == null) return { problem: 'untimed' };
  const section = { sceneId: scene.sceneId, layer, inSec: 0, outSec: spanSec, duration: spanSec, sourceSec: spanSec, ...sceneTransitions(scene), ...cutEffectOf(scene, planned) };
  // A composed render has no code to run: a code shot (#10297) is a black
  // ground the typography layer draws over, cut exactly like a blank card.
  if (layer === 'code') return { clip: { ...section, layer: 'card', cardText: '', cardColor: '#000000' } };
  if (layer === 'card') {
    // A blank card falls back to the shot's own line, so a silence card is not left black.
    const cardText = [scene.cardText, scene.lyricText].find((t) => typeof t === 'string' && t.trim())?.trim() || '';
    return { clip: { ...section, cardText, cardColor: /^#[0-9a-f]{6}$/i.test(scene.cardColor || '') ? scene.cardColor : '#000000' } };
  }
  return stillClip(scene, section, options);
}

// Lazy import pays for Sharp only when at least one image is treated.
async function treatedRenderPath(scene, id, original, project) {
  if (!original || !scene.imageTreatments?.length) return original;
  const { resolveTreatedShotImage } = await import('../imageTreatments.js');
  return resolveTreatedShotImage(scene, id, original, shotImageTreatmentAspect(project, scene, id));
}

// Rough cuts read the original image without materializing a treatment cache.
async function shotImage(scene, id, project, roughCut) {
  if (roughCut) return roughCut.localMedia(PATHS.images, id);
  const path = safeUnder(PATHS.images, id);
  return await pathExists(path) ? treatedRenderPath(scene, id, path, project) : null;
}

async function stillClip(scene, section, { layered, project, roughCut }) {
  const sequence = layered && scenePhotoSequence(scene);
  const photoPaths = sequence ? await Promise.all(sequence.imageIds.map(id => shotImage(scene, id, project, roughCut))) : null;
  if (sequence && (!photoPaths.length || photoPaths.some(path => !path))) {
    if (roughCut) return { problem: 'missing-sequence-photos' };
    throw new ServerError('A selected sequence photo is missing. Pick the missing photos before rendering.', {
      status: 404, code: 'MISSING_SEQUENCE_PHOTOS', context: { sceneId: scene.sceneId,
        imageIds: sequence.imageIds.filter((_id, i) => !photoPaths[i]) },
    });
  }
  const imagePath = photoPaths?.[0] || await shotImage(scene, scene.referenceImageId, project, roughCut);
  if (!imagePath) return { problem: 'missing-still' };
  // An end-frame effect reads the second still; without it on disk the still plays alone.
  const effect = sceneImageEffect(scene, { layered });
  const needsEnd = effect && isEndFrameImageEffect(effect.effect);
  const endImagePath = needsEnd ? await shotImage(scene, scene.endImageId, project, roughCut) : null;
  if (roughCut && needsEnd && !endImagePath) roughCut.problems.push({ sceneId: scene.sceneId, reason: 'missing-end-frame' });
  const playable = effect && (!needsEnd || endImagePath);
  return { clip: { ...section, imagePath, move: scene.stillMove || stillMoveForCamera(scene.camera) || 'hold',
    ...(sequence ? { photoPaths, photoSequence: scene.photoSequence, photoStartSec: scene.startSec, photoEndSec: scene.endSec } : {}),
    ...(playable ? { effect, ...(endImagePath ? { endImagePath } : {}) } : {}) } };
}

function footageGeometry(videoPath, measured) {
  if (!videoPath || !hasRecordedGeometry(measured)) return null;
  const duration = measured.numFrames / measured.fps;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return { videoPath, width: measured.width, height: measured.height, fps: measured.fps, duration };
}

async function selectedFootageFile(filename) {
  if (!filename) return { problem: 'missing-clip' };
  const videoPath = safeUnder(PATHS.videos, filename);
  if (!videoPath) return { problem: 'invalid-clip' };
  try {
    const file = await stat(videoPath);
    if (!file.isFile()) return { problem: 'invalid-clip' };
    // Without a size and a modification time, a replaced file could not be told apart.
    const revision = Number.isFinite(file.size) && Number.isFinite(file.mtimeMs) ? revisionFromStat(file) : null;
    return { videoPath, revision };
  } catch (err) {
    return { problem: ['ENOENT', 'ENOTDIR'].includes(err.code) ? 'missing-clip' : 'probe-unavailable' };
  }
}

async function footageClip(scene, geometry, clipSound, planned, editOverride, project, roughCut) {
  const edit = editOverride !== undefined ? editOverride : performanceEdit(scene);
  const { rate, leadSec, inSec, outSec, sourceSec } = clipPlaybackWindow(scene, edit, geometry.duration);
  return { clip: {
    sceneId: scene.sceneId,
    videoPath: geometry.videoPath,
    width: geometry.width,
    height: geometry.height,
    fps: geometry.fps,
    duration: outSec - inSec,
    // The playable source length survives the beat snap (which rewrites
    // `duration` to the rendered span) so coverage can be judged against it.
    sourceSec,
    ...(roughCut ? { mediaDuration: geometry.duration } : {}),
    // A reversed clip is read once, backwards, and holds its last frame rather than looping.
    loop: clipLoops(scene, edit),
    ...(clipReversed(scene) ? { reverse: true } : {}),
    // The director chose to hold the last frame over a shot longer than its clip.
    ...(scene.holdLastFrame === true ? { holdLastFrame: true } : {}),
    // The shot plays its own sound over the song, when its clip has any.
    ...(clipSound ? { clipSound } : {}),
    ...(rate !== 1 ? { rate } : {}),
    ...(leadSec > 0 ? { leadSec } : {}),
    inSec,
    outSec,
    ...await footageFrameFit(scene, project, roughCut),
    // VHS glitches on its cuts (musicVideoTransitions.js) ride over the edit without moving it.
    ...sceneTransitions(scene),
    // So does a beat toggle on its cut out (musicVideoCutEffects.js).
    ...cutEffectOf(scene, planned),
  } };
}

async function prepareFootageProbes(footage, getHistoryMap, probeCache, roughCut) {
  if (!footage.length) return;
  const historyMap = await getHistoryMap();
  for (const shot of footage) {
    shot.entry = historyMap.get(shot.played.videoHistoryId);
    if (roughCut) {
      shot.videoPath = await roughCut.localMedia(PATHS.videos, shot.entry?.filename);
    } else {
      Object.assign(shot, await selectedFootageFile(shot.entry?.filename));
    }
  }
  // A rough cut sets no revisions, so its own probe is never kept.
  const revisions = new Map(footage.filter(({ revision }) => revision).map(({ videoPath, revision }) => [videoPath, revision]));
  await cacheClipProbes(
    footage.filter(({ entry, videoPath }) => videoPath && (roughCut || !hasRecordedGeometry(entry))).map(({ videoPath }) => videoPath),
    probeCache.geometry, path => roughCut ? roughCut.probeGeometry(path) : probeVideoGeometryResult(path),
    { kept: keptGeometry, revisions, succeeded: (answer) => answer?.status === 'ok' },
  );
  for (const shot of footage) {
    if (shot.problem) continue;
    const measured = probeCache.geometry.get(shot.videoPath);
    if (roughCut) {
      shot.geometry = footageGeometry(shot.videoPath, measured);
      if (!shot.geometry) shot.problem = 'missing-clip';
      continue;
    }
    const geometry = hasRecordedGeometry(shot.entry) ? shot.entry : measured?.geometry;
    shot.geometry = footageGeometry(shot.videoPath, geometry);
    if (!shot.geometry) shot.problem = measured?.status === 'unavailable' ? 'probe-unavailable' : 'invalid-clip';
    shot.clipSound = songClipSound(shot.shot);
  }
  await cacheClipProbes(
    footage.filter(({ geometry, clipSound }) => geometry && clipSound).map(({ videoPath }) => videoPath),
    probeCache.audio, (path) => hasAudioStream(path),
    { kept: keptAudio, revisions, succeeded: (answer) => answer === true },
  );
}

// Resolve every scene that has a generated i2v clip (`videoHistoryId`) to a
// verified on-disk path + dims, in scene order. Scenes without a clip yet are
// skipped (not an error — they're just not rendered). A scene whose clip id
// references a missing history entry/file IS an error (404, listed).
//
// `layered` (a composed render, #8985) also resolves still and card sections
// in scene order. Neither needs footage: a still needs its selected reference
// frame (404 MISSING_STILLS when it is gone), and both need an authored span
// (422 UNTIMED_SECTIONS), since there is no clip to take a length from.
export async function resolveSceneClips(project, { layered = false, stillForMissingClip = false, sceneId = null, getHistoryMap = loadRenderHistory, probeCache = newProbeCache(), roughCut = null, report = null } = {}) {
  // A draft shows a footage shot that has no clip yet as its still, footage or composed.
  // `report` (a draft's problems list) also hears of each stand-in and each shot left as a gap.
  const allScenes = Array.isArray(project.scenes) ? project.scenes : [];
  const sourceScenes = roughCut?.sourceScenes || allScenes;
  const playableId = (s) => scenePlayableClipId(s, sourceScenes);
  const standIn = (s) => {
    if (!stillForMissingClip || playableId(s)) return false;
    const resolved = resolveSourceTake(s, sourceScenes);
    return Boolean(resolved?.referenceImageId || s.referenceImageId) && sceneVisualLayer(s, { layered }) === 'footage';
  };
  const sorted = allScenes.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const inScope = (s) => s && (!sceneId || s.sceneId === sceneId);
  const scenes = sorted.filter((s) => inScope(s) && (roughCut || playableId(s) || sceneVisualLayer(s, { layered }) !== 'footage' || standIn(s)));
  if (roughCut && !scenes.length) return [];
  const kept = new Set(scenes);
  // A draft keeps a dropped shot's time as a black hold, so the shots after it stay on the song.
  const dropped = report ? sorted.filter((s) => inScope(s) && !kept.has(s)) : [];
  for (const s of dropped) report.push({ sceneId: s.sceneId, kind: authoredSpan(s) == null ? 'untimed' : 'missing' });
  if (scenes.length === 0) {
    throw new ServerError('No scene videos to render — generate at least one scene clip first', {
      status: 400, code: 'NO_SCENE_CLIPS',
    });
  }
  const planned = plannedTransitions(project.productionReview?.draft?.storyboard);
  const shots = (report ? sorted.filter(inScope) : scenes).map((scene) => {
    if (!kept.has(scene)) return { scene, layer: 'hold' };
    const resolved = resolveSourceTake(scene, sourceScenes);
    const played = resolved
      ? { ...scene, videoHistoryId: resolved.videoHistoryId, referenceImageId: resolved.referenceImageId || scene.referenceImageId || null }
      : scene;
    const layer = standIn(scene) ? 'still' : sceneVisualLayer(scene, { layered });
    const shot = applyCameraCutDefaults(played, project.cameras);
    const edit = resolved ? { inSec: resolved.inSec, outSec: resolved.outSec } : undefined;
    return { scene, played, layer, shot, edit };
  });

  await prepareFootageProbes(shots.filter(({ layer }) => layer === 'footage'), getHistoryMap, probeCache, roughCut);

  const problems = { 'missing-clip': [], 'invalid-clip': [], 'probe-unavailable': [], 'missing-still': [], untimed: [] };
  const clips = [];
  for (const { scene, played, layer, shot, edit, geometry, clipSound, videoPath, problem } of shots) {
    if (layer === 'hold') {
      // Untimed, so it cannot hold time: left out, as the report says.
      if (authoredSpan(scene) != null) clips.push(blackHold(scene));
      continue;
    }
    const cut = problem ? { problem } : layer === 'footage'
      ? await footageClip(shot, geometry, probeCache.audio.get(videoPath) ? clipSound : null, planned, edit, project, roughCut)
      : await sectionClip(shot, layer, planned, { layered, project, roughCut });
    if (roughCut) {
      const reason = !playableId(scene) && (layer === 'footage' || standIn(scene)) ? 'unrendered-take' : cut.problem;
      if (reason) roughCut.problems.push({ sceneId: scene.sceneId, reason });
      // A missing or empty selected take can use its reference image; its
      // authored timeline position is kept even when it has no picture.
      if (!cut.clip || cut.clip.outSec <= cut.clip.inSec) {
        if (!reason) roughCut.problems.push({ sceneId: scene.sceneId, reason: 'empty-source-window' });
        const span = authoredSpan(scene);
        const base = { sceneId: scene.sceneId, inSec: 0, outSec: span, duration: span, ...sceneTransitions(shot), ...cutEffectOf(shot, planned) };
        const imagePath = span && await roughCut.localMedia(PATHS.images, played.referenceImageId);
        if (span) clips.push(imagePath ? withMirror({ ...base, layer: 'still', imagePath, move: 'hold' }, played) : { ...base, layer: 'gap' });
        else if (reason !== 'untimed') roughCut.problems.push({ sceneId: scene.sceneId, reason: 'untimed' });
        continue;
      }
    }
    if (report && layer === 'still' && standIn(scene)) {
      // A stand-in that cannot be drawn (no timed span, still gone) leaves a gap, not a refusal.
      report.push({ sceneId: scene.sceneId, kind: cut.clip ? 'still' : cut.problem === 'untimed' ? 'untimed' : 'missing' });
      if (!cut.clip) {
        if (authoredSpan(scene) != null) clips.push(blackHold(scene));
        continue;
      }
    }
    if (cut.clip) clips.push(withMirror(withCameraPicture(cut.clip, played, project), played));
    else problems[cut.problem].push(scene);
  }
  const missingShots = problems['missing-clip'];
  if (missingShots.length > 0) {
    const one = missingShots.length === 1;
    throw new ServerError(`${nameShots(project, missingShots.map((s) => s.sceneId))}: the selected clip file ${one ? 'is' : 'are'} missing. Pick another take or render a new one`, {
      status: 404, code: 'MISSING_CLIPS', context: { missingClipIds: missingShots.map((s) => playableId(s) || s.videoHistoryId), sceneIds: missingShots.map((s) => s.sceneId) },
    });
  }
  if (problems['invalid-clip'].length > 0) {
    const sceneIds = problems['invalid-clip'].map((s) => s.sceneId);
    throw new ServerError(`${nameShots(project, sceneIds)}: selected footage has no usable video geometry`, {
      status: 422, code: 'INVALID_CLIPS', context: { sceneIds },
    });
  }
  if (problems['probe-unavailable'].length > 0) {
    const sceneIds = problems['probe-unavailable'].map((s) => s.sceneId);
    throw new ServerError(`${nameShots(project, sceneIds)}: could not measure the selected footage. Try again`, {
      status: 503, code: CLIP_PROBE_UNAVAILABLE, context: { sceneIds, retryable: true },
    });
  }
  if (problems['missing-still'].length > 0) {
    const sceneIds = problems['missing-still'].map((s) => s.sceneId);
    throw new ServerError(`${nameShots(project, sceneIds)}: no still frame to show. Generate or pick one first`, {
      status: 404, code: 'MISSING_STILLS', context: { sceneIds },
    });
  }
  if (problems.untimed.length > 0) {
    const sceneIds = problems.untimed.map((s) => s.sceneId);
    throw new ServerError(`${nameShots(project, sceneIds)}: give ${sceneIds.length === 1 ? 'this still or card' : 'these stills or cards'} a start and end time`, {
      status: 422, code: 'UNTIMED_SECTIONS', context: { sceneIds },
    });
  }
  return clips;
}

// Pure: trim each clip's out-point so its cumulative cut lands on the nearest
// analyzed beat, when one is within `toleranceSec` and the trim keeps the clip
// at least `minClipSec` long. This derived, non-authored snap only SHORTENS a
// source clip. A director-authored beatAligned span is handled separately
// below and may exceed the native clip: a looping scene fills it by repeating
// the clip, a non-looping one is caught by findCoverageShortfalls (#8964).
// Returns a NEW clips array with adjusted `outSec`/`duration`.
// With no beats (no analysis) and no persisted scene arrangement, clips are
// returned unchanged.
//
// `scenes` (optional) is the project's scene list — when a clip's matching
// scene has a hand-set or pacing cut, planner section provenance or `beatAligned: true` and valid
// `startSec`/`endSec` (persisted by
// the BeatTimeline drag-snap arranger, #1854), that scene's saved duration is
// honored EXACTLY instead of being re-derived from the live beat grid: the
// director already snapped and saved it, so the render shouldn't silently
// recompute a different cut from whatever the grid says today. The ffmpeg
// builder loops finite source clips, so a saved music-video span may exceed a
// clip's native duration. The running cursor advances by the honored duration
// so any later, non-aligned clips keep snapping against the correct cumulative
// position.
export function beatSnapClips(clips, beats, { toleranceSec = 0.12, minClipSec = 0.4, scenes = null } = {}) {
  const grid = Array.isArray(beats) ? beats.filter((b) => typeof b === 'number' && b >= 0).sort((a, b) => a - b) : [];
  const scenesById = Array.isArray(scenes) ? new Map(scenes.map((s) => [s.sceneId, s])) : null;
  if (grid.length === 0 && !scenesById) return clips.map((c) => ({ ...c }));
  let running = 0;
  return clips.map((clip) => {
    // A still/card section (#8985) is exactly its authored span.
    if (clip.layer) {
      running += clip.duration;
      return { ...clip };
    }
    const scene = scenesById?.get(clip.sceneId);
    // A planned shot keeps its bounded span even when a sparse grid cannot
    // supply an on-beat cut. Beat alignment describes the cut, not ownership
    // of its timing. Section provenance is cleared when the audio changes.
    // A measured word-gap repair owns its edit boundary independently of beats.
    if ((sceneUsesAuthoredTiming(scene) || selectedPerformanceInstruction(scene)?.repair) && sceneHasAuthoredSpan(scene)) {
      // Keep the resolved playback in-point, including performance edits and
      // hand-set clip offsets; only the authored output span changes here.
      // A looping input may repeat to fill a span longer than its source.
      // Insufficient coverage for a non-looping shot is refused before render
      // (#8964), using the preserved playable duration in sourceSec.
      const inSec = clip.inSec || 0;
      // Exactly its span, however short: a longer one would push every later shot off the song.
      const spanSec = scene.endSec - scene.startSec;
      running += spanSec;
      return { ...clip, inSec, outSec: inSec + spanSec, duration: spanSec };
    }
    if (grid.length === 0) {
      running += clip.duration;
      return { ...clip };
    }
    const naturalEnd = running + clip.duration;
    // Nearest beat at or before the natural end (snap trims, never extends).
    let best = null;
    for (const beat of grid) {
      if (beat > naturalEnd) break;
      best = beat;
    }
    const inSec = clip.inSec || 0;
    let outSec = clip.outSec;
    if (best != null
      && (naturalEnd - best) <= toleranceSec
      && (best - running) >= minClipSec) {
      outSec = inSec + (best - running); // trim relative to the clip's in-point
      running = best;
    } else {
      running = naturalEnd;
    }
    return { ...clip, inSec, outSec, duration: outSec - inSec };
  });
}

// How a clip whose shape is not the video's fills the frame: zoomed
// to fill (the default), or kept whole with its side gaps covered by the shot's
// still, a VHS-style blur of the clip, or black. The still edge needs the
// still on disk; without it the gaps fall back to black.
async function footageFrameFit(scene, project, roughCut) {
  const fit = MUSIC_VIDEO_FRAME_FITS.includes(scene.frameFit) ? scene.frameFit : 'fill';
  if (fit !== 'still') return { frameFit: fit };
  const stillPath = await shotImage(scene, scene.referenceImageId, project, roughCut);
  if (roughCut && !stillPath) roughCut.problems.push({ sceneId: scene.sceneId, reason: 'missing-frame-fit-image' });
  return stillPath ? { frameFit: 'still', stillPath } : { frameFit: 'black' };
}

/** A mirrored shot's footage or still is flipped left to right as the chain reads it; cards, gaps and every overlay stay as drawn. */
const withMirror = (clip, scene) => (clipMirrored(scene) && (!clip.layer || clip.layer === 'still') ? { ...clip, mirror: true } : clip);

/** Camera frame, overscan and OSD on a footage or still clip. Cards stay full frame, and an unset camera leaves the chain unchanged. */
function withCameraPicture(clip, scene, project) {
  if (!clip || clip.layer === 'card') return clip;
  const camera = shotCamera(project, scene);
  const aspect = MUSIC_VIDEO_CAMERA_FRAME_ASPECTS.includes(camera?.frame?.aspect) ? camera.frame.aspect : null;
  const overscan = musicVideoOverscan(project);
  const date = osdDateText(camera?.osd?.date);
  const record = camera?.osd?.record === true;
  const osd = record || date ? { ...(record ? { record: true } : {}), ...(date ? { date } : {}) } : null;
  if (!aspect && !overscan && !osd) return clip;
  return {
    ...clip,
    ...(aspect ? { cameraFrame: { aspect, matte: typeof camera.frame.matte === 'string' ? camera.frame.matte : '#000000' } } : {}),
    ...(overscan ? { overscan } : {}),
    ...(osd ? { osd } : {}),
  };
}

// Pure: every cut and typography-cue boundary that falls inside
// `[startSec, endSec)`, re-based to the excerpt's own timeline (0 = `startSec`)
// and deduplicated — the sample times for the excerpt's contact sheet (#8986).
// `sections`/`cues` are given in ABSOLUTE song time (as `buildMusicVideoFfmpegArgs`
// returns them pre-excerpt, or as `renderableCues`/`sectionCardCues` compute
// them). Always includes both ends of the window so the sheet covers the first
// and last frame even when no cut/cue lands exactly on them.
//
// No encoded video has a frame timestamped at its own total duration (the last
// frame's presentation time is always `duration - 1/fps` or earlier), so any
// boundary that lands exactly at the excerpt's end (its own `span`, including
// one shifted there from a cut/cue at or past `endSec`) is guarded back to
// `span - 1/fps` — the last frame a real capture can land on — rather than
// asking `encodeFileContactSheetAtTimes` for an instant that doesn't exist.
export function excerptBoundaryTimes(sections, cues, startSec, endSec, { fps = 24 } = {}) {
  const span = endSec - startSec;
  const lastFrame = fps > 0 ? Math.max(0, round3(span - 1 / fps)) : span;
  const times = new Set([0, lastFrame]);
  const add = (t) => {
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    if (t < startSec - 1e-9 || t > endSec + 1e-9) return;
    const rel = Math.min(span, Math.max(0, t - startSec));
    times.add(rel >= span - 1e-9 ? lastFrame : round3(rel));
  };
  for (const s of Array.isArray(sections) ? sections : []) { add(s.startSec); add(s.endSec); }
  for (const c of Array.isArray(cues) ? cues : []) { add(c.startSec); add(c.endSec); }
  return Array.from(times).sort((a, b) => a - b);
}

// Shared prep for both the full render and the draft excerpt render (#8986):
// resolve the master audio, refuse a stale performance take, resolve + snap
// every scene's clip, and refuse a render whose shots don't cover their
// authored span. Both callers build on the exact same resolved clip list, so
// an excerpt frame matches what a full render would produce at that song time.
//
// A selected clip is never checked against the shot's current frames: the user may
// override or pick any clip and it renders as chosen.

// `decode: false` plans for a read-only caller without host control: the
// performance-take review skips its ffmpeg decode of the song master.
export async function planMusicVideoRender(project, { draft = false, decode = true } = {}) {
  assertMusicVideoMediaSelections(project);
  const ffmpeg = requireFfmpeg(await findFfmpeg());

  const audioPath = await resolveMasterAudioPath(project);
  assertSongAudioCurrent(project, basename(audioPath));
  // #8977/#9266: refuse a performance take whose scene was re-timed or whose
  // sung window changed in the current master. A draft shows a cutaway instead.
  if (draft) project = await withDraftPerformanceFallbacks(project, audioPath, { decode });
  await assertCurrentPerformanceTakes(project, audioPath, { decode });
  const composed = project.composition?.mode === 'composed';
  const picture = await planRenderPicture(project, { composed, draft });
  const audioDurationSec = await probeVideoDuration(audioPath).catch(() => null);
  const soundBed = await resolveSoundBedPath(project);
  return { ffmpeg, audioPath, composed, ...picture, audioDurationSec, soundBed, aspect: musicVideoAspect(project) };
}

/** Resolve the cut with read-only still stand-ins and timed gaps for missing picture. */
export async function planMusicVideoRoughCut(project, audioPath, { localMedia, probeGeometry }) {
  assertMusicVideoMediaSelections(project);
  const problems = [];
  if (audioPath) {
    const draft = await withDraftPerformanceFallbacks(project, audioPath, { decode: false });
    draft.scenes?.forEach((scene, index) => {
      if (scene !== project.scenes[index]) problems.push({ sceneId: scene.sceneId, reason: 'stale-performance-take' });
    });
    project = draft;
  }
  const roughCut = { localMedia, probeGeometry, problems, sourceScenes: project.scenes };
  const picture = await planRenderPicture(project, { composed: true, draft: true, roughCut });
  return { ...picture, problems, aspect: musicVideoAspect(project) };
}

async function planRenderPicture(project, { composed, draft, roughCut = null }) {
  // The cold open (shots marked before the song) is cut on its own clock; the
  // song's pipeline below never sees those shots.
  const songOnly = withSongScenesOnly(project);
  const song = { ...songOnly, scenes: wordTimedScenes(songOnly) };
  // Still/card-only renders can proceed without a video history file.
  let history;
  const getHistoryMap = () => (history ??= loadRenderHistory());
  // A draft reports what it held or stood in for instead of refusing (a final still refuses).
  const report = draft && !roughCut ? [] : null;
  const clipOptions = { layered: composed, stillForMissingClip: draft, getHistoryMap, probeCache: newProbeCache(), roughCut, report };
  const coldOpen = await resolveColdOpenClips(project, clipOptions);
  const rawClips = await resolveSceneClips(song, clipOptions);
  const gridDecision = project.audioAnalysis?.gridDecision;
  // #14240: an untrustworthy automatic grid must not move cuts either.
  const beats = gridDecision === 'ignore' ? [] : project.audioAnalysis?.beats;
  let snapped = beatSnapClips(rawClips, beats, { scenes: song.scenes });
  let coldOpenPlan = coldOpen;
  // #8964: a new (non-looping) shot must never silently repeat footage to
  // fill its span. Refuse the render and name the shots that need a trim,
  // a continuation, a replacement clip, an explicit loop, or a held last frame.
  if (report) {
    // A draft holds the last frame of a short clip for the shortfall.
    const held = new Map(findCoverageShortfalls([...(coldOpen?.clips || []), ...snapped]).map((entry) => [entry.sceneId, entry]));
    const hold = (clip) => (held.has(clip.sceneId) && !clip.layer ? { ...clip, holdLastFrame: true } : clip);
    snapped = snapped.map(hold);
    if (coldOpen) coldOpenPlan = { ...coldOpen, clips: coldOpen.clips.map(hold) };
    report.push(...[...held.values()].map(({ sceneId, shortBySec }) => ({ sceneId, kind: 'held', shortBySec })));
  } else if (!roughCut) assertClipCoverage(project, [...(coldOpen?.clips || []), ...snapped]);
  // #9290: an intercut project re-cuts the covered shots on the song's energy
  // and sung words, reusing cutaway footage — no extra generation.
  // Lazy: only an intercut project loads the re-cutter.
  const clips = rendersIntercut(project)
    ? (await import('../intercut.js')).intercutClips(snapped, {
      scenes: song.scenes,
      sections: project.audioAnalysis?.sections,
      beats,
      gridDecision,
      bpm: project.audioAnalysis?.bpm,
      words: (project.lyricCues || []).flatMap((cue) => (Array.isArray(cue?.words) ? cue.words : [])),
      lyricCues: project.lyricCues,
      graphicCards: composed,
      accentColor: project.composition?.style?.accentColor,
      loudTierEverywhere: usesLoudTierEverywhere(project),
    })
    : snapped;
  return { clips, coldOpen: coldOpenPlan, ...(report ? { problems: report } : {}) };
}

function assertClipCoverage(project, clips) {
  const shortfalls = findCoverageShortfalls(clips);
  if (shortfalls.length > 0) {
    throw new ServerError(
      `${nameShots(project, shortfalls.map((entry) => ({ sceneId: entry.sceneId, note: `${entry.shortBySec}s short` })))}: longer than ${shortfalls.length === 1 ? 'its' : 'their'} clip. Hold the last frame, trim, continue, replace, or loop ${shortfalls.length === 1 ? 'it' : 'them'} before rendering`,
      { status: 422, code: 'INSUFFICIENT_CLIP_COVERAGE', context: { shortfalls, resolutions: COVERAGE_RESOLUTIONS } },
    );
  }
}

/**
 * The cold open's clips in play order, each exactly its cold-open length
 * (`preMusic.durationSec`), or null when no shot is marked before the song or
 * none of them has anything to show yet. Never beat-snapped: there is no song
 * under it.
 */
export async function resolveColdOpenClips(project, { layered = false, stillForMissingClip = false, getHistoryMap, probeCache, roughCut, report = null } = {}) {
  const plan = coldOpenPlan(project);
  if (!plan.length) return null;
  // Each shot is laid on a span of its own length so the shared resolver and
  // span honoring treat it like any authored shot.
  const scenes = plan.map(({ scene, preMusic }, order) => ({ ...scene, order, startSec: 0, endSec: preMusic.durationSec, beatAligned: true }));
  const shadow = { ...project, scenes };
  const resolved = await resolveSceneClips(shadow, { layered, stillForMissingClip, getHistoryMap, probeCache, roughCut, report }).catch((err) => {
    if (err?.code === 'NO_SCENE_CLIPS') return [];
    throw err;
  });
  if (!resolved.length) return null;
  return { clips: beatSnapClips(resolved, [], { scenes }) };
}
