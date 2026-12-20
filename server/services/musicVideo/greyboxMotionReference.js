/** Bounded, on-demand capture of a Music Video shot's local greybox guide. */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { dispatchTerminalEvent } from '../../lib/sseUtils.js';
import { PATHS, copyFileGuarded, ensureDir, unlinkGuarded } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { isMaintenanceHold, maintenance } from '../../lib/maintenanceAdmission.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';
import { findFfmpeg } from '../../lib/ffmpeg.js';
import { greyboxCaptureSettings } from '../../lib/greybox/greyboxCapture.js';
import { greyboxLayoutRevision } from '../../lib/greybox/greyboxLayoutRevision.js';
import { resolveGreybox } from '../../lib/greybox/greyboxScene.js';
import { assertMusicVideoMedia } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
import { MOTION_GUIDE_PRIMITIVES_ONLY, motionGuideAspect, motionGuideFrames, motionGuidePlan, sampleMotionGuide } from '../../lib/musicVideo/musicVideoGreyboxMotion.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { encodeGreyboxSequence, greyboxFramePath } from '../greyboxSequenceEncode.js';
import { videoGenEvents } from '../videoGen/events.js';
import { mutateVideoHistory } from '../videoGen/history.js';
import { refreshImageIndex } from '../imageGen/sidecarStore.js';
import { fileMusicVideoMedia } from './mediaPool.js';
import { getStoredProjectRecord, mutateProjectRecord } from './projects/projects.js';
import { createProjectJobRunner } from './projects/projectJobRunner.js';
import { appendSceneTakes } from './takes.js';

// Admit one guide at a time so a batch of requests can't fill the shared browser queue:
// the runner's slot is the whole install, not a project.
const SLOT = 'greybox-motion';
const runner = createProjectJobRunner({
  label: 'Greybox motion guide',
  busyError: () => new ServerError('A motion guide is already rendering. Try again when it finishes.', { status: 409, code: 'GREYBOX_RENDER_BUSY' }),
  // The work logs its own failures: only it knows which are expected.
  onError: () => {},
});
const TIMEOUT_MS = 180_000;

function requireShot(project, sceneId) {
  const scene = project?.scenes?.find((shot) => shot.sceneId === sceneId);
  if (!scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  assertMusicVideoMedia(project, 'video', 'motion guides');
  return scene;
}

function jobFor(projectId, sceneId, id) {
  const job = runner.jobs.get(id);
  return job?.projectId === projectId && job.sceneId === sceneId ? job : null;
}

export function activeGreyboxMotionJob(projectId, sceneId) {
  const id = runner.activeJobId(SLOT);
  return id && jobFor(projectId, sceneId, id) ? id : null;
}

export function attachGreyboxMotionEvents(projectId, sceneId, jobId, res) {
  return Boolean(jobFor(projectId, sceneId, jobId) && runner.attachClient(jobId, res));
}

export function cancelGreyboxMotion(projectId, sceneId, jobId) {
  return jobFor(projectId, sceneId, jobId) ? runner.cancel(jobId) : false;
}

async function fileGuide(job, { output, first, last, poster, provenance, settings }) {
  const { id, projectId, sceneId } = job;
  const filename = `${id}.mp4`;
  const thumbnail = `${id}.jpg`;
  const { firstFrameId, lastFrameId } = provenance;
  const history = {
    id, filename, thumbnail, title: 'Greybox motion guide', source: 'greybox-motion',
    createdAt: new Date().toISOString(),
    durationSec: provenance.durationSec,
    width: Math.ceil(settings.width / 2) * 2,
    height: Math.ceil(settings.height / 2) * 2,
    fps: provenance.fps, numFrames: Math.round(provenance.durationSec * provenance.fps),
    musicVideo: { projectId, sceneId, sourceImageId: firstFrameId },
    greyboxMotion: provenance,
  };
  const files = [
    [PATHS.videos, filename, output], [PATHS.videoThumbnails, thumbnail, poster],
    [PATHS.images, firstFrameId, first], [PATHS.images, lastFrameId, last],
  ];

  await withBackupAssetPublication(async () => {
    try {
      for (const [dir, name, source] of files) {
        await ensureDir(dir);
        await copyFileGuarded(source, join(dir, name));
      }
      await mutateVideoHistory((entries) => { entries.unshift(history); return entries; });
    } catch (error) {
      await Promise.allSettled(files.map(([dir, name]) => unlinkGuarded(join(dir, name))));
      throw error;
    }

    // The history output is a valid library asset once committed, even if the
    // shot was deleted or changed media modes during capture.
    let outcome;
    try {
      outcome = await mutateProjectRecord(projectId, (project) => {
        requireShot(project, sceneId);
        return appendSceneTakes(project, sceneId, [{
          kind: 'video', assetId: id, source: 'imported', jobId: id, use: 'motion-reference', greyboxMotion: provenance,
        }]);
      }, { sceneOnly: true });
    } finally {
      await Promise.all([firstFrameId, lastFrameId].map(refreshImageIndex));
      dispatchTerminalEvent(id, () => {}, () => videoGenEvents.emit('completed', { generationId: id, filename, thumbnail }));
    }
    await fileMusicVideoMedia(outcome.project, [
      { kind: 'image', ref: firstFrameId }, { kind: 'image', ref: lastFrameId },
      { kind: 'video', ref: id, sceneId, take: outcome.appended[0] },
    ]);
  });
}

async function renderGuide(job, broadcast, plan, frames, provenance, signal) {
  broadcast( { type: 'progress', stage: 'Preparing local render', percent: 0 });
  const bin = await findFfmpeg({ requiredEncoder: 'libx264' });
  signal.throwIfAborted();
  if (!bin) throw new ServerError('Install FFmpeg with libx264 to render a motion guide.', { code: 'GREYBOX_ENCODER_UNAVAILABLE' });
  // Only a running guide needs the client-bundled viewer. The other music
  // video routes also run in server-only installations and test shards.
  const { renderGreyboxFrames } = await loadLateBoundService('greyboxRender');
  const root = join(PATHS.data, 'greybox-renders');
  await ensureDir(root);
  const scratch = await mkdtemp(join(root, 'motion-'));
  try {
    function* samples() {
      for (const frame of frames) yield sampleMotionGuide(plan, frame);
    }
    await renderGreyboxFrames(samples(), async (png, index) => {
      await writeFile(greyboxFramePath(scratch, index), Buffer.from(png, 'base64'), { flag: 'wx' });
      if (index % 4 === 0 || index === frames.length - 1) {
        broadcast({ type: 'progress', stage: 'Capturing frames', percent: 90 * (index + 1) / frames.length });
      }
    }, { signal });
    signal.throwIfAborted();
    broadcast({ type: 'progress', stage: 'Encoding silent clip', percent: 92 });
    const output = await encodeGreyboxSequence(bin, scratch, plan.sequence.fps, signal);
    const first = greyboxFramePath(scratch, 0);
    const last = greyboxFramePath(scratch, frames.length - 1);
    const poster = join(scratch, 'poster.jpg');
    const { default: sharp } = await import('sharp');
    await sharp(first).flatten().jpeg().toFile(poster);
    signal.throwIfAborted();
    // From here a cancel is refused: the guide is being filed.
    job.committing = true;
    broadcast({ type: 'progress', stage: 'Filing guide and stills', percent: 97 });
    const settings = greyboxCaptureSettings(sampleMotionGuide(plan, frames[0]).shot);
    await fileGuide(job, { output, first, last, poster, provenance, settings });
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error) => console.error(`❌ Greybox scratch cleanup failed: ${error.message}`));
  }
}

async function runGuide({ job, broadcast, signal: cancelSignal }, plan, frames, provenance) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([cancelSignal, timeout]);
  try {
    await maintenance.run('composition', 'Greybox motion guide', () => renderGuide(job, broadcast, plan, frames, provenance, signal));
    return { assetId: job.id };
  } catch (err) {
    // A cancel (the runner frames it) is never a failure.
    if (cancelSignal.aborted) throw err;
    const expected = err.code === 'GREYBOX_ENCODER_UNAVAILABLE' || isMaintenanceHold(err);
    if (!expected) console.error(`❌ Greybox motion guide failed: ${err.message}`);
    throw new Error(job.committing ? 'Could not finish filing the motion guide. Check the shot and Video History before retrying.'
      : timeout.aborted ? 'The motion guide timed out. Try a shorter duration.'
        : expected ? err.message : 'Could not render the motion guide. Check the local browser and FFmpeg setup.');
  }
}

export async function startGreyboxMotion(projectId, sceneId, input) {
  const project = await getStoredProjectRecord(projectId);
  requireShot(project, sceneId);
  const subject = project.concept?.subjects?.find((item) => item.kind === 'place' && item.id === input.subjectId && item.ingredientId);
  const place = subject && await getIngredient(subject.ingredientId);
  const layout = place?.type === 'place' ? place.payload?.greybox : null;
  if (layout?.source === 'glb') return { refusal: MOTION_GUIDE_PRIMITIVES_ONLY };
  const scene = resolveGreybox({ greybox: layout });
  if (!scene) throw new ServerError('Choose a Catalog Place with a saved greybox layout.', { status: 422, code: 'GREYBOX_LAYOUT_UNAVAILABLE' });
  const placeRevision = greyboxLayoutRevision(layout);
  const aspect = motionGuideAspect(project);
  if (input.placeRevision !== placeRevision || input.aspect !== aspect) {
    throw new ServerError('The Catalog layout or project aspect changed. Reload the preview and try again.', { status: 409, code: 'GREYBOX_GUIDE_CHANGED' });
  }
  const plan = motionGuidePlan(scene, input, aspect);
  if (!plan) throw new ServerError('Choose saved cameras and an existing figure anchor for the motion guide.', { status: 422, code: 'GREYBOX_PLAN_INVALID' });
  const frames = motionGuideFrames(plan);
  try {
    for (const frame of frames) sampleMotionGuide(plan, frame);
  } catch (err) {
    throw new ServerError(err.message, { status: 422, code: 'GREYBOX_PLAN_INVALID' });
  }
  const running = runner.activeJobId(SLOT);
  if (running) {
    const jobId = activeGreyboxMotionJob(projectId, sceneId);
    if (jobId) return { jobId };
  }

  const id = `greybox-${randomUUID()}`;
  const provenance = {
    ...input, placeId: place.id, durationSec: plan.sequence.durationSec,
    firstFrameId: `${id}-start.png`, lastFrameId: `${id}-end.png`,
  };
  // The runner refuses a guide for another shot while one renders.
  return runner.start(SLOT, (context) => runGuide(context, plan, frames, provenance), { jobId: id, fields: { projectId, sceneId } });
}
