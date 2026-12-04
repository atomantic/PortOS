import { describe, expect, it } from 'vitest';
import {
  audioBuffer,
  audioByteLength,
  toInt16Samples,
  vadEndpointerOptions,
} from './audioFrames.js';

describe('audioFrames helpers', () => {
  it('measures byte length across Buffer, ArrayBuffer, views, and invalid inputs', () => {
    const ab = new ArrayBuffer(12);
    expect(audioByteLength(Buffer.alloc(6))).toBe(6);
    expect(audioByteLength(ab)).toBe(12);
    expect(audioByteLength(new Uint8Array(ab, 2, 4))).toBe(4);
    expect(audioByteLength(null)).toBe(0);
    expect(audioByteLength('not-binary')).toBe(0);
  });

  it('copies a sliced TypedArray view without aliasing the backing ArrayBuffer', () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    const view = backing.subarray(1, 4);
    const buf = audioBuffer(view);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect([...buf]).toEqual([1, 2, 3]);
    backing[1] = 99;
    expect(buf[0]).toBe(1);
  });

  it('decodes misaligned odd-offset Int16 frames without throwing RangeError and drops a trailing odd byte', () => {
    const backing = new Uint8Array(7);
    const dv = new DataView(backing.buffer);
    dv.setInt16(1, 1234, true);
    dv.setInt16(3, -5678, true);
    backing[5] = 0xff;
    const oddView = backing.subarray(1, 6);
    const samples = toInt16Samples(oddView);
    expect(samples).toBeInstanceOf(Int16Array);
    expect([...samples]).toEqual([1234, -5678]);
    expect([...toInt16Samples(null)]).toEqual([]);
  });

  it('maps only finite VAD thresholds to endpointer options', () => {
    expect(vadEndpointerOptions({ vad: { endOfSpeechMs: 900, minUtteranceMs: 250 } })).toEqual({
      silenceMs: 900,
      minUtteranceMs: 250,
    });
    expect(vadEndpointerOptions({ vad: { endOfSpeechMs: Number.NaN, minUtteranceMs: 300 } })).toEqual({
      minUtteranceMs: 300,
    });
    expect(vadEndpointerOptions({})).toEqual({});
  });
});
