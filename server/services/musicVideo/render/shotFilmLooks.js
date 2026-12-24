/** List and delete the cached video-wide film looks. */

import { rm, stat } from 'node:fs/promises';
import { ServerError } from '../../../lib/errorHandler.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../../lib/film/filmLook.js';
import { isProjectRenderActive } from './renderActivityState.js';
import { withRenderCleanupReservation } from './renderCleanupActivity.js';
import { planForLooks, videoLookSegments, segmentLookPath } from './shotSegmentPlan.js';
import {
  readFilmLooks,
  filmLookId,
  rememberFilmLook,
  updateFilmLooks,
} from './shotFilmLookStore.js';
import { assertSegmentCleanupIdle, inFlight } from './shotSegmentActivity.js';

/**
 * The video-wide film looks cached over the current takes: each one's
 * settings, how many of the shots that use the video's look have it rendered,
 * and the disk it holds. The look in use comes first.
 */
export async function listFilmLooks(projectId, options) {
  const { project, plan } = await planForLooks(projectId, options);
  if (!plan) return { available: false, looks: [], total: 0 };
  if (plan.error) return { available: true, error: plan.error, looks: [], total: 0 };
  const stored = await readFilmLooks(plan.dir);
  const current = normalizeFilmLook(project.filmLook);
  const currentId = current && !isFilmLookNeutral(current) ? filmLookId(current) : null;
  if (currentId && !stored[currentId]) {
    await rememberFilmLook(plan.dir, current);
    stored[currentId] = { look: current, savedAt: new Date().toISOString() };
  }
  const segments = videoLookSegments(plan);
  const looks = [];
  for (const [id, entry] of Object.entries(stored)) {
    const look = normalizeFilmLook(entry?.look);
    if (!look || isFilmLookNeutral(look)) continue;
    let rendered = 0;
    let bytes = 0;
    for (const segment of segments) {
      const info = await stat(segmentLookPath(plan, segment, look)).catch(() => null);
      if (info) { rendered += 1; bytes += info.size; }
    }
    if (!rendered && id !== currentId) continue;
    looks.push({ id, look, current: id === currentId, rendered, bytes, savedAt: entry.savedAt || null });
  }
  looks.sort((a, b) => Number(b.current) - Number(a.current) || String(b.savedAt).localeCompare(String(a.savedAt)));
  return { available: true, looks, total: segments.length };
}

/** Delete one cached look's files over the current takes, and forget it. */
export async function deleteFilmLook(projectId, lookId, options) {
  return withRenderCleanupReservation(projectId, async () => {
    if (isProjectRenderActive(projectId)) throw new ServerError('Wait for the final render to finish before deleting a look.', { status: 409, code: 'RENDER_IN_PROGRESS' });
    assertSegmentCleanupIdle(projectId);
    return deleteFilmLookFiles(projectId, lookId, options);
  });
}

async function deleteFilmLookFiles(projectId, lookId, options) {
  if (typeof lookId !== 'string' || !/^[0-9a-f]{32}$/.test(lookId)) throw new ServerError('Invalid film look id', { status: 400, code: 'VALIDATION_ERROR' });
  const { project, plan } = await planForLooks(projectId, options);
  if (!plan || plan.error) throw new ServerError('This video has no shot renders to delete', { status: 409, code: 'NO_SHOT_RENDERS' });
  if ([...inFlight.keys()].some((path) => path.startsWith(plan.dir))) {
    throw new ServerError('Shots of this video are rendering. Delete the look after they finish, or stop the render', { status: 409, code: 'SHOT_RENDER_ACTIVE' });
  }
  const entry = (await readFilmLooks(plan.dir))[lookId];
  const current = normalizeFilmLook(project.filmLook);
  const look = normalizeFilmLook(entry?.look) || (current && filmLookId(current) === lookId ? current : null);
  let removed = 0;
  if (look) {
    for (const segment of videoLookSegments(plan)) {
      await rm(segmentLookPath(plan, segment, look)).then(() => { removed += 1; }, () => {});
    }
  }
  await updateFilmLooks(plan.dir, (looks) => {
    if (!looks[lookId]) return false;
    delete looks[lookId];
    return true;
  });
  if (removed) console.log(`🗑️ Music-video film look [${projectId.slice(0, 8)}] deleted: ${removed} shot files`);
  return listFilmLooks(projectId, options);
}
