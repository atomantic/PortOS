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
import { closeGeminiWebSession, GEMINI_WEB_TOOLS, geminiRetryWaitBegan, isGeminiBusyRefusal, renderOnGeminiWeb } from '../videoGen/geminiWebDriver.js';

const GEMINI_WEB_MUSIC_TIMEOUT_MS = 15 * 60 * 1000;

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
export async function generateMusicOnGeminiWeb({ prompt, length, instrumentalOnly = false, signal, onActivity, render = renderOnGeminiWeb }) {
  // Checked before the render, which spends a track from the account's plan.
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new ServerError('ffmpeg is required to read the Gemini track', { status: 503, code: 'FFMPEG_MISSING' });
  await ensureDir(PATHS.music);
  const id = randomUUID();
  const filename = `music-gen-${id}.wav`;
  const outputPath = join(PATHS.music, filename);
  const downloadPath = join(PATHS.music, `.gemini-${id}.download`);
  const session = {};
  console.log(`🎼 Generating music [gemini-web/${length || 'default'}]${instrumentalOnly ? ' instrumental' : ''}`);
  try {
    const { chatUrl } = await runWithTransientRetry(() => render({
      tool: GEMINI_WEB_TOOLS.music,
      prompt,
      choices: geminiMusicChoices({ length, instrumentalOnly }),
      outputPath: downloadPath,
      deadline: Date.now() + GEMINI_WEB_MUSIC_TIMEOUT_MS,
      session,
      signal,
      // Every poll counts as activity, so the queue's idle watchdog waits out a long render.
      onPhase: () => onActivity?.(),
    }), {
      signal,
      isTransient: isGeminiBusyRefusal,
      onRetryWait: (wait) => {
        if (geminiRetryWaitBegan(wait)) {
          console.log(`🔁 Gemini busy: music retry ${wait.retry} of ${wait.retries} in ${formatRetryWait(wait.remainingMs)}`);
        }
        onActivity?.();
      },
    });
    await extractAudio(ffmpeg, downloadPath, outputPath, signal);
    return { filename, durationSec: await probeVideoDuration(outputPath), geminiChatUrl: chatUrl };
  } catch (err) {
    await discard(outputPath);
    throw err;
  } finally {
    await discard(downloadPath);
    await closeGeminiWebSession(session);
  }
}
