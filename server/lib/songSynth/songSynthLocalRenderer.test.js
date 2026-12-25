import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../mockPathsDataRoot.js';
import { pcmToWavBuffer } from '../chiptuneRender.js';
import { findFfmpeg } from '../ffmpeg.js';
import { loadSynthLibraryAudio } from './songSynthLibraryAudio.js';
import { validateStudioScore, writeStudio } from './songSynthStudio.js';
import { encodeSongSynthWav, renderSongSynth } from './songSynthEngine.js';
import { compileSongSynth } from './songSynthLanguage.js';
import { compileDawSynthSource, renderDawSynthScore, renderLocalSongSynth } from './songSynthLocalRenderer.js';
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

  it('bounds sketch input bytes and refuses an oversized sketch before rendering', async () => {
    await expect(renderLocalSongSynth('🍊'.repeat(10_000))).rejects.toThrow('32 KiB');
    await expect(renderLocalSongSynth(sketch.replace('bars: 1', 'bars: 46'))).rejects.toThrow('at most 90 seconds');
  });

  it('cancels a running render and frees its worker slot', async () => {
    const controller = new AbortController();
    const first = renderLocalSongSynth(sketch, { signal: controller.signal });
    controller.abort(new Error('Test cancellation'));
    await expect(first).rejects.toThrow('Test cancellation');
    await expect(renderLocalSongSynth(sketch)).resolves.toMatchObject({ durationSeconds: 2 });
  });

  it('queues a render behind a running one and lets a queued render cancel without jumping the queue', async () => {
    const finished = [];
    const track = (name, promise) => promise.then((result) => { finished.push(name); return result; });
    const waiting = new AbortController();
    const first = track('first', renderLocalSongSynth(sketch));
    const canceled = renderLocalSongSynth(sketch, { signal: waiting.signal });
    const third = track('third', renderLocalSongSynth(sketch));
    waiting.abort(new Error('Left the queue'));
    await expect(canceled).rejects.toThrow('Left the queue');
    await expect(Promise.all([first, third])).resolves.toEqual([
      expect.objectContaining({ durationSeconds: 2 }), expect.objectContaining({ durationSeconds: 2 }),
    ]);
    expect(finished).toEqual(['first', 'third']);
  });
});

describe('compiling a DAW Synth lane the browser did not', () => {
  it('takes a song larger than a sketch may be, in bytes and in operations', async () => {
    const parts = Array.from({ length: 340 }, (_, i) => `const p${i} = note("c2 e2").sound("sine").gain(0.4).lpf(800).attack(0.01).release(0.2).room(0.2).pan(0.4);`);
    const source = `${parts.join('\n')}\nexport default song({ bpm: 120, bars: 60 }, { p0, p339 });`;
    expect(Buffer.byteLength(source)).toBeGreaterThan(32 * 1024);
    expect(await compileDawSynthSource(source)).toEqual(compileSongSynth(source));
  });

  it('contains notation that expands without end', async () => {
    const source = `export default song({ bpm: 120, bars: 1 }, { a: note("${'['.repeat(8)}c4${'*64]'.repeat(8)}") });`;
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    await expect(compileDawSynthSource(source)).rejects.toThrow(/^The local Synth compile/).finally(() => clearInterval(timer));
    expect(ticks).toBeGreaterThan(3);
  }, 40_000);
});

describe('DAW Synth lane rendering from a browser-compiled score', () => {
  // 2 bars (4s) exercises multi-segment streaming; 1 bar (2s) suffices for studio gain & cut tests.
  const source = `import { note, song } from "portos-synth";
export default song({ bpm: 120, bars: 2 }, { lead: note("c4 e4 d4 g4").sound("sine").gain(0.35).delaysync(3 / 16), bass: note("c2 ~ g1 ~").sound("sawtooth") });`;
  const shortSource = source.replace('bars: 2', 'bars: 1');
  // What the page posts: the sandbox frame's score after a JSON round trip.
  const compiled = (code) => JSON.parse(JSON.stringify(compileSongSynth(code)));
  let dir;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'portos-daw-synth-')); });
  afterAll(() => rm(dir, { recursive: true, force: true }));
  const out = (name) => join(dir, name);

  it('streams the same WAV bytes a whole-buffer render makes, across many write segments', async () => {
    const progress = [];
    const result = await renderDawSynthScore({ score: compiled(source), source, outputPath: out('lane.wav') }, { onProgress: (seconds) => progress.push(seconds) });
    expect(result).toEqual({ durationSeconds: 4, sampleRate: 48000 });
    const { score } = validateStudioScore(compiled(source), source);
    const { left, right } = renderSongSynth(score, { sampleRate: 48000, fadeOut: 0.03 });
    expect((await readFile(out('lane.wav'))).equals(Buffer.from(encodeSongSynthWav(left, right, 48000)))).toBe(true);
    expect(progress.length).toBeGreaterThan(1);
  });

  it('applies the studio line of the lane source, as the browser does', async () => {
    const edited = writeStudio(shortSource, { master: { gain: 0 } });
    await renderDawSynthScore({ score: compiled(shortSource), source: edited, outputPath: out('silent.wav') });
    expect((await readFile(out('silent.wav'))).subarray(44).every((byte) => byte === 0)).toBe(true);
  });

  it('cuts the pass at maxSeconds', async () => {
    const result = await renderDawSynthScore({ score: compiled(shortSource), source: shortSource, maxSeconds: 0.75, outputPath: out('cut.wav') });
    expect(result.durationSeconds).toBe(0.75);
  });

  it.each([
    ['a malformed score', () => ({ format: 'portos-song-synth', version: 1, bpm: 120, bars: 1, beats: 4, tracks: 'none' }), 'no usable tracks'],
    ['a score longer than the session limit', () => ({ ...compiled(source), bpm: 30, bars: 1400, beats: 16 }), 'session limit of 6 hours'],
    ['a score over the note limit', () => {
      const score = compiled(source);
      score.tracks[0].layers[0].notes = Array.from({ length: 60_001 }, (_, i) => ({ t: (i % 16) / 2, d: 0.1, s: 'sine', n: 60 }));
      return score;
    }, 'more than 60000 notes'],
    ['a browser-only sample', () => {
      const score = compiled(source);
      score.tracks[0].layers[0].sample = { origin: 'import', id: 'a'.repeat(64) };
      return score;
    }, 'stored only in this browser'],
  ])('refuses %s with a clear error and writes nothing', async (_kind, score, message) => {
    const outputPath = out(`refused-${Math.random()}.wav`);
    await expect(renderDawSynthScore({ score: score(), source, outputPath })).rejects.toThrow(message);
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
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

  it.skipIf(!ffmpegAvailable)('renders chopped library samples with chromatic slicing and choke through the headless renderer', async () => {
    const choppedSource = writeStudio(
      'export default song({ bpm: 120, bars: 1 }, { chops: note("48 49 52").attack(0).sustain(1) });',
      { patches: [{ track: 'chops', layer: 0, sample: { filename: 'vocal stem.wav', origin: 'library', root: 48, cuts: [0, 0.5, 1], choke: true } }] },
    );
    const result = await renderLocalSongSynth(choppedSource);
    expect(result.sampleRate).toBe(48000);
    expect(result.durationSeconds).toBe(2);
    // Chop 1 (MIDI 48) sounds at 880 Hz; MIDI 52 is out of range (only 2 chops: 48, 49) and produces silence in the final third.
    let earlyPeak = 0;
    for (let i = 2400; i < 9600; i += 1) earlyPeak = Math.max(earlyPeak, Math.abs(result.wav.readInt16LE(44 + 4 * i)));
    let latePeak = 0;
    for (let i = 72000; i < 90000; i += 1) latePeak = Math.max(latePeak, Math.abs(result.wav.readInt16LE(44 + 4 * i)));
    expect(earlyPeak).toBeGreaterThan(1000);
    expect(latePeak).toBe(0);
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
