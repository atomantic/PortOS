/**
 * Audio → MIDI transcription via MuScriptor — shared by the Rounds workbench
 * (a reference's attached audio) and the Music Video parsing system (the
 * project's source track).
 *
 * MuScriptor (https://github.com/muscriptor/muscriptor) is a local
 * multi-instrument music-transcription model. It runs in an opt-in venv
 * (`INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh`) through the
 * sidecar `scripts/ml/transcribe_muscriptor.py`, which mirrors the generate_*
 * audio sidecars' STAGE:/RESULT: wire protocol. Model weights auto-download
 * from HuggingFace on first use; the sidecar emits a distinct `download-model`
 * stage (vs `load-model` for a cached load) so the client can show an honest
 * "Downloading model weights…" phase + toast instead of an opaque multi-minute
 * spinner — the STAGE lines keep the whole run visible.
 *
 * Job shape mirrors roundReferenceAudioImport.js (the lightweight SSE-job
 * pattern): kickoff returns `{ jobId }` immediately, the transcription runs
 * detached and streams `{ type: 'progress' | 'complete' | 'error' |
 * 'canceled' }` frames, and the produced `.mid` lands in the caller's
 * `destDir` — uploads for rounds (served at /api/uploads/<filename>), the
 * music dir for music video (so the file federates with the project's other
 * audio) — a filename pointer, consistent with every other audio field.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CANCEL_ALREADY_TERMINAL } from '../lib/cancelResponse.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { PATHS, shortId } from '../lib/fileUtils.js';
import { importFileToDir } from '../lib/uploads.js';
import { broadcastSse, attachSseClient as attachSse, closeJobAfterDelay } from '../lib/sseUtils.js';
import { DEFAULT_MUSCRIPTOR_MODEL, MUSCRIPTOR_BEAT_CHECKPOINT, MUSCRIPTOR_MODELS, MUSCRIPTOR_REVISIONS } from '../lib/muscriptorModels.js';
import { killWithEscalation } from '../lib/killWithEscalation.js';
import { hfChildEnv } from './hfToken.js';
import { trackedRenderMap } from './renderActivity.js';
import { isGatedRepoError, extractGatedRepo } from '../lib/hfErrors.js';
import { resolveMuscriptorPython, isMuscriptorRuntimeReady, invalidateMuscriptorPython } from '../lib/pythonSetup.js';
import { runSidecarProcess, parseSidecarResult } from '../lib/sidecarProcess.js';
import { ServerError } from '../lib/errorHandler.js';
import { requireFfmpeg } from '../lib/ffmpeg/missing.js';

// The sidecar lives at the repo root — resolve module-relative so the path is
// correct regardless of the server process's cwd (mirrors pipeline/musicGen.js).
const MUSCRIPTOR_SCRIPT = join(import.meta.dirname, '../../scripts/ml/transcribe_muscriptor.py');

// MuScriptor model sizes (weights auto-download on first use). Medium is the
// library default — a quality/speed balance; small is the CPU-friendly tier.
export { MUSCRIPTOR_MODELS };
export { DEFAULT_MUSCRIPTOR_MODEL };

/** Clamp a requested model size onto the known set (route validates shape; this guards the value). */
export const resolveMuscriptorModel = (model) =>
  (MUSCRIPTOR_MODELS.includes(model) ? model : DEFAULT_MUSCRIPTOR_MODEL);

// The sidecar's `@install_hf_error_handler` (scripts/ml/_runner_common.py) emits a
// structured `USER_ERROR:gated_repo:<repo>` line on a gated download — prefer it
// over prose-matching a stderr tail that sidecarProcess has already truncated to
// the last few lines. The repo group is optional (older/marker-less output).
const GATED_MARKER_RE = /USER_ERROR:gated_repo(?::(\S+))?/;

/**
 * Map a failed sidecar reason onto the SSE error frame's typed fields. Pure —
 * unit-tested without spawning Python.
 *
 * MuScriptor's weights live in a *gated* HuggingFace repo
 * (`MuScriptor/muscriptor-*`), so the first download with no accepted license
 * (or no token) 403s. Surface that as a typed `gated_repo` frame carrying the
 * repo so the client can deep-link the license page + token entry (reusing the
 * same `gated_repo` code the image runner emits) instead of dead-ending on a
 * raw traceback toast. Detection prefers the sidecar's structured marker and
 * falls back to the gated-error prose so a marker-less sidecar still classifies.
 * Any other failure passes through as a plain error string.
 */
export function classifyMidiFailure(reason, model) {
  const text = String(reason || '');
  // Only the version pair is read: older sidecars follow it with a shell command.
  const mismatch = text.match(/ERROR: (MuScriptor version mismatch \(installed [\w.+! -]+, expected [\w.+!-]+\))/);
  if (mismatch) {
    return {
      code: 'MIDI_RUNTIME_VERSION_MISMATCH',
      error: `${mismatch[1]}. Start a MIDI transcription from a track, song or music video again to repair the runtime.`,
    };
  }
  const marker = text.match(GATED_MARKER_RE);
  if (marker || isGatedRepoError(text)) {
    const repo = (marker && marker[1]) || extractGatedRepo(text) || `MuScriptor/muscriptor-${resolveMuscriptorModel(model)}`;
    return {
      code: 'gated_repo',
      repo,
      error:
        `Access to ${repo} is gated on HuggingFace. Accept the license at `
        + `https://huggingface.co/${repo} and add your HuggingFace token in Media Gen Settings → Tokens, then retry.`,
    };
  }
  return { error: text || 'MIDI transcription failed' };
}

async function decodeMidiAudio(audioPath, wavPath, signal) {
  const { findFfmpeg, runFfmpegProcess, FFMPEG_SCAN_TIMEOUT_MS } = await import('../lib/ffmpeg.js');
  const bin = await findFfmpeg();
  if (signal.aborted) return;
  requireFfmpeg(bin);
  const result = await runFfmpegProcess({
    bin, signal, timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
    // Only self-contained media containers are allowed. In particular, do not
    // follow playlist/concat references to other files or the network.
    args: ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,matroska,webm,aac,mp3,ogg,wav,flac,aiff,caf,asf,ac3,eac3,amr,ape,au,wv,tta,mpeg,mpegts',
      '-i', audioPath, '-map', '0:a:0', '-c:a', 'pcm_f32le', wavPath],
  });
  if (!result.ok && !signal.aborted) {
    console.error(`❌ MIDI audio decode failed: ${result.reason}`);
    throw new ServerError('FFmpeg could not decode the song audio. Check that the source plays or replace it, then retry.', { code: 'MIDI_AUDIO_DECODE_FAILED' });
  }
}

const MUSCRIPTOR_INSTALL_HINT =
  'The MuScriptor runtime is not ready. Start a MIDI transcription from a track, song or music video to install it. If the installer does not open, reload the page and try again.';

/**
 * Build the sidecar `{ bin, args }`. Pure — unit-tested without spawning
 * Python (the buildSidecarArgs pattern from pipeline/musicGen.js).
 */
export function buildMuscriptorArgs({ pythonPath, scriptPath = MUSCRIPTOR_SCRIPT, audioPath, outputPath, model }) {
  const size = resolveMuscriptorModel(model);
  return {
    bin: pythonPath,
    args: [
      scriptPath,
      '--audio', audioPath,
      '--output', outputPath,
      '--model', size,
      '--revision', MUSCRIPTOR_REVISIONS[size],
      '--beat-revision', MUSCRIPTOR_BEAT_CHECKPOINT.revision,
      '--beat-sha256', MUSCRIPTOR_BEAT_CHECKPOINT.sha256,
    ],
  };
}

// jobId -> { clients, lastPayload, process }
const transcriptionJobs = trackedRenderMap('midi-transcription', { noun: 'MIDI transcription' });

// ownerKey (e.g. a music-video project id) -> running jobId, so a reloaded page can reattach.
const activeByOwner = new Map();

/** The running transcription job id started for `ownerKey`, or null. */
export function getActiveMidiTranscriptionJobId(ownerKey) {
  const jobId = activeByOwner.get(ownerKey);
  return jobId && transcriptionJobs.get(jobId) && !transcriptionJobs.get(jobId).settled ? jobId : null;
}

export const attachMidiTranscriptionSseClient = (jobId, res) => attachSse(transcriptionJobs, jobId, res);

/**
 * Cancel an in-flight transcription. The flag (not just the SIGTERM) makes cancel
 * reliable in the windows where no child exists yet/anymore — before the
 * spawn (env still resolving) and between the child's exit and the result
 * landing — the run body checks it at both points.
 */
export function cancelMidiTranscription(jobId) {
  const job = transcriptionJobs.get(jobId);
  if (!job) return false;
  if (job.settled) return CANCEL_ALREADY_TERMINAL;
  job.cancelRequested = true;
  job.decodeController.abort();
  const proc = job.process;
  if (proc) killWithEscalation(proc, { label: 'muscriptor transcription', stillRunning: () => job.process === proc });
  return true;
}

/**
 * Kick off an audio → MIDI transcription. Returns `{ jobId, model }`
 * immediately; the sidecar runs detached and streams progress over SSE.
 * Terminal frames: `{ type: 'complete', filename, model, ...extra }` (where
 * `extra` is whatever the optional `onComplete({ filename, model, beatGrid })`
 * callback returns (`beatGrid` is the sidecar's raw grid or null) — the music
 * video route uses it to persist the pointer on the project and hand the
 * updated record to the client), `{ type: 'error', error }`, or
 * `{ type: 'canceled' }`; `onSettled(frame)` receives whichever one ends the job. Throws (before returning a jobId) when the
 * MuScriptor venv isn't provisioned, so that surfaces as a real 503 with the
 * install hint.
 *
 * `audioPath` must already be resolved + validated by the caller (safeUnder
 * against the owning directory). `outputName` seeds the landed `.mid`
 * filename's human-readable prefix. `destDir` picks where the `.mid` lands —
 * uploads by default (the rounds path); the music video route passes
 * `PATHS.music` so the file federates to peers alongside the project's other
 * audio (the peer-sync asset manifest only ships known directories).
 */
export async function startMidiTranscription({ audioPath, outputName = 'transcription', model, onComplete, onFailure, onSettled, destDir = PATHS.uploads, ownerKey = null }) {
  // Gate on the actual import, not just the binary — a partial venv (binary
  // present, `muscriptor` not importable) must still 503 so the in-app
  // installer re-opens to repair it instead of failing later in the sidecar.
  if (!(await isMuscriptorRuntimeReady())) {
    throw new ServerError(MUSCRIPTOR_INSTALL_HINT, { status: 503, code: 'MIDI_RUNTIME_MISSING' });
  }
  const pythonPath = resolveMuscriptorPython();
  if (!existsSync(audioPath)) {
    throw new ServerError('Audio file not found', { status: 404, code: 'NOT_FOUND' });
  }
  if (ownerKey && getActiveMidiTranscriptionJobId(ownerKey)) {
    throw new ServerError('MIDI transcription is already running for this project.', { status: 409, code: 'MIDI_TRANSCRIPTION_RUNNING' });
  }
  const resolvedModel = resolveMuscriptorModel(model);
  const jobId = randomUUID();
  const tempOut = join(tmpdir(), `portos-midi-${jobId}.mid`);
  const tempWav = join(tmpdir(), `portos-midi-${jobId}.wav`);
  const job = { id: jobId, status: 'running', clients: [], process: null, cancelRequested: false, settled: false, decodeController: new AbortController() };
  transcriptionJobs.set(jobId, job);
  if (ownerKey) activeByOwner.set(ownerKey, jobId);
  console.log(`🎹 MIDI transcription ${shortId(jobId)} [${resolvedModel}] — ${audioPath}`);

  // The terminal frame, also handed to `onSettled` for a server-side caller that waits on the job.
  let outcome = { type: 'error', error: 'MIDI transcription ended without a result' };
  const settle = (frame) => { outcome = frame; broadcastSse(job, frame); };
  (async () => {
    try {
      broadcastSse(job, { type: 'progress', stage: 'starting' });
      // MuScriptor's weights live in a gated HF repo (MuScriptor/muscriptor-*),
      // so pass the user's HF token through for the first download to
      // authenticate. Without an accepted license the sidecar 403s and we
      // classify that into a typed gated_repo frame below.
      const env = await hfChildEnv();
      // A cancel can land while the env was resolving (no child to SIGTERM yet)
      // — honor the flag before spawning anything.
      if (job.cancelRequested) {
        console.log(`🛑 MIDI transcription ${shortId(jobId)} cancelled before spawn`);
        settle({ type: 'canceled' });
        return;
      }
      // STAGE: lines become SSE progress frames (and pm2 log lines, so a stuck
      // first-run weight download is visible); onProcess tracks the live child
      // for cancelMidiTranscription's killWithEscalation.
      const run = (input) => runSidecarProcess({
        ...buildMuscriptorArgs({ pythonPath, audioPath: input, outputPath: tempOut, model: resolvedModel }),
        env,
        onProcess: (proc) => { job.process = proc; },
        onStage: (stage, detail, raw) => {
          console.log(`🎹 muscriptor ${raw}`);
          broadcastSse(job, { type: 'progress', stage, detail });
        },
      });
      let result = await run(audioPath);
      if (!job.cancelRequested && !result.ok && /(?:^|\n)AUDIO_DECODE_REQUIRED$/.test(result.stdout?.trimEnd())) {
        broadcastSse(job, { type: 'progress', stage: 'decode-audio' });
        await decodeMidiAudio(audioPath, tempWav, job.decodeController.signal);
        if (!job.cancelRequested) result = await run(tempWav);
      }

      // `job.cancelRequested` covers a cancel that arrived after the child
      // exited cleanly but before the result landed — don't persist it.
      if (result.canceled || job.cancelRequested) {
        console.log(`🛑 MIDI transcription ${shortId(jobId)} cancelled`);
        settle({ type: 'canceled' });
        return;
      }
      // A clean exit isn't enough — require a parsed RESULT line AND a
      // non-empty file on disk before landing the pointer, so a runtime-shape
      // drift can't attach a dangling/empty MIDI file.
      const parsed = result.ok ? parseSidecarResult(result.stdout) : null;
      const wroteFile = (statSync(tempOut, { throwIfNoEntry: false })?.size ?? 0) > 0;
      if (!result.ok || !parsed || !wroteFile) {
        const reason = !result.ok ? result.reason : (!wroteFile ? 'sidecar wrote no MIDI' : 'sidecar returned no result');
        const failure = classifyMidiFailure(reason, resolvedModel);
        // Drop the cached "ready" so the next attempt re-probes and offers the installer.
        if (failure.code === 'MIDI_RUNTIME_VERSION_MISMATCH') invalidateMuscriptorPython();
        const err = new Error(failure.error);
        if (failure.code) err.code = failure.code;
        if (failure.repo) err.repo = failure.repo;
        throw err;
      }

      broadcastSse(job, { type: 'progress', stage: 'importing' });
      // The .mid copy, the row that names it and the discard unlink are one
      // backup-admitted workflow (#9982): a snapshot never dumps a row for a
      // file its copy missed, nor copies a file whose row was just declined.
      const { filename, extra } = await withBackupAssetPublication(async () => {
        const imported = await importFileToDir(tempOut, `${outputName}.mid`, destDir);
        const result = (await onComplete?.({ filename: imported.filename, model: resolvedModel, beatGrid: parsed.beatGrid ?? null })) || {};
        if (result.discarded) await unlink(join(destDir, imported.filename)).catch(() => {});
        return { filename: imported.filename, extra: result };
      });

      // `onComplete` may decline the result (`discarded: true` — e.g. the music
      // video's audio source changed mid-run, so this .mid is of the OLD
      // track). Don't advertise a filename nothing points at: delete the
      // orphaned file and tell the client it was discarded, not "ready".
      if (extra.discarded) {
        console.log(`🗑️ MIDI transcription ${shortId(jobId)} discarded — ${extra.reason || 'stale result'}`);
        settle({ type: 'complete', discarded: true, model: resolvedModel });
        return;
      }

      console.log(`🎹 MIDI transcription ${shortId(jobId)} complete — ${filename}`);
      settle({ type: 'complete', filename, model: resolvedModel, ...extra });
    } catch (err) {
      console.error(`❌ MIDI transcription ${shortId(jobId)} failed: ${err?.message || err}`);
      // Carry the typed gated-repo fields (code/repo) through to the client so
      // it can open the license + token prompt; a plain failure ships as-is.
      const frame = { type: 'error', error: err?.message || String(err) };
      if (err?.code) frame.code = err.code;
      if (err?.repo) frame.repo = err.repo;
      try { await onFailure?.(frame); } catch (error) {
        console.error(`❌ MIDI transcription ${shortId(jobId)} could not record failure: ${error.message}`);
      }
      settle(frame);
    } finally {
      job.settled = true;
      try { onSettled?.(outcome); } catch (err) { console.error(`❌ MIDI transcription ${shortId(jobId)} settle callback failed: ${err.message}`); }
      if (ownerKey && activeByOwner.get(ownerKey) === jobId) activeByOwner.delete(ownerKey);
      await Promise.all([tempOut, tempWav].map((path) => unlink(path).catch(() => {})));
      closeJobAfterDelay(transcriptionJobs, jobId);
    }
  })();

  return { jobId, model: resolvedModel };
}
