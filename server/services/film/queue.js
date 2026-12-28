/**
 * The Blender film render queue: each project's waiting shot jobs run by
 * quality (stills, previews, finals), first in, first out within each class,
 * and at most `settings.concurrency` Blender processes render at once across
 * this install. A maintenance hold lets running shots finish and keeps the rest
 * queued; its end starts them again. Preview/final batch intent stays on this
 * machine and resumes after restart, given up after two restarts that rendered
 * nothing; completed frames are reused. Stills and looks (looks.js) remain memory-only.
 * Cancellation removes intent and kills the process group.
 */
import { filmOwnerKey, requireExecutableFilmSource } from './owner.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { readPendingBlenderRenders, writePendingBlenderRenders, removePendingBlenderShots } from './pending.js';
import { isMaintenanceHold, maintenance } from '../../lib/maintenanceAdmission.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { blenderRenderWanted, normalizeBlenderRecord, normalizeBlenderSheetOptions } from '../../lib/musicVideo/musicVideoBlender.js';
import { blenderRefusal } from './workspace.js';
import { readBlenderManifest } from './manifest.js';
import { readBlenderRenders } from './renderIndex.js';
import { requireBlenderFilmTool } from './driver.js';
import { describeNeedsBlender } from './describeRun.js';
import { requireFfmpeg } from './encode.js';
import { activeBlenderJobs, blenderJobEntry, createBlenderJob, hasBlenderSync, isBlenderJobActive, updateBlenderJob } from './jobs.js';
import { announceBlenderState } from './record.js';
import { blenderLookFiles, runBlenderLooks } from './looks.js';
import { blenderSheetFrames, blenderStillFrames, runBlenderShotRender } from './renderJob.js';

const queueByOwner = createKeyCachedQueue();
export const withBlenderRenderAdmission = (owner, work) => queueByOwner(filmOwnerKey(owner), work);
const queueProject = withBlenderRenderAdmission;
// owner → queued tasks, by quality then oldest first within that quality.
// A task is `{ entry, request, concurrency, order, parentId }`. `parentId` is the
// admitted operation that asked for the shot, if any (a World Builder run waits
// for its stills): a hold waits for that operation, so its shots still start.
const waiting = new Map();
const running = new Set();
const QUALITY_PRIORITY = { still: 0, sheet: 0, preview: 1, final: 2 };
const isInspectionQuality = (quality) => quality === 'still' || quality === 'sheet';
let lastOrder = 0;

function addWaiting(task) {
  const key = filmOwnerKey(task.request.owner);
  const tasks = waiting.get(key) || [];
  tasks.push(task);
  tasks.sort((a, b) => QUALITY_PRIORITY[a.request.quality] - QUALITY_PRIORITY[b.request.quality] || a.order - b.order);
  waiting.set(key, tasks);
}

async function settle(task, error) {
  const { entry, request } = task;
  // PortOS stopping ends its renders. The saved intent is what the next boot resumes.
  if (error && !entry.abort.signal.aborted && isHostShuttingDown()) return;
  await removePendingBlenderShots(request.owner, request.quality, [request.shotId], { rendered: !error }).catch((failure) => {
    console.error(`❌ Blender film job ${entry.job.id} could not clear pending intent: ${failure.message}`);
  });
  const canceled = error?.canceled === true || (error && entry.abort.signal.aborted);
  if (!error) updateBlenderJob(entry, { status: 'done' });
  else if (canceled) updateBlenderJob(entry, { status: 'canceled' });
  else {
    console.error(`❌ Blender film ${request.looks ? 'looks' : `${request.quality} render of shot ${request.shotId}`} failed: ${error.message}`);
    updateBlenderJob(entry, { status: 'error', error: String(error.message || 'Render failed').slice(0, 2000) });
  }
  announceBlenderState(request.owner);
}

function start(task, parentId) {
  running.add(task);
  const render = task.request.looks ? runBlenderLooks : runBlenderShotRender;
  let admitted = false;
  maintenance.run('composition', 'Blender film shot render', () => {
    admitted = true;
    return render(task.entry, task.request);
  }, { parentId })
    .then(() => null, (error) => error)
    .then((error) => queueProject(task.request.owner, async () => {
      // A hold began before the shot did: it waits in its old place, unless it was canceled meanwhile.
      if (!admitted && isMaintenanceHold(error) && !task.entry.abort.signal.aborted) {
        running.delete(task);
        addWaiting(task);
      } else await settle(task, error).finally(() => running.delete(task));
    }))
    .finally(pump)
    .catch((error) => console.error(`❌ Blender film job ${task.entry.job.id} could not be settled: ${error.message}`));
}

const onMaintenanceChanged = ({ state }) => { if (state === 'normal') pump(); };

function pump() {
  if (!waiting.size || isHostShuttingDown()) return;
  const { state } = maintenance.status();
  const held = state !== 'normal';
  const live = state === 'draining' ? new Set(maintenance.operations().filter((op) => !op.unsettled).map((op) => op.id)) : new Set();
  for (const [owner, tasks] of waiting) {
    // Same-shot stills share both image names and stills.json. Keep distinct
    // requests, but let each finish its index write before the next one starts.
    while (tasks.length) {
      const next = tasks.findIndex((task) => running.size < task.concurrency && (!held || live.has(task.parentId)) && !(isInspectionQuality(task.request.quality) && [...running].some((active) =>
        active.request.quality === task.request.quality && filmOwnerKey(active.request.owner) === owner && active.request.shotId === task.request.shotId)));
      if (next < 0) break;
      const [task] = tasks.splice(next, 1);
      start(task, held ? task.parentId : null);
    }
    if (!tasks.length) waiting.delete(owner);
  }
  maintenance.events.off('changed', onMaintenanceChanged);
  if (held && waiting.size) maintenance.events.on('changed', onMaintenanceChanged);
}

function assertNotSyncing(owner) {
  if (hasBlenderSync(owner)) throw blenderRefusal('A sync is running for this film. Wait for it to finish before rendering shots.', 'MUSIC_VIDEO_BLENDER_SYNC_IN_PROGRESS', 409);
}

const unknownShots = (ids) => blenderRefusal(`Not in the synced film: ${ids.join(', ')}. Sync shots from scripts first.`, 'NOT_FOUND', 404, { shotIds: ids });

/**
 * Queue renders for a project. Preview and final take every shot that is not
 * rendered or out of date, and `force` the current ones too; `onlyStale`
 * narrows to renders that exist and are out of date (`blenderRenderWanted`,
 * the rule the panel counts by). Stills always render. Resolves
 * `{ jobs, skipped }`: the jobs now covering the request (a shot already
 * queued or rendering keeps its job) and the shot ids left alone.
 */
export function enqueueBlenderRenders(owner, options) {
  return queueProject(owner, () => enqueue(owner, options));
}

/**
 * Queue one job for pictures of the film from cameras of their own (looks.js), rendered into `dir` with the priority
 * of stills. They need no synced shot list. Resolves with `{ job, files }`: the job and, for each look, its pictures to be.
 */
export function enqueueBlenderLooks(owner, { looks, dir }) {
  return queueProject(owner, async () => {
    const { settings } = normalizeBlenderRecord(await requireExecutableFilmSource(owner));
    await requireBlenderFilmTool();
    assertNotSyncing(owner);
    const entry = createBlenderJob(owner, { kind: 'render', quality: 'still' });
    addWaiting({ entry, concurrency: settings.concurrency, order: lastOrder += 1, parentId: maintenance.currentId(), request: { owner, quality: 'still', looks, dir } });
    pump();
    return { job: { ...entry.job }, files: blenderLookFiles(looks, dir, settings.fps) };
  });
}

/**
 * `resumed` is the saved batch a restart interrupted. Its shots that left the film are dropped, and the shots
 * of its `force` requests render again unless they had started: those are no longer current and keep their frames.
 */
async function enqueue(owner, { shotIds = null, quality, times = null, sheet = null, force = false, onlyStale = false, resumed = null }) {
  assertNotSyncing(owner);

  const { settings } = normalizeBlenderRecord(await requireExecutableFilmSource(owner));
  const manifest = await readBlenderManifest(owner);
  // Before the first sync the film's Python decides: a Blender film still refuses contained mode here,
  // and a code film has nothing to render yet. A manifest copied in before sync is the same gate.
  if (!manifest?.shots.length || manifest.syncedAt === null) {
    if (await describeNeedsBlender(owner)) await requireBlenderFilmTool();
    throw blenderRefusal('Sync shots from scripts before rendering', 'MUSIC_VIDEO_BLENDER_NOT_SYNCED', 409);
  }
  // The shots sit on the frame grid they were synced at; at another rate their edges would overlap or gap.
  if (manifest.fps !== settings.fps) {
    throw blenderRefusal(`The frame rate changed from ${manifest.fps} to ${settings.fps} since the last sync. Sync shots from scripts again before rendering.`, 'MUSIC_VIDEO_BLENDER_NOT_SYNCED', 409);
  }
  if (quality !== 'still') await requireFfmpeg();
  const known = new Map(manifest.shots.map((shot) => [shot.id, shot]));
  const missing = (shotIds || []).filter((id) => !known.has(id));
  if (missing.length && !resumed) throw unknownShots(missing);
  const shots = shotIds ? [...new Set(shotIds)].filter((id) => known.has(id)).map((id) => known.get(id)) : manifest.shots;
  const inspection = isInspectionQuality(quality);
  const sheetOptions = quality === 'sheet' ? normalizeBlenderSheetOptions(sheet) : null;
  const renders = inspection ? null : await readBlenderRenders(owner, manifest, { settings, shots });
  // A sync may have reserved its slot while the project and renders were read.
  assertNotSyncing(owner);
  const active = new Map(activeBlenderJobs(owner).filter(({ job }) => job.kind === 'render' && !isInspectionQuality(job.quality))
    .map((entry) => [`${entry.job.shotId}:${entry.job.quality}`, entry]));
  const jobs = [];
  const skipped = [...missing];
  const selected = [];
  const renderAgain = new Set();
  for (const shot of shots) {
    if (quality === 'still') {
      if (!blenderStillFrames(shot, settings.fps, times).length) { skipped.push(shot.id); continue; }
    } else if (quality === 'sheet') {
      if (!blenderSheetFrames(shot, settings.fps, sheetOptions).length) { skipped.push(shot.id); continue; }
    } else {
      const existing = active.get(`${shot.id}:${quality}`);
      if (existing) { jobs.push({ ...existing.job }); continue; }
      const render = renders[shot.id]?.[quality];
      const again = force || (resumed?.forced?.includes(shot.id) && !blenderRenderWanted(render));
      if (!blenderRenderWanted(render, { force: again, onlyStale })) { skipped.push(shot.id); continue; }
      if (again) renderAgain.add(shot.id);
    }
    selected.push(shot);
  }
  // Only a Blender plate needs the tool. A batch of code shots renders with the browser and ffmpeg.
  if (selected.some((shot) => shot.renderer !== 'code')) await requireBlenderFilmTool();
  // Persist before exposing jobs or allowing the pump to start them.
  if (!inspection) {
    const entries = await readPendingBlenderRenders(owner);
    const prior = entries.find((entry) => entry.quality === quality);
    const pendingIds = [...new Set([...(prior?.shotIds || []), ...selected.map((shot) => shot.id), ...jobs.map((job) => job.shotId)])]
      .filter((id) => !skipped.includes(id));
    await writePendingBlenderRenders(owner, [...entries.filter((entry) => entry.quality !== quality),
      { quality, shotIds: pendingIds, attempt: prior?.attempt || 0, forced: [...new Set([...(prior?.forced || []), ...renderAgain])] }]);
    // Sync admission is independent of our queue and may change during this write.
    try {
      assertNotSyncing(owner);
    } catch (error) {
      await writePendingBlenderRenders(owner, entries);
      throw error;
    }
  }
  for (const shot of selected) {
    const entry = createBlenderJob(owner, { kind: 'render', shotId: shot.id, quality });
    addWaiting({
      entry, concurrency: settings.concurrency, order: lastOrder += 1, parentId: maintenance.currentId(),
      request: { owner, shotId: shot.id, quality, force: renderAgain.has(shot.id), times, sheet: sheetOptions },
    });
    jobs.push({ ...entry.job });
  }
  if (inspection && !jobs.length) {
    throw blenderRefusal(
      quality === 'sheet' ? 'None of the requested range falls inside the selected shots' : 'None of the requested times fall inside the selected shots',
      'VALIDATION_ERROR',
    );
  }
  pump();
  return { jobs, skipped };
}

async function cancelEntry(owner, entry) {
  if (!isBlenderJobActive(entry)) return CANCEL_ALREADY_TERMINAL;
  if (entry.committing) return { ...CANCEL_ALREADY_TERMINAL, error: 'The shot list is being saved and can no longer be canceled.' };
  if (entry.job.kind === 'render') await removePendingBlenderShots(owner, entry.job.quality, [entry.job.shotId]);
  // The global pump may have started this task while the marker write awaited.
  const tasks = waiting.get(filmOwnerKey(owner)) || [];
  const queued = tasks.findIndex((task) => task.entry === entry);
  entry.abort.abort();
  if (queued >= 0) {
    tasks.splice(queued, 1);
    if (!tasks.length) waiting.delete(filmOwnerKey(owner));
    updateBlenderJob(entry, { status: 'canceled' });
  }
  return true;
}

/** Cancel one job (queued, rendering, syncing or assembling). True when canceled, false when unknown, CANCEL_ALREADY_TERMINAL when it cannot be stopped any more. */
export function cancelBlenderJob(owner, jobId) {
  return queueProject(owner, () => {
    const entry = blenderJobEntry(owner, jobId);
    return entry ? cancelEntry(owner, entry) : false;
  });
}

/** Cancel every active job of a project. */
export function cancelBlenderProjectJobs(owner) {
  return queueProject(owner, async () => {
    const pending = await readPendingBlenderRenders(owner);
    await writePendingBlenderRenders(owner, []);
    let canceled = pending.length > 0;
    for (const entry of activeBlenderJobs(owner)) canceled = (await cancelEntry(owner, entry)) === true || canceled;
    return canceled;
  });
}


/** Resume only this machine's previously requested batches, under the same mutation lock as cancel/enqueue. */
export async function resumePendingBlenderRenders(owners, maxAttempts) {
  for (const owner of owners) {
    await queueProject(owner, async () => {
      const batches = await readPendingBlenderRenders(owner);
      for (const batch of batches) {
        // A director may have already started some of these during the boot delay.
        const active = new Set(activeBlenderJobs(owner).filter(({ job }) => job.quality === batch.quality).map(({ job }) => job.shotId));
        const shotIds = batch.shotIds.filter((id) => !active.has(id));
        if (!shotIds.length) continue;
        if (batch.attempt >= maxAttempts) {
          await removePendingBlenderShots(owner, batch.quality, shotIds);
          console.log(`⏭️ Blender boot recovery: ${owner.id} stopped ${shotIds.length} ${batch.quality} shot(s) at the restart limit`);
          continue;
        }
        // A restart under a maintenance hold gives the batch no chance to render, so it is not an attempt.
        const attempt = batch.attempt + (maintenance.held() ? 0 : 1);
        const current = await readPendingBlenderRenders(owner);
        await writePendingBlenderRenders(owner, current.map((entry) => (entry.quality === batch.quality ? { ...entry, attempt } : entry)));
        try {
          const { jobs } = await enqueue(owner, { shotIds, quality: batch.quality, resumed: batch });
          console.log(`🎬 Blender boot recovery: ${owner.id} resumed ${jobs.length} ${batch.quality} shot(s)`);
        } catch (error) {
          // A readiness/sync refusal needs operator action. An unexpected DB or
          // filesystem failure must not erase the user's unstarted work.
          const refused = (error.status >= 400 && error.status < 500) || error.code === 'FFMPEG_MISSING';
          if (!refused) {
            console.error(`❌ Blender boot recovery: ${owner.id} retained ${shotIds.length} ${batch.quality} shot(s) after an unexpected failure: ${error.message}`);
            continue;
          }
          await removePendingBlenderShots(owner, batch.quality, shotIds);
          console.log(`⏭️ Blender boot recovery: ${owner.id} stopped ${shotIds.length} ${batch.quality} shot(s): ${error.message}`);
        }
      }
    }).catch((error) => console.error(`❌ Blender boot recovery: ${owner.id} could not recover pending renders: ${error.message}`));
  }
}
