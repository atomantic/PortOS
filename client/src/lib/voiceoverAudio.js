// Clean and level 48 kHz voice recordings without changing channel balance, timing or the source PCM.

import { NEUTRAL_VOICE, SAMPLE_RATE } from '../../../server/lib/voice/sampleControls.js';
import { VOICEOVER_ENHANCE, voiceoverDbToGain } from '../../../server/lib/musicVideo/musicVideoVoiceover.js';
import { measureMix } from '../components/music/studio/mixMeasurements.js';
import { audioBufferToWav } from '../components/music/daw/dawWav.js';
import { shapeVoiceTimbre } from './voiceTimbre.js';

const CLEANUP = { ...NEUTRAL_VOICE, lowCut: VOICEOVER_ENHANCE.highpassHz, deEss: 45 };
const TARGET_LUFS = -16;
const PEAK_DB = -2;
const MAX_BOOST_DB = 36;

// Follow the louder channel with one envelope. A relative threshold also works
// for very low microphone levels. Ease off in pauses instead of lifting room tone.
function levelSpeech(channels) {
  const [left, right = left] = channels;
  let peak = 0;
  for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  if (!peak) return;
  const attack = 1 - Math.exp(-1 / (SAMPLE_RATE * VOICEOVER_ENHANCE.attackSec));
  const release = 1 - Math.exp(-1 / (SAMPLE_RATE * VOICEOVER_ENHANCE.releaseSec));
  let envelope = 0;
  for (let i = 0; i < left.length; i++) {
    const amplitude = Math.max(Math.abs(left[i]), Math.abs(right[i])) / peak;
    envelope += (amplitude - envelope) * (amplitude > envelope ? attack : release);
    // Up to 6 dB on soft syllables, falling back to unity on loud ones.
    const lift = Math.min(2, Math.sqrt(0.8 / Math.max(0.2, envelope)));
    const gain = 1 + (lift - 1) * Math.min(1, envelope / 0.04);
    left[i] *= gain;
    if (channels.length > 1) right[i] *= gain;
  }
}

export function processVoiceover({ channels, clean, level, normalize }) {
  const output = channels.map(samples => clean ? shapeVoiceTimbre(samples, CLEANUP, 1) : samples.slice());
  if (level) levelSpeech(output);
  const [left, right] = output;
  const measured = measureMix(left, right ?? new Float32Array(left.length));
  if (!Number.isFinite(measured.lufs) || measured.lufs < -60 || !Number.isFinite(measured.peak)) {
    throw new Error('Too little signal to adjust. Check the microphone or use the original.');
  }
  // Leave headroom for peaks even if a transient prevents reaching the target.
  const gainDb = Math.min(normalize ? TARGET_LUFS - measured.lufs : 0, PEAK_DB - measured.peak, MAX_BOOST_DB);
  const gain = voiceoverDbToGain(gainDb);
  for (const data of output) {
    for (let i = 0; i < data.length; i++) data[i] *= gain;
  }
  const wav = audioBufferToWav({ sampleRate: SAMPLE_RATE, numberOfChannels: output.length, length: left.length, getChannelData: index => output[index] });
  return { wav, gainDb, lufs: measured.lufs + gainDb, peak: measured.peak + gainDb };
}
