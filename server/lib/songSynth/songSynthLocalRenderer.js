/** Bounded local Synth rendering for server-side sketches and DAW bounces, one render at a time. */
import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { createFileWriteQueue } from '../fileWriteQueue.js';
import { LOCAL_SYNTH_MAX_SOURCE_BYTES, LOCAL_SYNTH_MAX_SECONDS, LOCAL_SYNTH_SAMPLE_RATE as sampleRate } from './songSynthRestrictedSource.js';

import { librarySampleKey, LIBRARY_SAMPLE_SECONDS, SYNTH_SAMPLE_TOTAL_FRAMES } from './songSynthSample.js';

async function loadLibrarySamples(requests, signal) {
  const { loadSynthLibraryAudio } = await import('./songSynthLibraryAudio.js');
  const samples = new Map();
  let remaining = SYNTH_SAMPLE_TOTAL_FRAMES;
  for (const sample of requests) {
    const key = librarySampleKey(sample);
    if (samples.has(key)) continue;
    const pcm = await loadSynthLibraryAudio(sample, { signal, maxFrames: Math.min(remaining, LIBRARY_SAMPLE_SECONDS * sampleRate) });
    remaining -= pcm.length;
    samples.set(key, pcm);
  }
  return samples;
}

// A render fails after this long without finishing or reporting progress. A
// streamed DAW render reports every few seconds of audio, so it may run longer.
const RENDER_IDLE_MS = 30_000;
const WAV_HEADER_BYTES = 44;
const MAX_SKETCH_WAV_BYTES = WAV_HEADER_BYTES + LOCAL_SYNTH_MAX_SECONDS * sampleRate * 4;
const wavSeconds = (bytes) => (bytes - WAV_HEADER_BYTES) / (sampleRate * 4);

// Renders run one at a time, in the order they were asked for.
const queueRender = createFileWriteQueue();

/**
 * Run `task` in its turn. A caller whose `signal` aborts while it waits stops
 * waiting at once; its turn still comes and does nothing, so the renders
 * queued after it keep their order and never overlap.
 */
function queued(signal, task) {
  if (!signal) return queueRender(task);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    queueRender(() => {
      signal.removeEventListener('abort', abort);
      return signal.aborted ? undefined : task();
    }).then(resolve, reject);
  });
}

/**
 * Run the worker for `workerData` and resolve with its result message once
 * `accept(message)` returns the value to resolve with (or throws to reject).
 */
async function runWorker(workerData, { signal, onProgress, accept, task = 'render' }) {
  let worker;
  let timer;
  let cancel;
  let pendingSamples;
  const decode = new AbortController();
  try {
    signal?.throwIfAborted();
    worker = new Worker(new URL('./songSynthLocalWorker.js', import.meta.url), {
      workerData,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    });
    return await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error(`The local Synth ${task} timed out. Use a shorter or simpler song.`)), RENDER_IDLE_MS);
      };
      arm();
      // The worker exits right after its result, which may still be checked.
      let answered = false;
      worker.once('error', () => { if (!answered) reject(new Error(`The local Synth ${task} worker failed.`)); });
      worker.once('exit', () => { if (!answered) reject(new Error(`The local Synth ${task} worker stopped before returning a result.`)); });
      worker.on('message', (message) => {
        if (message.requestSamples) {
          pendingSamples = loadLibrarySamples(message.requestSamples, decode.signal).then((samples) => {
            if (!decode.signal.aborted) worker.postMessage(samples, [...samples.values()].map((pcm) => pcm.buffer));
          }).catch(reject);
          return;
        }
        if (typeof message.progress === 'number') {
          arm();
          try { onProgress?.(message.progress); } catch (error) { reject(error); }
          return;
        }
        answered = true;
        clearTimeout(timer);
        if (message.error) {
          reject(new Error(message.error));
          return;
        }
        Promise.resolve().then(() => accept(message)).then(resolve, reject);
      });
    });
  } finally {
    decode.abort();
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    if (worker) await worker.terminate();
    await pendingSamples;
  }
}

/** Compile and render a Daily Synth Sketch's restricted source, at most 90 seconds, as WAV bytes. */
export async function renderLocalSongSynth(source, { signal } = {}) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > LOCAL_SYNTH_MAX_SOURCE_BYTES) {
    throw new Error(`Provide PortOS Synth source up to ${LOCAL_SYNTH_MAX_SOURCE_BYTES / 1024} KiB.`);
  }
  return queued(signal, () => runWorker({ source }, {
    signal,
    accept: ({ wav, durationSeconds }) => {
      if (!(wav instanceof ArrayBuffer) || wav.byteLength <= WAV_HEADER_BYTES || wav.byteLength > MAX_SKETCH_WAV_BYTES
        || durationSeconds !== wavSeconds(wav.byteLength)) {
        throw new Error('The local Synth render returned invalid audio.');
      }
      return { wav: Buffer.from(wav), durationSeconds, sampleRate };
    },
  }));
}

/**
 * Compile a DAW Synth lane's source, when it stays in the restricted subset,
 * to the raw score the browser would send. Source is interpreted, never run,
 * and in the worker, because dense notation can expand for as long as the
 * worker's time limit allows. A compile does not wait for a running render.
 */
export function compileDawSynthSource(source) {
  return runWorker({ source, compileOnly: true }, { task: 'compile', accept: ({ score }) => score });
}

/**
 * Render a DAW Synth lane from its compiled score (`score`, the raw compile
 * result) and the lane `source`, whose studio line the score is
 * checked with as the browser checks it. Writes one pass from bar 1, cut at
 * `maxSeconds` when given, as a new 16-bit WAV at `outputPath`.
 * `onProgress(seconds)` reports the audio rendered so far.
 */
export async function renderDawSynthScore({ score, source, maxSeconds, outputPath, levels = null, intensity = 1 }, { signal, onProgress } = {}) {
  return queued(signal, () => runWorker({ score, source, maxSeconds, outputPath, levels, intensity }, {
    signal,
    onProgress,
    accept: async ({ durationSeconds }) => {
      const { size } = await stat(outputPath);
      if (!(durationSeconds > 0) || size <= WAV_HEADER_BYTES || durationSeconds !== wavSeconds(size)) {
        throw new Error('The local Synth render returned invalid audio.');
      }
      return { durationSeconds, sampleRate };
    },
  }));
}
