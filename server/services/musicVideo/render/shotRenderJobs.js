/** Track, start and cancel per-shot Music Video render jobs. */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { CLIP_PROBE_UNAVAILABLE } from './renderPlan.js';
import { nameShots } from '../productionReview.js';
import { shotFailures, shotSegmentDir } from './shotSegmentPaths.js';
import { requireProject } from '../requireProject.js';
import { assertRenderCleanupIdle } from './renderCleanupActivity.js';
import { maintenance } from '../../../lib/maintenanceAdmission.js';
import { segmentRendered, shotJobs, emitShotRender } from './shotSegmentActivity.js';
import { segmentRendering, renderSegment } from './shotSegmentRender.js';
import { planShotSegments } from './shotSegmentPlan.js';
import { cleanupAfterShot } from './shotSegmentCleanup.js';

/**
 * The shot panel's view of the cache: per shot, whether every section it plays
 * is rendered and whether one is rendering now, plus the playable files.
 */
async function segmentStatus(plan) {
  const files = new Set(await readdir(plan.dir).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  }));
  const byShot = new Map();
  let ready = 0;
  for (const segment of plan.segments) {
    const entry = byShot.get(segment.sceneId) || { sceneId: segment.sceneId, sections: 0, rendered: 0, rendering: false, startSec: segment.startSec, endSec: segment.endSec, files: [] };
    entry.sections += 1;
    const name = basename(segment.path);
    if (files.has(name)) {
      entry.rendered += 1;
      entry.files.push(name);
      ready += 1;
    }
    if (segmentRendering(segment)) entry.rendering = true;
    entry.endSec = Math.max(entry.endSec, segment.endSec);
    entry.look = !!segment.look;
    byShot.set(segment.sceneId, entry);
  }
  const shots = [...byShot.values()].map(({ rendered, sections, ...rest }) => ({ ...rest, state: rendered === sections ? 'rendered' : 'stale' }));
  const outroRendered = plan.outro && files.has(basename(plan.outro.path));
  return {
    shots,
    outro: plan.outro ? { state: outroRendered ? 'rendered' : 'stale', rendering: segmentRendering(plan.outro) } : null,
    ready: ready + Number(Boolean(outroRendered)),
    total: plan.segments.length + Number(Boolean(plan.outro)),
  };
}

const shotJobKey = (projectId, sceneId) => `${projectId}:${sceneId}`;

const MAX_SHOT_FAILURES = 1000;

function withShotOutcome(projectId, shot, running) {
  if (running.has(shot.sceneId)) return { ...shot, rendering: true, startedAt: running.get(shot.sceneId) };
  if (shot.state === 'rendered') return shot;
  const failure = shotFailures.get(shotJobKey(projectId, shot.sceneId));
  return failure?.failedAt ? { ...shot, state: 'failed', error: failure.error, failedAt: failure.failedAt } : shot;
}

async function loadProjectScene(projectId, sceneId) {
  const project = await requireProject(projectId);
  if (!(project.scenes || []).some((scene) => scene.sceneId === sceneId)) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

/**
 * The shot panel's render state for every shot of a project. A project the
 * final render would refuse reports that refusal (it names the shots and the
 * fix) instead of shot states, since no segment can be placed until it plans.
 */
export async function getShotRenderStatus(projectId, options) {
  const project = await requireProject(projectId);
  if (project.composition?.mode !== 'composed') return { available: false, shots: [], outro: null, ready: 0, total: 0 };
  const plan = await planShotSegments(project, options).catch((err) => {
    const retryable = err?.code === CLIP_PROBE_UNAVAILABLE;
    if (!err?.status || (err.status >= 500 && !retryable)) throw err;
    return { error: { message: err.message, code: err.code || null, ...(retryable && { retryable }) } };
  });
  if (plan.error) return { available: true, error: plan.error, shots: [], outro: null, ready: 0, total: 0 };
  const status = await segmentStatus(plan);
  const running = new Map([...shotJobs.entries()].filter(([key]) => key.startsWith(`${projectId}:`)).map(([key, job]) => [key.slice(projectId.length + 1), job.startedAt]));
  return { available: true, ...status, shots: status.shots.map((shot) => withShotOutcome(projectId, shot, running)) };
}

/**
 * Render one shot's segments (every section of the cut it plays, base and
 * film look) into the cache in the background. Resolves at once with the
 * shot's state; progress and the outcome arrive as `shot-render` events.
 */
export async function startShotRender(projectId, sceneId) {
  const permit = maintenance.admit('music-video', projectId, { continuation: true, parentKinds: ['media'] });
  let handedOff = false;
  try {
    return await permit.run(async () => {
      const key = shotJobKey(projectId, sceneId);
      if (shotJobs.has(key)) return { sceneId, state: 'rendering' };
      const project = await loadProjectScene(projectId, sceneId);
      const plan = await planShotSegments(project);
      const segments = plan.segments.filter((segment) => segment.sceneId === sceneId);
      if (!segments.length) {
        throw new ServerError(`${nameShots(project, [sceneId])}: not in the cut yet. Give it a clip, or a still with a start and end time`, { status: 422, code: 'SHOT_NOT_IN_CUT' });
      }
      if (segments.every(segmentRendered)) {
        shotFailures.delete(key);
        await cleanupAfterShot(projectId, sceneId).catch(err => console.warn(`⚠️ Music-video shot cache cleanup failed: ${err.message}`));
        return { sceneId, state: 'rendered' };
      }
      if (shotJobs.has(key)) return { sceneId, state: 'rendering' };
      assertRenderCleanupIdle(projectId);
      const controller = new AbortController();
      // startedAt identifies this attempt: a client can tell a replacement render from a progress tick of the same one.
      const startedAt = Date.now();
      // Keep the outcome slot tied to this attempt so deletion can unlink it
      // even if the renderer reports its failure after the project is gone.
      const failure = {};
      shotFailures.set(key, failure);
      if (shotFailures.size > MAX_SHOT_FAILURES) shotFailures.delete(shotFailures.keys().next().value);
      shotJobs.set(key, { controller, startedAt });
      handedOff = true;
      const total = segments.reduce((sum, s) => sum + s.frames, 0) || 1;
      let reported = -1;
      const report = (fraction) => {
        const pct = Math.floor(fraction * 20) * 5;
        if (pct === reported) return;
        reported = pct;
        emitShotRender({ projectId, sceneId, state: 'rendering', progress: pct / 100, startedAt });
      };
      report(0);
      const started = startedAt;
      let rendered = false;
      Promise.resolve().then(async () => {
        let before = 0;
        for (const segment of segments) {
          await renderSegment(plan, segment, { signal: controller.signal, onProgress: (f) => report((before + segment.frames * f) / total) });
          before += segment.frames;
        }
      }).then(() => {
        rendered = true;
        shotFailures.delete(key);
        console.log(`🎬 Music-video ${nameShots(project, [sceneId])} rendered [${projectId.slice(0, 8)}] in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        emitShotRender({ projectId, sceneId, state: 'rendered', progress: 1 });
      }, (err) => {
        const canceled = controller.signal.aborted || err?.code === 'CANCELED';
        const log = canceled ? console.log : console.error;
        log(`${canceled ? '🛑' : '❌'} Music-video shot render ${canceled ? 'cancelled' : 'failed'} [${projectId.slice(0, 8)}]: ${err.message}`);
        if (canceled) {
          shotFailures.delete(key);
          emitShotRender({ projectId, sceneId, state: 'canceled', error: null });
          return;
        }
        const failedAt = new Date().toISOString();
        Object.assign(failure, { error: err.message, failedAt });
        emitShotRender({ projectId, sceneId, state: 'failed', error: err.message, failedAt });
      }).finally(async () => {
        shotJobs.delete(key);
        await cleanupAfterShot(projectId, rendered ? sceneId : null).catch(err => console.warn(`⚠️ Music-video shot cache cleanup failed: ${err.message}`));
        permit.finish();
      });
      return { sceneId, state: 'rendering' };
    });
  } finally {
    if (!handedOff) permit.finish();
  }
}

/** Stop a shot render; resolves whether one was running. */
export function cancelShotRender(projectId, sceneId) {
  const job = shotJobs.get(shotJobKey(projectId, sceneId));
  if (!job) return false;
  job.controller.abort(new Error('Render cancelled'));
  return true;
}

/** A cached segment file of `projectId` by name, or null when the name is not one or it is gone. */
export function shotSegmentFile(projectId, name) {
  if (typeof name !== 'string' || !/^(?:(outro-)?[0-9a-f]{32}(?:-match-[0-9a-f]{32}|-[0-9a-f]{32})?|preview-[0-9a-f]{32}(-light)?|shot-preview-[0-9a-f]{32})\.mp4$/.test(name)) return null;
  const path = join(shotSegmentDir(projectId), name);
  return existsSync(path) ? path : null;
}
