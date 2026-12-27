/** Process ordered speech packets in a worker and attach audio-clock timestamps to copied ARKit frames. */
import { createVoiceRigResampler } from './voiceRigResampler.js';
import { CALLABLE_ARKIT_NAMES } from './voiceRigCallablePose.js';

const FRAME_S = .04;

// The runtime is an owned wrapper around the audited optional dependency; the
// worker owns its state, and a new epoch resets before accepting any PCM.
export function createVoiceRigCallableProcessor(runtime) {
  let epoch;
  let rate;
  let start;
  let expectedAt;
  let frameIndex = 0;
  let resample;
  return async ({ epoch: nextEpoch, at, rate: nextRate, samples }) => {
    if (!Number.isSafeInteger(nextEpoch) || !Number.isFinite(at) || !(samples instanceof Float32Array)
      || !samples.length || !Number.isInteger(nextRate) || samples.length > nextRate * .081
      || !samples.every(Number.isFinite)) throw new Error('Invalid speech packet');
    if (nextEpoch !== epoch) {
      await runtime.reset();
      epoch = nextEpoch;
      rate = nextRate;
      start = expectedAt = at;
      frameIndex = 0;
      resample = createVoiceRigResampler(rate);
    }
    if (rate !== nextRate || Math.abs(expectedAt - at) > 1 / rate + .000001) throw new Error('Speech clock discontinuity');
    expectedAt += samples.length / rate;
    const processed = await runtime.process(resample(samples));
    if (!Array.isArray(processed) || processed.length > 8) throw new Error('Invalid speech model output');
    return processed.map(frame => {
      if (!(frame instanceof Float32Array) || frame.length !== 118 || !frame.every(Number.isFinite)) throw new Error('Invalid speech model frame');
      const weights = runtime.convert(frame);
      if (weights?.length !== CALLABLE_ARKIT_NAMES.length || !weights.every(Number.isFinite)) throw new Error('Invalid mouth model output');
      // The ARKit converter reuses a Float32Array across frames.
      return { at: start + frameIndex++ * FRAME_S, weights: Float32Array.from(weights) };
    });
  };
}
