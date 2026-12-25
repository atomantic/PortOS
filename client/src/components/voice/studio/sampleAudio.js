// Decode local takes, read private reference audio and encode the exact PCM sent to the voice library.

import { MAX_SAMPLE_FRAMES, MIN_SAMPLE_FRAMES, SAMPLE_RATE } from '../../../../../server/lib/voice/sampleControls.js';
import { encodePcmToWav } from '../../../lib/audioRecorder.js';

export const sampleUrl = (id, filename) => `/data/voice-profiles/${encodeURIComponent(id)}/source/${encodeURIComponent(filename)}`;
export const sampleWav = samples => encodePcmToWav(samples, SAMPLE_RATE);

// The server accepts only our 44-byte header and mono PCM16. Browser decoders
// can scale positive PCM differently, changing the edit when it is recalled.
function readBasePcm(bytes, samples) {
  if (bytes.byteLength !== 44 + samples.length * 2) throw new Error('The base recording length has changed.');
  const pcm = new DataView(bytes, 44);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(2 * i, true) / 32768;
  return samples;
}

export async function decodeSample(blob) {
  if (blob.size > 64 * 1024 * 1024) throw new Error('Choose an audio file up to 64 MB.');
  const bytes = await blob.arrayBuffer();
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const audio = await context.decodeAudioData(bytes).catch(() => {
    throw new Error('This browser could not decode the recording. Try WAV or MP3.');
  });
  if (audio.length < MIN_SAMPLE_FRAMES || audio.length > MAX_SAMPLE_FRAMES) {
    throw new Error('Choose between 0.1 seconds and 2 minutes of audio.');
  }
  const samples = audio.getChannelData(0).slice();
  for (let channel = 1; channel < audio.numberOfChannels; channel++) {
    const data = audio.getChannelData(channel);
    for (let i = 0; i < samples.length; i++) samples[i] += (data[i] - samples[i]) / (channel + 1);
  }
  if (!samples.some(value => Math.abs(value) >= 1 / 32767)) throw new Error('No audio detected. Check your mic or choose another file.');
  const baseWav = sampleWav(samples);
  return { samples: readBasePcm(baseWav, samples), baseWav };
}

export async function loadSample(profile, signal) {
  const asset = profile.sourceAssets?.[0];
  if (!asset) throw new Error('This voice has no reference recording.');
  const response = await fetch(sampleUrl(profile.id, asset.filename), { mode: 'same-origin', signal });
  if (!response.ok) throw new Error('Could not load the base recording. Check your connection and retry.');
  if (!profile.sample) return decodeSample(await response.blob());
  const bytes = await response.arrayBuffer();
  return { samples: readBasePcm(bytes, new Float32Array(profile.sample.frames)) };
}
