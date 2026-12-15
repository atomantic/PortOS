import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../mockPathsDataRoot.js';
import { pcmToWavBuffer } from '../chiptuneRender.js';
import { findFfmpeg } from '../ffmpeg.js';
import { loadSynthLibraryAudio } from './songSynthLibraryAudio.js';
import { writeStudio } from './songSynthStudio.js';
import { renderLocalSongSynth } from './songSynthLocalRenderer.js';
import { SONG_SYNTH_EXAMPLE } from './songSynthReference.js';

const dataRoot = () => lazyTempDataRoot('portos-synth-library-');
vi.mock('../paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-synth-library-') }));
afterAll(cleanupTempDataRoots);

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

const ffmpegAvailable = Boolean(await findFfmpeg());

describe('local PortOS Synth library samples', () => {
  const fixture = () => join(dataRoot(), 'music');
  const sampleSource = (filename) => writeStudio(
    'export default song({ bpm: 120, bars: 1 }, { lead: note("c4") });',
    { patches: [{ track: 'lead', layer: 0, sample: { filename, origin: 'library' } }] },
  );
  beforeAll(async () => {
    await mkdir(fixture(), { recursive: true });
    const input = Float32Array.from({ length: 12000 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 880 * i / 24000));
    await writeFile(join(fixture(), 'vocal stem.wav'), pcmToWavBuffer(input, { sampleRate: 24000 }));
  });

  it.skipIf(!ffmpegAvailable)('renders a library sample at its source pitch and rejects a missing file', async () => {
    const result = await renderLocalSongSynth(sampleSource('vocal stem.wav'));
    // Count positive crossings in a steady 100 ms excerpt. The result must
    // contain the 880 Hz fixture, rather than the default C4 oscillator.
    let crossings = 0;
    let previous = 0;
    for (let i = 4800; i < 9600; i += 1) {
      const value = result.wav.readInt16LE(44 + 4 * i);
      if (value > 0 && previous <= 0) crossings += 1;
      previous = value;
    }
    expect(result.sampleRate).toBe(48000);
    expect(crossings).toBeGreaterThanOrEqual(87);
    expect(crossings).toBeLessThanOrEqual(89);
    await expect(renderLocalSongSynth(sampleSource('missing.wav'))).rejects.toThrow('is missing');
  });

  it.skipIf(!ffmpegAvailable)('caps long stems and detects when a stem exceeds the remaining score budget', async () => {
    const filename = 'long stem.wav';
    const bytes = 301 * 24000 * 2;
    const header = pcmToWavBuffer(Float32Array.of(0), { sampleRate: 24000 }).subarray(0, 44);
    header.writeUInt32LE(36 + bytes, 4);
    header.writeUInt32LE(bytes, 40);
    const path = join(fixture(), filename);
    await writeFile(path, header);
    await truncate(path, header.length + bytes);
    const pcm = await loadSynthLibraryAudio({ filename });
    expect(pcm.length).toBe(300 * 48000);
    await expect(loadSynthLibraryAudio({ filename }, { maxFrames: 4800 })).rejects.toThrow('total size of loaded samples');
  });

  it.skipIf(process.platform === 'win32')('refuses symlinks that point outside the library', async () => {
    const outside = join(dataRoot(), 'unrelated.wav');
    await writeFile(outside, 'unrelated');
    await symlink(outside, join(fixture(), 'linked.wav'));
    await expect(renderLocalSongSynth(sampleSource('linked.wav'))).rejects.toThrow('is missing');
  });
});
