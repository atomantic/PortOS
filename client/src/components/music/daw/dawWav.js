/** 16-bit PCM WAV bytes for a decoded AudioBuffer (keeps its channels and rate, at most stereo). */
export function audioBufferToWav(buffer) {
  const channels = Math.min(2, buffer.numberOfChannels);
  const frames = buffer.length;
  const data = Array.from({ length: channels }, (_unused, channel) => buffer.getChannelData(channel));
  const bytes = new ArrayBuffer(44 + frames * channels * 2);
  const view = new DataView(bytes);
  const ascii = (offset, text) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + frames * channels * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, frames * channels * 2, true);
  let offset = 44;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const sample = Math.max(-1, Math.min(1, data[channel][frame]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return bytes;
}

// What the music library stores as-is (server/lib/musicFilename.js MUSIC_AUDIO_DEMUXERS).
const LIBRARY_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.ogg', '.flac'];
export const isLibraryAudioName = (name) => LIBRARY_EXTENSIONS.some((extension) => name.toLowerCase().endsWith(extension));
