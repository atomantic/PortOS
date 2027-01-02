// Cut a voice recording to one Film shot's clock, so a lip-sync clip made from it plays in time.

import { audioBufferToWav } from '../components/music/daw/dawWav.js';

const SAMPLE_RATE = 48000;

/**
 * `blob` as a WAV with `leadSec` of silence, then the recording from `startSec` for at most `lengthSec`,
 * then silence up to `totalSec`. A clip on a shot plays from the shot's first frame, so the recording must too.
 */
export async function fitAudioToShot(blob, { leadSec = 0, startSec = 0, lengthSec = Infinity, totalSec = 0 }) {
  const buffer = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(await blob.arrayBuffer());
  const frames = (seconds) => Math.round(seconds * buffer.sampleRate);
  const from = frames(startSec);
  const count = Math.min(buffer.length - from, Number.isFinite(lengthSec) ? frames(lengthSec) : buffer.length);
  if (count <= 0) throw new Error('This recording has no sound during the shot.');
  const lead = frames(leadSec);
  const length = Math.max(lead + count, frames(totalSec));
  const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_unused, channel) => {
    const samples = new Float32Array(length);
    samples.set(buffer.getChannelData(channel).subarray(from, from + count), lead);
    return samples;
  });
  const wav = audioBufferToWav({ sampleRate: buffer.sampleRate, numberOfChannels: channels.length, length, getChannelData: (index) => channels[index] });
  return new Blob([wav], { type: 'audio/wav' });
}
