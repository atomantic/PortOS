import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, vfrSyncArgs } from '../../lib/ffmpeg.js';
import { buildFfmpegArgs } from './local.js';
import { planTimelineFinish } from './finish.js';
import { timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';

const ffmpeg = await findFfmpeg();
const decodeSync = ffmpeg ? await vfrSyncArgs(ffmpeg) : [];
const FPS = 24;
const [W, H] = [64, 36];
const FADE = { style: 'fade-black', enabled: true, overlapSec: 0.5 };
const DISSOLVE = { style: 'dissolve', enabled: true, overlapSec: 1 };

const clip = (name, inSec, outSec, extra = {}) => ({
  type: 'clip', index: 0, videoPath: `/media/${name}.mp4`, inSec, outSec, duration: outSec - inSec, sourceSec: 3, fadeInSec: 0, fadeOutSec: 0, volume: 1, hasAudio: false, ...extra,
});
const framesIn = (filters) => [...filters.join(',').matchAll(/between\(n,(\d+),(\d+)\)/g)].flatMap(([, from, to]) => [Number(from), Number(to)]);
const plan = (segments) => planTimelineFinish(segments, {
  bounds: timelineFrameBoundaries(segments.map(({ duration }) => duration), FPS), fps: FPS, width: W, height: H,
});

describe('planTimelineFinish', () => {
  it('is empty when no segment sets an effect, so the lane renders exactly as before', () => {
    expect(plan([clip('a', 0, 2), clip('b', 0, 2)])).toEqual({ filters: [], dissolves: [], notes: [] });
  });

  it('puts effects on the cut the timeline plans, however many segments precede it', () => {
    const odd = [clip('a', 0.3, 2.2), clip('a', 0.3, 2.2, { cutEffect: FADE }), clip('b', 0, 1)];
    // Two 45.6-frame shots put the second cut on frame 91, not on twice 46.
    expect(framesIn(plan(odd).filters)).toEqual([85, 90, 91, 96]);
  });

  it('carries a dissolve on from the last frame shown when the plan ends the outgoing clip a frame early', () => {
    const [{ cutFrame, after }] = plan([clip('b', 0.3, 2.2), clip('a', 0.3, 2.2, { cutEffect: DISSOLVE }), clip('b', 1, 3)]).dissolves;
    // The trim holds source frames 7-52, but the plan has room for 45 of those 46.
    expect(cutFrame).toBe(91);
    expect(after.startFrame).toBe(52);
  });

  it('applies whole-shot tuning even if the segment was trimmed before its saved timed start', () => {
    const filters = wholeShot => plan([clip('a', 0, 2, { glitches: [{ atSec: 4, style: 'signal-tune', wholeShot, tuning: { amount: 17 } }] })]).filters;
    expect(filters(true).length).toBeGreaterThan(0);
    expect(filters(false)).toEqual([]);
  });

  it('moves a segment glitch with its segment and ignores a glitch set past the segment', () => {
    const glitch = { atSec: 1, style: 'shutter' };
    const first = clip('a', 0, 2);
    const second = clip('b', 0, 2, { glitches: [glitch] });
    expect(framesIn(plan([first, second]).filters)[0]).toBe(2 * FPS + FPS);
    expect(framesIn(plan([second, first]).filters)[0]).toBe(FPS);
    expect(plan([first, { ...second, glitches: [{ ...glitch, atSec: 5 }] }]).filters).toEqual([]);
  });

  const still = (name, extra = {}) => ({ type: 'still', index: 0, assetPath: `/media/${name}.png`, duration: 2, ...extra });
  const D = { cutEffect: DISSOLVE };
  const before = { startFrame: 24 - 12, frames: 12 };
  const after = { startFrame: 48, frames: 12 };
  const held = { hold: true, frames: 12 };
  it.each([
    ['footage on both sides', [clip('a', 0, 2, D), clip('b', 1, 3)], { before, after }],
    ['two stills', [still('a', D), still('b')], { before: held, after: held }],
    ['a clip into a still', [clip('a', 0, 2, D), still('b')], { before: held, after }],
    ['a next clip from its start', [clip('a', 0, 2, D), clip('b', 0, 2)], { before: held, after }],
    ['a first clip used to its end', [clip('a', 1, 3, D), clip('b', 1, 3)], { before, after: held }],
    ['a first clip of unknown length', [clip('a', 0, 2, { ...D, sourceSec: null }), clip('b', 1, 3)], { before, after: held }],
    ['a first clip that holds its last frame', [clip('a', 0, 1, { ...D, holdSec: 1, duration: 2 }), clip('b', 1, 3)], { before, after: held }],
    ['retimed clips', [clip('a', 0, 2, { ...D, speedFps: -12, duration: 4 }), clip('b', 1, 3, { speedFps: 24, duration: 1 })], { before: held, after: held }],
    ['reversed clips', [clip('a', 0.5, 2.5, { ...D, reverse: true }), clip('b', 1, 2, { reverse: true })], { before: held, after: held }],
    ['clips that fade at the cut', [clip('a', 0, 2, { ...D, fadeOutSec: 0.5 }), clip('b', 1, 3, { fadeInSec: 0.5 })], { before: held, after: held }],
  ])('dissolves %s with no note, holding the edge picture where the file has no spare footage', (_name, segments, sides) => {
    const { dissolves, notes } = plan(segments);
    expect(notes).toEqual([]);
    expect(dissolves).toEqual([{ cutFrame: segments[0].duration * FPS, ...sides }]);
  });

  it('notes a beat toggle, which stays preview-only in a cut', () => {
    const toggled = plan([clip('a', 0, 2, { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 1 } }), clip('b', 0, 2)]);
    expect(toggled).toMatchObject({ filters: [], dissolves: [], notes: [expect.stringMatching(/beat toggle/)] });
  });

  it('uses a single handoff at the join, including when a wipe competes with a glitch or fade', () => {
    const wipe = { style: 'sync-roll', lengthSec: 1 };
    const next = clip('b', 0, 0.25, { transitionIn: 'vhs-tear' });
    const won = plan([clip('a', 0, 1, { wipeOut: wipe }), next]);
    expect(won.wipes).toMatchObject([{ style: 'sync-roll', frames: 6, cutFrame: FPS }]);
    expect(won.filters).toEqual([]);
    expect(plan([clip('a', 0, 1, { transitionOut: 'vhs-tear' }), clip('b', 0, 2, { wipeIn: wipe })]).wipes).toBeUndefined();
    expect(plan([clip('a', 0, 1, { wipeOut: wipe, cutEffect: FADE }), next]).wipes).toBeUndefined();
  });
});

describe.skipIf(!ffmpeg)('Video Timeline render with cut effects through real ffmpeg', () => {
  let dir;
  const source = (name, color, filter = '') => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${W}x${H}:r=${FPS}:d=3${filter}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(dir, `${name}.mp4`)]);
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portos-timeline-finish-'));
    source('a', 'white');
    source('b', 'gray');
    source('pulse', 'black', ",drawbox=c=white:t=fill:enable='eq(n,23)'");
    source('ramp', 'black', ",geq=lum='16+3*N':cb=128:cr=128");
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3', '-itsoffset', String(1 / FPS), '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=3`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(dir, 'late.mp4')]);
    picture('white', `color=c=white:s=${W}x${H}`);
    picture('gray', `color=c=gray:s=${W}x${H}`);
    // White, but see-through everywhere.
    picture('clear', `color=c=white@0:s=${W}x${H},format=rgba`);
    // Narrower than the frame, so it gets bars, with an edge every few pixels.
    picture('narrow', 'testsrc2=s=46x36');
  });
  const picture = (name, from) => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', from, '-frames:v', '1', '-y', join(dir, `${name}.png`)]);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const timeline = (segments, fps) => ({
    segments: segments.map((segment, index) => ({
      ...segment, index, ...(segment.type === 'still' ? { assetPath: join(dir, `${segment.name}.png`) } : { videoPath: join(dir, `${segment.name}.mp4`), width: W, height: H, fps }),
    })),
    overlays: [], audioTracks: [], clipVolume: 1, canonW: W, canonH: H, fps,
  });
  /** The mean luma of every output frame, from a render of `segments`. */
  const lumaPerFrame = (segments, { fps = FPS, ...options } = {}) => {
    const out = join(dir, `out-${Math.random().toString(36).slice(2)}.mp4`);
    const { args, notes } = buildFfmpegArgs(timeline(segments, fps), out, options);
    execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args.filter((arg) => arg !== '-progress' && arg !== 'pipe:2')], { timeout: 60_000 });
    // Count encoded frames. A constant-rate decode can repeat a picture when a clip's audio runs a fraction longer.
    const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', out, ...decodeSync, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const size = W * H;
    return { notes, pixels: raw, sample: (frame, row) => raw[(frame * H + row) * W + W / 2],
      luma: Array.from({ length: raw.length / size }, (_, n) => raw.subarray(n * size, (n + 1) * size).reduce((sum, v) => sum + v, 0) / size) };
  };
  const seg = (name, inSec, outSec, extra = {}) => ({ ...clip(name, inSec, outSec, extra), name });

  it('holds just the last outgoing frame through a sync roll while the next shot plays, including adjacent wipes', () => {
    const { luma, sample } = lumaPerFrame([
      seg('pulse', 0, 1, { wipeOut: { style: 'sync-roll', lengthSec: 1 } }),
      seg('ramp', 0, 1),
      seg('a', 0, 1, { wipeIn: { style: 'iris' } }),
    ]);
    expect(luma).toHaveLength(3 * FPS);
    expect(luma[FPS - 2]).toBeLessThan(10);
    expect(luma[FPS - 1]).toBeGreaterThan(240);
    // During the stall, the white pulse stays on top and the lower image gets brighter.
    expect(sample(FPS + 8, 4)).toBeGreaterThan(240);
    expect(sample(FPS + 16, 4)).toBeGreaterThan(240);
    expect(sample(FPS + 16, 30)).toBeGreaterThan(sample(FPS + 8, 30) + 15);
    expect(Math.abs(sample(2 * FPS, 2) - sample(2 * FPS - 1, 2))).toBeLessThan(5);
    expect(sample(2 * FPS, H / 2)).toBeGreaterThan(240);
    expect(luma[2 * FPS + 6]).toBeGreaterThan(240);
  });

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
    expect(luma).toHaveLength(115);
    expect(luma[91]).toBeLessThan(5);
    expect(luma[90]).toBeGreaterThan(30);
  });

  it('lands the wipe and the next shot’s flash on their frames after a fractional slow-motion trim', () => {
    const segments = [
      seg('b', 0.042, 0.392, { speedFps: -12, duration: 0.7, wipeOut: { style: 'sync-roll', lengthSec: 0.25 } }),
      seg('ramp', 0, 1, { glitches: [{ atSec: 0.5, style: 'camera-flash' }] }),
    ];
    expect(plan(segments).wipes).toMatchObject([{ cutFrame: 17, frames: 6 }]);
    const { luma, sample } = lumaPerFrame(segments);
    expect(luma).toHaveLength(41);
    expect(sample(16, H - 1)).toBeGreaterThan(110);
    expect(sample(17, H - 1)).toBeLessThan(10);
    expect(sample(19, 4)).toBeGreaterThan(110);
    expect(sample(19, 30)).toBeLessThan(20);
    const start = 17 + FPS / 2;
    expect(luma[start - 1]).toBeLessThan(50);
    expect(luma[start]).toBeGreaterThan(100);
    expect(luma.indexOf(Math.max(...luma))).toBe(start + 2);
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

  // The ramp source is black at frame 0 and 3 limited-range levels brighter on each frame.
  const ramp = (frame) => frame * 3 * 255 / 219;
  const [white, gray, black] = [255, 126, 0].map((level) => () => level);
  const D = { cutEffect: DISSOLVE };
  const still = (name, extra = {}) => ({ type: 'still', name, duration: 2, fadeInSec: 0, fadeOutSec: 0, ...extra });
  const expectEvenBlend = (luma, cut, outgoing, incoming) => {
    for (let n = -14; n < 14; n++) {
      // The next shot's share grows from nothing to half at the cut, and to all of it.
      const share = Math.min(1, Math.max(0, (n + 12) / 24));
      expect(Math.abs(luma[cut + n] - (outgoing(n) * (1 - share) + incoming(n) * share)), `frame ${n} from the cut`).toBeLessThan(4);
    }
  };
  // Each side's level on its own picture, by frame from the cut: `outgoing` past its end and `incoming` before its start are what the dissolve adds.
  it.each([
    ['footage on both sides', [seg('ramp', 0, 2, D), seg('ramp', 1, 2)], (n) => ramp(48 + n), (n) => ramp(24 + n)],
    ['two stills', [still('white', D), still('gray')], white, gray],
    ['a next clip from its start', [seg('a', 0, 2, D), seg('ramp', 0, 2)], white, (n) => ramp(Math.max(0, n))],
    ['a first clip used to its end', [seg('ramp', 1, 3, D), seg('pulse', 0, 0.75)], (n) => ramp(Math.min(71, 72 + n)), black],
    ['a first clip whose file is a frame shorter than its record', [seg('ramp', 1, 73 / FPS, { ...D, sourceSec: 73 / FPS }), seg('pulse', 0, 0.75)], (n) => ramp(Math.min(71, 73 + n)), black],
    ['a first clip that holds its last frame', [seg('ramp', 0, 2, { ...D, holdSec: 0.25, duration: 2.25 }), seg('pulse', 0, 0.75)], (n) => ramp(Math.min(47, 54 + n)), black],
    ['retimed clips', [seg('ramp', 0, 3, { ...D, speedFps: 24, duration: 1.5 }), seg('pulse', 0, 0.75, { speedFps: -12, duration: 1.5 })], (n) => ramp(Math.min(71, 2 * (36 + n) + 1)), black],
    ['reversed clips', [seg('ramp', 1, 3, { ...D, reverse: true }), seg('ramp', 0, 1, { reverse: true })], (n) => ramp(Math.max(24, 23 - n)), (n) => ramp(Math.min(23, 23 - n))],
    ['a transparent still', [still('clear', D), still('gray')], white, gray],
    ['a still into a transparent one', [still('gray', D), still('clear')], gray, white],
    ['a next clip whose first picture comes a frame late', [seg('a', 0, 2, D), seg('late', 0.5, 2)], white, black],
    ['a still that fades out', [still('white', { ...D, fadeOutSec: 0.5 }), still('gray')], (n) => 255 * Math.min(1, Math.max(1, -n) / 12), gray],
    ['a clip that fades out into one that fades in', [seg('a', 0, 2, { ...D, fadeOutSec: 0.5 }), seg('a', 1, 3, { fadeInSec: 0.5 })],
      (n) => 255 * Math.min(1, Math.max(1, -n) / 12), (n) => 255 * Math.min(1, Math.max(0, n) / 12)],
  ])('dissolves %s as an even blend, half its length on each side of the cut', (_name, segments, outgoing, incoming) => {
    const { luma, notes } = lumaPerFrame(segments);
    expect(notes).toEqual([]);
    expectEvenBlend(luma, Math.round(segments[0].duration * FPS), outgoing, incoming);
  });

  const IRIS = { wipeOut: { style: 'iris', lengthSec: 0.25 } };
  it.each([
    ['wipes in and dissolves out', [still('white', IRIS), seg('ramp', 0, 2, D), still('gray')],
      { cut: 96, outgoing: (n) => ramp(48 + n), incoming: gray }, { cut: 48, under: 255, over: ramp(1) }],
    ['dissolves in and wipes out', [still('white', D), seg('ramp', 0.5, 2.5, IRIS), still('gray')],
      { cut: 48, outgoing: white, incoming: (n) => ramp(12 + n) }, { cut: 96, under: ramp(59), over: 126 }],
  ])('draws both effects on a shot that %s', (_name, segments, dissolve, wipe) => {
    const { luma, notes, sample } = lumaPerFrame(segments);
    expect(notes).toEqual([]);
    expectEvenBlend(luma, dissolve.cut, dissolve.outgoing, dissolve.incoming);
    // One frame in, the iris is open at the middle of the picture and not yet at its top edge.
    expect(Math.abs(sample(wipe.cut + 1, H / 2) - wipe.over)).toBeLessThan(8);
    expect(Math.abs(sample(wipe.cut + 1, 1) - wipe.under)).toBeLessThan(8);
  });

  // Shot lengths off the whole second put each cut on a time that six decimals cannot write, a different one at every rate.
  it.each([[24, false], [25, false], [30, false], [29.97, false], [29.97, true]])('blends every frame of a film with a dissolve on each uneven cut at %s fps (picture only: %s)', (fps, pictureOnly) => {
    // Two levels brighter on each of its frames at this rate.
    const name = `ramp-${fps}`;
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${fps}:d=3.5,geq=lum='16+2*N':cb=128:cr=128`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(dir, `${name}.mp4`)]);
    const effect = { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.8 } };
    const level = (value) => () => value;
    // A clip's level from its in point, read past both ends of its trim.
    const moving = (inSec, duration) => ({ ...seg(name, inSec, inSec + duration, { ...effect, sourceSec: 3.5 }), level: (n) => (Math.round(inSec * fps) + n) * 2 * 255 / 219 });
    const shot = (picture, duration, value) => ({ ...still(picture, { ...effect, duration }), level: level(value) });
    const segments = [
      shot('white', 1.27, 255), moving(0.5, 1.61), shot('clear', 1.93, 255), shot('gray', 1.13, 126), moving(0.5, 1.49), moving(1, 1.27),
      shot('clear', 1.81, 255), moving(0.7, 1.37), shot('white', 1.33, 255),
    ];
    const bounds = timelineFrameBoundaries(segments.map(({ duration }) => duration), fps);
    const length = Math.round(0.8 * fps);
    const [before, after] = [Math.ceil(length / 2), Math.floor(length / 2)];
    const { luma } = lumaPerFrame(segments.map(({ level: _level, ...segment }) => segment), { fps, pictureOnly });
    expect(luma).toHaveLength(bounds.at(-1));
    const wrong = luma.flatMap((value, frame) => {
      const i = bounds.findLastIndex((start) => start <= frame);
      const [own, toCut, fromCut] = [segments[i].level(frame - bounds[i]), bounds[i + 1] - frame, frame - bounds[i]];
      let want = own;
      if (toCut <= before && segments[i + 1]) want += (segments[i + 1].level(-toCut) - own) * (before - toCut) / (2 * before);
      if (fromCut < after && i > 0) want += (segments[i - 1].level(frame - bounds[i - 1]) - own) * (after - fromCut) / (2 * after);
      return Math.abs(value - want) < 5 ? [] : [{ frame, fromCut: fromCut < toCut ? fromCut : -toCut, value: Math.round(value), want: Math.round(want) }];
    });
    expect(wrong).toEqual([]);
  });

  it('keeps a letterboxed shot still through a dissolve into the same picture', () => {
    const { pixels } = lumaPerFrame([still('narrow', { ...D, duration: 1 }), still('narrow', { duration: 1 })]);
    const frame = (n) => pixels.subarray(n * W * H, (n + 1) * W * H);
    const before = frame(4);
    expect(before[0]).toBeLessThan(5);
    for (const n of [FPS - 6, FPS - 1, FPS, FPS + 6]) {
      expect(frame(n).reduce((worst, value, at) => Math.max(worst, Math.abs(value - before[at])), 0), `frame ${n}`).toBeLessThan(24);
    }
  });

  // Blends over the joined picture and a second decode for each side made a 50-shot film 15 times slower, and ran a 200-shot one out of threads.
  it('reads each shot once and blends nothing over the joined picture, with few threads for each scaler', () => {
    const argsOf = (segments) => buildFfmpegArgs(timeline(segments, FPS), 'out.mp4', { pictureOnly: true }).args;
    const dissolving = argsOf([seg('ramp', 1, 2, D), seg('ramp', 1, 2, D), still('gray', D), seg('ramp', 0, 1)]);
    expect(dissolving.filter((arg) => arg === '-i')).toHaveLength(4);
    expect(dissolving[dissolving.indexOf('-filter_complex') + 1]).toMatch(/\[v0\]\[v1\]\[v2\]\[v3\]concat=n=4:v=1:a=0\[outv\]$/);
    expect(dissolving[dissolving.indexOf('-filter_complex_threads') + 1]).toBe('4');
    expect(argsOf([seg('ramp', 1, 2), seg('ramp', 1, 2)])).not.toContain('-filter_complex_threads');
  });
});
