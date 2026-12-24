/**
 * Music Video — draft excerpt render (#8986, part of #8966).
 *
 * Renders a director-chosen `[startSec, endSec)` window the way the project's
 * final is made, so the excerpt shows what that passage of the final will look like:
 *
 * - Composed: cut from the same cached shot segments the final stitches
 *   (segmentWindow.js), so each shot keeps its film look and color match and a
 *   later final reuses every shot the excerpt rendered (#21616).
 * - Footage concat: one ffmpeg graph over the window (`planMusicVideoRender` +
 *   `buildMusicVideoFfmpegArgs` in `render.js`), then the film look pass.
 * - Seeked (code, composition document, Eidoverse, Blender): the mode's own
 *   windowed encode (seekedRenderers.js).
 *
 * A contact sheet is then sampled at every cut and typography-cue boundary the
 * window contains. A frame check alone can't validate motion/audio sync, so the
 * excerpt file itself is the primary artifact — the contact sheet is a
 * quick-scan companion, and its failure doesn't fail the excerpt.
 *
 * Mirrors render.js's job/SSE/cancel machinery on a SEPARATE job map and
 * per-project mutex: an excerpt draft and a full render are different
 * artifacts writing different output files, so nothing stops a director
 * running both — the mutex here only rejects a duplicate excerpt render on
 * the SAME project while one is already in flight. Shot segments are shared
 * safely between them (shotSegment*.js renders each cache file once).
 */

import { requireTrustedMusicVideoSource } from '../importedSourceTrust.js';
import { requireExecutableFilmSource } from '../../film/owner.js';
import { captureMusicVideoEvidence } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../../lib/backupPublicationWait.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureDir, PATHS } from '../../../lib/fileUtils.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { spawn } from '../../../lib/childProcess.js';
import { safeChildProcessOptions } from '../../../lib/processEnv.js';
import { attachFfmpegProgress } from '../../../lib/ffmpegRenderGuard.js';
import { cancelMusicVideoRenderJob, isMusicVideoRenderCancelPending, isMusicVideoRenderCanceled } from './renderCancellation.js';
import { safeUnder } from '../../../lib/ffmpeg.js';
import { filterGraphViaFile } from '../../../lib/ffmpegFilterGraph.js';
import { encodeFileContactSheetAtTimes } from '../../htmlComposition/encode.js';
import { getProject, listProjects, mutateProjectRecord } from '../projects/projects.js';
import { createProjectJobRunner, terminal } from '../projects/projectJobRunner.js';
import { requireProject } from '../requireProject.js';
import { isProjectGoneError } from '../projects/projectGone.js';
import { planMusicVideoRender, buildMusicVideoFfmpegArgs, excerptBoundaryTimes, isLocalRenderMark, resolveMasterAudioPath, sweepPartialSiblings } from './render.js';
import { SOCIAL_VIDEO_ARGS } from '../socialCuts.js';
import { writeCodeProofSheet } from '../composition/codeRender.js';
import { SEEKED_RENDERERS, resolveSeekedInputs, seekedRendererFor } from '../seekedRenderers.js';
import { applyFilmLookFinish, filmLookFinishNeeded } from '../filmLookFinish.js';
import { startExcerptOnProject, applyExcerptPatch, windowProblems } from './excerpt.js';
import { markRevisionRendering, settleRevisionRender } from '../revision.js';
import { ensureInstanceId } from '../../instanceIdentity.js';
import { musicVideoAspect, musicVideoAtAspect } from '../../../lib/musicVideo/musicVideoAspect.js';
import { musicVideoEvents } from '../events.js';
import { pilotDependencies, productionPilotRenderProject } from '../production/productionPilot.js';
import { musicVideoDependencyChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { excerptRangeFits } from '../../../lib/musicVideo/musicVideoExcerptRange.js';
import { admittedRenderMap } from '../../renderActivity.js';
import { assertRenderCleanupIdle } from './renderCleanupActivity.js';
import { projectFrameHold } from '../frameHold.js';
import { round3 } from '../../../lib/primitives/roundNumber.js';

const projectExcerptRenders = admittedRenderMap('music-video-excerpt', { noun: 'music video draft render', link: (key) => `/music-video/${encodeURIComponent(key)}` });
const runner = createProjectJobRunner({
  label: 'Music-video excerpt render',
  active: projectExcerptRenders,
  // A deleted project's excerpt render is stopped like a cancel: the encoder is killed, not left to run on.
  cancelJob: (job) => cancelMusicVideoRenderJob(job, { label: 'music-video excerpt render' }),
  errorCode: false,
  busyError: ({ jobId }) => new ServerError('An excerpt render is already in progress for this project', {
    status: 409, code: 'EXCERPT_RENDER_IN_PROGRESS', context: { jobId },
  }),
});

// The job record an excerpt render carries: its encoder process, its length and the abort the shared cancel reads.
const excerptFields = ({ excerptId, totalDuration }) => (base) => ({ excerptId, process: null, totalDuration, overlayAbort: base.controller });

export const attachExcerptRenderSseClient = runner.attachClient;

export function cancelExcerptRender(jobId) {
  return cancelMusicVideoRenderJob(runner.jobs.get(jobId), { label: 'music-video excerpt render' });
}

// The terminal answer of a render whose record is already settled. The runner frees the slot
// first, then this emits the `excerpt-render` event an auto-review run waiting on the draft
// continues from (#8988), then sends the frame. A record that never settled announces nothing.
const settledExcerpt = (frame, { projectId, excerptId, status, persisted }) => terminal(frame, {
  beforeFrame: () => { if (persisted === true) musicVideoEvents.emit('excerpt-render', { projectId, excerptId, status }); },
});

const sheetFilenameFor = (filename) => `${filename.replace(/\.mp4$/, '')}-sheet.png`;
// A filename read back off a (possibly peer-synced) record is only ever
// resolved inside its own media directory.
const unlinkUnder = (root, filename) => {
  const path = safeUnder(root, filename);
  return path ? unlink(path).catch(() => {}) : Promise.resolve();
};

// What the settling write answers when the project was deleted: there is no record to settle,
// which is neither a landed write nor a failed one. It is answered inside the lease: a lease whose
// work threw is journaled unsettled, and a deleted project has nothing to recover.
const PROJECT_DELETED = Symbol('project-deleted');
// The encoder wrote the excerpt and its contact sheet in place; the settling
// row that first names them commits under a backup lease (#9982), so a
// snapshot never dumps a row naming bytes its file copy missed.
// The encode already finished, so a backup cut holding admission is a pause, not a reason to
// delete the excerpt: wait out a whole cut (see backupPublicationWait.js).
const settleExcerptRecord = (projectId, excerptId, patch) => withBackupAssetPublication(() => mutateProjectRecord(projectId, (current) => ({
  project: settleRevisionRender(applyExcerptPatch(current, excerptId, { ...patch, partialFilename: null, renderingOn: null }), excerptId, patch),
})).then(() => true, (err) => {
  if (isProjectGoneError(err)) return PROJECT_DELETED;
  throw err;
}), {
  timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
  onWait: () => console.log(`⏸️ Music-video excerpt ${excerptId.slice(0, 8)} waiting for the backup to finish before saving`),
});

// A contact sheet is a best-effort companion artifact: its failure never fails
// an excerpt whose video encoded. Resolves the sheet's filename, or null.
const writeContactSheet = (filename, jobId, label, write) => {
  const sheetFilename = sheetFilenameFor(filename);
  return Promise.resolve().then(() => write(join(PATHS.videoThumbnails, sheetFilename))).then(() => sheetFilename, (err) => {
    console.warn(`⚠️ Music-video ${label} excerpt contact sheet failed [${jobId.slice(4, 12)}]: ${err.message}`);
    return null;
  });
};

// The terminal answer of a completed render whose record the settling write did not take.
const unsavedExcerpt = (persisted) => terminal(persisted === PROJECT_DELETED
  ? { type: 'canceled' }
  : { type: 'error', error: 'The excerpt rendered, but saving the result failed — reload the project and try again' });

/**
 * The job's settling write. Resolves `true` when it landed (a caller gates its
 * 'complete' frame on it, so a director is never told an excerpt is ready when
 * the record never recorded it), `false` when it failed (boot recovery clears
 * that record) or `PROJECT_DELETED` when the project is gone, which ends quietly.
 * The runner then frees the slot (a caller that sees the excerpt complete may
 * start the next one at once) and sends the frame.
 */
const excerptPersister = ({ projectId, excerptId }, label) => (patch) => settleExcerptRecord(projectId, excerptId, patch).then((written) => {
  if (written === PROJECT_DELETED) console.log(`⏭️ Music-video ${label} excerpt [${excerptId.slice(4, 12)}] project ${projectId.slice(0, 8)} was deleted, status→${patch.status} not written`);
  return written;
}, (err) => {
  console.error(`❌ Music-video ${label} excerpt [${excerptId.slice(4, 12)}] project ${projectId.slice(0, 8)} status→${patch.status} write failed: ${err.message}`);
  projectExcerptRenders.markUnsettled(projectId);
  return false;
});

/**
 * Start a launched excerpt job (seeked or composed) and hand the project's slot to it. It
 * settles exactly once: `work({ signal, broadcast })` writes `outputPath` and resolves its
 * `{ width, height, ... }`, `writeSheet(sheetPath, encoded)` the contact sheet, then the record
 * settles and one terminal frame goes out. A failure or cancel removes the partial output; a
 * cancel that lands as the work finishes still wins.
 */
function driveExcerptJob({ projectId, excerptId, totalDuration, handOff, label, filename, outputPath, work, writeSheet }) {
  const jobId = excerptId;
  const Label = `${label[0].toUpperCase()}${label.slice(1)}`;
  const persist = excerptPersister({ projectId, excerptId }, label);
  runner.start(projectId, async ({ job, signal, broadcast }) => {
    try {
      const encoded = await work({ signal, broadcast });
      signal.throwIfAborted();
      job.overlayAbort = null;
      job.status = 'complete';
      const contactSheetFilename = await writeContactSheet(filename, jobId, label, (sheetPath) => writeSheet(sheetPath, encoded));
      const patch = { status: 'complete', filename, contactSheetFilename, error: null, jobId: null, width: encoded.width ?? null, height: encoded.height ?? null, ...(encoded.footageVisibility ? { footageVisibility: encoded.footageVisibility } : {}) };
      const persisted = await persist(patch);
      if (persisted !== true) {
        // The record never named these files, so nothing else can reference them.
        await unlink(outputPath).catch(() => {});
        if (contactSheetFilename) await unlink(join(PATHS.videoThumbnails, contactSheetFilename)).catch(() => {});
        return unsavedExcerpt(persisted);
      }
      console.log(`✅ ${Label} music-video excerpt rendered [${jobId.slice(4, 12)}]: ${filename}`);
      await import('./excerptService.js').then(({ retireSupersededExcerpts }) => retireSupersededExcerpts(projectId, excerptId))
        .catch((err) => console.error(`❌ Music-video excerpt replacement failed [${jobId.slice(4, 12)}]: ${err.message}`));
      return settledExcerpt({ type: 'complete', result: { excerptId, filename, path: `/data/videos/${filename}`, contactSheetFilename, contactSheetPath: contactSheetFilename ? `/data/video-thumbnails/${contactSheetFilename}` : null } },
        { projectId, excerptId, status: patch.status, persisted });
    } catch (err) {
      const canceled = signal.aborted || err?.code === 'CANCELED';
      job.status = canceled ? 'canceled' : 'error';
      const reason = canceled ? 'Render cancelled' : `${Label} excerpt failed: ${err.message}`;
      job.lastError = reason;
      const log = canceled ? console.log : console.error;
      log(`${canceled ? '🛑' : '❌'} Music-video ${label} excerpt ${canceled ? 'cancelled' : 'failed'} [${jobId.slice(4, 12)}]: ${reason}`);
      await unlink(outputPath).catch(() => {});
      const patch = { status: canceled ? 'canceled' : 'error', error: canceled ? null : reason, filename: null, jobId: null };
      return settledExcerpt({ type: canceled ? 'canceled' : 'error', error: reason }, { projectId, excerptId, status: patch.status, persisted: await persist(patch) });
    }
  }, { jobId, reserved: true, fields: excerptFields({ excerptId, totalDuration }) });
  handOff();
}

// The draft's sections in absolute song time, clipped to the window (#8987): a
// flagged review note maps onto one of these when the director asks for a
// selective revision. A footage cut records each section's layer too.
const windowSections = (sections, startSec, endSec, { layer = true } = {}) => sections
  .filter((section) => section.startSec < endSec && section.endSec > startSec)
  .map((section) => ({
    sceneId: section.sceneId,
    ...(layer ? { layer: section.layer } : {}),
    startSec: round3(Math.max(section.startSec, startSec)),
    endSec: round3(Math.min(section.endSec, endSec)),
  }));

/**
 * Persist the new `status: 'rendering'` excerpt against the FRESHEST record
 * (not the snapshot planning read), so a concurrent note/edit on another
 * excerpt can't be clobbered. The output filename is recorded now so a restart
 * mid-encode can delete the partial, and the mark names this instance so a
 * synced peer's boot recovery can't demote it (#9010). `revisionId` (#8987)
 * links the render to an open selective revision in the same write. The
 * dependencies cover `shown` (default: the sections from `startSec`): the
 * pictures the draft shows, when they reach back before its first frame.
 */
async function markExcerptRendering({ projectId, performanceProject, project, startSec, endSec, sections, filename, revisionId, pilotEvidence = null, verifyCurrent = null, fade = false, shown = { sections, startSec }, problems = null }) {
  const renderingOn = await ensureInstanceId();
  await verifyCurrent?.(await getProject(projectId));
  const { excerpt } = await mutateProjectRecord(projectId, (current) => {
    if (pilotEvidence && musicVideoDependencyChanges(current, pilotEvidence).length) throw new ServerError('The selected pilot changed before rendering', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
    const started = startExcerptOnProject(current, { startSec, endSec, sections, performanceProject, problems: windowProblems(problems, sections), dependencies: pilotEvidence || captureMusicVideoEvidence(project, { sceneIds: shown.sections.map((section) => section.sceneId), startSec: shown.startSec, endSec }), partialFilename: filename, renderingOn, aspect: musicVideoAspect(project), fade });
    return revisionId ? { ...started, project: markRevisionRendering(started.project, revisionId, started.excerpt.id) } : started;
  });
  return excerpt.id;
}

const excerptFilename = (projectId) => `music-video-excerpt-${projectId.slice(0, 8)}-${Date.now()}.mp4`;

/** Launch a seekable composition's excerpt (document, code, Eidoverse, Blender) through its renderer. */
async function launchSeekedExcerpt({ projectId, project: stored, startSec, endSec, revisionId, handOff, renderer, aspect = null, fade = false }) {
  // A social cut renders the same composition at another frame (#9280): the
  // re-framed view drives planning, staging and capture; the record keeps its own aspect.
  if (renderer.fixedFrame && ((aspect && aspect !== musicVideoAspect(stored)) || fade)) {
    throw new ServerError('Social cuts (another aspect, faded edges) need a composition-document or code-rendered project', {
      status: 422, code: 'EXCERPT_ASPECT_UNSUPPORTED',
    });
  }
  const project = musicVideoAtAspect(stored, aspect);
  // A missing master throws before the excerpt is marked rendering. A draft draws a stale
  // performance shot as a cutaway; the excerpt still records the real selection.
  const { audioPath, soundBed, drawn } = await resolveSeekedInputs(renderer, project, { draft: true });
  const prepared = await renderer.prepare(drawn, { windowed: true });
  if (!excerptRangeFits(startSec, endSec, prepared.totalSec, prepared.plan?.fps)) {
    throw new ServerError(
      `The excerpt range must fall within the project's ${prepared.totalSec.toFixed(2)}s song`,
      { status: 422, code: 'INVALID_EXCERPT_RANGE', context: { totalDuration: prepared.totalSec } },
    );
  }
  const endClamped = Math.min(endSec, prepared.totalSec);
  // A renderer that needs something of the window itself refuses here, before a record is made.
  await renderer.assertWindow?.({ prepared, project: drawn, startSec, endSec: endClamped });
  await ensureDir(PATHS.videos);
  await ensureDir(PATHS.videoThumbnails);
  const filename = excerptFilename(projectId);
  const outputPath = join(PATHS.videos, filename);
  const sections = windowSections(prepared.songSections, startSec, endClamped, { layer: false });
  const excerptId = await markExcerptRendering({ projectId, performanceProject: project, project, startSec, endSec: endClamped, sections, filename, revisionId, fade });
  const jobId = excerptId;
  console.log(`🎬 Rendering ${renderer.label} music-video excerpt [${jobId.slice(4, 12)}]: project=${projectId.slice(0, 8)} range=[${startSec.toFixed(2)},${endClamped.toFixed(2)}]s footage=off`);
  // As a footage excerpt does: the film look re-encodes the finished window, on song time.
  const finishing = Boolean(renderer.filmLookFinish) && filmLookFinishNeeded(project, { shotLooks: true });
  const encodeTop = finishing ? 0.5 : 1;
  driveExcerptJob({
    projectId, excerptId, totalDuration: endClamped - startSec, handOff, label: renderer.label, filename, outputPath,
    work: async ({ signal, broadcast }) => {
      const encoded = await renderer.encode({
        prepared, project: drawn, projectId, jobId, audioPath, soundBed, outputPath, signal, window: { startSec, endSec: endClamped }, fade, lookPass: finishing,
        videoArgs: aspect === '9:16' && !renderer.fixedFrame ? SOCIAL_VIDEO_ARGS : undefined,
        onProgress: (fraction) => broadcast({ type: 'progress', progress: encodeTop * fraction }),
      });
      if (!finishing) return encoded;
      // `lookPassInputs`: what the encode left for the pass to draw over the look (a Blender film's steady title card).
      await applyFilmLookFinish({ project, shotLooks: true, path: outputPath, jobId, offsetSec: startSec, signal, label: 'Music-video excerpt film look', ...encoded.lookPassInputs,
        onProgress: (fraction) => broadcast({ type: 'progress', progress: encodeTop + (1 - encodeTop) * fraction }) });
      return encoded;
    },
    writeSheet: (sheetPath, encoded) => writeCodeProofSheet(outputPath, sheetPath, encoded.boundaryTimes, {
      width: encoded.width, height: encoded.height, fps: encoded.fps,
    }),
  });
  return { jobId, excerptId };
}

/**
 * Launch a composed excerpt: cut from the shot segments the final stitches
 * (segmentWindow.js). Its shots land in the shared cache, so the final (and
 * the next excerpt over them) reuses them.
 */
async function launchComposedExcerpt({ projectId, stored, project, startSec, endSec, revisionId, pilotEvidence, verifyCurrent, handOff }) {
  // Lazy, as render.js does: the segment planner pulls the overlay capture stack.
const { planShotSegments } = await import('./shotSegmentPlan.js');
  const { cutSegmentWindow, segmentWindow } = await import('../segmentWindow.js');
  // A draft draws a shot with no clip yet as its still and a stale performance
  // take as a cutaway; each lands in the cache under its own key.
  const plan = await planShotSegments(project, { draft: true });
  // A range ending on the song's analysed length may overrun the frame-rounded render by under a frame.
  if (!excerptRangeFits(startSec, endSec, plan.totalDuration, plan.fps)) {
    throw new ServerError(
      `The excerpt range must fall within the project's ${plan.totalDuration.toFixed(2)}s render`,
      { status: 422, code: 'INVALID_EXCERPT_RANGE', context: { totalDuration: plan.totalDuration } },
    );
  }
  const endClamped = Math.min(endSec, plan.totalDuration);
  const touched = segmentWindow(plan, { startSec, endSec: endClamped });
  if (!touched) throw new ServerError('No shot plays in the excerpt window', { status: 422, code: 'INVALID_EXCERPT_RANGE' });
  // A cleanup pruning the shot cache could drop a shot between its render and the stitch.
  assertRenderCleanupIdle(projectId);
  await ensureDir(PATHS.videos);
  await ensureDir(PATHS.videoThumbnails);
  const filename = excerptFilename(projectId);
  const outputPath = join(PATHS.videos, filename);
  // The file holds the window's frames, so the record's bounds and sections are
  // those frames on song time: a shot with none of them is not in the draft.
  const fromSec = touched.startFrame / plan.fps;
  const toSec = touched.endFrame / plan.fps;
  const sections = windowSections(plan.sections, fromSec, toSec);
  // A stepped hold can show the frame before the window as the first one (its
  // pair), so the evidence reaches back one frame: a change to that shot stales the draft.
  const shownFromSec = projectFrameHold(project) && touched.startFrame > 0 ? (touched.startFrame - 1) / plan.fps : fromSec;
  const shown = { sections: windowSections(plan.sections, shownFromSec, toSec), startSec: shownFromSec };
  const excerptId = await markExcerptRendering({ projectId, performanceProject: stored, project, startSec: fromSec, endSec: toSec, sections, filename, revisionId, pilotEvidence, verifyCurrent, shown, problems: plan.problems });
  const jobId = excerptId;
  console.log(`🎬 Rendering composed music-video excerpt [${jobId.slice(4, 12)}]: project=${projectId.slice(0, 8)} range=[${fromSec.toFixed(2)},${toSec.toFixed(2)}]s segments=${touched.segments.length}`);
  driveExcerptJob({
    projectId, excerptId, totalDuration: toSec - fromSec, handOff, label: 'composed', filename, outputPath,
    work: ({ signal, broadcast }) => cutSegmentWindow(plan, outputPath, { startSec, endSec: endClamped, jobId, signal,
      onProgress: (fraction) => broadcast({ type: 'progress', progress: fraction }) }),
    writeSheet: (sheetPath, encoded) => encodeFileContactSheetAtTimes(outputPath, sheetPath,
      excerptBoundaryTimes(plan.sections, plan.cues, encoded.startSec, encoded.endSec, { fps: plan.fps }),
      { width: plan.width, height: plan.height, fps: plan.fps }),
  });
  return { jobId, excerptId };
}

/**
 * Render [startSec, endSec) of a seekable composition (document, code, Eidoverse) at `aspect`
 * straight to `outputPath`, with no excerpt record: the publishing kit's native 9:16 cut.
 * Resolves the encode's frame (`{ width, height, … }`), or null when the project has no
 * seekable composition. A document that does not lay itself out at that frame throws
 * COMPOSITION_DOCUMENT_FORMAT, which the caller takes as "not available".
 * `deps` (tests): `renderers` stands in for the seeked renderers, `resolveAudio` for the master lookup.
 */
export async function renderSeekedWindow(stored, { startSec, endSec, aspect, fade = false, videoArgs, outputPath, jobId, signal, onProgress }, { renderers = SEEKED_RENDERERS, resolveAudio = resolveMasterAudioPath } = {}) {
  const renderer = renderers[stored?.composition?.mode];
  // A fixed-frame renderer (a Blender film) cannot draw itself at another aspect: the caller fits the master.
  if (!renderer || renderer.fixedFrame) return null;
  const project = musicVideoAtAspect(stored, aspect);
  const prepared = await renderer.prepare(project, { windowed: true });
  const { audioPath, soundBed } = await resolveSeekedInputs(renderer, project, { resolveAudio });
  return renderer.encode({
    prepared, project, projectId: project.id, jobId, audioPath, soundBed, outputPath, signal,
    window: { startSec, endSec: Math.min(endSec, prepared.totalSec) }, fade, videoArgs, onProgress,
  });
}

export async function startExcerptRender(projectId, { startSec, endSec, aspect = null, fade = false }, { revisionId = null, pilotSceneId = null, verifyCurrent = null } = {}) {
  const stored = await requireProject(projectId);
  if (['code', 'document'].includes(stored.composition?.mode)) requireTrustedMusicVideoSource(stored);
  if (stored.composition?.mode === 'blender') await requireExecutableFilmSource({ readRecord: async () => stored.blender });
  await verifyCurrent?.(stored);
  const project = pilotSceneId ? productionPilotRenderProject(stored, pilotSceneId) : stored;
  const pilotEvidence = pilotSceneId ? pilotDependencies(stored, pilotSceneId) : null;
  if (pilotSceneId) {
    const scene = stored.scenes.find((s) => s.sceneId === pilotSceneId);
    if (startSec !== scene.startSec || endSec !== scene.endSec) throw new ServerError('The pilot must review its exact song window', { status: 422, code: 'INVALID_EXCERPT_RANGE' });
  }

  const { jobId: reservedId } = runner.reserve(projectId);

  return projectExcerptRenders.run(projectId, () => beginExcerptRender({ projectId, reservedId, stored, project, startSec, endSec, aspect, fade, revisionId, pilotEvidence, verifyCurrent }));
}

async function beginExcerptRender({ projectId, reservedId, stored, project, startSec, endSec, aspect, fade, revisionId, pilotEvidence, verifyCurrent }) {
  let handedOff = false;
  const handOff = () => { handedOff = true; };
  try {
    const seeked = seekedRendererFor(project);
    if (seeked) {
      return await launchSeekedExcerpt({ projectId, project, startSec, endSec, revisionId, handOff, renderer: seeked, aspect, fade });
    }
    // A footage render has no frame of its own to re-lay-out: cropping the
    // 16:9 cut would slice through its type and cards (#9280).
    if ((aspect && aspect !== musicVideoAspect(project)) || fade) {
      throw new ServerError('Social cuts (another aspect, faded edges) need a composition-document or code-rendered project', {
        status: 422, code: 'EXCERPT_ASPECT_UNSUPPORTED',
      });
    }
    // A composed cut is made of shot segments, like its final.
    if (project.composition?.mode === 'composed') {
      return await launchComposedExcerpt({ projectId, stored, project, startSec, endSec, revisionId, pilotEvidence, verifyCurrent, handOff });
    }
    return await launchFootageExcerpt({ projectId, stored, project, startSec, endSec, revisionId, pilotEvidence, verifyCurrent, handOff });
  } finally {
    if (!handedOff) runner.unreserve(projectId, reservedId);
  }
}

/**
 * Launch a footage concat excerpt: one ffmpeg graph over the window, as its
 * final (render.js `footagePipeline`) is one graph over the song, then the film
 * look pass on song time.
 */
async function launchFootageExcerpt({ projectId, stored, project, startSec, endSec, revisionId, pilotEvidence, verifyCurrent, handOff }) {
  const { ffmpeg, audioPath, clips, audioDurationSec, soundBed, aspect: canvasAspect, problems } = await planMusicVideoRender(project, { draft: true });
  await ensureDir(PATHS.videos);
  await ensureDir(PATHS.videoThumbnails);

  // A probe pass (no `excerpt` option) gets the full-song plan's canonical
  // dims/fps/sections in ABSOLUTE song time — the coordinate space
  // `startSec`/`endSec` and `excerptBoundaryTimes` are given in.
  const probe = buildMusicVideoFfmpegArgs(clips, audioPath, join(PATHS.videos, 'probe.mp4'), { audioDurationSec, aspect: canvasAspect });
  // A range ending on the song's analysed length may overrun the frame-rounded render by under a frame.
  if (!excerptRangeFits(startSec, endSec, probe.totalDuration, probe.fps)) {
    throw new ServerError(
      `The excerpt range must fall within the project's ${probe.totalDuration.toFixed(2)}s render`,
      { status: 422, code: 'INVALID_EXCERPT_RANGE', context: { totalDuration: probe.totalDuration } },
    );
  }
  const endClamped = Math.min(endSec, probe.totalDuration);
  const filename = excerptFilename(projectId);
  const outputPath = join(PATHS.videos, filename);
  const sections = windowSections(probe.sections, startSec, endClamped);
  const excerptId = await markExcerptRendering({ projectId, performanceProject: stored, project, startSec, endSec: endClamped, sections, filename, revisionId, pilotEvidence, verifyCurrent, problems });
  const jobId = excerptId;

  // The record and revision are already marked rendering, so a throw before
  // the job takes ownership (e.g. the filter-graph temp write) must settle them,
  // or the revision would refuse to resume until a restart (#11777).
  const totalDuration = endClamped - startSec;
  // A long filter graph goes to ffmpeg in this file, removed once ffmpeg exits.
  const graphPath = join(tmpdir(), `portos-music-video-${jobId}.filtergraph`);
  let encode;
  try {
    encode = await filterGraphViaFile(ffmpeg, buildMusicVideoFfmpegArgs(clips, audioPath, outputPath, { audioDurationSec, excerpt: { startSec, endSec: endClamped }, soundBed, beats: project.audioAnalysis?.beats, aspect: canvasAspect }).args, graphPath);
  } catch (err) {
    await settleExcerptRecord(projectId, excerptId, { status: 'error', error: err.message, filename: null, jobId: null }).catch((settleErr) => {
      projectExcerptRenders.markUnsettled(projectId);
      console.error(`❌ Music-video excerpt [${jobId.slice(4, 12)}] project ${projectId.slice(0, 8)} could not settle after a setup failure: ${settleErr.message}`);
    });
    throw err;
  }

  console.log(`🎬 Rendering music-video excerpt [${jobId.slice(4, 12)}]: project=${projectId.slice(0, 8)} range=[${startSec.toFixed(2)},${endClamped.toFixed(2)}]s clips=${clips.length}`);

  const persist = excerptPersister({ projectId, excerptId }, 'footage');
  // A footage excerpt with a film look re-encodes its finished window through
  // the look after ffmpeg (filmLookFinish.js), on song time so the grain
  // matches the final render's frames.
  const finishing = filmLookFinishNeeded(project);
  const encodeTop = finishing ? 0.5 : 1;

  const work = ({ job, signal, broadcast }) => {
    const settled = async (frame, patch) => settledExcerpt(frame, { projectId, excerptId, status: patch.status, persisted: await persist(patch) });
    // The encode's failure and cancel path, shared with the film look pass.
    const settleFailure = async (canceled, reason) => {
      job.status = canceled ? 'canceled' : 'error';
      job.lastError = reason;
      const log = canceled ? console.log : console.error;
      log(`${canceled ? '🛑' : '❌'} Music-video excerpt render ${canceled ? 'cancelled' : 'failed'} [${jobId.slice(4, 12)}]: ${reason}`);
      // #8986 acceptance: cancelling an excerpt removes its partial output.
      await unlink(outputPath).catch(() => {});
      return settled({ type: canceled ? 'canceled' : 'error', error: reason }, { status: canceled ? 'canceled' : 'error', error: canceled ? null : reason, filename: null, jobId: null });
    };
    const dropGraphFile = () => (encode.file ? unlink(encode.file).catch(() => {}) : null);

    // Resolves the render's terminal answer when ffmpeg ends. A throw in a step rejects, and the
    // row may still read `rendering`, so the permit stays for recovery.
    return new Promise((resolve, reject) => {
      // A spawn that fails to start settles the record like one that errors after it.
      const spawnFailed = async (err) => {
        try {
          await dropGraphFile();
          job.process = null;
          job.status = 'error';
          const reason = `Failed to spawn ffmpeg: ${err.message}`;
          job.lastError = reason;
          console.error(`❌ Music-video excerpt render spawn error [${jobId.slice(4, 12)}]: ${reason}`);
          // Persist before the frame: a client that reloads the instant it
          // sees the terminal frame must not race ahead of the write and read
          // back a stale `status: 'rendering'`.
          resolve(await settled({ type: 'error', error: reason }, { status: 'error', error: reason, filename: null, jobId: null }));
        } catch (stepErr) { projectExcerptRenders.markUnsettled(projectId); reject(stepErr); }
      };
      let proc;
      try {
        proc = spawn(ffmpeg, encode.args, safeChildProcessOptions({ stdio: ['ignore', 'ignore', 'pipe'] }));
      } catch (err) {
        void spawnFailed(err);
        return;
      }
      job.process = proc;

      const outcome = async (code, exitSignal) => {
        job.process = null;
        await dropGraphFile();
        if (code !== 0) {
          const canceled = isMusicVideoRenderCanceled(job, exitSignal);
          return settleFailure(canceled, canceled ? 'Render cancelled' : exitSignal ? `Killed by signal ${exitSignal}` : `ffmpeg exit ${code}`);
        }
        if (isMusicVideoRenderCancelPending(job)) return settleFailure(true, 'Render cancelled');
        if (finishing) {
          try {
            await applyFilmLookFinish({ project, path: outputPath, jobId, offsetSec: startSec, signal, label: 'Music-video excerpt film look',
              onProgress: (fraction) => broadcast({ type: 'progress', progress: encodeTop + (1 - encodeTop) * fraction }) });
          } catch (err) {
            return settleFailure(signal.aborted, signal.aborted ? 'Render cancelled' : `Film look pass failed: ${err.message}`);
          }
        }
        if (isMusicVideoRenderCancelPending(job)) return settleFailure(true, 'Render cancelled');
        try {
          // Checked and set synchronously: past here a cancel is refused.
          job.committing = true;
          job.status = 'complete';
          const contactSheetFilename = await writeContactSheet(filename, jobId, 'footage', (sheetPath) => encodeFileContactSheetAtTimes(outputPath, sheetPath,
            excerptBoundaryTimes(probe.sections, [], startSec, endClamped, { fps: probe.fps }), { width: probe.canonW, height: probe.canonH, fps: probe.fps }));
          const patch = { status: 'complete', filename, contactSheetFilename, error: null, jobId: null };
          const persisted = await persist(patch);
          if (persisted !== true) {
            // The record write never landed, so nothing else could have
            // learned these filenames to reference them — clean up rather
            // than leaving them as permanently unreferenced orphans on disk.
            await unlink(outputPath).catch(() => {});
            if (contactSheetFilename) await unlink(join(PATHS.videoThumbnails, contactSheetFilename)).catch(() => {});
            return unsavedExcerpt(persisted);
          }
          console.log(`✅ Music-video excerpt rendered [${jobId.slice(4, 12)}]: ${filename}`);
          await import('./excerptService.js').then(({ retireSupersededExcerpts }) => retireSupersededExcerpts(projectId, excerptId))
            .catch((err) => console.error(`❌ Music-video excerpt replacement failed [${jobId.slice(4, 12)}]: ${err.message}`));
          return settledExcerpt({ type: 'complete', result: { excerptId, filename, path: `/data/videos/${filename}`, contactSheetFilename, contactSheetPath: contactSheetFilename ? `/data/video-thumbnails/${contactSheetFilename}` : null } },
            { projectId, excerptId, status: patch.status, persisted });
        } catch (err) {
          job.status = 'error';
          job.lastError = `Finalize failed: ${err.message}`;
          console.error(`❌ Music-video excerpt render finalize failed [${jobId.slice(4, 12)}]: ${err.message}`);
          return settled({ type: 'error', error: 'Excerpt render finalize failed' }, { status: 'error', error: 'Finalize failed', filename: null, jobId: null });
        }
      };

      attachFfmpegProgress(proc, {
        durationUs: totalDuration * 1_000_000,
        onProgress: (fraction) => broadcast({ type: 'progress', progress: encodeTop * fraction }),
        label: `Music-video excerpt render [${jobId.slice(4, 12)}]`,
        onProcessError: (err) => {
          job.lastError = `ffmpeg process error: ${err.message}`;
          console.log(`⚠️ Music-video excerpt render post-spawn error [${jobId.slice(4, 12)}]: ${err.message}`);
        },
        onSpawnError: spawnFailed,
        onClose: async (code, exitSignal) => {
          try { resolve(await outcome(code, exitSignal)); } catch (stepErr) { projectExcerptRenders.markUnsettled(projectId); reject(stepErr); }
        },
      });
    });
  };
  runner.start(projectId, work, { jobId, reserved: true, fields: excerptFields({ excerptId, totalDuration }) });
  handOff();
  return { jobId, excerptId };
}

// Boot recovery: like recoverStuckMusicVideoRenders in render.js, no excerpt
// render survives a restart — the job map is memory-only. Demote any excerpt
// left `status: 'rendering'` with no live job to `error` so it isn't shown as
// perpetually in-flight (and its slot doesn't 409 every later excerpt render
// on that project). #8987: delete the partial video/contact sheet the
// interrupted encode was writing, and return a selective revision that was
// rendering that draft to `open` — resumable from its checkpoint, re-rendering
// without generating anything its sections already hold. #9010: an excerpt
// whose `renderingOn` names another instance is that peer's live render, not
// ours to demote.
export async function recoverStuckMusicVideoExcerpts() {
  const instanceId = await ensureInstanceId();
  const projects = await listProjects();
  let recovered = 0;
  for (const project of projects) {
    const stuck = (project.excerpts || []).filter((e) => e.status === 'rendering'
      && !projectExcerptRenders.has(project.id) && isLocalRenderMark(e.renderingOn, instanceId));
    if (stuck.length === 0) continue;
    // Re-checked against the FRESHEST record under the write lock: a peer sync
    // landing after the list may have finished the draft or handed it to
    // another instance, and only a still-stuck local mark is demoted.
    const stuckIds = new Set(stuck.map((e) => e.id));
    const outcome = await mutateProjectRecord(project.id, (current) => {
      const demoted = (current.excerpts || []).filter((e) => stuckIds.has(e.id) && e.status === 'rendering'
        && !projectExcerptRenders.has(project.id) && isLocalRenderMark(e.renderingOn, instanceId));
      let next = current;
      for (const excerpt of demoted) {
        next = { ...next, excerpts: (next.excerpts || []).map((e) => (e.id === excerpt.id ? { ...e, status: 'error', error: 'Interrupted by a server restart', jobId: null, partialFilename: null, renderingOn: null } : e)) };
        next = settleRevisionRender(next, excerpt.id, { status: 'error', error: 'The draft render was interrupted by a server restart' });
      }
      return { project: next, demoted };
    }).catch((err) => {
      console.error(`❌ Music Video excerpt recovery: project ${project.id.slice(0, 8)} write failed: ${err.message}`);
      return null;
    });
    // Only once the record no longer points at them, so a failed write can't
    // leave a record naming a file that is gone.
    if (!outcome) continue;
    recovered += outcome.demoted.length;
    for (const { partialFilename } of outcome.demoted) {
      if (typeof partialFilename !== 'string' || !partialFilename) continue;
      await unlinkUnder(PATHS.videos, partialFilename);
      // A composed draft's stitch, lead and finishing passes write beside it.
      await sweepPartialSiblings(partialFilename);
      await unlinkUnder(PATHS.videoThumbnails, sheetFilenameFor(partialFilename));
    }
  }
  if (recovered > 0) console.log(`🎬 Music Video excerpt boot recovery: demoted ${recovered} stuck excerpt render(s)`);
}
