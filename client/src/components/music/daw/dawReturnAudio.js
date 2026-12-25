/** Build wet-only Web Audio processors for the DAW return strips. */
import { dawReverbImpulse, delaySamples } from '../../../../../server/lib/daw/dawReturnEffects.js';

export function createDawReturnEffect(context, effect, bpm, destination, feedbackLatency = 0) {
  if (effect.kind === 'reverb') {
    const convolver = context.createConvolver();
    const impulse = dawReverbImpulse(effect, context.sampleRate);
    const buffer = context.createBuffer(2, impulse[0].length, context.sampleRate);
    impulse.forEach((channel, index) => buffer.copyToChannel(channel, index));
    convolver.normalize = false;
    convolver.buffer = buffer;
    convolver.connect(destination);
    return { input: convolver, nodes: [convolver] };
  }

  const tone = context.createBiquadFilter();
  tone.type = 'lowpass';
  tone.frequency.value = Math.min(effect.toneHz, context.sampleRate / 2);
  // Web Audio expresses lowpass Q in decibels. 0 dB matches FFmpeg's Q=1.
  tone.Q.value = 0;
  tone.channelCount = 2;
  tone.channelCountMode = 'explicit';
  const delay = context.createDelay(2);
  const frames = delaySamples(effect, bpm, context.sampleRate);
  const compensation = effect.feedback ? Math.min(feedbackLatency, frames - 1) : 0;
  delay.delayTime.value = (frames - compensation) / context.sampleRate;
  tone.connect(delay);
  const nodes = [tone, delay];
  if (compensation) {
    // Remove scheduling latency from each repeat and restore it once on the wet output.
    const outputDelay = context.createDelay(compensation / context.sampleRate);
    outputDelay.delayTime.value = compensation / context.sampleRate;
    delay.connect(outputDelay);
    outputDelay.connect(destination);
    nodes.push(outputDelay);
  } else {
    delay.connect(destination);
  }
  if (effect.feedback > 0) {
    const feedback = context.createGain();
    feedback.gain.value = effect.feedback;
    nodes.push(feedback);
    if (effect.pingPong) {
      const split = context.createChannelSplitter(2);
      const swap = context.createChannelMerger(2);
      delay.connect(split);
      split.connect(swap, 0, 1);
      split.connect(swap, 1, 0);
      swap.connect(feedback);
      nodes.push(split, swap);
    } else {
      delay.connect(feedback);
    }
    feedback.connect(delay);
  }
  return { input: tone, nodes };
}

/** Measure any scheduling delay a browser adds to a native DelayNode feedback loop. */
export async function measureDawDelayFeedback(sampleRate) {
  const OfflineContext = globalThis.OfflineAudioContext ?? globalThis.webkitOfflineAudioContext;
  if (!OfflineContext) return 0;
  const frames = 2048;
  let timeout;
  try {
    const context = new OfflineContext(2, frames * 3, sampleRate);
    const source = context.createBufferSource();
    source.buffer = context.createBuffer(2, 1, sampleRate);
    source.buffer.getChannelData(0)[0] = 1;
    const { input } = createDawReturnEffect(context, {
      kind: 'delay', timeSec: frames / sampleRate, feedback: 0.5, toneHz: 8000, pingPong: true,
    }, 120, context.destination);
    source.connect(input);
    source.start();
    const rendered = await Promise.race([
      context.startRendering(),
      // Bound transport startup if the browser never completes the offline probe.
      new Promise((resolve) => { timeout = globalThis.setTimeout(resolve, 300); }),
    ]);
    if (!rendered) return 0;
    const first = rendered.getChannelData(0).findIndex((value) => Math.abs(value) > 0.01);
    const second = rendered.getChannelData(1).findIndex((value) => Math.abs(value) > 0.01);
    return first === frames && second >= 2 * frames ? second - 2 * frames : 0;
  } catch {
    // Timing calibration is optional on hosts without a working offline context.
    return 0;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export function pruneDawSends(strip, desired, returns) {
  for (const [id, edge] of strip.sends) {
    if (desired.has(id) && returns.get(id)?.effect.input === edge.target) continue;
    strip.output.disconnect(edge.gain);
    edge.gain.disconnect();
    strip.sends.delete(id);
  }
}

export function connectDawSends(context, strip, desired, returns) {
  for (const [id, level] of desired) {
    const target = returns.get(id)?.effect.input;
    if (!target) continue;
    if (!strip.sends.has(id)) {
      const gain = context.createGain();
      strip.output.connect(gain);
      gain.connect(target);
      strip.sends.set(id, { gain, target });
    }
    strip.sends.get(id).gain.gain.value = level;
  }
}
