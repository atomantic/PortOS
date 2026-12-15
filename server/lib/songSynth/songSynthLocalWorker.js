/** Compile and render one local Synth passage off the server's event loop. */
import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { encodeSongSynthWav, renderSongSynth } from './songSynthEngine.js';
import { librarySampleKey } from './songSynthSample.js';
import { validateStudioScore } from './songSynthStudio.js';
import { compileRestrictedSongSynth, LOCAL_SYNTH_MAX_SECONDS, LOCAL_SYNTH_SAMPLE_RATE as sampleRate } from './songSynthRestrictedSource.js';

try {
  const checked = validateStudioScore(compileRestrictedSongSynth(workerData), workerData);
  if (!checked.ok) throw new Error(checked.error);
  if (checked.score.seconds > LOCAL_SYNTH_MAX_SECONDS) throw new Error('Local arrangement exceeds the sketch duration limit.');
  const layers = checked.score.tracks.flatMap((track) => track.layers).filter((layer) => layer.sample?.origin === 'library');
  if (layers.length) {
    const reply = once(parentPort, 'message');
    parentPort.postMessage({ requestSamples: layers.map((layer) => layer.sample) });
    const [samples] = await reply;
    for (const layer of layers) layer.pcm = samples.get(librarySampleKey(layer.sample));
  }
  const { left, right } = renderSongSynth(checked.score, { sampleRate, fadeOut: 0.03 });
  const wav = encodeSongSynthWav(left, right, sampleRate);
  parentPort.postMessage({ wav, durationSeconds: left.length / sampleRate }, [wav]);
} catch (error) {
  parentPort.postMessage({ error: String(error?.message || 'The Synth render failed.').slice(0, 400) });
}
