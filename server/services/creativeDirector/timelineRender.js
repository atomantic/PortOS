/**
 * Shared Timeline project lifecycle, render-job polling, and collection
 * publishing helpers used by both Video Assembly and Creative Director stitch.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { sleep } from '../../lib/fileUtils.js';

export const TIMELINE_RENDER_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Reuse a project's persisted Timeline project if it still exists; otherwise
 * create a fresh "<name> — Final Cut" Timeline project.
 */
export async function ensureTimelineProject(project, timeline, { logLabel } = {}) {
  let timelineProject = null;
  if (project.timelineProjectId) {
    timelineProject = await timeline.getProject(project.timelineProjectId);
    if (logLabel) {
      if (timelineProject) {
        console.log(`🔁 ${logLabel}: reusing timeline project ${timelineProject.id.slice(0, 8)} from prior attempt for ${project.id}`);
      } else {
        console.log(`🆕 ${logLabel}: persisted timelineProjectId for ${project.id} is missing — creating a fresh timeline project`);
      }
    }
  }
  if (timelineProject) return { timelineProject, created: false };
  timelineProject = await timeline.createProject(`${project.name} — Final Cut`);
  return { timelineProject, created: true };
}

/**
 * Signal cancellation once the render child exists, then wait until the job
 * leaves the active set so a caller can reuse the project without overlapping
 * ffmpeg processes.
 */
export async function stopTimelineRender(timeline, jobId) {
  if (!jobId || typeof timeline.cancelRender !== 'function') return;
  let signalled = false;
  while (['running', 'pending'].includes(timeline.getRenderJobStatus(jobId)?.status)) {
    if (!signalled) signalled = timeline.cancelRender(jobId) === true;
    await delay(20);
  }
}

/**
 * Poll video history strictly by `jobId` until the rendered clip lands, the
 * render job enters `error`/`canceled`, `isCurrent` returns false, or
 * `timeoutMs` expires.
 *
 * Matching strictly on `jobId` (never `timelineProjectId`) prevents recovery
 * runs that reuse an existing Timeline project from picking up a stale entry
 * from an earlier attempt.
 */
export async function waitForTimelineRenderJob(jobId, {
  timeline,
  loadHistory,
  initialEntry = null,
  isCurrent = null,
  pollMs = 1000,
  timeoutMs = TIMELINE_RENDER_TIMEOUT_MS,
  ignoreHistoryErrors = false,
  cancelOnAbort = false,
}) {
  if (initialEntry) return { status: 'completed', entry: initialEntry };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCurrent && !await isCurrent()) {
      if (cancelOnAbort) await stopTimelineRender(timeline, jobId);
      return { status: 'superseded' };
    }
    const jobStatus = timeline.getRenderJobStatus(jobId);
    if (jobStatus && (jobStatus.status === 'error' || jobStatus.status === 'canceled')) {
      return { status: 'failed', jobStatus };
    }
    const history = ignoreHistoryErrors
      ? await loadHistory().catch(() => [])
      : await loadHistory();
    const entry = history.find((row) => row.id === jobId);
    if (entry) return { status: 'completed', entry };
    await sleep(pollMs);
  }
  if (cancelOnAbort) await stopTimelineRender(timeline, jobId);
  return { status: 'timeout' };
}

/**
 * Best-effort: add a finalized video entry to a project's media collection.
 */
export async function publishVideoToCollection(collectionId, videoId, { addItem, ignoreDuplicate = false, logPrefix }) {
  if (!collectionId) return;
  try {
    await addItem(collectionId, { kind: 'video', ref: videoId });
  } catch (error) {
    if (ignoreDuplicate && error?.code === 'ERR_DUPLICATE') return;
    console.log(`⚠️ ${logPrefix}: ${error?.message ?? String(error)}`);
  }
}
