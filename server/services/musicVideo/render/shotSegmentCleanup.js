/** Inventory and prune obsolete Music Video render cache entries. */

import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, readJSONFile } from '../../../lib/fileUtils.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../../lib/film/filmLook.js';
import { isProjectRenderActive, projectRenders } from './renderActivityState.js';
import { shotSegmentDir, pendingShotCleanup } from './shotSegmentPaths.js';
import { withRenderCleanupReservation } from './renderCleanupActivity.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { musicVideoEvents } from '../events.js';
import { getProject, withProjectMediaMutation } from '../projects/projects.js';
import {
  segmentOwnersFile,
  planForLooks,
  segmentOwnerWrites,
} from './shotSegmentPlan.js';
import {
  inFlight,
  assertSegmentCleanupIdle,
  segmentCleanupBusy,
  segmentRendered,
} from './shotSegmentActivity.js';
import { filmLookId, updateFilmLooks } from './shotFilmLookStore.js';

/** Keep current bases and film-look comparisons; retire stale derived MP4s only.
 * A final render's time floor preserves files created after its snapshot.
 * Shot replacement uses the cache's owner journal to leave other shots alone;
 * legacy caches without that journal are handled by full/explicit cleanup.
 */
async function staleSegmentFiles(plan, { startedAtMs = Infinity, unusedLooks = false, previews = false, sceneId = null } = {}) {
  const keep = new Set([...plan.segments, ...(plan.outro ? [plan.outro] : [])].flatMap((s) => [s.path, s.basePath, s.matchPath].filter(Boolean)));
  const owners = sceneId ? await readJSONFile(segmentOwnersFile(plan.dir), {}, { strict: true }) : null;
  const names = await readdir(plan.dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const stale = [];
  for (const name of names) {
    const path = join(plan.dir, name);
    if (owners && owners[name.replace(/^outro-/, '').slice(0, 32)]?.sceneId !== sceneId) continue;
    // A shot-pinned look is also a useful comparison over this exact base.
    const comparison = !unusedLooks && [...plan.segments, ...(plan.outro ? [plan.outro] : [])]
      .some(segment => name.startsWith(`${segment.outro ? 'outro-' : ''}${segment.baseKey}-`));
    if (comparison || keep.has(path) || [...inFlight.keys()].some((p) => path.startsWith(p))) continue;
    if (!name.endsWith('.mp4') || name.endsWith('.partial.mp4') || (!previews && (name.startsWith('preview-') || name.startsWith('shot-preview-')))) continue;
    const info = await stat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info || !info.isFile() || info.mtimeMs >= startedAtMs) continue;
    stale.push({ name, bytes: info.size });
  }
  return stale;
}

export async function pruneSegments(plan, { reserved = false, current = false, ...options } = {}) {
  if (current) {
    const projectId = plan.project.id;
    const render = projectRenders.get(projectId);
    const { project, plan: latest } = await planForLooks(projectId);
    if (!latest || latest.error) return 0;
    return withProjectMediaMutation(async () => {
      if (!await cleanupPlanIsCurrent(project, render)) return 0;
      return pruneSegments(latest, { reserved, ...options });
    });
  }
  const prune = async () => {
    assertSegmentCleanupIdle(plan.project.id);
    const stale = await staleSegmentFiles(plan, options);
    for (const file of stale) await rm(join(plan.dir, file.name), { force: true });
    if (stale.length) await segmentOwnerWrites(plan.dir, async () => {
      const owners = await readJSONFile(segmentOwnersFile(plan.dir), {}, { strict: true });
      const present = new Set((await readdir(plan.dir)).filter(name => name.endsWith('.mp4')).map(name => name.replace(/^outro-/, '').slice(0, 32)));
      const kept = Object.fromEntries(Object.entries(owners).filter(([key]) => present.has(key)));
      if (Object.keys(kept).length !== Object.keys(owners).length) await atomicWrite(segmentOwnersFile(plan.dir), kept);
    });
    if (stale.length) musicVideoEvents.emit('render-cleanup', { projectId: plan.project.id });
    return stale.length;
  };
  return reserved ? prune() : withRenderCleanupReservation(plan.project.id, prune);
}

export async function getSegmentCleanup(projectId, options) {
  const { project, plan: planned } = await planForLooks(projectId, options);
  const plan = planned || { project, dir: shotSegmentDir(projectId), segments: [], outro: null };
  if (plan.error) return { available: true, error: plan.error, stale: [], unusedLooks: [] };
  const stale = await staleSegmentFiles(plan, { previews: true });
  const staleNames = new Set(stale.map(file => file.name));
  const variants = (await staleSegmentFiles(plan, { previews: true, unusedLooks: true })).filter(file => !staleNames.has(file.name));
  return { available: true, error: null, stale, unusedLooks: variants };
}

export async function cleanupShotSegments(projectId, { unusedLooks = false, reserved = false } = {}, options) {
  const cleanup = async () => {
    assertSegmentCleanupIdle(projectId);
    const render = projectRenders.get(projectId);
    const { project, plan: planned } = await planForLooks(projectId, options);
    const plan = planned || { project, dir: shotSegmentDir(projectId), segments: [], outro: null };
    if (plan.error) return;
    await withProjectMediaMutation(async () => {
      if (!await cleanupPlanIsCurrent(project, render)) return;
      await pruneSegments(plan, { unusedLooks, previews: true, reserved: true });
      if (unusedLooks && existsSync(plan.dir)) {
        const current = normalizeFilmLook(project.filmLook);
        const currentId = current && !isFilmLookNeutral(current) ? filmLookId(current) : null;
        await updateFilmLooks(plan.dir, looks => {
          for (const id of Object.keys(looks)) if (id !== currentId) delete looks[id];
        });
      }
    });
  };
  return reserved ? cleanup() : withRenderCleanupReservation(projectId, cleanup);
}

async function cleanupPlanIsCurrent(project, render) {
  // Compare the record as well as its timestamp: two saves can share a tick.
  return isDeepStrictEqual(project, await getProject(project.id)) && projectRenders.get(project.id) === render;
}

const shotCleanupWrites = createKeyCachedQueue();

export async function cleanupAfterShot(projectId, sceneId = null) {
  if (sceneId) {
    const pending = pendingShotCleanup.get(projectId) || new Set();
    pending.add(sceneId);
    pendingShotCleanup.set(projectId, pending);
  }
  if (!pendingShotCleanup.get(projectId)?.size) return;
  return shotCleanupWrites(projectId, async () => {
    const pending = pendingShotCleanup.get(projectId);
    if (!pending?.size) return;
    if (isProjectRenderActive(projectId) || segmentCleanupBusy(projectId)) return;
    const { project, plan } = await planForLooks(projectId);
    if (!plan || plan.error) return;
    await withProjectMediaMutation(async () => {
      if (!await cleanupPlanIsCurrent(project, undefined) || segmentCleanupBusy(projectId)) return;
      await withRenderCleanupReservation(projectId, async () => {
        for (const id of [...pending]) {
          const current = plan.segments.filter(segment => segment.sceneId === id);
          // A later edit supersedes the completed render: wait for its new success.
          if (current.length && current.every(segmentRendered)) await pruneSegments(plan, { sceneId: id, reserved: true });
          pending.delete(id);
        }
        if (!pending.size) pendingShotCleanup.delete(projectId);
      }, { notify: false });
    });
  });
}

// A deferred batch also resumes after preview/full-render readers or another
// cleanup release their ownership. Never poll or drop another completed shot.
const resumeShotCleanup = ({ projectId }) => {
  cleanupAfterShot(projectId).catch(err => console.warn(`⚠️ Music-video shot cache cleanup failed: ${err.message}`));
};
musicVideoEvents.on('render', resumeShotCleanup);
musicVideoEvents.on('render-cleanup-idle', resumeShotCleanup);
