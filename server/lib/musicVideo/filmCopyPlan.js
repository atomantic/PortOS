// Translate a Music Video into a Film screenplay, soundtrack and finishing, checking the planned cut before publication.

import { stillMoveForCamera } from '../cameraMovements.js';
import { frameRatio } from '../film/filmFrame.js';
import { filmDefaultTake, filmScript } from '../film/filmScript.js';
import { FILM_SHOT_ID_PATTERN } from '../film/filmPrevizVocabulary.js';
import { FILM_SHOT_PROMPT_MAX } from '../film/shotEffectsValidation.js';
import { cleanShotFinishing } from '../film/shotFinishing.js';
import { FILM_PICTURE_FILE, FILM_REFERENCE_ROLES, FILM_SHOT_REFERENCE_LIMIT } from '../film/shotFrames.js';
import { isSafeMusicFilename } from '../musicFilename.js';
import { round3 } from '../primitives/roundNumber.js';
import { activeShotColorMatch } from '../shotColorMatch.js';
import { normalizeTakeReasons } from '../productionRules/takeReasons.js';
import { isValidVideoHistoryId } from '../video/videoHistoryReadValidation.js';
import { MAX_HOLD_SEC, MAX_SEGMENTS, MAX_STILL_SEC } from '../video/videoTimelineConstraints.js';
import { historySourceDuration, minTrimSec } from '../video/videoTimelineSourceSpans.js';
import { filmIngredientKind, writersRoomFinishingSchema, writersRoomSoundtrackSchema } from '../writersRoomValidation.js';
import { filmTimeline } from './filmTimeline.js';
import { musicVideoAspect } from './musicVideoAspect.js';
import { MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT, musicVideoClipConditioningReferences, musicVideoConditioningReferences,
  resolvedFramePickIds } from './musicVideoConditioning.js';
import { audioLayerSpanSec } from './musicVideoAudioLayerTrim.js';
import { songClipSound } from './musicVideoClipSound.js';
import { normalizePreMusic, preMusicEffect } from './musicVideoColdOpen.js';
import { plannedTransitions, sceneCutEffect } from './musicVideoCutEffects.js';
import { sceneActiveEndImageId } from './musicVideoEndFrame.js';
import { endingParts } from './musicVideoEnding.js';
import { shotCamera } from './musicVideoFilmLook.js';
import { sceneFinalApproved } from './musicVideoFinalApproval.js';
import { normalizeMusicVideoGrade } from './musicVideoGrade.js';
import { scenePhotoSequence } from './musicVideoImageEffects.js';
import { shotImageTreatment } from './musicVideoImageTreatments.js';
import { clipOffsetSec, clipReversed, clipSpeedRate, isLayeredComposition, sceneVisualLayer } from './musicVideoLayers.js';
import { authoredShotPrompt } from './musicVideoShotPrompt.js';
import { selectedPerformanceInstruction } from './musicVideoShotTiming.js';
import { songAudioChange } from './musicVideoSongAudio.js';
import { songSourceFilename } from './musicVideoSongSource.js';
import { isContinuingScene, resolveSourceTake } from './musicVideoSourceTake.js';
import { applyCameraCutDefaults } from './musicVideoTransitions.js';

const note = value => String(value ?? '').replace(/[|[\]#\s]+/g, ' ').trim().slice(0, 120);
const roles = { video: 'Clip', image: 'Start frame', endImage: 'End frame' };

// A single pass over the takes avoids reparsing a feature-length script on every insertion.
// First playable TAKE is the Film selection. Approval for a higher resolution is a separate decision.
function shotTakes(scene, played, selectedKind, approved, context) {
  const { history, project, hasFile, ratings, report } = context;
  const files = new Set(), seen = new Set(), rows = [];
  const takes = scene.takes ?? [];
  const slot = (kind, assetId) => takes.find(t => t.kind === kind && t.assetId === assetId) ?? { kind, assetId };
  const clip = slot('video', played.videoHistoryId);
  const frame = slot('image', played.referenceImageId);
  const endTake = slot('endImage', scene.endImageId);
  const ordered = [selectedKind === 'video' ? clip : frame, frame, endTake, clip, ...takes];
  let selection;
  for (const [i, take] of ordered.entries()) {
    const { kind, assetId } = take;
    if (!assetId || !Object.hasOwn(roles, kind) || seen.has(kind + ':' + assetId)) continue;
    seen.add(kind + ':' + assetId);
    const video = kind === 'video';
    const filename = video ? history.get(assetId)?.filename : assetId;
    if (files.has(filename)) continue;
    const type = video ? 'video' : 'image';
    if ((video && !isValidVideoHistoryId(assetId)) || filmIngredientKind(filename) !== type || !hasFile(type + 's', filename)) {
      if (i !== 0) context.unavailable.add(type + ':' + assetId);
      continue;
    }
    files.add(filename);
    const rating = project.assetMarks?.[type + ':' + assetId];
    if (rating === 'bad' || rating === 'good') ratings[filename] = rating;
    const rejected = take.status === 'rejected';
    if (i === 0 && !rejected && rating !== 'bad') {
      selection = filename;
      if (video) report.clipCount++;
      else report.stillCount++;
    }
    const role = take.use === 'motion-reference' ? 'Motion reference' : roles[kind];
    const tags = normalizeTakeReasons(take.reasons).map(reason => ' #' + reason).join('');
    rows.push({ filename, start: !video && !rejected, endImage: kind === 'endImage',
      labels: [role, i === 0 && approved && 'MV final approved', take.note], suffix: `${tags}${rejected ? ' | rejected' : ''}`,
      treatment: !video && !rejected ? shotImageTreatment(scene, filename) : null });
  }
  const endFrame = placeEndFrame(scene, rows, endTake, context);
  // A stamped copy goes ahead of its plain still, which stays as a second take. The copy is
  // rendered when the Film is created, so a placeholder names it until then.
  const stamped = new Map();
  const lines = rows.flatMap(({ filename, labels, suffix, treatment }) => {
    const line = (name, extra) => `[[TAKE ${name} | ${note([...labels, extra].filter(Boolean).join(' · '))}${suffix}]]`;
    if (!treatment) return [line(filename)];
    const id = `mv-stamp-${context.stills.length}.png`;
    context.stills.push({ id, imageId: filename, treatment, aspect: musicVideoAspect(project) });
    if (ratings[filename]) ratings[id] = ratings[filename];
    stamped.set(filename, id);
    return [line(id, 'Date stamp'), line(filename)];
  });
  report.takeCount += lines.length;
  return { selection: stamped.get(selection) ?? selection, sourceSelection: selection,
    endFrame: stamped.get(endFrame) ?? endFrame, rows: lines };
}

// Film starts a shot on its first usable still, so the end frame follows a start frame or stays out of the takes.
function placeEndFrame(scene, rows, endTake, { project, warnings }) {
  const at = rows.findIndex(row => row.filename === scene.endImageId);
  if (at >= 0 && rows[at].endImage && rows.find(row => row.start) === rows[at]) {
    const [end] = rows.splice(at, 1);
    const next = rows.findIndex(row => row.start && !row.endImage);
    if (next >= 0) rows.splice(next + 1, 0, end);
  }
  const filename = sceneActiveEndImageId(scene);
  if (!filename) return null;
  const refused = endTake.status === 'rejected' || project.assetMarks?.['image:' + filename] === 'bad';
  // A clip that ends on its start frame (a loop) has that one still as both.
  if (!refused && !rows.some(row => row.start && (!row.endImage || row.filename === filename))) {
    warnings.add('An end frame without a usable start frame stays in Music Video.');
  } else if (refused || !rows.some(row => row.filename === filename) || !FILM_PICTURE_FILE.test(filename)) {
    warnings.add('Unavailable or rejected end frames are not set.');
  } else return filename;
  return null;
}

// A list the scene leaves automatic stays absent; a picked one is resolved as Music Video would send it.
function shotReferences(scene, { conditioning, castMedia, hasFile, warnings }) {
  // Only a plain picture filename reaches the disk check. Both folders are asked, since the first pass records what to look up.
  const available = ref => FILM_PICTURE_FILE.test(ref.imageId)
    && ['images', 'imageRefs'].map(area => hasFile(area, ref.imageId)).some(Boolean);
  const list = (ids, sent) => {
    const source = { ...scene, frameReferenceIds: ids };
    const resolved = musicVideoConditioningReferences(conditioning, source, castMedia, null,
      { limit: MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT });
    // Check every pick, so a missing file the send list omits is still reported.
    if (resolved.length < resolvedFramePickIds(conditioning, source, castMedia).length || !resolved.map(available).every(Boolean)) {
      warnings.add('Some picked reference images are unavailable and are left out.');
    }
    const kept = (sent ?? resolved).filter(available);
    if (kept.length > FILM_SHOT_REFERENCE_LIMIT) warnings.add(`Film keeps the first ${FILM_SHOT_REFERENCE_LIMIT} picked references in each list.`);
    return kept.map(ref => ({ filename: ref.imageId, name: ref.label,
      ...(FILM_REFERENCE_ROLES.includes(ref.role) ? { role: ref.role } : {}) }));
  };
  const picks = {};
  if (Array.isArray(scene.frameReferenceIds)) picks.frameReferences = list(scene.frameReferenceIds);
  if (Array.isArray(scene.clipReferenceIds)) {
    picks.clipReferences = list(scene.clipReferenceIds, musicVideoClipConditioningReferences(conditioning, scene, castMedia));
  }
  return picks;
}

function shotSettings(shot, played, edit, video, plainStill, endFrame, context) {
  const { project, history, planned, warnings, report } = context;
  const { scene, number } = shot;
  const camera = shotCamera(project, scene);
  const shotDefaults = applyCameraCutDefaults(scene, project.cameras);
  const prompt = authoredShotPrompt(scene);
  if (Math.max(prompt.length, scene.endFramePrompt?.length ?? 0) > FILM_SHOT_PROMPT_MAX) {
    warnings.add('Long prompts are shortened to the Film prompt limit.');
  }
  if (camera?.frame || camera?.osd || project.overscan) warnings.add('Camera masks, on-screen displays and overscan need to be set up again in Film.');
  if (scene.imageEffect || (!video && (scene.stillMove || stillMoveForCamera(scene.camera) || 'hold') !== 'hold')) {
    warnings.add('Animated stills become still images.');
  }
  // Black bars are what Film already does with a clip of another shape.
  if (video && ['still', 'vhs'].includes(scene.frameFit)) {
    warnings.add('Frame fit settings stay in Music Video. Set how each clip fills the frame in Film.');
  }
  // Only a composed render draws color matching and the grade.
  const composed = project.composition?.mode === 'composed';
  if (composed && activeShotColorMatch(project, scene)) warnings.add('Shot color matching stays in Music Video.');
  const settings = {
    ...shotDefaults, camera: null, filmLook: scene.filmLook ?? camera?.filmLook,
    cutEffect: sceneCutEffect(shotDefaults, planned.get(scene.sceneId)),
    prompt: prompt.slice(0, FILM_SHOT_PROMPT_MAX),
    // A shot that plays another scene's take still keeps its own render inputs.
    ...shotReferences(scene, context),
    endFrame, endFramePrompt: scene.endFramePrompt?.slice(0, FILM_SHOT_PROMPT_MAX),
  };
  // Music Video zooms a still, and a `fill` clip (the default), over the frame; Film pads them unless the shot crops.
  // Only another shape is cropped, because the editor export re-renders every cropped shot. An unknown size is cropped.
  const otherShape = size => !(Math.abs(size?.width / size?.height - frameRatio(musicVideoAspect(project))) < 0.002);
  const centredCrop = { fit: 'crop', x: 50, y: 50 };
  if (video) {
    const inSec = round3((edit?.inSec ?? 0) + clipOffsetSec(scene));
    if (inSec < 0) report.blockers.push(`Shot ${number} holds its first frame. Trim the clip before copying.`);
    settings.clipStartSec = inSec;
    // Music Video plays a reversed or re-timed clip silent.
    const sound = clipReversed(scene) || clipSpeedRate(scene) !== 1 ? null : songClipSound(scene);
    settings.clipVolume = scene.preMusic ? scene.preMusic.clipVolume : sound?.volume;
    if (sound) warnings.add("A shot's own sound keeps its volume. Set the song's dip and the sound fades again in Film.");
    settings.reverse = clipReversed(scene);
    const entry = history.get(played.videoHistoryId);
    if (otherShape(entry) && !['black', 'still', 'vhs'].includes(scene.frameFit)) settings.framing = centredCrop;
    const duration = historySourceDuration(entry);
    if (duration == null) warnings.add('Some clip lengths are unknown. Check their ends in Film.');
    else {
      const rate = clipSpeedRate(scene);
      const short = round3(shot.endSec - shot.startSec - (duration - inSec) / rate);
      // A sub-frame shortfall is common at a fractional cut. A tiny hold keeps every
      // boundary (and the score) fixed, unlike rounding each shot to its file length.
      if (duration - inSec < 0.05 || short > MAX_HOLD_SEC || (!scene.holdLastFrame && short > minTrimSec(entry.fps) / rate + 0.001)) {
        report.blockers.push(`Shot ${number} needs more footage. Choose a longer clip or set a last-frame hold.`);
      } else if (short > 0 && !settings.holdLastFrame) {
        settings.holdLastFrame = true;
        warnings.add('Where a clip falls short by a frame or less, Film holds the last frame to keep the cut on time.');
      }
    }
  } else if (plainStill && otherShape(context.imageSize(plainStill))) settings.framing = centredCrop;
  return cleanShotFinishing(settings);
}

// The video-wide grade, which Film has no setting for.
function gradeWarning(project, shots, warnings) {
  if (project.composition?.mode !== 'composed') return;
  const grade = normalizeMusicVideoGrade(project.composition.grade);
  const presets = new Map(grade?.sections.map(section => [section.sceneId, section.preset]));
  if (grade && shots.some(({ sceneId }) => (presets.get(sceneId) ?? grade.preset) !== 'neutral')) {
    warnings.add('The video grade stays in Music Video.');
  }
}

function addEffects(cues, layers, anchor, durationSec, context) {
  for (const layer of layers ?? []) {
    const filename = layer.trackId ? context.tracks.get(layer.trackId)?.audioFilename : layer.filename;
    const effect = preMusicEffect(layer.effect);
    const offsetSec = layer.atSec ?? layer.startSec ?? 0;
    const sourceInSec = layer.sourceInSec ?? layer.inSec ?? 0;
    const span = layer.filename ? audioLayerSpanSec(layer) : layer.durationSec ?? effect?.oneShotSec;
    const endSec = round3(Math.min(span ?? durationSec, durationSec - offsetSec));
    if (endSec <= 0 || (!effect && (!isSafeMusicFilename(filename) || !context.hasFile('music', filename)))) {
      context.warnings.add('Unavailable sound layers or sounds outside the edit stay in the source notes.');
      continue;
    }
    if (layer.voiceEnhance) context.warnings.add('Voice enhancement needs to be reapplied in Film.');
    const id = `fx-${cues.length}`;
    const render = !!(effect || sourceInSec || layer.volume > 1);
    // Uploaded timeline layers are deleted when their last Music Video drops them.
    // Library cues can link directly unless the Film mixer cannot express the trim or gain.
    if (render || layer.filename) {
      context.effects.push({ id, filename, render, effect: effect?.id, sourceInSec, durationSec: endSec,
        volume: layer.volume > 1 ? layer.volume : 1 });
      context.warnings.add('Film saves separate audio files for uploads, synthesized effects and sounds with source trims or extra gain.');
    }
    cues.push({ ...anchor, role: 'effects', id, filename: render ? id + '.wav' : filename, offsetSec, endSec,
      gain: Math.min(1, layer.volume ?? 1), muted: !!layer.muted, label: note(layer.label) || effect?.label || 'Sound effect' });
  }
}

/**
 * Read-only. The service supplies the current music-library and video-history records and checks media files.
 * Picked references resolve against `conditioning` (the project with its catalog check-in) and `castMedia`.
 * `imageSize` answers a gallery picture's displayed `{ width, height }`, or nothing when unmeasurable.
 */
export function planMusicVideoFilmCopy(project, { history = [], tracks = [], hasFile = () => true, imageSize = () => null, conditioning = project, castMedia = null } = {}) {
  const timeline = filmTimeline(project);
  const { shots, off, songCue, songDurationSec, songStartSec } = timeline;
  const endings = endingParts(project);
  const credits = endings.find(part => part.kind === 'credits')?.credits;
  const creditsSec = credits?.durationSec ?? 0;
  const title = (project.name || 'Music Video').trim().slice(0, 290) + ' (Film)';
  const blockers = [], warnings = new Set();
  const report = { title, shotCount: shots.length, clipCount: 0, stillCount: 0, takeCount: 0, approvedCount: 0,
    songStartSec, creditsSec, durationSec: round3(timeline.durationSec + creditsSec), blockers };
  const context = { project, conditioning, castMedia, hasFile, imageSize, report, warnings, ratings: {}, effects: [], stills: [], unavailable: new Set(),
    planned: plannedTransitions(project.productionReview?.draft?.storyboard),
    history: new Map(history.filter(entry => entry?.id).map(entry => [entry.id, entry])),
    tracks: new Map(tracks.filter(track => track && !track.deletedAt).map(track => [track.id, track])) };
  const song = songSourceFilename(project, context.tracks.get(project.trackId));
  if (!isSafeMusicFilename(song) || !hasFile('music', song)) {
    report.songStartSec = null;
    blockers.push('Restore or choose a playable song before copying.');
  } else if (songAudioChange(project, song)?.analysisStale) blockers.push('Review the changed song timing before copying.');
  if (!['concat', 'composed'].includes(project.composition?.mode ?? 'concat')) blockers.push('Only footage and composed edits can be copied to Film.');
  if (!songCue.anchorShotId || off.length) blockers.push('Time every shot and start the first song shot at the beginning of the music.');
  if (shots.length > 500) blockers.push('Film supports finishing for up to 500 shots.');
  if (shots.length + (credits ? 1 : 0) > MAX_SEGMENTS) warnings.add('Prepare the Film cut in shorter ranges to fit the Video Timeline shot limit.');
  if (credits?.backgroundImageId && !hasFile('images', credits.backgroundImageId)) blockers.push('Restore or replace the credits background image.');
  if (endings.some(part => part.kind === 'floor')) warnings.add('The cutting room floor montage stays in Music Video.');
  if (project.lyricCues?.length && project.lyricOverlayEnabled !== false) warnings.add('Lyric overlays stay in Music Video.');
  if (project.titleCard?.enabled !== false && project.titleCard) warnings.add('The title overlay stays in Music Video.');
  if (project.soundBed) warnings.add('The sound bed mix stays in Music Video. Film plays the linked song.');
  gradeWarning(project, shots, warnings);
  const anchor = { anchorShotId: songCue.anchorShotId, anchorAtSec: songStartSec };
  const cues = [{ ...anchor, role: 'score', id: 'song', label: 'Song', filename: song,
    offsetSec: 0, durationSec: songDurationSec, endSec: songDurationSec, gain: 1, muted: false }];
  addEffects(cues, project.audioLayers, anchor, songDurationSec, context);
  const settings = [], lines = [], selections = [], sources = [];
  let end = 0, previousSection;
  for (const shot of shots) {
    const { scene, sceneId, number, startSec, endSec } = shot;
    if (!FILM_SHOT_ID_PATTERN.test(sceneId) || !sceneId || Object.hasOwn(Object.prototype, sceneId)) {
      blockers.push(`Shot ${number} needs a valid film shot ID.`);
      continue;
    }
    if (round3(startSec) !== end) blockers.push(`Close the gap or overlap before shot ${number}.`);
    end = round3(endSec);
    const seconds = round3(end - round3(startSec));
    const layer = sceneVisualLayer(scene, { layered: isLayeredComposition(project) });
    if (!['footage', 'still'].includes(layer)) blockers.push(`Render shot ${number} to footage or a still before copying.`);
    const resolved = resolveSourceTake(scene, project.scenes);
    const played = resolved ?? scene;
    const video = layer === 'footage';
    if (!video && seconds > MAX_STILL_SEC) blockers.push(`Split the still in shot ${number} into shorter shots.`);
    const approved = sceneFinalApproved(scene);
    if (approved) report.approvedCount++;
    const sequence = layer === 'still' ? scenePhotoSequence(scene) : null;
    if (sequence) warnings.add('Photo sequences become their first photo. Build a frame loop in Film.');
    const picture = sequence?.imageIds.length ? { ...played, referenceImageId: sequence.imageIds[0] } : played;
    const { selection, sourceSelection, endFrame, rows } = shotTakes(scene, picture, video ? 'video' : 'image', approved, context);
    if (!selection || (!resolved && isContinuingScene(scene))) blockers.push(`Choose an available, usable ${video ? 'clip' : 'still'} for shot ${number}.`);
    selections.push(selection);
    const edit = resolved ?? selectedPerformanceInstruction(scene)?.edit;
    // A stamped copy is already rendered at the project's shape, so only a plain picture is measured.
    const plainStill = !video && selection === sourceSelection ? selection : null;
    const finish = shotSettings(shot, played, edit, video, plainStill, endFrame, context);
    if (finish) settings.push([sceneId, finish]);
    addEffects(cues, normalizePreMusic(scene.preMusic)?.layers, { anchorShotId: sceneId, anchorAtSec: startSec }, seconds, context);
    // Keep the music edit navigable in Film even when the same section title recurs.
    const opening = startSec < songStartSec;
    const title = opening ? 'Pre-Music' : note(scene.sectionLabel || project.audioAnalysis?.sections?.[scene.sectionIndex]?.label) || 'Song';
    const section = opening ? 'opening' : `song-${scene.sectionIndex ?? ''}-${title}`;
    if (section !== previousSection) lines.push(`[[CHAPTER part-${number} | ${title}]]`, '');
    previousSection = section;
    const direction = note(scene.label || scene.sectionLabel || `Shot ${number}`);
    lines.push(`[[SHOT ${sceneId} ${seconds}s | ${direction}]]`, ...rows, '');
    const takes = (scene.takes ?? []).map(({ takeId, kind, assetId, status, reasons, use, note, source, tier }) =>
      ({ takeId, kind, assetId, status, reasons, use, note, source, tier,
        filename: kind === 'video' ? context.history.get(assetId)?.filename : assetId }));
    sources.push({ sceneId, startSec, endSec, selection: sourceSelection, takes, preMusic: scene.preMusic, sourceTake: scene.sourceTake,
      videoHistoryId: scene.videoHistoryId, referenceImageId: scene.referenceImageId, endImageId: scene.endImageId,
      finalApproval: scene.finalApproval, approved, framePrompt: scene.framePrompt, endFramePrompt: scene.endFramePrompt });
  }
  if (end !== round3(timeline.durationSec)) blockers.push('Extend the shot list to cover the whole song.');
  if (context.unavailable.size) warnings.add(`${context.unavailable.size} unavailable alternate files remain in the source notes.`);
  const body = lines.join('\n');
  const script = filmScript(body);
  if (body.length > 5_000_000) blockers.push('The screenplay exceeds the Film text limit.');
  if (script.issues.length) blockers.push(script.issues[0]);
  if (!blockers.length && (script.scenes.length !== shots.length || script.scenes.some((shot, i) =>
    shot.startSec !== round3(shots[i].startSec) || filmDefaultTake(shot)?.filename !== selections[i]))) {
    blockers.push('Film could not match the selected media and timing. Review the source shots.');
  }
  const finishing = { shots: Object.fromEntries(settings), frame: { aspect: musicVideoAspect(project), height: 1080 }, filmLook: project.filmLook ?? null };
  if (!writersRoomFinishingSchema.safeParse({ baseRevision: null, ...finishing }).success) blockers.push('Review unsupported finishing settings before copying.');
  if (!blockers.length && !writersRoomSoundtrackSchema.safeParse({ baseRevision: null, tracks: cues }).success) blockers.push('Review unsupported soundtrack settings before copying.');
  const source = { version: 1, projectId: project.id, projectName: project.name, trackId: project.trackId,
    trackRenderId: project.trackRenderId, song, shots: sources, audioLayers: project.audioLayers, warnings: [...warnings] };
  return { report: { ...report, warnings: source.warnings }, body, cues, effects: context.effects, stills: context.stills, finishing, credits, source, ratings: context.ratings };
}
