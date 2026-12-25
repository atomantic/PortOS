/** Compile wet-only FFmpeg filters for the DAW's stereo return effects. */
import { DAW_SAMPLE_RATE as RATE } from './dawLimits.js';
import { delayRepeats, delaySamples } from './dawReturnEffects.js';

const swapStereo = 'pan=stereo|c0=c1|c1=c0';

/** Use doubling blocks to render a geometric series of echoes with logarithmic filter depth. */
export function appendDawDelay(filters, input, prefix, effect, bpm) {
  const { toneHz, feedback, pingPong } = effect;
  const delay = delaySamples(effect, bpm, RATE);
  let output = `[${prefix}_delay0]`;
  filters.push(`${input}lowpass=f=${toneHz}:width_type=q:w=1,adelay=${delay}S:all=1${output}`);
  for (let count = 1; count < delayRepeats(feedback); count *= 2) {
    const a = `[${prefix}_a${count}]`;
    const b = `[${prefix}_b${count}]`;
    const echo = `[${prefix}_e${count}]`;
    const next = `[${prefix}_delay${count}]`;
    filters.push(`${output}asplit=2${a}${b}`);
    const swap = pingPong && count === 1 ? `${swapStereo},` : '';
    filters.push(`${b}${swap}volume=${feedback ** count},adelay=${delay * count}S:all=1${echo}`);
    filters.push(`${a}${echo}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0${next}`);
    output = next;
  }
  return output;
}
