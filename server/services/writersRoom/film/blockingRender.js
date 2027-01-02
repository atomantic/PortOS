/**
 * Save a film shot's 3D blocking for a generator (#28668): one frame as a layout still, or the whole shot as a silent
 * rehearsal clip with its first frame. The Blocking panel and agents start it here.
 *
 * The saved version is what is drawn, by the same frame function as the 3D view, at the size a take of this film has.
 * The results are takes of the shot that stay out of the cut (the `#rehearsal` tag, lib/film/filmScript.js). No model is called.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS, copyFileGuarded, ensureDir, unlinkGuarded } from '../../../lib/fileUtils.js';
import { sidecarPathForImage } from '../../../lib/assetHash.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { findFfmpeg } from '../../../lib/ffmpeg.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';
import { FILM_FPS, frameSize, generationFrame } from '../../../lib/film/filmFrame.js';
import { filmPrevizFrameAt, filmPrevizProject } from '../../../lib/film/filmPreviz.js';
import { filmScript, filmTakeLabel, insertFilmTake } from '../../../lib/film/filmScript.js';
import { loadLateBoundService } from '../../../lib/lateBoundServices.js';
import { isMaintenanceHold, maintenance } from '../../../lib/maintenanceAdmission.js';
import { MOTION_GUIDE_MAX_DURATION } from '../../../lib/musicVideo/musicVideoGreyboxMotion.js';
import { createSseJobRunner } from '../../../lib/realtime/sseJobRunner.js';
import { dispatchTerminalEvent } from '../../../lib/sseUtils.js';
import { listIngredientsForRef } from '../../catalogDB/refs.js';
import { encodeGreyboxSequence, greyboxFramePath } from '../../greyboxSequenceEncode.js';
import { writeLocalImageSidecarIfMissing } from '../../imageGen/imageRecords.js';
import { refreshImageIndex } from '../../imageGen/sidecarStore.js';
import { trackedRenderMap } from '../../renderActivity.js';
import { videoGenEvents } from '../../videoGen/events.js';
import { mutateVideoHistory } from '../../videoGen/history.js';
import { editDescendantDraftBody } from '../local.js';
import { savedFilmShot } from './shotTakes.js';

// From the start of the drawing. Before it, the render can wait for other work in the shared browser.
const DRAW_LIMIT_MS = 300_000;
const refuse = (message, code, status) => new ServerError(message, { status, code });

// One at a time on the whole install, because every one needs the shared browser.
const SLOT = 'film-blocking';
const runner = createSseJobRunner({
  label: '3D rehearsal',
  active: trackedRenderMap('film-blocking', { noun: '3D rehearsal', link: (_slot, jobId) => `/film/${encodeURIComponent(runner.jobs.get(jobId)?.workId ?? '')}` }),
  busyError: () => refuse('Another 3D frame or rehearsal is rendering. Try again when it finishes.', 'FILM_BLOCKING_BUSY', 409),
  // The work logs its own failures: only it knows which are expected.
  onError: () => {},
  endClients: true,
});

function jobFor(workId, shotId, jobId) {
  const job = runner.jobs.get(jobId);
  return job?.workId === workId && job.shotId === shotId ? job : null;
}

/** The running job of this shot, or null. */
export function activeBlockingRender(workId, shotId) {
  const jobId = runner.activeJobId(SLOT);
  return jobId && jobFor(workId, shotId, jobId) ? jobId : null;
}

export const attachBlockingRenderEvents = (workId, shotId, jobId, res) => Boolean(jobFor(workId, shotId, jobId) && runner.attachClient(jobId, res));

export const cancelBlockingRender = (workId, shotId, jobId) => (jobFor(workId, shotId, jobId) ? runner.cancel(jobId) : false);

// The film's linked places, in the shape lib/film/filmPreviz.js reads. Only a shot on one of them needs the Catalog.
async function linkedPlaces(workId, blocked) {
  if (blocked.set?.kind !== 'catalog') return {};
  const places = (await listIngredientsForRef('work', workId)).map(({ ingredient }) => ingredient).filter((item) => item?.type === 'place');
  return { placeIds: places.map(({ id }) => id), places: Object.fromEntries(places.map((ingredient) => [ingredient.id, { ingredient, media: [] }])) };
}

/** The saved shot's frames to draw: every film frame of a clip, or the one at `at` (0 is the start of the shot and 1 its end). */
async function planRender(workId, shotId, { what, at = 0, expectedPrevizRevision, ...base }) {
  const { draft, shot } = await savedFilmShot(workId, shotId, base, 'FILM_BLOCKING');
  const { previz } = draft;
  if (expectedPrevizRevision !== undefined && expectedPrevizRevision !== (previz?.revision ?? null)) {
    throw refuse('The saved 3D blocking changed. Reload it and try again.', 'FILM_BLOCKING_CHANGED', 409);
  }
  const blocked = previz?.shots?.[shotId];
  if (!blocked) throw refuse(`Shot ${shotId} has no 3D blocking yet. Block it first.`, 'FILM_BLOCKING_NOT_BLOCKED', 422);
  const seconds = shot.endSec - shot.startSec;
  if (what === 'clip' && seconds > MOTION_GUIDE_MAX_DURATION) {
    throw refuse(`A rehearsal clip can be up to ${MOTION_GUIDE_MAX_DURATION} s, and shot ${shotId} is ${Math.round(seconds * 10) / 10} s. Split the shot, or save single frames of it as layouts.`,
      'FILM_BLOCKING_TOO_LONG', 422);
  }
  const frame = generationFrame(draft.finishing?.frame);
  const model = filmPrevizProject(previz, [shot], await linkedPlaces(workId, blocked));
  const times = what === 'clip'
    ? Array.from({ length: Math.ceil(seconds * FILM_FPS - 1e-8) }, (_, index) => index / FILM_FPS)
    : [at * seconds];
  const frames = times.map((sec) => filmPrevizFrameAt(model, shot.startSec + sec, shot.endSec, frame.aspect));
  if (frames.some((item) => !item?.greybox)) throw refuse(`The 3D blocking of shot ${shotId} cannot be drawn. Check its set and camera.`, 'FILM_BLOCKING_NOT_DRAWN', 422);
  return {
    what, frames, size: frameSize(frame), draftId: draft.id, title: `3D rehearsal · ${shotId}`,
    // What the result was made from, as its history row or sidecar keeps it. Blocking saved later has another revision.
    source: {
      workId, draftId: draft.id, shotId, previzRevision: previz.revision ?? null,
      ...(what === 'clip' ? { durationSec: seconds } : { atSec: Math.round(at * seconds * 1000) / 1000 }),
    },
  };
}

// The files, their records and the shot's takes together, or nothing of them.
async function fileResults({ id, workId, shotId }, { draftId, title, size, source, frames }, { still, clip, poster }) {
  const image = `${id}.png`;
  const video = clip && { id, filename: `${id}.mp4`, thumbnail: `${id}.jpg` };
  const files = [
    [PATHS.images, image, still],
    ...(video ? [[PATHS.videos, video.filename, clip], [PATHS.videoThumbnails, video.thumbnail, poster]] : []),
  ];
  await withBackupAssetPublication(async () => {
    try {
      for (const [dir, name, from] of files) {
        await ensureDir(dir);
        await copyFileGuarded(from, join(dir, name));
      }
      const made = { title, source: 'film-blocking', filmBlocking: source, ...size };
      await writeLocalImageSidecarIfMissing(image, { fields: made });
      if (video) {
        const row = { ...video, ...made, createdAt: new Date().toISOString(), fps: FILM_FPS, numFrames: frames.length, durationSec: frames.length / FILM_FPS };
        await mutateVideoHistory((rows) => { rows.unshift(row); return rows; });
      }
      const takes = [{ filename: image, kind: 'image', detail: video ? 'First frame' : '' }, ...(video ? [{ filename: video.filename, kind: 'video' }] : [])];
      const filed = await editDescendantDraftBody(workId, draftId, (text) => takes.reduce((body, { filename, ...take }) => {
        const shot = filmScript(body).scenes.find((item) => item.sceneId === shotId);
        return insertFilmTake(body, shotId, filename, filmTakeLabel(shot, { ...take, rehearsal: true }), { rehearsal: true });
      }, text));
      if (filed.status !== 'saved') throw refuse(`Shot ${shotId} is no longer in the open version, so nothing was saved.`, 'FILM_BLOCKING_NOT_FILED', 409);
    } catch (error) {
      await Promise.allSettled([...files.map(([dir, name]) => join(dir, name)), sidecarPathForImage(image)].map((path) => unlinkGuarded(path)));
      if (video) await mutateVideoHistory((rows) => rows.filter((row) => row.id !== id));
      throw error;
    }
  });
  await refreshImageIndex(image);
  if (video) dispatchTerminalEvent(id, () => {}, () => videoGenEvents.emit('completed', { generationId: id, filename: video.filename, thumbnail: video.thumbnail }));
  return video?.filename ?? image;
}

async function renderResults(job, broadcast, plan, { signal, onDrawing }) {
  const progress = (stage, percent, more) => broadcast({ type: 'progress', stage, percent, ...more });
  const clip = plan.what === 'clip';
  progress('Preparing the 3D scene', 0);
  const bin = clip ? requireFfmpeg(await findFfmpeg({ requiredEncoder: 'libx264' })) : null;
  signal.throwIfAborted();
  // Only a running render needs the client's 3D view, which a server-only installation does not have.
  const { renderPrevizFrames } = await loadLateBoundService('greyboxRender');
  const root = join(PATHS.data, 'greybox-renders');
  await ensureDir(root);
  const scratch = await mkdtemp(join(root, 'blocking-'));
  try {
    const { frames } = plan;
    await renderPrevizFrames(frames, async (png, index) => {
      await writeFile(greyboxFramePath(scratch, index), Buffer.from(png, 'base64'), { flag: 'wx' });
      if (index % 4 === 0 || index === frames.length - 1) progress('Drawing frames', 90 * (index + 1) / frames.length);
    }, { ...plan.size, signal, onStart: onDrawing });
    const results = { still: greyboxFramePath(scratch, 0) };
    if (clip) {
      progress('Encoding the clip', 92);
      results.clip = await encodeGreyboxSequence(bin, scratch, FILM_FPS, signal);
      results.poster = join(scratch, 'poster.jpg');
      const { default: sharp } = await import('sharp');
      await sharp(results.still).flatten().jpeg().toFile(results.poster);
    }
    signal.throwIfAborted();
    // From here a cancel is refused: the result is being filed. The event says so, so that the page can hold its button.
    job.committing = true;
    progress('Adding it to the shot', 97, { committing: true });
    return await fileResults(job, plan, results);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error) => console.error(`❌ 3D rehearsal scratch cleanup failed: ${error.message}`));
  }
}

async function runRender({ job, broadcast, signal: cancelSignal }, plan) {
  const limit = new AbortController();
  const signal = AbortSignal.any([cancelSignal, limit.signal]);
  let timer = null;
  const onDrawing = () => { timer = setTimeout(() => limit.abort(new Error(`not done after ${DRAW_LIMIT_MS / 1000} s`)), DRAW_LIMIT_MS); };
  try {
    const filename = await maintenance.run('composition', '3D rehearsal', () => renderResults(job, broadcast, plan, { signal, onDrawing }));
    console.log(`🎬 3D ${plan.what === 'clip' ? `rehearsal of ${plan.frames.length} frames` : 'layout still'} for shot ${job.shotId} → ${filename}`);
    return { what: plan.what, filename };
  } catch (err) {
    // A cancel (the runner frames it) is never a failure.
    if (cancelSignal.aborted) throw err;
    const expected = err.code === 'FFMPEG_MISSING' || err.code === 'FILM_BLOCKING_NOT_FILED' || isMaintenanceHold(err);
    if (!expected) console.error(`❌ 3D rehearsal failed: ${err.message}`);
    throw new Error(expected ? err.message
      : job.committing ? 'The 3D render could not be added to the shot, so nothing was saved.'
        : limit.signal.aborted ? 'The 3D render took too long and was stopped. Nothing was saved.'
          : 'Could not render the 3D blocking. Check the browser and FFmpeg on this machine.');
  } finally {
    clearTimeout(timer);
  }
}

/** Start the render of `shotId`. Resolves `{ jobId }` once it runs, and refuses what it cannot draw before a browser starts. */
export async function startBlockingRender(workId, shotId, input) {
  const plan = await planRender(workId, shotId, input);
  return runner.start(SLOT, (context) => runRender(context, plan), { jobId: randomUUID(), fields: { workId, shotId } });
}
