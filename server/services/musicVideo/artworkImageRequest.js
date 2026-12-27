/** Manage queued Music Video artwork renders and reconcile interrupted requests at project read time. */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { requestTakesInputImages } from '../../lib/image/imageGenCapabilities.js';
import { reconcileInputImageRoute } from '../imageGen/inputImageRoute.js';
import { trimTo } from '../../lib/textUtils.js';
import { getSettings } from '../settings.js';
import { musicVideoEvents } from './events.js';
import { getProject, mutateProjectRecord } from '../mediaPublish/owners.js';
import { projectPublishKit } from './publishKit.js';

const MAX_GENERATED = 12;
const LIVE_JOB = new Set(['queued', 'running', 'canceling']);
// A process can exit between reserving a request and recording its job ID.
const RESERVATION_TTL_MS = 2 * 60 * 1000;

export const artworkImageDefaults = {
  getSettings: async () => getSettings(),
  imageParams: async (settings, route, common) => (await import('./cast/castAndSetsService.js')).imageJobParams(settings, route, common),
  enqueue: async (job) => (await import('../mediaJobQueue/index.js')).enqueueJob(job),
  jobStatus: async (jobId) => (await import('../mediaJobQueue/index.js')).getJob(jobId)?.status || null,
};

export function publishArtwork(projectId, project) {
  musicVideoEvents.emit('cover-art', { projectId, project });
}

export function readArtwork(project, key) {
  const artwork = projectPublishKit(project)[key];
  return artwork && typeof artwork === 'object' ? artwork : {};
}

export function writeArtwork(projectId, key, update) {
  return mutateProjectRecord(projectId, async (project) => {
    const kit = projectPublishKit(project);
    const artwork = readArtwork(project, key);
    const patch = await update(artwork);
    if (!patch) return { project, skipPersist: true, updated: false };
    return { project: { ...project, publishKit: { ...kit, [key]: { ...artwork, ...patch } } }, updated: true };
  });
}

// A restart-failed job reaches the request through the cover-art hook; the
// reconcile below only clears a request the queue no longer knows.
async function pendingIsKnown(pending, jobStatus) {
  if (!pending) return false;
  if (pending.jobId) return Boolean(await jobStatus(pending.jobId).catch(() => null));
  return Date.now() - Date.parse(pending.requestedAt || 0) < RESERVATION_TTL_MS;
}

async function pendingIsLive(pending, jobStatus) {
  if (!pending) return false;
  if (pending.jobId) return LIVE_JOB.has(await jobStatus(pending.jobId).catch(() => null));
  return Date.now() - Date.parse(pending.requestedAt || 0) < RESERVATION_TTL_MS;
}

export function createArtworkImageRequest({
  key, owner, getDeps, compose, logName, action, errors,
}) {
  const inProgress = () => new ServerError(errors.inProgress, { status: 409, code: errors.inProgressCode });
  const logPrefix = (projectId) => `Music Video ${logName} ${String(projectId).slice(3, 11)}`;
  const write = (projectId, update) => writeArtwork(projectId, key, update);

  async function checkPending(project) {
    const pending = readArtwork(project, key).pending;
    if (await pendingIsLive(pending, getDeps().jobStatus)) throw inProgress();
    return pending;
  }

  async function request(project, previous, prepare) {
    const projectId = project.id;
    const deps = getDeps();
    const settings = await deps.getSettings();
    const notSetUp = () => new ServerError('Image generation is not set up. Choose an image generator in Settings and try again', {
      status: 409, code: errors.routeCode,
    });
    // The request is built first (pure) so the route knows whether a reference image, or the
    // project's style references attached below, ride along and need a backend that takes them (#23018).
    const { common, reservation } = prepare();
    const styleImages = deps.styleReferencePaths ? (await deps.styleReferencePaths(project)).length : 0;
    const needsInputImages = requestTakesInputImages(common) || styleImages > 0;
    let route = await deps.defaultRoute(settings, { needsInputImages });
    if (!route) throw notSetUp();
    const requestId = randomUUID();
    // Reserve before enqueue so even an immediate completion finds its request.
    await write(projectId, (artwork) => {
      if ((artwork.pending?.requestId || null) !== (previous?.requestId || null)) throw inProgress();
      return {
        ...reservation,
        pending: { requestId, jobId: null, mode: route.mode, requestedAt: new Date().toISOString() },
        lastError: null,
      };
    });
    const build = (on) => deps.imageParams(settings, on, {
      ...common,
      // The other Music Video image hooks only listen for their own tags.
      musicVideo: { projectId, [key]: { requestId } },
    }).then((params) => deps.withStyle ? deps.withStyle(project, params, on.mode, on.model, settings) : params);
    const sent = await build(route)
      .then(async (params) => {
        // The final request: a text-only route that gained images is re-resolved once.
        const reresolved = await reconcileInputImageRoute({
          caller: `music-video ${logName}`,
          route: { mode: route.mode, needsInputImages, pinned: false },
          carriesInputImages: requestTakesInputImages(params),
          reresolve: async () => (await deps.defaultRoute(settings, { needsInputImages: true })) || { mode: null },
        });
        if (!reresolved) return params;
        if (!reresolved.mode) throw notSetUp();
        route = reresolved;
        return build(route);
      })
      .then((params) => deps.enqueue({ kind: 'image', params, owner: `${owner}:${projectId}` }))
      .catch(async (err) => {
        const failed = await write(projectId, (artwork) => (artwork.pending?.requestId === requestId
          ? { pending: null, lastError: trimTo(`${errors.queue}: ${err.message}`, 300) } : {}));
        publishArtwork(projectId, failed.project);
        throw err;
      });
    const jobId = typeof sent?.jobId === 'string' ? sent.jobId : null;
    // A terminal event may have already cleared the reservation.
    const out = await write(projectId, (artwork) => (artwork.pending?.requestId === requestId && jobId
      ? { pending: { ...artwork.pending, jobId, mode: route.mode } } : {}));
    console.log(`🖼️ ${logPrefix(projectId)}: ${action} queued on ${route.mode}`);
    publishArtwork(projectId, out.project);
    return { project: out.project };
  }

  async function settle({ projectId, requestId, filename = null, status = null, error = null }) {
    const project = await getProject(projectId);
    if (!project || (!filename && readArtwork(project, key).pending?.requestId !== requestId)) return false;
    let current = false;
    const out = await write(projectId, (artwork) => {
      current = artwork.pending?.requestId === requestId;
      if (!filename) return current
        ? { pending: null, lastError: trimTo(error || `${errors.render} ${status || 'not finished'}`, 300) } : null;
      return {
        generated: [filename, ...(artwork.generated || []).filter((f) => f !== filename)].slice(0, MAX_GENERATED),
        ...(current ? { pending: null } : {}),
      };
    });
    if (!out.updated) return false;
    if (!filename || !current) {
      if (!filename) console.warn(`⚠️ music video artwork: ${logPrefix(projectId)}: ${action} ${status || 'failed'}`);
      publishArtwork(projectId, out.project);
      return true;
    }
    await compose(projectId, filename).catch(async (err) => {
      console.error(`❌ music video artwork: ${logPrefix(projectId)} compose failed: ${err.message}`);
      const failed = await write(projectId, () => ({ lastError: trimTo(`${errors.compose}: ${err.message}`, 300) }));
      publishArtwork(projectId, failed.project);
    });
    return true;
  }

  // Run only from project presentation. Settlement needs the stored pending identity.
  async function reconcileInterrupted(project) {
    if (!project?.id) return project;
    const { pending: seen } = readArtwork(project, key);
    const { jobStatus } = getDeps();
    if (!seen || await pendingIsKnown(seen, jobStatus)) return project;
    const out = await write(project.id, async ({ pending }) => {
      const same = pending
        && (pending.requestId || null) === (seen.requestId || null)
        && (pending.jobId || null) === (seen.jobId || null);
      if (!same || await pendingIsKnown(pending, jobStatus)) return null;
      return { pending: null, lastError: 'The render job no longer exists' };
    });
    if (out.updated) {
      console.log(`🖼️ ${logPrefix(project.id)}: ${action} job no longer exists — cleared`);
      publishArtwork(project.id, out.project);
    }
    return out.project;
  }

  return { checkPending, request, settle, reconcileInterrupted };
}
