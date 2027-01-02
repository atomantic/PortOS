/** Prepare a Video Timeline from a saved screenplay or one of its chapters. */
import { createHash, randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { filmFinishingFingerprint } from '../../lib/film/filmCutStatus.js';
import { filmDefaultTake, filmScript, isRejectedFilmTake } from '../../lib/film/filmScript.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/film/filmLook.js';
import { filmShotRange } from '../../lib/film/soundtrack/cuePicture.js';
import { resolveSoundtrackCues, cueWindow, soundtrackTrackName } from '../../lib/film/soundtrack/cues.js';
import { trackFilenames } from '../../lib/film/soundtrack/takes.js';
import { cleanShotFinishing } from '../../lib/film/shotFinishing.js';
import { shotTextForCut } from '../../lib/film/shotText.js';
import { clipSpeedRate } from '../../lib/musicVideo/musicVideoLayers.js';
import { FILM_DIALOGUE_FILE_PREFIX, isFollowShotsFile } from '../../lib/musicFilename.js';
import { FILM_FPS, frameSize, hasFilmCrop, shotCrop } from '../../lib/film/filmFrame.js';
import { timelinePictureFields, validTimelineCanvas } from '../../lib/video/videoTimelineConstraints.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { probeVideoDuration } from '../../lib/ffmpeg.js';
import { historySourceDuration } from '../../lib/video/videoTimelineSourceSpans.js';
import { filmCutName, filmTeaserName } from '../../lib/video/filmCutNames.js';
import { lastRenderOf, latestTimelineRenders } from '../../lib/video/timelineRenders.js';
import { validateSegments, validateAudio, segmentDuration, MAX_HOLD_SEC } from '../videoTimeline/segments.js';
import { missingFilesRefusal, unlistedClipsRefusal } from './film/missingFiles.js';
import { isFilmPlacedTrack, keepFilmCutAttachments, withShotPlacements } from './filmCutAttachments.js';

const invalid = (message, status = 422, context) => new ServerError(message, { status, code: 'FILM_CHAPTER_CUT', ...(context ? { context } : {}) });
const rounded = value => Math.round(value * 1e3) / 1e3;
const seconds = value => String(Math.round(value * 100) / 100);

/**
 * The refusal for shots whose clip runs out before the shot does. Names each shot by its id (never a segment
 * index) and carries every such id in `context.shortShotIds`, so the client can offer to tick Hold last frame on all of them at once.
 */
function shortClipRefusal(shorts) {
  const [{ sceneId, shortSec, startSec, takeSec, shotSec }] = shorts;
  const more = shorts.length > 1 ? ` ${shorts.length - 1} more ${shorts.length === 2 ? 'shot has' : 'shots have'} the same problem.` : '';
  return invalid(
    `Shot ${sceneId}'s clip is ${seconds(shortSec)} s short (starts at ${seconds(startSec)} s, take is ${seconds(takeSec)} s, shot is ${seconds(shotSec)} s). Tick Hold last frame, move Start clip at earlier, shorten the shot or choose a longer take.${more}`,
    422, { shortShotIds: shorts.map(short => short.sceneId) },
  );
}

const startPastTake = (sceneId, startSec, takeSec) => invalid(
  `Shot ${sceneId}'s clip starts at ${seconds(startSec)} s but its take is only ${seconds(takeSec)} s, so there is nothing to hold. Move Start clip at earlier or choose a longer take.`,
);

const holdTooLong = (sceneId, shortSec) => invalid(
  `Shot ${sceneId}'s clip is ${seconds(shortSec)} s short, more than the ${MAX_HOLD_SEC} s a hold can cover. Move Start clip at earlier, shorten the shot or choose a longer take.`,
);

/**
 * The film-wide Film Look as the cut's finishing, or null when it changes no
 * frame. Each shot's own look rides on its segment (`shotFinish`), so trims,
 * reorders and deletes in Video Timeline move it with the picture. A shot's
 * explicit Clean look is kept so it still opts out of the film's look.
 * Cut effects, wipes and glitches ride on the segment too, so the render
 * paints them where the segment lands.
 */
function cutFinishing(finishing) {
  const filmLook = normalizeFilmLook(finishing?.filmLook);
  return isFilmLookNeutral(filmLook) ? null : { filmLook };
}

const shotFinish = (frame, settings, pictureOnly) => {
  const { filmLook, cutEffect, transitionIn, transitionOut, wipeIn, wipeOut, glitches, mirror, textEffect } = settings;
  // Silent cue references use the same viewport as the finished picture, before titles and effects.
  const picture = timelinePictureFields({ mirror, crop: shotCrop(frame, settings) });
  if (pictureOnly) return picture;
  const visibleText = shotTextForCut(textEffect);
  return {
    ...picture,
    ...(filmLook ? { filmLook } : {}),
    ...(visibleText ? { textEffect: visibleText } : {}),
    ...(cutEffect ? { cutEffect } : {}), ...(transitionIn ? { transitionIn } : {}),
    ...(transitionIn && settings.transitionInPlacement ? { transitionInPlacement: settings.transitionInPlacement } : {}),
    ...(transitionOut && settings.transitionOutPlacement ? { transitionOutPlacement: settings.transitionOutPlacement } : {}),
    ...(wipeIn ? { wipeIn } : {}), ...(wipeOut ? { wipeOut } : {}),
    ...(transitionOut ? { transitionOut } : {}), ...(glitches ? { glitches } : {}),
  };
};

/** Refuse an `input` whose text or settings are no longer the ones saved in `draft`. A silent picture (`effects`) has no soundtrack to compare. */
export function assertFilmCutCurrent(draft, body, input) {
  if (draft?.id !== input.draftId || draft.contentHash !== input.contentHash
      || createHash('sha256').update(body).digest('hex') !== input.contentHash
      || (!input.effects && (draft.soundtrack?.revision ?? null) !== input.soundtrackRevision)
      || (input.finishingRevision !== undefined && (draft.finishing?.revision ?? null) !== input.finishingRevision)) {
    throw invalid('The script, soundtrack, or finishing changed. Reload the film before preparing a cut.', 409);
  }
}

// Bounds the refusal: a long film lists its first ids and counts the rest.
const LISTED_SHOT_IDS = 100;
const listedShotIds = ids => `${ids.slice(0, LISTED_SHOT_IDS).join(', ')}${ids.length > LISTED_SHOT_IDS ? ` and ${ids.length - LISTED_SHOT_IDS} more` : ''}`;

/** The shots of a teaser, in the order asked for. Each keeps its own way in and out, so a joint plays what the shot carries. */
function chosenShots(scenes, shotIds) {
  const byId = new Map(scenes.map(shot => [shot.sceneId, shot]));
  const unknown = [...new Set(shotIds.filter(id => !byId.has(id)))];
  const repeated = [...new Set(shotIds.filter((id, index) => shotIds.indexOf(id) !== index))];
  if (unknown.length || repeated.length) {
    const problems = [
      unknown.length && `Unknown shot id${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}.`,
      repeated.length && `Repeated shot id${repeated.length === 1 ? '' : 's'}: ${repeated.join(', ')}.`,
    ].filter(Boolean).join(' ');
    const validShotIds = [...byId.keys()];
    throw invalid(`${problems} Name each shot once. Valid ids: ${listedShotIds(validShotIds)}.`, 422,
      { unknownShotIds: unknown, repeatedShotIds: repeated, validShotIds: validShotIds.slice(0, LISTED_SHOT_IDS) });
  }
  return shotIds.map(id => byId.get(id));
}

/**
 * Translate the saved Film rehearsal clock into a standalone editable Video Timeline. `soundtrack` is the active version's
 * tracks as they play, for a caller that has built the ones that follow the shots.
 *
 * `input.range` plans only the picture of some shots, bare, for a sound cue reference. With `input.effects` too, that
 * picture keeps its looks, text and effects, and it can be any saved version's (`input.draftId`), for a preview.
 */
export function filmChapterCutPlan(work, body, input, history, soundtrack = null) {
  const active = work.drafts.find(draft => draft.id === (input.effects ? input.draftId : work.activeDraftVersionId));
  assertFilmCutCurrent(active, body, input);
  const bare = !!input.range && !input.effects;
  const plan = filmScript(body);
  if (plan.issues.length) throw invalid(plan.issues[0]);
  const chapter = input.target === 'chapter' ? plan.chapters.find(part => part.id === input.chapterId) : null;
  if (input.target === 'chapter' && !chapter) throw invalid('This chapter is no longer in the saved screenplay.', 404);
  const shots = input.range ? filmShotRange(plan.scenes, input.range.startShotId, input.range.endShotId)
    : input.shotIds ? chosenShots(plan.scenes, input.shotIds)
      : chapter ? plan.scenes.filter(shot => shot.chapterId === chapter.id) : plan.scenes;
  if (!shots.length) throw invalid('Add timed shots before preparing this cut.');
  const byFilename = new Map(history.filter(entry => entry?.id && entry.filename).map(entry => [entry.filename, entry]));
  // Shots whose take is shorter than the shot and that do not hold their last frame; refused together after the walk.
  const shorts = [];
  // Segment indexes that hold their last frame, so the probe pass below can hold instead of refusing.
  const held = [];
  // What each segment shows, for a refusal that names a take, and those of them that Media History does not have.
  const shown = shots.map(shot => ({ sceneId: shot.sceneId, number: shot.number, take: filmDefaultTake(shot) }));
  const unlisted = [];
  const segments = shots.map((shot, shotIndex) => {
    const take = filmDefaultTake(shot);
    if (!take && !shot.takes.some(isRejectedFilmTake)) throw invalid(`Shot ${shot.sceneId} has no saved take.`);
    if (!take) throw invalid(`Shot ${shot.sceneId} has only rejected takes. Approve one or add a take.`);
    const settings = cleanShotFinishing(active.finishing?.shots?.[shot.sceneId]) ?? {};
    const finish = shotFinish(active.finishing?.frame, settings, bare);
    const filename = take.src.split('/').at(-1);
    const durationSec = rounded(shot.endSec - shot.startSec);
    if (!take.video) return { type: 'still', assetKind: 'images', assetFile: filename, durationSec, ...finish };
    const entry = byFilename.get(filename);
    if (!entry) {
      unlisted.push(shown[shotIndex]);
      return null;
    }
    const { clipStartSec: inSec = 0, clipVolume: volume = 0, holdLastFrame = false, speedFps = 0, reverse = false } = settings;
    const rate = clipSpeedRate({ speedFps });
    const sourceNeed = durationSec * rate;
    const available = historySourceDuration(entry);
    const clip = {
      type: 'clip', clipId: entry.id, inSec: rounded(inSec), outSec: rounded(inSec + sourceNeed), volume,
      ...(speedFps ? { speedFps } : {}), ...(reverse ? { reverse: true } : {}),
    };
    if (holdLastFrame) held.push(shotIndex);
    if (available !== null && available + 0.001 < inSec + sourceNeed) {
      const shortSec = (inSec + sourceNeed - available) / rate;
      if (!holdLastFrame) {
        shorts.push({ sceneId: shot.sceneId, shortSec, startSec: inSec, takeSec: available, shotSec: durationSec });
      } else if (available - inSec < 0.05) {
        throw startPastTake(shot.sceneId, inSec, available);
      } else if (shortSec > MAX_HOLD_SEC) {
        throw holdTooLong(shot.sceneId, shortSec);
      } else {
        // Play the take to its end, then hold its last frame for the shortfall.
        clip.outSec = rounded(available);
        clip.holdSec = rounded(shortSec);
      }
    }
    return { ...clip, ...finish };
  });
  if (unlisted.length) throw unlistedClipsRefusal(unlisted);
  if (shorts.length) throw shortClipRefusal(shorts);
  const start = shots[0].startSec;
  const end = shots.at(-1).endSec;
  // One audio track per soundtrack track or cue that sounds inside the cut, in lane order, named by its role.
  // Film sound is placed on the film's clock, which chosen shots break, so a teaser leaves it out.
  const placed = resolveSoundtrackCues(plan, input.range || input.shotIds ? [] : soundtrack ?? active.soundtrack?.tracks).flatMap(track => {
    const window = cueWindow(track, start, end);
    return window ? [{ track, window }] : [];
  });
  const audioNames = placed.map(({ track }) => soundtrackTrackName(track));
  const tracks = placed.map(({ track, window }, index) => ({
    assetKind: 'music', assetFile: track.filename, label: audioNames[index], offsetSec: rounded(window.mediaOffsetSec),
    startSec: rounded(window.startSec - start), durationSec: rounded(window.durationSec), volume: track.gain,
    ...(window.fadeOutSec ? { fadeOutSec: rounded(window.fadeOutSec) } : {}),
  }));
  // Timeline markers for the editable export: each chapter with shots, then each shot, by shot index.
  const markers = shots.flatMap((shot, shotIndex) => [
    ...(shotIndex === 0 || shot.chapterId !== shots[shotIndex - 1].chapterId
      ? plan.chapters.filter(part => part.id === shot.chapterId).map(part => ({ label: part.title, shotIndex })) : []),
    { label: shot.sceneId, shotIndex },
  ]);
  const finishing = bare ? null : cutFinishing(active.finishing);
  return {
    markers,
    // The shot id behind each segment (refusals name shots, never segment indexes) and the segments that hold their last frame.
    shotIds: shots.map(shot => shot.sceneId), held, shown,
    // One name per soundtrack track that made the cut, in lane order.
    bakeAudioGain: placed.map(({ track }) => !!track.runwayCue || track.role === 'voiceover' || track.role === 'dialogue'),
    audioNames,
    name: input.shotIds ? filmTeaserName(work.title) : filmCutName(work.title, active.label, chapter?.title),
    // The name a cut got before it named its version.
    unversionedName: filmCutName(work.title, chapter ? chapter.title : 'Full film'),
    segments: validateSegments(segments), audio: validateAudio({ tracks }),
    ...(finishing ? { finishing } : {}),
    // The film's frame is the cut's canvas, so neither the size nor the rate depends on which clip comes first.
    canvas: frameSize(active.finishing?.frame), fps: FILM_FPS,
  };
}

/** Check the saved cut against the library and the takes' real lengths; both exports refuse with the same messages. */
export async function resolveFilmCut(workId, input, { pictureInputOptions, projectId } = {}) {
  const [{ getWorkWithBody }, { readHistorySnapshot }] = await Promise.all([import('./local.js'), import('../videoGen/history.js')]);
  const { manifest, body } = await getWorkWithBody(workId);
  const history = await readHistorySnapshot();
  // The first pass refuses a stale or unfinished cut before any sound is built for it.
  let planned = filmChapterCutPlan(manifest, body, input, history);
  const active = manifest.drafts.find(draft => draft.id === input.draftId);
  if (!input.range && !input.shotIds && active.soundtrack?.tracks.some(track => track.followShots)) {
    const { playedSoundtrack } = await import('./film/followShotsBuild.js');
    planned = filmChapterCutPlan(manifest, body, input, history, await playedSoundtrack(active, body));
  }
  const cut = await resolvePlannedCut(planned, { pictureOnly: !!input.range, pictureInputOptions });
  const render = projectId ? latestTimelineRenders(history).get(projectId) : undefined;
  // Older callers may omit the revision. Record the actual crop so a later change to Fit is visible.
  const finishingRevision = hasFilmCrop(active.finishing) ? active.finishing.revision : input.finishingRevision;
  const madeWith = finishingRevision === undefined ? {} : { finishingRevision, finishingFingerprint: filmFinishingFingerprint(active.finishing) };
  return { ...cut, history, render, madeWith };
}

/** Find the files behind a planned cut and check the takes' real lengths. `pictureOnly` leaves the sound out. A missing file is named by its shot and take, or by its sound track. */
export async function resolvePlannedCut(planned, { pictureOnly = false, pictureInputOptions } = {}) {
  const { resolveTimeline } = await import('../videoTimeline/local.js');
  const { markers, audioNames, bakeAudioGain, shotIds, shown, held, unversionedName, ...lanes } = planned;
  const resolved = await resolveTimeline(lanes, { pictureOnly }).catch(async error => {
    throw error.code === 'MISSING_CLIPS' ? await missingFilesRefusal(error, { segments: lanes.segments, shots: shown, tracks: lanes.audio.tracks }) : error;
  });
  const sources = [...new Set(resolved.segments.filter(segment => segment.type === 'clip').map(segment => segment.videoPath))];
  const durations = new Map(await mapWithConcurrency(sources, 4, async path => [path, await (pictureInputOptions ? probeVideoDuration(path, { inputOptions: pictureInputOptions(path) }) : probeVideoDuration(path))]));
  const shorts = [];
  for (const segment of resolved.segments) {
    if (segment.type !== 'clip') continue;
    const sceneId = shotIds[segment.index];
    const duration = durations.get(segment.videoPath);
    if (duration == null) throw invalid(`Could not read the length of the video take for shot ${sceneId} in this cut.`);
    if (duration + 0.05 >= segment.outSec) continue;
    const rate = clipSpeedRate(segment);
    if (!held.includes(segment.index)) {
      shorts.push({ sceneId, shortSec: (segment.outSec - duration) / rate, startSec: segment.inSec, takeSec: duration, shotSec: (segment.outSec - segment.inSec) / rate });
    } else if (duration - segment.inSec < 0.05) {
      throw startPastTake(sceneId, segment.inSec, duration);
    } else {
      // The file is shorter than Media History said: the hold covers the difference, in the preview lanes and the saved cut alike.
      const holdSec = rounded((segment.holdSec ?? 0) + (segment.outSec - duration) / rate);
      if (holdSec > MAX_HOLD_SEC) throw holdTooLong(sceneId, holdSec);
      Object.assign(lanes.segments[segment.index], { outSec: rounded(duration), holdSec });
      Object.assign(segment, { outSec: duration, holdSec });
    }
  }
  if (shorts.length) throw shortClipRefusal(shorts);
  return { lanes, resolved, durations, markers, audioNames, bakeAudioGain, shotIds, unversionedName };
}

// `filmTracks` are the tracks Film places, with their placement ids, and `madeWith` identifies the finishing (`resolveFilmCut`).
const filmCutSource = (workId, input, filmTracks, madeWith) => ({
  kind: 'film', workId, draftId: input.draftId, contentHash: input.contentHash, chapterId: input.target === 'chapter' ? input.chapterId : null,
  soundtrackRevision: input.soundtrackRevision,
  // A teaser is an edit of its own: a copy, so no Film render or update writes over it.
  ...(input.shotIds && { shotIds: input.shotIds, copy: true }),
  ...madeWith,
  audioFiles: [...new Set(filmTracks.map(track => track.assetFile))],
  audioPlacements: filmTracks.map(track => track.placementId),
});

export async function createFilmChapterCut(workId, input, { managed = false, independent = false, nativeReleaseId, canvas } = {}) {
  const [{ lanes, shotIds, madeWith, unversionedName }, { createProject }] = await Promise.all([resolveFilmCut(workId, input), import('../videoTimeline/local.js')]);
  const tracks = lanes.audio.tracks.map(track => ({ ...track, placementId: randomUUID() }));
  const project = await createProject(managed ? unversionedName : lanes.name, {
    ...lanes, ...(canvas && { canvas }), segments: withShotPlacements(lanes.segments, shotIds), audio: { ...lanes.audio, tracks },
    source: { ...filmCutSource(workId, input, tracks, madeWith), ...(managed && { managed }), ...(independent && { independent }), ...(nativeReleaseId && { nativeReleaseId }) },
  });
  // Said in the answer, not saved: a caller that sees no sound tracks knows why.
  return input.shotIds
    ? { ...project, notes: ['The film\'s sound was left out; each clip keeps its own level. Add a track in the timeline.'] }
    : project;
}

const STALE_WRITE = 'This timeline was edited in Video Timeline after the cut list loaded. Reload the cuts and try again.';

/** The files Film placed in a cut made before it recorded them: its draft's soundtrack, and the files only Film makes. */
async function unrecordedFilmAudio(workId, source, tracks) {
  const { getWork } = await import('./workManifest.js');
  const draft = (await getWork(workId)).drafts.find(item => item.id === source.draftId);
  return [
    ...(draft?.soundtrack?.tracks ?? []).flatMap(trackFilenames),
    ...tracks.map(track => track.assetFile).filter(file => isFollowShotsFile(file) || file.startsWith(FILM_DIALOGUE_FILE_PREFIX)),
  ];
}

/**
 * Re-prepare a stale cut in its own timeline. Film replaces what it owns (shots, finishing, canvas, rate and its
 * soundtrack tracks); overlays and other audio tracks stay. A Film track is a music track whose file Film placed in
 * this cut before or places in it now; a second placement of that file, made in the timeline, stays. Overlays and audio
 * attached to a shot stay with it, and `detached` lists those whose shot is gone. The other overlays keep their absolute
 * times, and the ones now past the end are returned. A name Film gave the cut follows it to the new version; a name the
 * user typed stays.
 */
export async function updateFilmChapterCut(workId, projectId, { expectedUpdatedAt, ...snapshot }, { manage = false } = {}) {
  const { getProject, updateProject } = await import('../videoTimeline/local.js');
  const existing = await getProject(projectId);
  const source = existing?.source;
  if (source?.adoptedTimeline) throw invalid('This independent edit is owned by its original timeline. Edit the cut directly.', 409);
  if (source?.kind !== 'film' || source.workId !== workId) throw invalid('This cut is not part of this film.', 404);
  if (source.copy) throw invalid('This cut is a copy to edit by hand. Edit it in its timeline.', 409);
  if (existing.updatedAt !== expectedUpdatedAt) throw invalid(STALE_WRITE, 409);
  const input = { ...snapshot, target: source.chapterId ? 'chapter' : 'film', ...(source.chapterId ? { chapterId: source.chapterId } : {}) };
  const { lanes, shotIds, history, unversionedName, render, madeWith } = await resolveFilmCut(workId, input, { projectId });
  const placedBefore = source.audioFiles ?? await unrecordedFilmAudio(workId, source, existing.audio.tracks);
  const owned = new Set([...lanes.audio.tracks.map(track => track.assetFile), ...placedBefore]);
  const namedByFilm = source.namedByFilm ?? existing.name === unversionedName;
  const isFilmTrack = track => isFilmPlacedTrack(track, existing, owned);
  const { lanes: kept, detached } = keepFilmCutAttachments(existing, {
    segments: withShotPlacements(lanes.segments, shotIds),
    filmTracks: lanes.audio.tracks,
    savedFilmTracks: existing.audio.tracks.filter(isFilmTrack),
    extraTracks: existing.audio.tracks.filter(track => !isFilmTrack(track)),
  }, history);
  const patch = {
    segments: kept.segments, audio: kept.audio, supportsAttachments: true,
    ...(existing.overlays.some(overlay => overlay.attachment) ? { overlays: kept.overlays } : {}),
    finishing: lanes.finishing ?? null, canvas: lanes.canvas, fps: lanes.fps,
    source: { ...filmCutSource(workId, input, kept.audio.tracks.slice(0, lanes.audio.tracks.length), madeWith), namedByFilm, ...((source.managed || manage) && { managed: true }), ...(source.independent && { independent: true }) },
    ...(namedByFilm ? { name: (source.managed || manage) ? unversionedName : lanes.name } : {}),
  };
  const project = await updateProject(projectId, patch, expectedUpdatedAt).catch(error => {
    throw error?.code === 'CONFLICT' ? invalid(STALE_WRITE, 409) : error;
  });
  const total = rounded(lanes.segments.reduce((sum, segment) => sum + segmentDuration(segment), 0));
  const overlaysPastEnd = project.overlays.filter(overlay => overlay.startSec + overlay.durationSec > total + 0.001)
    .map(({ assetKind, assetFile, startSec, durationSec }) => ({ assetKind, assetFile, startSec, durationSec }));
  // Changing only the source preference can leave the rendered picture and sound identical.
  return { project, overlaysPastEnd, detached, ...lastRenderOf(render, project) };
}

/** The cuts prepared from one film, newest first, each with its latest rendered MP4 from Media History and whether the cut changed since. */
export async function listFilmCuts(workId) {
  const [{ getWork }, { readHistorySnapshot }, { listProjects, activeTimelineJob }] = await Promise.all([
    import('./local.js'), import('../videoGen/history.js'), import('../videoTimeline/local.js'),
  ]);
  await getWork(workId);
  const [projects, history] = await Promise.all([listProjects(), readHistorySnapshot()]);
  const renders = latestTimelineRenders(history);
  const cuts = projects.filter(project => project.source?.kind === 'film' && project.source.workId === workId);
  const managed = cuts.filter(project => project.source.managed && renders.has(project.id));
  if (managed.length) {
    const { resolveRenderVideoFile } = await import('../musicVideo/render/finalRenderFile.js');
    await mapWithConcurrency(managed, 4, async project => {
      if (!await resolveRenderVideoFile(renders.get(project.id).id)) renders.delete(project.id);
    });
  }
  // The latest export review of each cut's latest render, so the cut list shows what is still open.
  const rendered = cuts.flatMap(project => renders.get(project.id)?.id ?? []);
  const reviews = rendered.length
    ? await import('../exportReview/exportReviewService.js').then(({ exportReviewBadges }) => exportReviewBadges(rendered)).catch((error) => {
      console.warn(`⚠️ Film cut list: export reviews unreadable: ${error.message}`);
      return new Map();
    })
    : new Map();
  return cuts.map(project => ({
    projectId: project.id, name: project.name, chapterId: project.source.chapterId ?? null,
    ...(project.source.managed && { managed: true }),
    ...(project.source.independent && { independent: true }),
    ...(project.source.copy && { copy: true }),
    ...(project.source.shotIds && { shotIds: project.source.shotIds }),
    ...(activeTimelineJob(project.id) && { activeRenderJobId: activeTimelineJob(project.id) }),
    draftId: project.source.draftId, contentHash: project.source.contentHash,
    ...(project.source.soundtrackRevision !== undefined ? { soundtrackRevision: project.source.soundtrackRevision } : {}),
    ...(project.source.finishingRevision !== undefined ? { finishingRevision: project.source.finishingRevision } : {}),
    ...(project.source.finishingFingerprint && { finishingFingerprint: project.source.finishingFingerprint }),
    createdAt: project.createdAt, updatedAt: project.updatedAt,
    ...(validTimelineCanvas(project.canvas) ? { canvas: project.canvas } : {}),
    ...(project.keptRenders?.length && { keptMasters: history.flatMap(entry => entry.timelineProjectId === project.id
      && project.keptRenders.includes(entry.id) && entry.id !== renders.get(project.id)?.id ? [{ id: entry.id, at: entry.createdAt }] : []) }),
    ...(project.keptRenders?.includes(renders.get(project.id)?.id) && { kept: true }),
    ...lastRenderOf(renders.get(project.id), project),
    ...(reviews.has(renders.get(project.id)?.id) ? { review: reviews.get(renders.get(project.id).id) } : {}),
  }));
}
