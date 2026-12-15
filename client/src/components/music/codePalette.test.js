// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  CODE_PALETTE_NAMES, CODE_PALETTE_SAMPLE_RATE, buildCodePalette,
} from './codePalette';

const readAscii = (view, offset, length) => {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
};

describe('codePalette', () => {
  it('generates five deterministic, short mono 16-bit 22050 Hz PCM WAV buffers', () => {
    const first = buildCodePalette();
    const second = buildCodePalette();
    expect(Object.keys(first)).toEqual([...CODE_PALETTE_NAMES]);

    const expectedMs = { bd: 180, sd: 160, hh: 40, oh: 200, pluck: 400 };
    for (const name of CODE_PALETTE_NAMES) {
      const bufA = first[name];
      const bufB = second[name];
      expect(bufA).toBeInstanceOf(ArrayBuffer);
      expect(bufA).not.toBe(bufB); // fresh transferable buffer per call
      expect(new Uint8Array(bufA)).toEqual(new Uint8Array(bufB)); // byte-identical

      const view = new DataView(bufA);
      expect(readAscii(view, 0, 4)).toBe('RIFF');
      expect(readAscii(view, 8, 4)).toBe('WAVE');
      expect(readAscii(view, 12, 4)).toBe('fmt ');
      expect(view.getUint16(20, true)).toBe(1); // PCM
      expect(view.getUint16(22, true)).toBe(1); // mono
      expect(view.getUint32(24, true)).toBe(CODE_PALETTE_SAMPLE_RATE);
      expect(view.getUint16(34, true)).toBe(16); // 16-bit
      expect(readAscii(view, 36, 4)).toBe('data');

      const dataBytes = view.getUint32(40, true);
      expect(bufA.byteLength).toBe(44 + dataBytes);
      const frames = dataBytes / 2;
      const durationMs = (frames / CODE_PALETTE_SAMPLE_RATE) * 1000;
      expect(durationMs).toBeCloseTo(expectedMs[name], 0);

      let peak = 0;
      for (let off = 44; off < bufA.byteLength; off += 2) {
        peak = Math.max(peak, Math.abs(view.getInt16(off, true)));
      }
      expect(peak).toBeGreaterThan(3000);
    }
  });
});
