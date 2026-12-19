// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { audioBufferToWav, isLibraryAudioName } from './dawWav.js';

const buffer = (channels, sampleRate = 48000) => ({
  numberOfChannels: channels.length, length: channels[0].length, sampleRate,
  getChannelData: (index) => Float32Array.from(channels[index]),
});

describe('audioBufferToWav', () => {
  it('writes interleaved 16-bit stereo PCM with a matching header', () => {
    const view = new DataView(audioBufferToWav(buffer([[1, -1], [0, 0.5]])));
    const ascii = (offset) => String.fromCharCode(...Array.from({ length: 4 }, (_unused, i) => view.getUint8(offset + i)));
    expect([ascii(0), ascii(8), ascii(12), ascii(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(40, true)).toBe(8);
    expect([0, 1, 2, 3].map((frame) => view.getInt16(44 + frame * 2, true))).toEqual([32767, 0, -32768, 16383]);
  });

  it('keeps mono mono and folds more than two channels to the first two', () => {
    expect(new DataView(audioBufferToWav(buffer([[0.25]]))).getUint16(22, true)).toBe(1);
    expect(new DataView(audioBufferToWav(buffer([[0], [0], [0]]))).getUint16(22, true)).toBe(2);
  });
});

describe('isLibraryAudioName', () => {
  it('accepts the formats the music library stores and refuses browser recordings', () => {
    expect(['a.WAV', 'b.mp3', 'c.m4a', 'd.ogg', 'e.flac'].every(isLibraryAudioName)).toBe(true);
    expect(['memo.webm', 'take.aiff', 'noext'].some(isLibraryAudioName)).toBe(false);
  });
});
