import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess, edgeFadeFilter } from '../../../lib/ffmpeg.js';
import { pcmToWavBuffer } from '../../../lib/chiptuneRender.js';
import { prepareCodeRender, _muxExactArgs } from './codeRender.js';

const ffmpeg = await findFfmpeg();

const project = {
  composition: { mode: 'code', textCues: [{ id: 'c', text: 'kept', startSec: 0, endSec: 1 }] },
  scenes: [{ sceneId: 's1', startSec: 0, endSec: 2, takes: [{ id: 't1' }] }],
  audioAnalysis: {
    durationSec: 2,
    beats: [0, 0.5, 1, 1.5],
    downbeats: [0, 1],
    sections: [{ id: 'a', label: 'All', startSec: 0, endSec: 2 }],
  },
  lyricCues: [{ id: 'l', text: 'la', startSec: 0.5, endSec: 1 }],
};

describe('code render plan (#9076)', () => {
  it('plans a code render without footage generation', () => {
    const plan = prepareCodeRender(project);
    expect(plan.footageGeneration).toBe(false);
    expect(plan.durationSec).toBeGreaterThanOrEqual(2 - 1e-9);
    expect(plan.durationSec - 2).toBeLessThan(1 / 24 + 1e-9);
    expect(plan.html).toContain('portosComposition');
    expect(plan.song.lyrics[0].text).toBe('la');
  });
});

describe.skipIf(!ffmpeg)('code render mux (#9076)', () => {
  it('muxes the song so the file covers it within one frame and does not fade', async () => {
    const plan = prepareCodeRender({ ...project, audioAnalysis: { ...project.audioAnalysis, durationSec: 2.01, sections: [{ id: 'a', label: 'All', startSec: 0, endSec: 2.01 }] } });
    const dir = await mkdtemp(join(tmpdir(), 'portos-code-mux-'));
    try {
      const silent = join(dir, 'silent.mp4');
      const wav = join(dir, 'click.wav');
      const out = join(dir, 'out.mp4');
      const made = await runFfmpegProcess({
        bin: ffmpeg,
        args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:s=32x18:r=24:d=${plan.durationSec}`, '-frames:v', String(plan.song.frames), '-y', silent],
      });
      expect(made.ok).toBe(true);
      const rate = 24000;
      const samples = new Float32Array(Math.ceil(rate * 2.01));
      for (let i = 0; i < samples.length; i += rate / 2) samples[i] = 0.8;
      await writeFile(wav, pcmToWavBuffer(samples, { sampleRate: rate }));
      const muxed = await runFfmpegProcess({
        bin: ffmpeg,
        args: _muxExactArgs(silent, wav, out, plan.durationSec, 0),
      });
      expect(muxed.ok).toBe(true);
      const duration = await probeVideoDuration(out);
      expect(Math.abs(duration - plan.durationSec)).toBeLessThan(1 / 24 + 0.02);
      expect(duration).toBeGreaterThanOrEqual(2.01 - 1 / 24);
      const args = _muxExactArgs(silent, wav, out, plan.durationSec, 0).join(' ');
      expect(args).not.toContain('afade');
      expect(await readFile(out)).toBeInstanceOf(Buffer);
      // A social cut (#9280) fades its edges without changing the length: ffmpeg
      // accepts the fade chain and the file still covers the song.
      const faded = join(dir, 'faded.mp4');
      const fadedMux = await runFfmpegProcess({
        bin: ffmpeg,
        args: _muxExactArgs(silent, wav, faded, plan.durationSec, 0, edgeFadeFilter(plan.durationSec)),
      });
      expect(fadedMux.ok).toBe(true);
      expect(Math.abs((await probeVideoDuration(faded)) - plan.durationSec)).toBeLessThan(1 / 24 + 0.02);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('code render mux with a sound bed and audio layers', () => {
  const soundBed = { path: '/music/rain.wav', volume: 0.5, layers: [{ assetPath: '/music/hit.wav', offsetSec: 0, startSec: 1, durationSec: 1, volume: 0.8 }] };

  it('keeps the bare master mux without a bed', () => {
    const args = _muxExactArgs('/v.mp4', '/song.wav', '/out.mp4', 2, 0);
    expect(args).toEqual(expect.arrayContaining(['-map', '1:a:0', '-af']));
    expect(args).not.toContain('-filter_complex');
    expect(_muxExactArgs('/v.mp4', '/song.wav', '/out.mp4', 2, 0, '', { soundBed: null })).toEqual(args);
  });

  it('mixes the bed and layers on song time, then cuts the excerpt window and fades it', () => {
    const args = _muxExactArgs('/v.mp4', '/song.wav', '/out.mp4', 2, 3, ',afade=t=in:d=0.1', { soundBed, songDurationSec: 10 });
    expect(args.filter((arg, index) => args[index - 1] === '-i')).toEqual(['/v.mp4', '/song.wav', '/music/rain.wav', '/music/hit.wav']);
    expect(args).not.toContain('-ss');
    expect(args).not.toContain('-af');
    expect(args).toEqual(expect.arrayContaining(['-map', '[outa]', '-c:v', 'copy']));
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('atrim=start=0:end=10');
    expect(graph).toContain('adelay=1000|1000');
    expect(graph).toMatch(/\[mixa\]atrim=start=3:end=5,asetpts=PTS-STARTPTS,apad=whole_dur=2,afade=t=in:d=0.1\[outa\]$/);
  });

  it.skipIf(!ffmpeg)('is a graph ffmpeg accepts and the output keeps the video length', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-code-bed-'));
    try {
      const silent = join(dir, 'silent.mp4');
      const [song, rain, hit] = ['song', 'rain', 'hit'].map((name) => join(dir, `${name}.wav`));
      const tone = new Float32Array(24000 * 3).fill(0.2);
      for (const path of [song, rain, hit]) await writeFile(path, pcmToWavBuffer(tone, { sampleRate: 24000 }));
      expect((await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x18:r=24:d=2', '-y', silent] })).ok).toBe(true);
      const out = join(dir, 'out.mp4');
      const bed = { path: rain, volume: 0.5, layers: [{ assetPath: hit, offsetSec: 0, startSec: 1, durationSec: 1, volume: 0.8 }] };
      const muxed = await runFfmpegProcess({ bin: ffmpeg, args: _muxExactArgs(silent, song, out, 2, 1, '', { soundBed: bed, songDurationSec: 3 }) });
      expect(muxed.ok).toBe(true);
      expect(Math.abs((await probeVideoDuration(out)) - 2)).toBeLessThan(0.1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


it('refuses imported source before building a preview or render document', () => {
  expect(() => prepareCodeRender({ importedCodeInert: true })).toThrow(expect.objectContaining({ code: 'MUSIC_VIDEO_IMPORTED_SOURCE_INERT', status: 409 }));
});
