/**
 * Lyric word alignment as a job (#10155).
 *
 * `alignProjectLyrics` can take minutes (audio decode, first-use model downloads
 * and a CTC pass over the known lyric text), so the route starts it
 * here and returns a job id; stages stream over SSE with cancel. One job per
 * project at a time — a second request returns the running job, so a double
 * click or a reloaded page never starts a duplicate run.
 *
 * Terminal frames: `{ type: 'complete', project }`, `{ type: 'error', error,
 * code? }` or `{ type: 'canceled' }`. Runs only on an explicit request.
 */

import { shortId } from '../../../lib/fileUtils.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { alignProjectLyrics } from './lyricAlign.js';
import { requireProject } from '../requireProject.js';
import { activeLyricAlign as activeByProject, getActiveLyricVerifyJobId } from './lyricJobRegistry.js';
import { createProjectJobRunner } from '../projects/projectJobRunner.js';

const reviewableRevision = (project) => project.songRevision?.status === 'selected' && Boolean(project.songRevision.baseline);

// A failure is logged by its kind: unsupported lyric text is the director's to fix, not an incident.
function logFailure(err, job) {
  if (err?.code === 'LYRIC_ALIGN_CTC_UNSUPPORTED_TEXT') {
    // The director's message names the word. The log keeps only the line.
    const lineNo = / on lyric line (\d+):/.exec(String(err?.message || ''))?.[1];
    console.log(`🚫 Lyric alignment ${shortId(job.id)} refused unsupported text${lineNo ? ` on line ${lineNo}` : ''}`);
  } else {
    console.error(`❌ Lyric alignment ${shortId(job.id)} failed: ${err?.message || err}`);
  }
}

const runner = createProjectJobRunner({ label: 'Lyric alignment', onBusy: 'reuse', active: activeByProject, onError: logFailure });

export const attachLyricAlignSseClient = runner.attachClient;

/** The project's running alignment job id, or null. */
export const getActiveLyricAlignJobId = runner.activeJobId;

export const cancelLyricAlign = runner.cancel;

/**
 * Start aligning a project's lyrics. Resolves `{ jobId }` (plus `reused: true`
 * when one is already running for the project). A request for a different
 * line while one runs also reuses it: the client reattaches rather than
 * queueing a second whisper run over the same song.
 */
export async function startLyricAlign(projectId, { cueId = null, separateVocals = false, retimeSong = false, align = alignProjectLyrics, retime = null } = {}) {
  const verifyJobId = getActiveLyricVerifyJobId(projectId);
  if (verifyJobId) throw new ServerError('Lyric verification is running.', { status: 409, code: 'LYRIC_ALIGN_BUSY', context: { jobId: verifyJobId } });
  const running = getActiveLyricAlignJobId(projectId);
  if (running) return { jobId: running, reused: true };
  // Fail with a real status before a job exists, as the blocking route did.
  const project = await requireProject(projectId);
  const cues = Array.isArray(project.lyricCues) ? project.lyricCues : [];
  // A revised song re-times as a whole: analysis, alignment and the board (songRevision.js).
  if (retimeSong && !reviewableRevision(project)) {
    throw new ServerError('This version has no revised song to re-time.', { status: 409, code: 'SONG_REVISION_CONFLICT' });
  }
  // The re-time pipeline lives in songRevision.js, which sits above this module and hands it in.
  if (retimeSong && typeof retime !== 'function') throw new ServerError('A song re-time needs its retime handler.', { status: 500, code: 'RETIME_HANDLER_MISSING' });
  if (cues.length === 0 && !retimeSong) throw new ServerError('Add lyric lines before aligning words.', { status: 400, code: 'NO_LYRICS' });
  if (cueId && !cues.some((cue) => cue.id === cueId)) {
    throw new ServerError('That lyric line is no longer on the project.', { status: 404, code: 'NOT_FOUND' });
  }
  // Another request may have started a verification while the project was read.
  const racedVerifyJobId = getActiveLyricVerifyJobId(projectId);
  if (racedVerifyJobId) throw new ServerError('Lyric verification is running.', { status: 409, code: 'LYRIC_ALIGN_BUSY', context: { jobId: racedVerifyJobId } });
  // A start that raced this one resolves to the running job.
  return runner.start(projectId, async ({ jobId, signal, broadcast }) => {
    console.log(`🎤 Lyric alignment ${shortId(jobId)} started for ${projectId}${cueId ? ` (line ${cueId})` : ''}`);
    broadcast({ type: 'progress', stage: 'preparing' });
    const run = retimeSong
      ? (id, options) => retime(id, { ...options, align })
      : align;
    const project = await run(projectId, {
      cueId,
      separateVocals,
      isCancelled: () => signal.aborted,
      onProgress: (frame) => broadcast({ type: 'progress', ...frame }),
    });
    console.log(`✅ Lyric alignment ${shortId(jobId)} complete`);
    return { project };
  });
}
