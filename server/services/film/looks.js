/**
 * Pictures of what happens in a film, from cameras set up only for them (looks), for whoever checks the action.
 *
 * The film's `build_shot` gets each look as one more shot that brings a `watch` (the framing and the
 * asset to follow), so its script has to know that field: the World Builder scene's does. The
 * pictures land in the asker's folder and are never listed with the film's own stills.
 */
import { join } from 'node:path';
import { blenderRenderFrame, normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { blenderJobBase, requireBlenderFilmTool, runBlenderDriver } from './driver.js';
import { updateBlenderJob } from './jobs.js';
import { finishBlenderJobLog, openBlenderJobLog } from './logs.js';
import { readBlenderManifest } from './manifest.js';
import { requireExecutableFilmSource } from './owner.js';
import { blenderFilmOptions } from './renderIndex.js';
import { blenderStillName, createFrameProgressTracker, requireRendered } from './renderJob.js';
import { writeBlenderSong } from './song.js';

/** Where the pictures of each look are once their job is done, in the order of its `times` (song seconds). */
export const blenderLookFiles = (looks, dir, fps) => looks.map(({ id, times }) => (
  times.map((time) => join(dir, id, 'stills', blenderStillName(Math.round(time * fps), fps)))));

/**
 * Render `looks`, `[{ id, watch: { framing, subject }, start, end, times }]`, into `dir` for the job `entry`:
 * each at its `times`, at preview size.
 */
export async function runBlenderLooks(entry, { owner, looks, dir }) {
  const { settings } = normalizeBlenderRecord(await requireExecutableFilmSource(owner));
  const { signal } = entry.abort;
  const log = await openBlenderJobLog(owner, entry.job.id);
  updateBlenderJob(entry, { status: 'running', logFile: log.file });
  return finishBlenderJobLog(log, signal, async () => {
    const noteFrame = createFrameProgressTracker(entry);
    const { scale, samples } = blenderRenderFrame(settings, 'preview');
    const result = await runBlenderDriver({
      tool: await requireBlenderFilmTool(), song: await writeBlenderSong(owner, settings), signal,
      job: {
        ...blenderJobBase(owner, { settings, options: blenderFilmOptions(await readBlenderManifest(owner), settings) }),
        out: dir, mode: 'render', quality: 'still', scale, samples,
        shots: looks.map(({ times, ...look }) => ({ ...look, frames: times.map((time) => Math.round(time * settings.fps)) })),
      },
      onLog: log.write,
      onEvent: (event) => { if (event.event === 'frame') noteFrame(event); },
    });
    requireRendered(result, { signal, log });
  });
}
