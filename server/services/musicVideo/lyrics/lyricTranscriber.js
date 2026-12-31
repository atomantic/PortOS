/**
 * Speech-to-text for Music Video lyric alignment.
 *
 * Voice chat's STT is off by default (the browser does it) and its whisper
 * model is `base.en`, which is too weak for a sung vocal. Alignment therefore
 * brings its own runner and works with voice off:
 *
 *   1. `whisper-cli` on PATH → one-shot run over each requested audio window with a
 *      music-grade model (large-v3-turbo), word timestamps from its `-ojf`
 *      JSON. Phrase-window orchestration lives in lyricAlign.js.
 *   2. The configured voice STT endpoint, when something answers there.
 *   3. `whisper-server` on PATH → a temporary loopback server on a free port
 *      with the music-grade model, stopped when the alignment finishes.
 *   4. None of these → 503 that says how Voice setup installs whisper.cpp.
 *
 * The model downloads on the first alignment that needs it (a user click or
 * an autopilot run the user started — never at boot) into the same folder
 * voice uses, through a `.partial` file renamed into place when complete.
 *
 * A transcriber is `{ kind, transcribe(wav, { startSec, endSec, prompt }), release() }`
 * where `transcribe` returns words on the SONG clock.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ServerError } from '../../../lib/errorHandler.js';
import { spawn } from '../../../lib/childProcess.js';
import { whichFirst } from '../../../lib/processEnv.js';
import { runStreamingCommand } from '../../../lib/streamingSpawn.js';
import { streamResumableDownload } from '../../../lib/downloadPreflight.js';
import { fetchWithTimeout } from '../../../lib/fetchWithTimeout.js';
import { killWithEscalation } from '../../../lib/killWithEscalation.js';
import { newLocalServerKey } from '../../../lib/localServerKeyToken.js';
import { whisperRequestPathArgs } from '../../../lib/voice/whisperRequestPath.js';
import {
  inspectVoiceAssetAsync,
  isVoiceAssetUsable,
  pinnedVoiceModelSha256,
  whisperModelUrl,
  writeVoiceAssetReceipt,
} from '../../../lib/voice/modelAssets.js';
import { expandHome } from '../../../lib/paths.js';
import { getVoiceConfig } from '../../voice/config.js';
import { transcribe as sttTranscribe } from '../../voice/stt.js';
import {
  explainSttFailure,
  lyricAlignChunkSec,
  mergeChunkWords,
  parseWhisperCliWords,
  parseWhisperDtwWords,
  planAudioChunks,
  sliceWav,
  wavDurationSec,
} from './lyricAlignCore.js';

export const ALIGN_MODEL_FILE = 'ggml-large-v3-turbo.bin';
export const ALIGN_MODEL_URL = whisperModelUrl(ALIGN_MODEL_FILE);
export const ALIGN_MODEL_SHA256 = pinnedVoiceModelSha256(ALIGN_MODEL_FILE);
const alignModelDir = () => join(homedir(), '.portos', 'voice', 'models');

// Homebrew's whisper-cpp ships `whisper-cli`; older builds named it `whisper-cpp`.
const WHISPER_CLI_NAMES = ['whisper-cli', 'whisper-cpp'];
const CLI_TIMEOUT_MS = 15 * 60 * 1000;
const SERVER_BOOT_MS = 90_000;
const ENDPOINT_PROBE_MS = 1500;

// Voice setup installs whisper.cpp, and only while Voice is on.
const WHISPER_MISSING_MESSAGE = 'This needs whisper.cpp, and PortOS did not find it on this machine. '
  + 'PortOS can install it: open Settings → Voice, turn on Enable voice mode, set STT engine to Whisper (on this computer) '
  + 'and choose Save & Reconcile. Then try again. You can turn Voice off again afterwards.';

let modelDownload = null;
// Callers sharing the one in-flight download each watch its progress.
const modelDownloadListeners = new Set();

async function downloadAlignmentModel(target, {
  download = streamResumableDownload,
  expectedSha256 = ALIGN_MODEL_SHA256,
  writeReceipt = writeVoiceAssetReceipt,
} = {}) {
  console.log(`⬇️ Downloading whisper alignment model ${ALIGN_MODEL_FILE} (about 1.6 GB, first alignment only)`);
  let lastDecile = -1;
  await download({
    url: ALIGN_MODEL_URL,
    destPath: target,
    expectedSha256,
    onBytes: (received, total) => {
      if (!(total > 0)) return;
      for (const listener of modelDownloadListeners) listener({ received, total, percent: Math.round((received / total) * 100) });
      const decile = Math.floor((received / total) * 10);
      if (decile === lastDecile) return;
      lastDecile = decile;
      console.log(`⬇️ Whisper alignment model ${decile * 10}% (${Math.round(received / 1e6)} of ${Math.round(total / 1e6)} MB)`);
    },
  });
  await writeReceipt('whisper', target);
  console.log(`✅ Whisper alignment model ready at ${target}`);
}

/**
 * Path of a music-grade whisper model, downloading large-v3-turbo on first
 * use. A `large` model the voice settings already point at is used as is.
 * Concurrent callers share one download.
 */
export async function ensureAlignmentModel({
  configuredModelPath = null,
  modelDir = alignModelDir(),
  download,
  expectedSha256 = ALIGN_MODEL_SHA256,
  inspect = inspectVoiceAssetAsync,
  writeReceipt = writeVoiceAssetReceipt,
  onDownloadProgress = null,
} = {}) {
  const target = join(modelDir, ALIGN_MODEL_FILE);
  if (isVoiceAssetUsable((await inspect('whisper', target)).state)) return target;
  if (
    configuredModelPath
    && /large/i.test(basename(configuredModelPath))
    && isVoiceAssetUsable((await inspect('whisper', configuredModelPath)).state)
  ) {
    return configuredModelPath;
  }
  if (!modelDownload) {
    modelDownload = downloadAlignmentModel(target, { download, expectedSha256, writeReceipt })
      .finally(() => { modelDownload = null; });
  }
  if (onDownloadProgress) modelDownloadListeners.add(onDownloadProgress);
  try {
    await modelDownload;
  } catch (err) {
    console.error(`❌ Whisper alignment model download failed: ${err.message}`);
    throw new ServerError(`Could not download the whisper alignment model: ${err.message}`, { status: 502, code: 'LYRIC_ALIGN_MODEL_DOWNLOAD_FAILED' });
  } finally {
    if (onDownloadProgress) modelDownloadListeners.delete(onDownloadProgress);
  }
  return target;
}

/** whisper-cli argv for one WAV file; JSON lands at `${outBase}.json`. */
function whisperCliArgs({ modelPath, wavPath, outBase, language = 'en', prompt = '', dtw = false }) {
  const args = ['-m', modelPath, '-f', wavPath, '-l', language, '-ml', '1', '-sow', '-ojf', '-of', outBase, '-np'];
  if (dtw) args.push('-dtw', 'large.v3.turbo', '-nfa');
  if (prompt) args.push('--prompt', prompt);
  return args;
}

function regionOf(wav, { startSec, endSec } = {}) {
  const duration = wavDurationSec(wav);
  if (!(duration > 0)) {
    throw new ServerError('Could not read the decoded vocal.', { status: 422, code: 'LYRIC_ALIGN_DECODE_FAILED' });
  }
  const start = Math.max(0, startSec || 0);
  const end = Math.min(duration, endSec ?? duration);
  if (!(end > start)) {
    throw new ServerError('That lyric line has no audio window to align.', { status: 422, code: 'LYRIC_ALIGN_NO_WINDOW' });
  }
  return { startSec: start, endSec: end, whole: start === 0 && end === duration };
}

/** One-shot whisper-cli transcriber. */
function createCliTranscriber({ bin, modelPath, language = 'en', dtw = false, run = runStreamingCommand }) {
  return {
    kind: 'whisper-cli',
    async transcribe(wav, { startSec, endSec, prompt = '', isCancelled, signal } = {}) {
      const region = regionOf(wav, { startSec, endSec });
      const dir = await mkdtemp(join(tmpdir(), 'lyric-align-cli-'));
      try {
        const wavPath = join(dir, 'audio.wav');
        const outBase = join(dir, 'words');
        await writeFile(wavPath, region.whole ? wav : sliceWav(wav, region.startSec, region.endSec));
        const result = await run(bin, whisperCliArgs({ modelPath, wavPath, outBase, language, prompt, dtw }), null, { timeoutMs: CLI_TIMEOUT_MS, isCancelled: isCancelled || signal ? () => Boolean(isCancelled?.() || signal?.aborted) : undefined });
        if (!result?.success) {
          console.error(`❌ whisper-cli failed: ${result?.error || 'unknown error'}`);
          throw new ServerError(`whisper-cli could not transcribe the song: ${result?.error || 'unknown error'}`, { status: 502, code: 'LYRIC_ALIGN_WHISPER_FAILED' });
        }
        const raw = await readFile(`${outBase}.json`, 'utf8').catch(() => null);
        const parsed = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;
        if (!parsed) {
          throw new ServerError('whisper-cli wrote no readable word timings.', { status: 502, code: 'LYRIC_ALIGN_WHISPER_FAILED' });
        }
        return (dtw ? parseWhisperDtwWords(parsed) : parseWhisperCliWords(parsed)).map((word) => ({
          ...word,
          startSec: word.startSec + region.startSec,
          endSec: word.endSec + region.startSec,
        }));
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
    release: async () => {},
  };
}

/**
 * Transcriber over a whisper.cpp HTTP server (the voice endpoint or a
 * temporary one): the region is chunked so each request fits the STT timeout.
 */
function createEndpointTranscriber({ endpoint = null, kind = 'stt-endpoint', transcribe = sttTranscribe, release = async () => {} }) {
  return {
    kind,
    async transcribe(wav, { startSec, endSec, prompt = '', isCancelled, signal } = {}) {
      const region = regionOf(wav, { startSec, endSec });
      const chunks = planAudioChunks(region.endSec - region.startSec, { chunkSec: lyricAlignChunkSec() }).map((chunk) => ({
        startSec: region.startSec + chunk.startSec,
        endSec: region.startSec + chunk.endSec,
      }));
      console.log(`🎤 Aligning lyric words (${chunks.length} whisper ${chunks.length === 1 ? 'chunk' : 'chunks'} via ${kind})`);
      const results = [];
      for (const chunk of chunks) {
        if (isCancelled?.() || signal?.aborted) throw Object.assign(new Error('cancelled'), { canceled: true });
        let result;
        try {
          result = await transcribe(sliceWav(wav, chunk.startSec, chunk.endSec), {
            verbose: true,
            mimeType: 'audio/wav',
            filename: 'lyric-align.wav',
            prompt,
            signal,
            ...(endpoint ? { endpoint } : {}),
          });
        } catch (err) {
          console.error(`❌ Lyric alignment speech-to-text failed: ${err.message}`);
          throw new ServerError(explainSttFailure(err), { status: 503, code: 'LYRIC_ALIGN_STT_UNAVAILABLE' });
        }
        results.push({
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          words: (result?.words || []).map((word) => ({ text: word.text, startSec: word.startSec, endSec: word.endSec })),
        });
      }
      return mergeChunkWords(results);
    },
    release,
  };
}

/** True when anything answers HTTP at the endpoint (any status = bound). */
async function probeSttEndpoint(endpoint) {
  if (!endpoint) return false;
  return fetchWithTimeout(`${String(endpoint).replace(/\/+$/, '')}/`, { method: 'GET' }, ENDPOINT_PROBE_MS)
    .then(() => true)
    .catch(() => false);
}

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Start a private whisper-server for this alignment; resolves `{ endpoint, stop }`. */
export async function startTemporaryWhisperServer({ bin, modelPath }) {
  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const requestPath = await whisperRequestPathArgs(bin, newLocalServerKey());
  const endpoint = `${origin}${requestPath[1] || ''}`;
  const child = spawn(bin, ['--host', '127.0.0.1', '--port', String(port), '--model', modelPath, ...requestPath], { stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', (err) => {
    exited = true;
    console.error(`❌ Temporary whisper-server failed: ${err.message}`);
  });
  const stop = async () => {
    if (exited) return;
    killWithEscalation(child, { label: 'temporary whisper-server', stillRunning: () => !exited });
  };
  const deadline = Date.now() + SERVER_BOOT_MS;
  while (Date.now() < deadline && !exited) {
    if (await probeSttEndpoint(endpoint)) {
      console.log(`🎙️ Temporary whisper-server up on ${origin} for lyric alignment`);
      return { endpoint, stop };
    }
    await delay(300);
  }
  await stop();
  throw new ServerError('The temporary whisper server did not start. Update whisper.cpp (on a Mac: Settings → Software, in the Homebrew list), then try again.', { status: 503, code: 'LYRIC_ALIGN_STT_UNAVAILABLE' });
}

async function firstOnPath(names, which) {
  for (const name of names) {
    const found = await which(name);
    if (found) return found;
  }
  return null;
}

/**
 * Pick the runner for this alignment (see the module header for the order).
 * Every dependency is injectable so selection is testable without binaries.
 */
export async function resolveAlignmentTranscriber(deps = {}) {
  const {
    which = whichFirst,
    voiceConfig = getVoiceConfig,
    probeEndpoint = probeSttEndpoint,
    ensureModel = ensureAlignmentModel,
    runCommand = runStreamingCommand,
    startServer = startTemporaryWhisperServer,
    transcribe = sttTranscribe,
    onDownloadProgress = null,
    requireDtw = false,
  } = deps;
  const cfg = await voiceConfig().catch(() => null);
  const language = cfg?.stt?.language || 'en';
  const configuredModelPath = cfg?.stt?.modelPath ? expandHome(cfg.stt.modelPath) : null;

  const cli = await firstOnPath(WHISPER_CLI_NAMES, which);
  if (cli) {
    const modelPath = await ensureModel({ configuredModelPath: requireDtw ? null : configuredModelPath, onDownloadProgress });
    return createCliTranscriber({ bin: cli, modelPath, language, dtw: requireDtw, run: runCommand });
  }
  if (requireDtw) throw new ServerError(WHISPER_MISSING_MESSAGE, { status: 503, code: 'LYRIC_VERIFY_DTW_UNAVAILABLE' });
  const endpoint = cfg?.stt?.endpoint || null;
  if (endpoint && await probeEndpoint(endpoint)) {
    return createEndpointTranscriber({ endpoint, kind: 'stt-endpoint', transcribe });
  }
  const serverBin = await which('whisper-server');
  if (serverBin) {
    const modelPath = await ensureModel({ configuredModelPath, onDownloadProgress });
    const server = await startServer({ bin: serverBin, modelPath });
    return createEndpointTranscriber({ endpoint: server.endpoint, kind: 'whisper-server', transcribe, release: server.stop });
  }
  throw new ServerError(WHISPER_MISSING_MESSAGE, { status: 503, code: 'LYRIC_ALIGN_STT_UNAVAILABLE' });
}
