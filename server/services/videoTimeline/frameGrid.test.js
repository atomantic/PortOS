/**
 * Every cut of a Video Timeline export sits on its planned frame (#28050): real ffmpeg encodes retimed, reversed,
 * held and short segments with an audio mix, and the MP4's own timestamps are read back.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, findFfprobe, vfrSyncArgs } from '../../lib/ffmpeg.js';
import { buildFfmpegArgs } from './local.js';

const [ffmpeg, ffprobe] = await Promise.all([findFfmpeg(), findFfprobe()]);
const decodeSync = ffmpeg ? await vfrSyncArgs(ffmpeg) : [];
const [W, H, RATE] = [96, 72, 48000];

describe.skipIf(!ffmpeg || !ffprobe)('Video Timeline export frame grid', () => {
  let dir;
  const run = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portos-timeline-grid-'));
    for (const color of ['black', 'white']) {
      run('-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=24:d=3`, '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=${RATE}:duration=3`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, `${color}.mp4`));
    }
    run('-f', 'lavfi', '-i', `color=white:s=${W}x${H}`, '-frames:v', '1', join(dir, 'white.png'));
    // The bed is silent for half a second, then sounds for a quarter of one.
    run('-f', 'lavfi', '-i', `sine=frequency=880:sample_rate=${RATE}:duration=0.25,adelay=500,apad=whole_dur=2`, join(dir, 'music.wav'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const clip = (color, inSec, outSec, { speedFps = 0, holdSec = 0, ...extra } = {}) => ({
    type: 'clip', videoPath: join(dir, `${color}.mp4`), inSec, outSec, duration: (outSec - inSec) * 24 / (24 + speedFps) + holdSec,
    fadeInSec: 0, fadeOutSec: 0, volume: 1, hasAudio: true, ...(speedFps ? { speedFps } : {}), ...(holdSec ? { holdSec } : {}), ...extra,
  });
  const still = (duration) => ({ type: 'still', assetPath: join(dir, 'white.png'), duration, fadeInSec: 0, fadeOutSec: 0 });

  /** Encode `segments`, then read the frames, their timestamps, where the picture changes, and the sound. */
  const render = (segments, { fps = 24, ...timeline } = {}) => {
    const path = join(dir, 'out.mp4');
    run(...buildFfmpegArgs({ segments, canonW: W, canonH: H, fps, ...timeline }, path).args);
    const { packets, streams } = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries',
      'packet=pts_time,stream_index:stream=index,codec_type,avg_frame_rate,duration', '-of', 'json', path]));
    const [video, audio] = ['video', 'audio'].map((type) => streams.find((stream) => stream.codec_type === type));
    const pixels = run('-i', path, ...decodeSync, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
    const times = packets.filter((packet) => packet.stream_index === video.index).map((packet) => Number(packet.pts_time)).sort((a, b) => a - b);
    expect(pixels).toHaveLength(times.length);
    const cuts = [...pixels].flatMap((luma, frame) => (frame > 0 && (luma > 128) !== (pixels[frame - 1] > 128) ? [frame] : []));
    const [over, under] = video.avg_frame_rate.split('/').map(Number);
    return { path, times, cuts, cutTimes: cuts.map((frame) => times[frame]), averageFps: over / under, audioSec: Number(audio.duration) };
  };
  const onGrid = ({ times }, fps) => times.forEach((time, frame) => expect(Math.abs(time - frame / fps), `frame ${frame}`).toBeLessThan(0.001));

  it('keeps every planned frame of a retimed silent clip', () => {
    const out = render([clip('black', 0, 0.833, { speedFps: -8, hasAudio: false }), clip('white', 0, 1, { hasAudio: false })]);
    expect(out.times).toHaveLength(54);
    expect(out.averageFps).toBe(24);
    expect(out.cuts).toEqual([30]);
    onGrid(out, 24);
  });

  it.each([24, 30, 23.976])('holds the cuts and the music on the plan through a retimed multi-cut edit at %s fps', (fps) => {
    const segments = [
      clip('black', 0.1, 0.933, { speedFps: -8, reverse: true, volume: 0 }),
      clip('white', 0.3, 1.4, { speedFps: 12 }),
      clip('black', 0, 0.97),
      still(0.61),
      clip('black', 0.2, 0.71, { speedFps: -17, reverse: true, volume: 0 }),
      clip('white', 0.01, 0.52, { holdSec: 0.33 }),
      clip('black', 0, 0.833, { speedFps: 5 }),
    ];
    const ends = segments.map((_, index) => segments.slice(0, index + 1).reduce((sum, segment) => sum + segment.duration, 0));
    const planned = ends.map((sec) => Math.round(sec * fps));
    // The bed starts half a second before the fifth cut, so its tone begins on that cut.
    const startSec = ends[4] - 0.5;
    const out = render(segments, {
      fps, clipVolume: 0, audioTracks: [{ assetPath: join(dir, 'music.wav'), offsetSec: 0, durationSec: 2, startSec, volume: 1, fadeInSec: 0, fadeOutSec: 0 }],
    });
    expect(out.times).toHaveLength(planned.at(-1));
    expect(out.cuts).toEqual(planned.slice(0, -1));
    onGrid(out, fps);
    expect(Math.abs(out.audioSec - planned.at(-1) / fps)).toBeLessThan(0.002);

    const pcm = run('-i', out.path, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-');
    const loud = Array.from({ length: pcm.length / 2 }, (_, sample) => sample).filter((sample) => Math.abs(pcm.readInt16LE(sample * 2)) > 800);
    const [onset, end] = [loud[0] / RATE, loud.at(-1) / RATE];
    // Half a frame is the most a cut can sit from its planned second. The encoder smears an edge by a few ms.
    expect(Math.abs(onset - out.cutTimes[4])).toBeLessThan(0.5 / fps + 0.005);
    expect(Math.abs(onset - ends[4])).toBeLessThan(0.005);
    expect(Math.abs(end - onset - 0.25)).toBeLessThan(0.01);
  });

  it('fills the most frames that slow motion can round away', () => {
    // At quarter speed the trim snaps to one source frame, four of the eight planned.
    const out = render([clip('black', 0.0626, 0.1454, { speedFps: -18 }), clip('white', 0, 0.5)]);
    expect(out.cuts).toEqual([8]);
    expect(out.times).toHaveLength(20);
  });

  it('gives a segment shorter than half a frame one frame, and takes it back from the next', () => {
    const out = render([clip('black', 0, 1), clip('white', 1, 1 + 1 / 60), clip('black', 0, 1)]);
    expect(out.cuts).toEqual([24, 25]);
    expect(out.times).toHaveLength(48);
    onGrid(out, 24);
  });

  it('does not stretch a source that is really short, and still starts the next shot on time', () => {
    const out = render([clip('black', 2, 4), clip('white', 0, 1)]);
    // One second of picture is left of the two asked for: it gains no more than the rounding pad.
    expect(out.cuts[0]).toBeLessThanOrEqual(24 + 2);
    expect(out.cutTimes[0]).toBeCloseTo(2, 3);
  });
});
