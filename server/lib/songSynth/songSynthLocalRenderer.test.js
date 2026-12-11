import { describe, expect, it } from 'vitest';
import { renderLocalSongSynth } from './songSynthLocalRenderer.js';
import { SONG_SYNTH_EXAMPLE } from './songSynthReference.js';

const sketch = `import { note as melody, song } from "portos-synth";
const lead = melody("c4 e4 d4 g4").sound("sine").gain(0.35).delaysync(3 / 16);
export default song({ bpm: 120, bars: 1 }, { lead });`;

describe('local PortOS Synth rendering', () => {
  it('renders real non-silent stereo WAV, deterministically, at the measured frame duration', async () => {
    const { wav, durationSeconds, sampleRate } = await renderLocalSongSynth(sketch);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(8, 12).toString()).toBe('WAVE');
    expect([wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)]).toEqual([2, 48000, 16]);
    expect(wav.readUInt32LE(40)).toBe(96000 * 4);
    expect(wav.subarray(44).some(value => value !== 0)).toBe(true);
    expect({ sampleRate, durationSeconds }).toEqual({ sampleRate: 48000, durationSeconds: 2 });
    expect((await renderLocalSongSynth(sketch)).wav.equals(wav)).toBe(true);
  });

  it('accepts the shared writing reference including part stacks, signals and intensity groups', async () => {
    const result = await renderLocalSongSynth(SONG_SYNTH_EXAMPLE);
    expect(result.durationSeconds).toBeCloseTo(8 * 4 * 60 / 118, 4);
  });

  it.each([
    ['an external import', 'import { readFile } from "node:fs";'],
    ['global names', 'const denied = process;'],
    ['computed properties', 'const denied = note("c4")["gain"](1);'],
    ['prototype traversal', 'const denied = note("c4").constructor("return 1");'],
    ['functions', 'const denied = () => 1;'],
    ['fake part metadata', 'const denied = { __part: [] };'],
    ['plain value methods', 'const denied = "x".repeat(4000);'],
  ])('refuses %s before executing any source', async (_kind, prefix) => {
    await expect(renderLocalSongSynth(`${prefix}\nexport default song({ bpm: 120, bars: 1 }, { a: note("c4") });`))
      .rejects.toThrow(/Line 1:/);
  });

  it('bounds input bytes and refuses an oversized score before rendering', async () => {
    await expect(renderLocalSongSynth('🍊'.repeat(10_000))).rejects.toThrow('32 KiB');
    await expect(renderLocalSongSynth(sketch.replace('bars: 1', 'bars: 46'))).rejects.toThrow('at most 90 seconds');
  });

  it('cancels and frees its single worker slot without overlapping renders', async () => {
    const controller = new AbortController();
    const first = renderLocalSongSynth(sketch, { signal: controller.signal });
    await expect(renderLocalSongSynth(sketch)).rejects.toThrow('already rendering');
    controller.abort(new Error('Test cancellation'));
    await expect(first).rejects.toThrow('Test cancellation');
    await expect(renderLocalSongSynth(sketch)).resolves.toMatchObject({ durationSeconds: 2 });
  });
});
