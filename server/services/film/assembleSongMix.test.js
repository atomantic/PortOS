/**
 * The song mux of a Blender film join: the ffmpeg arguments that lay the master
 * (and the project's sound bed and audio layers) under the picture. ffmpeg itself
 * is doubled so the filter graph can be read; the join steps are real.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ffmpegCalls = vi.hoisted(() => []);
vi.mock('./encode.js', async (importOriginal) => ({
  ...await importOriginal(),
  requireFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg'),
  runBlenderFfmpeg: vi.fn(async (_ffmpeg, args) => {
    ffmpegCalls.push(args);
    await writeFile(args.at(-1), 'fixture');
  }),
}));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({ ...await importOriginal(), bt709TagFilter: vi.fn(async () => null) }));

const { assembleBlenderVideo } = await import('./assemble.js');
const { songBedMixer } = await import('../musicVideo/clipSoundMix.js');

const BED = { path: '/music/rain.wav', volume: 0.5, layers: [{ assetPath: '/music/hit.wav', offsetSec: 0, startSec: 1, durationSec: 2, volume: 0.8 }] };
let directory;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'portos-song-mix-')); ffmpegCalls.length = 0; });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

/** The song mux argument list of one 4 s join (96 frames at 24 fps). */
async function songMux(audio) {
  ffmpegCalls.length = 0;
  await assembleBlenderVideo({
    segments: [{ source: '/shots/s010.mp4', offsetFrames: 0, frames: 96, direct: true }], width: 32, height: 32, fps: 24,
    audio: { path: '/audio/song.wav', startSec: audio.startSec, leadSec: audio.leadSec, leadPath: audio.leadPath, mixSong: songBedMixer(audio.soundBed) }, output: join(directory, 'out.mp4'), scratch: join(directory, 'scratch'),
  });
  return ffmpegCalls.find((args) => args.includes('-filter_complex') && args.includes('[a]'));
}
const graph = (args) => args[args.indexOf('-filter_complex') + 1];
const inputs = (args) => args.flatMap((arg, index) => (args[index - 1] === '-i' ? [arg] : []));

describe('Blender song mux', () => {
  it('keeps the bare master trim when the project has no bed or layers', async () => {
    for (const soundBed of [undefined, null]) {
      const args = await songMux({ startSec: 0, soundBed });
      expect(inputs(args)).toEqual([expect.stringMatching(/finished|joined|s010/), '/audio/song.wav']);
      expect(graph(args)).toBe('[1:a]atrim=start=0:end=4,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=4[a]');
    }
  });

  it('mixes the bed and layers on song time before the song is trimmed', async () => {
    const args = await songMux({ startSec: 0, soundBed: BED });
    expect(inputs(args).slice(1)).toEqual(['/audio/song.wav', '/music/rain.wav', '/music/hit.wav']);
    const filters = graph(args);
    expect(filters).toContain('[2:a]');
    expect(filters).toContain('[3:a]');
    expect(filters).toContain('adelay=1000|1000');
    expect(filters).toMatch(/\[songmix\]atrim=start=0:end=4,asetpts=PTS-STARTPTS.*,apad=whole_dur=4\[a\]$/);
    expect(filters.indexOf('amix')).toBeLessThan(filters.indexOf('[songmix]atrim'));
  });

  it('mixes before cutting an excerpt window, so a layer already playing at the window start is heard', async () => {
    const args = await songMux({ startSec: 2, soundBed: BED });
    // The bed and layers are bounded to the end of the window on song time (2 + 4), then the window is cut from 2.
    expect(graph(args)).toMatch(/\[songmix\]atrim=start=2:end=6,asetpts=PTS-STARTPTS.*,apad=whole_dur=4\[a\]$/);
    expect(graph(args)).toContain('atrim=start=0:end=6');
  });

  it('mixes the bed under the song after a lead-in, with the lead-in sound ahead of it', async () => {
    const args = await songMux({ startSec: 0, leadSec: 1, leadPath: '/cache/lead.wav', soundBed: BED });
    // Input 1 is the lead-in, input 2 the master, and the bed and layers follow.
    expect(inputs(args).slice(1)).toEqual(['/cache/lead.wav', '/audio/song.wav', '/music/rain.wav', '/music/hit.wav']);
    const filters = graph(args);
    expect(filters).toContain('[1:a]atrim=end=1');
    expect(filters).toContain('[2:a]');
    expect(filters).toMatch(/\[songmix\]atrim=start=0:end=3,asetpts=PTS-STARTPTS.*\[song\];\[lead\]\[song\]concat=n=2:v=0:a=1,apad=whole_dur=4\[a\]$/);
  });

  it('mixes the bed before delaying a lead-in with no cold-open sound', async () => {
    const args = await songMux({ startSec: 0, leadSec: 1, leadPath: null, soundBed: BED });
    expect(inputs(args).slice(1)).toEqual(['/audio/song.wav', '/music/rain.wav', '/music/hit.wav']);
    expect(graph(args)).toMatch(/\[songmix\]atrim=start=0:end=3,asetpts=PTS-STARTPTS.*,adelay=1000\|1000,apad=whole_dur=4\[a\]$/);
  });

  it('keeps the bare lead-in graphs unchanged without a bed', async () => {
    const withLead = await songMux({ startSec: 0, leadSec: 1, leadPath: '/cache/lead.wav' });
    expect(graph(withLead)).toBe('[1:a]atrim=end=1,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=1[lead];'
      + '[2:a]atrim=start=0:end=3,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[song];[lead][song]concat=n=2:v=0:a=1,apad=whole_dur=4[a]');
    const silent = await songMux({ startSec: 0, leadSec: 1, leadPath: null });
    expect(graph(silent)).toBe('[1:a]atrim=start=0:end=3,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=1000|1000,apad=whole_dur=4[a]');
  });
});
