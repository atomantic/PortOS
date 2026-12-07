/**
 * Music Gen: the Gemini app's "Create music" tool at gemini.google.com.
 *
 * There is no Gemini API on this route: geminiWebDriver.js works the signed-in PortOS
 * Browser, as it does for the Gemini Omni video lane, and each track counts against that
 * Google account's plan. The message (caption and lyric sheet, composed by
 * composeMusicMessage in pipeline/musicGen.js) reaches Gemini as written. Gemini delivers the track as an MP4 (cover art over the audio); its audio
 * stream lands in the music library as a WAV, like every local engine's output.
 */
import { randomUUID } from 'crypto';
import { unlink } from 'fs/promises';
import { join } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { formatRetryWait, runWithTransientRetry } from '../../lib/provider/providerTransientRetry.js';
import { closeGeminiWebSession, GEMINI_WEB_TOOLS, geminiRetryWaitBegan, isGeminiBusyRefusal, isGeminiStuckTimeout, renderOnGeminiWeb } from '../videoGen/geminiWebDriver.js';

const GEMINI_WEB_MUSIC_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_STUCK_RETRIES = 1;
export const MAX_STUCK_RETRIES = 2;

export function normalizeStuckRetries(value) {
  if (value === undefined || value === null) return DEFAULT_STUCK_RETRIES;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_STUCK_RETRIES;
  return Math.max(0, Math.min(MAX_STUCK_RETRIES, Math.trunc(parsed)));
}

// The page reports no render progress, so the meter's render stretch is an estimate that
// approaches, but never reaches, its ceiling; it rests near it if a render runs long.
const RENDER_METER_FLOOR = 0.2;
const RENDER_METER_SPAN = 0.7;
const RENDER_METER_SCALE_MS = 2 * 60 * 1000;

// Each driver phase's place on the job's meter and the line the queue shows beside it.
const PHASE_STATUS = {
  open: { progress: 0.03, message: 'Opening Gemini in the PortOS Browser…' },
  send: { progress: 0.15, message: 'Sending the prompt to Gemini…' },
  fetch: { progress: 0.95, message: 'Downloading the track…' },
};

function reportPhase(onProgress, name, sentAtMs, attempt = 1, maxAttempts = 1) {
  const status = PHASE_STATUS[name] || {
    message: attempt > 1 ? `Gemini is rendering (attempt ${attempt} of ${maxAttempts})…` : 'Gemini is rendering…',
    progress: RENDER_METER_FLOOR + RENDER_METER_SPAN * (1 - Math.exp(-(Date.now() - sentAtMs) / RENDER_METER_SCALE_MS)),
  };
  onProgress?.({ progress: status.progress, step: 0, totalSteps: 1, message: status.message });
}

function reportRetryWait(onProgress, { retry, retries, remainingMs }) {
  const message = `Gemini is busy. Trying again in ${formatRetryWait(remainingMs)} (retry ${retry} of ${retries})…`;
  onProgress?.({
    progress: PHASE_STATUS.open.progress,
    step: 0,
    totalSteps: 1,
    message,
    retry: { attempt: retry, of: retries, inMs: remainingMs, reason: 'busy' },
  });
}

/** The composer menus a render sets. A fresh composer forgets them, so each render sets its own. */
export const geminiMusicChoices = ({ length, instrumentalOnly }) => [
  ...(length ? [{ button: 'Length', choice: length }] : []),
  ...(instrumentalOnly ? [{ button: 'Vocals', choice: 'Instrumental' }] : []),
];

const discard = (path) => unlink(path).catch((error) => { if (error.code !== 'ENOENT') maintenance.markCurrentUnsettled(); });

async function extractAudio(bin, sourcePath, outputPath, signal) {
  const result = await runFfmpegProcess({
    bin, signal, label: 'gemini-music',
    args: ['-v', 'error', '-i', sourcePath, '-vn', '-c:a', 'pcm_s16le', '-y', outputPath],
  });
  if (!result.ok) {
    throw new ServerError(`Could not read the audio of the Gemini track: ${result.reason}`, { status: 502, code: 'GEMINI_WEB_DOWNLOAD_FAILED' });
  }
}

/**
 * @returns {Promise<{ filename: string, durationSec: number|null, geminiChatUrl: string }>}
 */
export async function generateMusicOnGeminiWeb({
  prompt, length, instrumentalOnly = false, stuckRetries, signal, onActivity, onProgress,
  render = renderOnGeminiWeb, timeoutMs = GEMINI_WEB_MUSIC_TIMEOUT_MS,
}) {
  // Checked before the render, which spends a track from the account's plan.
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new ServerError('ffmpeg is required to read the Gemini track', { status: 503, code: 'FFMPEG_MISSING' });
  await ensureDir(PATHS.music);
  const id = randomUUID();
  const filename = `music-gen-${id}.wav`;
  const outputPath = join(PATHS.music, filename);
  const downloadPath = join(PATHS.music, `.gemini-${id}.download`);
  const maxRetries = normalizeStuckRetries(stuckRetries);
  const maxAttempts = 1 + maxRetries;
  const timeoutMin = Math.max(1, Math.round(timeoutMs / 60_000));
  const stuckAttempts = [];
  console.log(`🎼 Generating music [gemini-web/${length || 'default'}]${instrumentalOnly ? ' instrumental' : ''}`);
  try {
    let chatUrl = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) throw new ServerError('Canceled', { status: 499, code: 'GEMINI_WEB_CANCELED' });
      const session = {};
      let sentAtMs = Date.now();
      try {
        const rendered = await runWithTransientRetry(() => render({
          tool: GEMINI_WEB_TOOLS.music,
          prompt,
          choices: geminiMusicChoices({ length, instrumentalOnly }),
          outputPath: downloadPath,
          deadline: Date.now() + timeoutMs,
          session,
          signal,
          stopOnStuck: maxRetries > 0,
          // Every poll counts as activity, so the queue's idle watchdog waits out a long render.
          onPhase: (name) => {
            if (name === 'send') sentAtMs = Date.now();
            reportPhase(onProgress, name, sentAtMs, attempt, maxAttempts);
            onActivity?.();
          },
        }), {
          signal,
          isTransient: isGeminiBusyRefusal,
          onRetryWait: (wait) => {
            if (geminiRetryWaitBegan(wait)) {
              console.log(`🔁 Gemini busy: music retry ${wait.retry} of ${wait.retries} in ${formatRetryWait(wait.remainingMs)}`);
            }
            reportRetryWait(onProgress, wait);
            onActivity?.();
          },
        });
        chatUrl = rendered.chatUrl;
        break;
      } catch (err) {
        if (!isGeminiStuckTimeout(err) || maxRetries === 0) throw err;
        const stopped = Boolean(err.context?.stopped);
        stuckAttempts.push({ attempt, stopped });
        if (attempt < maxAttempts) {
          if (signal?.aborted) throw new ServerError('Canceled', { status: 499, code: 'GEMINI_WEB_CANCELED' });
          const action = stopped ? 'stopped and retrying' : 'starting fresh chat and retrying';
          onProgress?.({
            progress: PHASE_STATUS.open.progress,
            step: 0,
            totalSteps: 1,
            message: `Gemini stuck after ${timeoutMin} min: ${action} (attempt ${attempt + 1} of ${maxAttempts})…`,
          });
          console.log(`🔁 Gemini music stuck on attempt ${attempt} of ${maxAttempts} (${stopped ? 'stopped' : 'no Stop button'}); retrying`);
          onActivity?.();
          continue;
        }
        const detail = stuckAttempts.map((entry) => `attempt ${entry.attempt}: ${entry.stopped ? 'stopped' : 'not stopped'}`).join('; ');
        throw new ServerError(
          `Gemini music render stayed stuck after ${maxAttempts} attempts (${detail}).`,
          { status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true, attempts: maxAttempts, stuckAttempts } },
        );
      } finally {
        await closeGeminiWebSession(session);
      }
    }
    await extractAudio(ffmpeg, downloadPath, outputPath, signal);
    return { filename, durationSec: await probeVideoDuration(outputPath), geminiChatUrl: chatUrl };
  } catch (err) {
    await discard(outputPath);
    throw err;
  } finally {
    await discard(downloadPath);
  }
}
