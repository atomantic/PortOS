/** Define bounded return effect controls and synthesize the shared stereo reverb impulse. */

export const DAW_MAX_RETURNS = 4;
export const DAW_DELAY_BEATS = [0.125, 0.25, 0.5, 0.75, 1];
export const DAW_RETURN_PARAMETERS = {
  reverb: {
    decaySec: { label: 'Decay (s)', min: 0.2, max: 10, initial: 1.8, step: 0.1 },
    predelaySec: { label: 'Pre-delay (s)', min: 0, max: 0.25, initial: 0.02, step: 0.005 },
    dampHz: { label: 'Damping (Hz)', min: 500, max: 16000, initial: 6000, step: 100 },
    lowcutHz: { label: 'Low cut (Hz)', min: 20, max: 1000, initial: 120, step: 10 },
  },
  delay: {
    timeSec: { label: 'Time (s)', min: 0.01, max: 2, initial: 0.25, step: 0.005 },
    feedback: { label: 'Feedback', min: 0, max: 0.92, initial: 0.35, step: 0.01 },
    toneHz: { label: 'Tone (Hz)', min: 500, max: 16000, initial: 6000, step: 100 },
  },
};

export const delaySamples = ({ timeSec, beats }, bpm, rate) => Math.round((beats ? beats * 60 / bpm : timeSec) * rate);
const reverbSamples = ({ predelaySec, decaySec }, rate) => Math.round(predelaySec * rate) + Math.round(decaySec * rate);

export function returnTailSamples(effect, bpm, rate) {
  if (effect.kind === 'reverb') return reverbSamples(effect, rate) - 1;
  // A short guard interval lets the delay tone filter decay after the last echo.
  return delaySamples(effect, bpm, rate) * delayRepeats(effect.feedback) + Math.ceil(0.03 * rate);
}

export function delayRepeats(feedback) {
  // The first repeat has unity gain. Stop before the first echo below -80 dB.
  return feedback ? Math.max(1, Math.ceil(Math.log(0.0001) / Math.log(feedback))) : 1;
}

const delayLimits = DAW_RETURN_PARAMETERS.delay;
export const DAW_MAX_RETURN_TAIL_SEC = Math.ceil(DAW_MAX_RETURNS
  * (delayLimits.timeSec.max * delayRepeats(delayLimits.feedback.max) + 0.03));

export function dawReverbImpulse(effect, rate) {
  const { predelaySec, dampHz, lowcutHz } = effect;
  const predelay = Math.round(predelaySec * rate);
  const length = reverbSamples(effect, rate);
  const damp = Math.exp(-2 * Math.PI * Math.min(dampHz, rate / 2) / rate);
  const lowcut = Math.exp(-2 * Math.PI * lowcutHz / rate);
  return [0x738a, 0xcba3].map((seed) => {
    const channel = new Float32Array(length);
    let low = 0;
    let smooth = 0;
    let energy = 0;
    for (let index = predelay; index < length; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = seed / 0x80000000 - 1;
      low = lowcut * low + (1 - lowcut) * noise;
      smooth = damp * smooth + (1 - damp) * (noise - low);
      const t = (index - predelay) / (length - predelay);
      const sample = smooth * Math.min(1, t * (length - predelay) / (0.003 * rate)) * (1 - t) ** 3;
      channel[index] = sample;
      energy += sample * sample;
    }
    const gain = 0.7 / Math.sqrt(energy);
    for (let index = predelay; index < length; index += 1) channel[index] *= gain;
    return channel;
  });
}
