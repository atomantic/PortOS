/** Compile or render one local Synth passage off the server's event loop, from restricted source or a compiled DAW score. */
import { once } from 'node:events';
import { closeSync, openSync, writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { DAW_MAX_SECONDS } from '../daw/dawLimits.js';
import { encodeSongSynthWav, renderSongSynth, streamSongSynthWav } from './songSynthEngine.js';
import { checkDawSynthScore } from './songSynthDawScore.js';
import { librarySampleKey } from './songSynthSample.js';
import { validateStudioScore } from './songSynthStudio.js';
import { compileRestrictedSongSynth, LOCAL_SYNTH_MAX_SECONDS, LOCAL_SYNTH_SAMPLE_RATE as sampleRate } from './songSynthRestrictedSource.js';

// A sketch is `{ source }`: restricted source the server compiles, returned as WAV bytes.
// A DAW lane is `{ score, source, maxSeconds, outputPath }`: its compile result, streamed
// to a new WAV file so no length is held in memory. `{ source, compileOnly }` returns
// that compile result for a lane the browser did not compile.
const { source, score, compileOnly, maxSeconds, outputPath, levels = null, intensity = 1 } = workerData;

// A lane's source may be eight times a sketch's, so it gets eight times the operations.
const DAW_COMPILE_LIMITS = { maxSeconds: DAW_MAX_SECONDS, maxOperations: 8 * 4096 };

function check() {
  if (score !== undefined) return checkDawSynthScore(score, source);
  const checked = validateStudioScore(compileRestrictedSongSynth(source), source);
  if (checked.ok && checked.score.seconds > LOCAL_SYNTH_MAX_SECONDS) return { ok: false, error: 'Local arrangement exceeds the sketch duration limit.' };
  return checked;
}

function renderToFile(validated) {
  const seconds = Math.min(validated.seconds, maxSeconds ?? Infinity);
  const file = openSync(outputPath, 'wx');
  try {
    const frames = streamSongSynthWav(validated, {
      sampleRate, seconds, intensity, levels, fadeOut: 0.03,
      onProgress: (done) => parentPort.postMessage({ progress: done }),
      write: (bytes) => {
        for (let offset = 0; offset < bytes.length;) offset += writeSync(file, bytes, offset);
      },
    });
    return frames / sampleRate;
  } finally {
    closeSync(file);
  }
}

async function render() {
  const checked = check();
  if (!checked.ok) throw new Error(checked.error);
  const layers = checked.score.tracks.flatMap((track) => track.layers).filter((layer) => layer.sample?.origin === 'library');
  if (layers.length) {
    const reply = once(parentPort, 'message');
    parentPort.postMessage({ requestSamples: layers.map((layer) => layer.sample) });
    const [samples] = await reply;
    for (const layer of layers) layer.pcm = samples.get(librarySampleKey(layer.sample));
  }
  if (outputPath) {
    parentPort.postMessage({ durationSeconds: renderToFile(checked.score) });
  } else {
    const { left, right } = renderSongSynth(checked.score, { sampleRate, fadeOut: 0.03 });
    const wav = encodeSongSynthWav(left, right, sampleRate);
    parentPort.postMessage({ wav, durationSeconds: left.length / sampleRate }, [wav]);
  }
}

try {
  if (compileOnly) parentPort.postMessage({ score: compileRestrictedSongSynth(source, DAW_COMPILE_LIMITS) });
  else await render();
} catch (error) {
  parentPort.postMessage({ error: String(error?.message || 'The Synth render failed.').slice(0, 400) });
}
