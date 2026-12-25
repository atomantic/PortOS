/** Compile wet-only FFmpeg filters for the DAW's stereo return effects. */
import { DAW_SAMPLE_RATE as RATE } from './dawLimits.js';
import { delayRepeats, delaySamples } from './dawReturnEffects.js';

const swapStereo = 'pan=stereo|c0=c1|c1=c0';

/** Double the echo train by shifting a copy, adding a single echo for each set bit. */
export function appendDawDelay(filters, input, prefix, effect, bpm) {
  const { toneHz, feedback, pingPong } = effect;
  const delay = delaySamples(effect, bpm, RATE);
  const bits = [...delayRepeats(feedback).toString(2).slice(1)];
  const extras = bits.flatMap((bit, index) => bit === '1' ? [`[${prefix}_first${index}]`] : []);
  let output = `[${prefix}_base]`;
  const stages = [`lowpass=f=${toneHz}:width_type=q:w=1`, `adelay=${delay}S:all=1`];
  if (extras.length) stages.push(`asplit=${extras.length + 1}`);
  filters.push(`${input}${stages.join(',')}${output}${extras.join('')}`);
  const shift = (source, echoes, label) => {
    const swap = pingPong && echoes % 2 ? `${swapStereo},` : '';
    filters.push(`${source}${swap}volume=${feedback ** echoes},adelay=${delay * echoes}S:all=1${label}`);
  };
  let count = 1;
  for (const [index, bit] of bits.entries()) {
    const a = `[${prefix}_a${index}]`;
    const b = `[${prefix}_b${index}]`;
    const echo = `[${prefix}_e${index}]`;
    const next = `[${prefix}_delay${index}]`;
    filters.push(`${output}asplit=2${a}${b}`);
    shift(b, count, echo);
    count *= 2;
    const inputs = [a, echo];
    if (bit === '1') {
      const extra = `[${prefix}_extra${index}]`;
      shift(`[${prefix}_first${index}]`, count, extra);
      inputs.push(extra);
      count += 1;
    }
    filters.push(`${inputs.join('')}amix=inputs=${inputs.length}:duration=longest:dropout_transition=0:normalize=0${next}`);
    output = next;
  }
  return output;
}
