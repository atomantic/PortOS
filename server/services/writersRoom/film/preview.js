/**
 * Show some of a film's shots with their looks, text and effects without rendering the film: a short silent MP4 and a
 * contact sheet, drawn by the two passes a full render uses (Video Timeline's ffmpeg graph, then the film look pass).
 *
 * The files are temporary (previewFiles.js). Nothing reaches Media History, the film's cuts or its last export.
 */
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { awaitWithAbort } from '../../../lib/abortTimeout.js';
import { createMutex } from '../../../lib/asyncMutex.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { findFfmpeg, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';
import { filterGraphViaFile } from '../../../lib/ffmpegFilterGraph.js';
import { ensureDir, renameGuarded, rmGuarded } from '../../../lib/fileUtils.js';
import { encodeFileContactSheetAtTimes } from '../../htmlComposition/encode.js';
import { admittedRenderMap, listActiveRenders } from '../../renderActivity.js';
import { onSystemActivity } from '../../systemActivityNotify.js';
import { filmPreviewDir, filmPreviewUrl, pruneFilmPreviews, reuseFilmPreview } from './previewFiles.js';
import { planFilmPreview } from './previewPlan.js';

const RENDER_LIMIT_MS = 10 * 60_000;
const STAGE_PREFIX = '.stage-';
const SHEET_COLUMNS = 3;
// A picture's width with one, two or more on the sheet: the fewer moments asked for, the closer each is shown.
const TILE_WIDTHS = { landscape: [1280, 640, 360], portrait: [720, 360, 240] };
// Full exports and local film renders. A preview gives way to them.
const EXPORT_KINDS = new Set(['video-timeline', 'music-video-final', 'film']);

const active = admittedRenderMap('film-preview', { noun: 'film preview', link: (_sheet, workId) => `/film/${encodeURIComponent(workId)}` });
const inTurn = createMutex();
// Sheet file name → the render its identical requests wait for.
const jobs = new Map();

const exportRunning = () => listActiveRenders().some((render) => EXPORT_KINDS.has(render.kind) && !render.queued);
const besideExport = () => new ServerError('A film or video is rendering now. Ask for the preview again when it is done.', { status: 409, code: 'RENDER_IN_PROGRESS' });
const tooSlow = () => new ServerError(`This preview took more than ${RENDER_LIMIT_MS / 60_000} minutes and was stopped. Ask for fewer shots.`, { status: 504, code: 'FILM_PREVIEW_TIMEOUT' });

async function encodeWindow(plan, { file, stage, signal }) {
  const bin = requireFfmpeg(await findFfmpeg());
  const { args } = await filterGraphViaFile(bin, [...plan.args, file], join(stage, 'graph.txt'));
  const encoded = await runFfmpegProcess({ bin, args, signal });
  if (!encoded.ok) {
    signal.throwIfAborted();
    console.warn(`⚠️ Film preview: ffmpeg could not draw ${plan.video}: ${encoded.reason}`);
    throw new ServerError('Could not draw the preview. Check these shots\' takes and trims.', { status: 422, code: 'FILM_PREVIEW_RENDER' });
  }
  if (!plan.finishing) return;
  const { applyFilmLookFinish, filmLookFinishNeeded } = await import('../../musicVideo/filmLookFinish.js');
  if (!filmLookFinishNeeded(plan.finishing, { shotLooks: true })) return;
  await applyFilmLookFinish({
    project: plan.finishing, shotLooks: true, path: file, offsetSec: plan.offsetSec, signal,
    jobId: `film-preview-${plan.video.replace('.mp4', '')}`, label: 'Film preview look',
  });
}

/** Draw the files that are missing. Both are made in a working folder first, so a stopped render leaves nothing behind. */
async function draw(plan, signal) {
  const dir = filmPreviewDir();
  await ensureDir(dir);
  const stage = await mkdtemp(join(dir, STAGE_PREFIX));
  try {
    if (!await reuseFilmPreview([plan.video])) {
      const file = join(stage, 'preview.mp4');
      await encodeWindow(plan, { file, stage, signal });
      signal.throwIfAborted();
      await renameGuarded(file, join(dir, plan.video));
    }
    const sheet = join(stage, 'sheet.jpg');
    const widths = TILE_WIDTHS[plan.width < plan.height ? 'portrait' : 'landscape'];
    await encodeFileContactSheetAtTimes(join(dir, plan.video), sheet, plan.sheetTimes, {
      fps: plan.fps, columns: SHEET_COLUMNS, tileWidth: widths[Math.min(plan.sheetTimes.length, widths.length) - 1], quality: 4, signal,
    });
    signal.throwIfAborted();
    await renameGuarded(sheet, join(dir, plan.sheet));
  } catch (error) {
    // A stopped pass reports its own failure; what stopped it is the cause.
    signal.throwIfAborted();
    throw error;
  } finally {
    await rmGuarded(stage, { recursive: true, force: true });
  }
}

/** One preview at a time, never beside an export: one that starts during the render stops it. */
const render = (workId, plan, controller) => inTurn(async () => {
  controller.signal.throwIfAborted();
  if (exportRunning()) throw besideExport();
  const started = Date.now();
  active.set(plan.sheet, workId);
  const timer = setTimeout(() => controller.abort(tooSlow()), RENDER_LIMIT_MS);
  const unwatch = onSystemActivity(() => { if (exportRunning()) controller.abort(besideExport()); });
  try {
    await active.run(plan.sheet, () => draw(plan, controller.signal));
  } finally {
    unwatch();
    clearTimeout(timer);
    await active.release(plan.sheet);
  }

  console.log(`🎞️ Film preview drawn: ${plan.durationSec.toFixed(2)} s of film in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  await pruneFilmPreviews().catch((error) => console.warn(`⚠️ Film preview: old previews not removed: ${error.message}`));
});

/** Identical requests wait for one render, which stops only when the last of them has gone. */
async function shareRender(workId, plan, signal) {
  signal?.throwIfAborted();
  let job = jobs.get(plan.sheet);
  const forget = () => { if (jobs.get(plan.sheet) === job) jobs.delete(plan.sheet); };
  if (!job) {
    const controller = new AbortController();
    job = { controller, waiting: 0 };
    jobs.set(plan.sheet, job);
    job.done = render(workId, plan, controller).finally(forget);
  }
  job.waiting += 1;
  try {
    await awaitWithAbort(job.done, signal);
  } finally {
    job.waiting -= 1;
    if (!job.waiting) {
      forget();
      job.controller.abort();
    }
  }
}

/** `{ videoUrl, sheetUrl, files, timesSec, notes }` for the asked shots. An unchanged preview is answered from its saved files. */
export async function previewFilmShots(workId, input, { signal } = {}) {
  const plan = await planFilmPreview(workId, input);
  if (!await reuseFilmPreview([plan.video, plan.sheet])) await shareRender(workId, plan, signal);
  return {
    videoUrl: filmPreviewUrl(plan.video),
    sheetUrl: filmPreviewUrl(plan.sheet),
    files: { video: join(filmPreviewDir(), plan.video), sheet: join(filmPreviewDir(), plan.sheet) },
    timesSec: plan.timesSec,
    notes: plan.notes,
  };
}
