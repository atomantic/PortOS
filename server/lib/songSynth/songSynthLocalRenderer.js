/** Bounded local Synth rendering for server-side draft workflows. */
import { Worker } from 'node:worker_threads';
import { LOCAL_SYNTH_MAX_SOURCE_BYTES, LOCAL_SYNTH_MAX_SECONDS, LOCAL_SYNTH_SAMPLE_RATE as sampleRate } from './songSynthRestrictedSource.js';

const RENDER_TIMEOUT_MS = 30_000;
const MAX_WAV_BYTES = 44 + LOCAL_SYNTH_MAX_SECONDS * sampleRate * 4;
let busy = false;

export async function renderLocalSongSynth(source, { signal } = {}) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > LOCAL_SYNTH_MAX_SOURCE_BYTES) {
    throw new Error(`Provide PortOS Synth source up to ${LOCAL_SYNTH_MAX_SOURCE_BYTES / 1024} KiB.`);
  }
  signal?.throwIfAborted();
  if (busy) throw new Error('A local Synth sketch is already rendering. Try again after it finishes.');
  busy = true;
  let worker;
  let timer;
  let cancel;
  try {
    worker = new Worker(new URL('./songSynthLocalWorker.js', import.meta.url), {
      workerData: source,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    });
    return await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      timer = setTimeout(() => reject(new Error('The local Synth render timed out. Use a shorter or simpler sketch.')), RENDER_TIMEOUT_MS);
      worker.once('error', () => reject(new Error('The local Synth render worker failed.')));
      worker.once('exit', () => reject(new Error('The local Synth render worker stopped before returning audio.')));
      worker.once('message', ({ wav, durationSeconds, error }) => {
        if (error) {
          reject(new Error(error));
        } else if (!(wav instanceof ArrayBuffer) || wav.byteLength <= 44 || wav.byteLength > MAX_WAV_BYTES
          || durationSeconds !== (wav.byteLength - 44) / (sampleRate * 4)) {
          reject(new Error('The local Synth render returned invalid audio.'));
        } else {
          resolve({ wav: Buffer.from(wav), durationSeconds, sampleRate });
        }
      });
    });
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    try {
      if (worker) await worker.terminate();
    } finally {
      busy = false;
    }
  }
}
