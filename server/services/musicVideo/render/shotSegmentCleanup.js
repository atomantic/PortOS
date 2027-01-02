/** Inventory and prune obsolete Music Video render cache entries. */

import { isDeepStrictEqual } from 'node:util';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, readJSONFile } from '../../../lib/fileUtils.js';
import { isProjectRenderActive, projectRenders } from './renderActivityState.js';
import { shotSegmentDir, pendingShotCleanup } from './shotSegmentPaths.js';
import { withRenderCleanupReservation } from './renderCleanupActivity.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { verifiedRenderFile, renderProofCurrent, segmentReplacementMatches } from './renderReplacementProof.js';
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

const ownerKey = segment => segment.sceneId || null;
const baseFromName = name => name.replace(/^outro-/, '').slice(0, 32);
const generatedSegmentName = /^(outro-)?[0-9a-f]{32}(?:-match-[0-9a-f]{32}|-[0-9a-f]{32})?\.mp4$/;

async function completeOwners(plan, segments) {
  const ready = new Map(), proofs = [];
  for (const segment of segments) {
    const owner = ownerKey(segment);
    if (ready.get(owner) === false) continue;
    const proof = await verifiedRenderFile(segment.path);
    const matched = segmentReplacementMatches(proof?.geometry, plan, segment);
    if (matched) proofs.push(proof);
    ready.set(owner, matched);
  }
  return { ready, proofs };
}

/** Keep current base/match/look stages; retire stale derivatives only when a
 * replacement has completed. An explicit cleanup can also clear unused looks.
 */
async function staleSegmentFiles(plan, { startedAtMs = Infinity, unusedLooks = false, previews = false, sceneId = null, requireReplacement = false } = {}) {
  const segments = [...plan.segments, ...(plan.outro ? [plan.outro] : [])];
  const keep = new Set(segments.flatMap(s => [s.path, s.basePath, s.matchPath].filter(Boolean)));
  const verified = requireReplacement ? await completeOwners(plan, segments) : null;
  const ready = verified?.ready;
  const complete = ready && ready.size > 0 && [...ready.values()].every(Boolean);
  const owners = sceneId || (requireReplacement && !complete) ? await readJSONFile(segmentOwnersFile(plan.dir), {}, { strict: true }) : null;
  const incompleteBases = new Set(ready ? segments.filter(segment => !ready.get(ownerKey(segment))).map(segment => segment.baseKey) : []);
  const names = await readdir(plan.dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const stale = [];
  for (const name of names) {
    const path = join(plan.dir, name);
    const base = baseFromName(name);
    const owner = owners?.[base];
    const ownerIds = Array.isArray(owner?.sceneIds) ? owner.sceneIds : owner ? [owner.sceneId ?? null] : [];
    if (sceneId && !ownerIds.includes(sceneId)) continue;
    if (requireReplacement) {
      if (!generatedSegmentName.test(name) || incompleteBases.has(base)) continue;
      // Unknown legacy owners or a shared base with an unfinished replacement
      // are not safe to prune until the entire current render is complete.
      if (!complete && (!Array.isArray(owner?.sceneIds) || !ownerIds.length || owner.legacyIncomplete || ownerIds.some(id => ready.get(id) !== true))) continue;
    }
    // A shot-pinned look is also a useful comparison over this exact base.
    const comparison = !unusedLooks && [...plan.segments, ...(plan.outro ? [plan.outro] : [])]
      .some(segment => name.startsWith(`${segment.outro ? 'outro-' : ''}${segment.baseKey}-`));
    if (comparison || keep.has(path) || [...inFlight.keys()].some((p) => path.startsWith(p))) continue;
    if (!name.endsWith('.mp4') || name.endsWith('.partial.mp4') || (!previews && (name.startsWith('preview-') || name.startsWith('shot-preview-')))) continue;
    const info = await stat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info || !info.isFile() || info.mtimeMs >= startedAtMs) continue;
    stale.push({ name, bytes: info.size });
  }
  // Every actual replacement must still be the same bytes at the deletion fence.
  return verified && !(await Promise.all(verified.proofs.map(renderProofCurrent))).every(Boolean) ? [] : stale;
}

export async function pruneSegments(plan, { reserved = false, current = false, ...options } = {}) {
  if (current) {
    const projectId = plan.project.id;
    const render = projectRenders.get(projectId);
    const { project, plan: latest } = await planForLooks(projectId);
    if (!latest || latest.error) return 0;
    return withProjectMediaMutation(async () => {
      if (!await cleanupPlanIsCurrent(project, render)) return 0;
      return pruneSegments(latest, { reserved, ...options, unusedLooks: true, requireReplacement: true });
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
      // Look settings remain selectable even when their derived bytes are retired.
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
          if (current.length && current.every(segmentRendered)) await pruneSegments(plan, { sceneId: id, reserved: true, unusedLooks: true, requireReplacement: true });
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
