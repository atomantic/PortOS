/** Compile and render one local Synth passage off the server's event loop. */
import { parentPort, workerData } from 'node:worker_threads';
import { encodeSongSynthWav, renderSongSynth } from './songSynthEngine.js';
import { validateSongSynthScore } from './songSynthScore.js';
import { compileRestrictedSongSynth, LOCAL_SYNTH_SAMPLE_RATE as sampleRate } from './songSynthRestrictedSource.js';

try {
  const checked = validateSongSynthScore(compileRestrictedSongSynth(workerData));
  if (!checked.ok) throw new Error(checked.error);
  const { left, right } = renderSongSynth(checked.score, { sampleRate, fadeOut: 0.03 });
  const wav = encodeSongSynthWav(left, right, sampleRate);
  parentPort.postMessage({ wav, durationSeconds: left.length / sampleRate }, [wav]);
} catch (error) {
  parentPort.postMessage({ error: String(error?.message || 'The Synth render failed.').slice(0, 400) });
}
