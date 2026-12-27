/** Streaming mono resampling with source-clock phase preserved across PCM packet boundaries. */

export const CALLABLE_PCM_RATE = 16000;

export function createVoiceRigResampler(sourceRate, targetRate = CALLABLE_PCM_RATE) {
  if (!Number.isInteger(sourceRate) || sourceRate < 8000 || sourceRate > 192000) throw new Error('Unsupported speech sample rate');
  if (!Number.isInteger(targetRate) || targetRate < 1) throw new Error('Invalid target sample rate');
  let consumed = 0;
  let emitted = 0;
  let last = 0;
  return samples => {
    if (!samples.length) return new Float32Array();
    const end = consumed + samples.length;
    const firstOutput = emitted;
    // Do not manufacture the right neighbour at a packet boundary: the next
    // packet supplies it. The integer output index avoids accumulated drift.
    const lastOutput = Math.floor((end - 1) * targetRate / sourceRate);
    const output = new Float32Array(Math.max(0, lastOutput - firstOutput + 1));
    const at = index => index === consumed - 1 ? last : samples[index - consumed];
    for (let i = 0; i < output.length; i += 1) {
      const position = (firstOutput + i) * sourceRate / targetRate;
      const left = Math.floor(position);
      const fraction = position - left;
      output[i] = fraction ? at(left) * (1 - fraction) + at(left + 1) * fraction : at(left);
    }
    consumed = end;
    emitted += output.length;
    last = samples.at(-1);
    return output;
  };
}
