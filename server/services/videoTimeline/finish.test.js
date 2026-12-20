import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg } from '../../lib/ffmpeg.js';
import { buildFfmpegArgs } from './local.js';
import { planTimelineFinish, segmentFrames } from './finish.js';

const ffmpeg = await findFfmpeg();
const FPS = 24;
const [W, H] = [64, 36];
const FADE = { style: 'fade-black', enabled: true, overlapSec: 0.5 };
const DISSOLVE = { style: 'dissolve', enabled: true, overlapSec: 1 };

const clip = (name, inSec, outSec, extra = {}) => ({
  type: 'clip', index: 0, videoPath: `/media/${name}.mp4`, inSec, outSec, duration: outSec - inSec, sourceSec: 3, fadeInSec: 0, fadeOutSec: 0, volume: 1, hasAudio: false, ...extra,
});
const framesIn = (filters) => [...filters.join(',').matchAll(/between\(n,(\d+),(\d+)\)/g)].flatMap(([, from, to]) => [Number(from), Number(to)]);
const plan = (segments) => planTimelineFinish(segments, { fps: FPS, width: W, height: H });

describe('planTimelineFinish', () => {
  it('is empty when no segment sets an effect, so the lane renders exactly as before', () => {
    expect(plan([clip('a', 0, 2), clip('b', 0, 2)])).toEqual({ filters: [], dissolves: [], notes: [] });
  });

  it('counts frames the way the encode trims them, so effects stay on their cut however many segments precede', () => {
    expect(segmentFrames(clip('a', 0.3, 2.2), FPS)).toBe(46);
    expect(segmentFrames({ type: 'still', duration: 1.02 }, FPS)).toBe(24);
    const odd = [clip('a', 0.3, 2.2), clip('a', 0.3, 2.2, { cutEffect: FADE }), clip('b', 0, 1)];
    // 46 + 46 frames put the second cut on frame 92.
    expect(framesIn(plan(odd).filters)).toEqual([86, 91, 92, 97]);
  });

  it('moves a segment glitch with its segment and ignores a glitch set past the segment', () => {
    const glitch = { atSec: 1, style: 'shutter' };
    const first = clip('a', 0, 2);
    const second = clip('b', 0, 2, { glitches: [glitch] });
    expect(framesIn(plan([first, second]).filters)[0]).toBe(2 * FPS + FPS);
    expect(framesIn(plan([second, first]).filters)[0]).toBe(FPS);
    expect(plan([first, { ...second, glitches: [{ ...glitch, atSec: 5 }] }]).filters).toEqual([]);
  });

  it('renders a dissolve only with spare footage on both clips, and notes the segment otherwise', () => {
    const roomy = plan([clip('a', 0, 2, { cutEffect: DISSOLVE }), clip('b', 1, 3)]);
    expect(roomy.notes).toEqual([]);
    expect(roomy.dissolves).toEqual([{
      cutFrame: 48,
      before: { path: '/media/b.mp4', startFrame: 24 - 12, frames: 12 },
      after: { path: '/media/a.mp4', startFrame: 48, frames: 12 },
    }]);
    // The incoming clip starts at its first frame and the outgoing one runs to the end of its file.
    expect(plan([clip('a', 0, 2, { cutEffect: DISSOLVE }), clip('b', 0, 2)]).dissolves).toEqual([]);
    expect(plan([clip('a', 0, 3, { cutEffect: DISSOLVE }), clip('b', 1, 3)]).notes[0]).toMatch(/Segment 1: the dissolve into segment 2/);
    // A still has no footage to spare, and a clip whose length is unknown is not trusted.
    expect(plan([{ type: 'still', index: 0, duration: 2, cutEffect: DISSOLVE }, clip('b', 1, 3)]).notes).toHaveLength(1);
    expect(plan([clip('a', 0, 2, { cutEffect: DISSOLVE, sourceSec: null }), clip('b', 1, 3)]).notes).toHaveLength(1);
  });

  it('notes a beat toggle, which stays preview-only in a cut', () => {
    const toggled = plan([clip('a', 0, 2, { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 1 } }), clip('b', 0, 2)]);
    expect(toggled).toMatchObject({ filters: [], dissolves: [], notes: [expect.stringMatching(/beat toggle/)] });
  });
});

describe.skipIf(!ffmpeg)('Video Timeline render with cut effects through real ffmpeg', () => {
  let dir;
  const source = (name, color) => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${W}x${H}:r=${FPS}:d=3`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(dir, `${name}.mp4`)]);
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portos-timeline-finish-'));
    source('a', 'white');
    source('b', 'gray');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const timeline = (segments) => ({
    segments: segments.map((segment, index) => ({ ...segment, index, videoPath: join(dir, `${segment.name}.mp4`), width: W, height: H, fps: FPS })),
    overlays: [], audioTracks: [], clipVolume: 1, canonW: W, canonH: H, fps: FPS,
  });
  /** The mean luma of every output frame, from a render of `segments`. */
  const lumaPerFrame = (segments) => {
    const out = join(dir, `out-${Math.random().toString(36).slice(2)}.mp4`);
    const { args, notes } = buildFfmpegArgs(timeline(segments), out);
    execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args.filter((arg) => arg !== '-progress' && arg !== 'pipe:2')], { timeout: 60_000 });
    const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const size = W * H;
    return { notes, luma: Array.from({ length: raw.length / size }, (_, n) => raw.subarray(n * size, (n + 1) * size).reduce((sum, v) => sum + v, 0) / size) };
  };
  const seg = (name, inSec, outSec, extra = {}) => ({ ...clip(name, inSec, outSec, extra), name });

  it('renders a fade through black so the frame at the cut is black and the shots either side are not', () => {
    const { luma } = lumaPerFrame([seg('a', 0, 2, { cutEffect: FADE }), seg('b', 0, 2)]);
    expect(luma).toHaveLength(4 * FPS);
    // A 0.5 s fade through black: out over frames 42-47, in from frame 48, which is black.
    expect(luma[48]).toBeLessThan(5);
    expect(luma[47]).toBeLessThan(luma[44]);
    expect(luma[49]).toBeLessThan(luma[53]);
    expect(luma[10]).toBeGreaterThan(200);
    expect(luma[60]).toBeGreaterThan(100);
    expect(luma[90]).toBeGreaterThan(100);
  });

  it('keeps a fade on its cut when trims fall between frames', () => {
    const { luma } = lumaPerFrame([seg('a', 0.3, 2.2), seg('a', 0.3, 2.2, { cutEffect: FADE }), seg('b', 0, 1)]);
    expect(luma).toHaveLength(2 * segmentFrames(clip('a', 0.3, 2.2), FPS) + FPS);
    expect(luma[2 * 46]).toBeLessThan(5);
    expect(luma[2 * 46 - 1]).toBeGreaterThan(30);
  });

  it('flashes a shot glitch on the frame the shot sets, and moves it when the shot moves', () => {
    const flash = { atSec: 1, style: 'camera-flash' };
    const brightest = (segments) => lumaPerFrame(segments).luma.reduce((best, value, n, all) => (value > all[best] ? n : best), 0);
    const [plain, glitched] = [seg('b', 0, 2), seg('b', 0, 2, { glitches: [flash] })];
    expect(brightest([seg('b', 0, 2), plain])).toBeLessThan(FPS);
    const later = brightest([seg('b', 0, 2), glitched]);
    const earlier = brightest([glitched, seg('b', 0, 2)]);
    expect(later).toBeGreaterThanOrEqual(2 * FPS);
    expect(earlier).toBeLessThan(2 * FPS);
    expect(later - earlier).toBe(2 * FPS);
  });

  it('blends a dissolve from spare footage, and leaves a cut with none as a hard cut with a note', () => {
    const { luma, notes } = lumaPerFrame([seg('a', 0, 2, { cutEffect: DISSOLVE }), seg('b', 1, 3)]);
    expect(notes).toEqual([]);
    expect(luma).toHaveLength(4 * FPS);
    // White (255) into gray (~128): the middle of the dissolve is between them, away from the cut it is pure.
    expect(luma[30]).toBeGreaterThan(luma[48]);
    expect(luma[48]).toBeLessThan(luma[30]);
    expect(luma[48]).toBeGreaterThan(150);
    expect(luma[48]).toBeLessThan(230);
    expect(luma[20]).toBeGreaterThan(240);
    expect(luma[80]).toBeLessThan(140);
    const hard = lumaPerFrame([seg('a', 0, 2, { cutEffect: DISSOLVE }), seg('b', 0, 2)]);
    expect(hard.notes).toHaveLength(1);
    expect(hard.luma[47]).toBeGreaterThan(240);
    expect(hard.luma[48]).toBeLessThan(140);
  });
});
