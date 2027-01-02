/** The zoom and the move of a shot's crop, through the export's own graph and a real ffmpeg, against `framingAt`. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFfmpeg } from '../../lib/ffmpeg.js';
import { framingAt, splitFraming } from '../../lib/film/filmFrame.js';
import { framingMoveFilters } from '../../lib/video/framingMoveFilter.js';
import { timelineFitFilter } from '../../lib/video/videoTimelineConstraints.js';
import { buildFfmpegArgs } from './local.js';

const ffmpeg = await findFfmpeg();
const dir = mkdtempSync(join(tmpdir(), 'portos-framing-move-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FPS = 24;
const [W, H] = [160, 90];
const size = W * H;
const file = (name) => join(dir, name);
const run = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
const gray = (...args) => {
  const raw = run(...args, '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
  return Array.from({ length: raw.length / size }, (_, i) => raw.subarray(i * size, (i + 1) * size));
};
const build = (segments) => buildFfmpegArgs({ segments, overlays: [], audioTracks: [], canonW: W, canonH: H, fps: FPS }, 'unused.mp4', { pictureOnly: true });
/** Every frame of the cut, from the graph the export encodes. */
const render = (segments) => {
  const { args, notes } = build(segments);
  expect(notes).toEqual([]);
  return gray(...args.slice(0, args.indexOf('-map')), '-map', '[outv]');
};
/** One picture of `name` as a shot without a move shows it. */
const framed = (name, crop, mirror = false) => gray('-i', file(name), '-vf', timelineFitFilter({ crop, mirror }, W, H), '-frames:v', '1')[0];
const meanDifference = (a, b) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / size;
const still = (name, duration, more) => ({ type: 'still', assetPath: file(name), duration, ...more });
const clip = (name, inSec, outSec, more) => ({ type: 'clip', videoPath: file(name), inSec, outSec, duration: outSec - inSec, sourceSec: 4, hasAudio: false, ...more });
/** Where the black left part of a picture ends, in output pixels: whole columns and the part of the one between. */
const edgeOf = (frame) => {
  const row = frame.subarray((H / 2) * W, (H / 2 + 1) * W);
  const white = row.at(-1);
  return row.reduce((sum, value) => sum + (white - value) / white, 0);
};

describe.skipIf(!ffmpeg)('a zoomed and moving crop in the export', () => {
  beforeAll(() => {
    run('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=1:d=1', '-vf', 'gblur=1.5', '-frames:v', '1', file('take.png'));
    run('-f', 'lavfi', '-i', 'testsrc2=s=640x180:r=1:d=1', '-vf', 'gblur=1.5', '-frames:v', '1', file('wide.png'));
    run('-i', file('take.png'), '-vf', 'scale=211:97', file('odd.png'));
    // The edge is at 30% of the width.
    run('-f', 'lavfi', '-i', 'color=white:s=640x360,drawbox=w=192:h=360:c=black:t=fill', '-frames:v', '1', file('edge.png'));
    run('-f', 'lavfi', '-i', 'color=black:s=640x360', '-frames:v', '1', file('black.png'));
    for (const name of ['take', 'edge', 'black']) {
      run('-loop', '1', '-framerate', String(FPS), '-i', file(`${name}.png`), '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv420p', file(`${name}.mp4`));
    }
  });

  it('shows exactly the middle quarter of the take at 200%', () => {
    const quarter = (x, y) => gray('-i', file('take.mp4'), '-vf', `crop=320:180:${x}:${y},scale=${W}:${H}`, '-frames:v', '1')[0];
    const [shown] = render([clip('take.mp4', 0, 1, { crop: { x: 50, y: 50, zoom: 2 } })]);
    // Versions of ffmpeg round the change to gray differently, by less than half a level. One pixel of the output away is more than one.
    expect(meanDifference(shown, quarter(160, 90))).toBeLessThan(0.6);
    expect(meanDifference(shown, quarter(160, 92))).toBeGreaterThan(1);
  });

  it('moves a 4 s still from 100% to 130% through the places framingAt gives', () => {
    const crop = { x: 30, y: 60, to: { x: 30, y: 60, zoom: 1.3 } };
    const frames = render([still('take.png', 4, { crop })]);
    expect(frames).toHaveLength(96);
    for (const at of [0, 24, 48, 72, 95]) {
      expect(meanDifference(frames[at], framed('take.png', framingAt(crop, at / 96))), `frame ${at}`).toBeLessThan(2);
      // The same picture one second away is clearly another one, so the limit above means something.
      if (at === 24) expect(meanDifference(frames[at], framed('take.png', framingAt(crop, 0.5)))).toBeGreaterThan(5);
    }
  });

  it('never steps back or shakes in a slow move', () => {
    const crop = { x: 50, y: 50, to: { x: 50, y: 50, zoom: 1.05 } };
    const edges = render([still('edge.png', 4, { crop })]).map(edgeOf);
    edges.forEach((edge, n) => {
      // The edge is 20% of the width left of the middle.
      expect(Math.abs(edge - W * (0.5 - 0.2 * framingAt(crop, n / 96).zoom)), `frame ${n}`).toBeLessThan(0.1);
      if (n > 0) expect(edge - edges[n - 1], `frame ${n}`).toBeLessThan(0.02);
    });
  });

  it.each([
    ['a still', still('take.png', 2), [still('take.png', 0.75), still('take.png', 1.25)]],
    ['a clip', clip('take.mp4', 0.5, 2.5), [clip('take.mp4', 0.5, 1.25), clip('take.mp4', 1.25, 2.5)]],
    // Each place of the crop falls between two pixels of this one.
    ['a still of an odd size', still('odd.png', 2), [still('odd.png', 0.75), still('odd.png', 1.25)]],
  ])('gives the frames of the whole of %s when it is split in the middle of its move', (_name, whole, parts) => {
    const crop = { x: 10, y: 50, zoom: 1.2, to: { x: 80, y: 20, zoom: 2 } };
    const crops = splitFraming(crop, 0.75 / 2);
    const expected = render([{ ...whole, crop }]);
    const halves = render(parts.map((part, i) => ({ ...part, crop: crops[i] })));
    expect(halves).toHaveLength(48);
    halves.forEach((frame, n) => expect(meanDifference(frame, expected[n]), `frame ${n}`).toBeLessThan(0.1));
  });

  it('follows film time in a faster, a reversed and a held clip', () => {
    const crop = { x: 0, y: 50, zoom: 1.5, to: { x: 100, y: 50, zoom: 1.5 } };
    const expected = render([still('take.png', 2, { crop })]);
    for (const timing of [
      clip('take.mp4', 0, 3, { speedFps: 12, duration: 2 }),
      clip('take.mp4', 1, 3, { reverse: true }),
      clip('take.mp4', 1, 2, { holdSec: 1, duration: 2 }),
    ]) {
      const frames = render([{ ...timing, crop }]);
      expect(frames).toHaveLength(48);
      for (const n of [0, 12, 30, 47]) expect(meanDifference(frames[n], expected[n]), `frame ${n}`).toBeLessThan(1.5);
    }
  });

  it('mirrors before it moves, and pans over the whole of a wide take', () => {
    const crop = { x: 0, y: 50, to: { x: 100, y: 50, zoom: 1 } };
    const frames = render([still('wide.png', 1, { crop, mirror: true })]);
    for (const n of [0, 12, 23]) {
      expect(meanDifference(frames[n], framed('wide.png', framingAt(crop, n / 24), true)), `frame ${n}`).toBeLessThan(2);
    }
  });

  it('moves once over a mirrored clip with its speed and its hold, as the player does', () => {
    const crop = { x: 10, y: 50, zoom: 1.2, to: { x: 80, y: 30, zoom: 2 } };
    const frames = render([clip('take.mp4', 0, 2, { speedFps: 24, holdSec: 1, duration: 2, mirror: true, crop })]);
    expect(frames).toHaveLength(48);
    for (const n of [0, 12, 24, 36, 47]) {
      expect(meanDifference(frames[n], framed('take.png', framingAt(crop, n / 48), true)), `frame ${n}`).toBeLessThan(2);
    }
  });

  it.each([
    ['stills', still('edge.png', 1), still('black.png', 1)],
    ['clips with footage outside the cut', clip('edge.mp4', 1, 2), clip('black.mp4', 1, 2)],
  ])('holds the first and the last position in a dissolve of %s', (_name, seen, black) => {
    const cutEffect = { style: 'dissolve', enabled: true, overlapSec: 0.5 };
    const crop = { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } };
    const leaving = render([{ ...seen, crop, cutEffect }, black]);
    const arriving = render([{ ...black, cutEffect }, { ...seen, crop }]);
    for (const n of [24, 26, 28]) expect(edgeOf(leaving[n]), `frame ${n}`).toBeCloseTo(W * 0.1, 0);
    for (const n of [19, 21, 23]) expect(edgeOf(arriving[n]), `frame ${n}`).toBeCloseTo(W * 0.3, 0);
  });

  // All moving shots of a film are open in one ffmpeg process, and `perspective` holds 8 bytes for each pixel it gets.
  it.each([
    ['the source\'s own size between once and twice the canvas', '256x144', { x: 50, y: 50, to: { x: 50, y: 50, zoom: 1.3 } }, [256, 144]],
    ['twice the canvas of a large source', '640x360', { x: 50, y: 50, to: { x: 50, y: 50, zoom: 3 } }, [320, 180]],
    ['the canvas of a small source', '80x45', { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } }, [160, 90]],
    ['only what a zoom shows of a wide source', '1280x144', { x: 20, y: 50, to: { x: 20, y: 50, zoom: 2 } }, [256, 144]],
    ['only what a pan crosses', '1280x144', { x: 25, y: 50, to: { x: 75, y: 50, zoom: 1 } }, [768, 144]],
    ['only the widest of two enlarged windows', '640x360', { x: 0, y: 0, zoom: 2, to: { x: 0, y: 0, zoom: 2.5 } }, [320, 180]],
    ['only what its closest view needs of a reversed clip', '640x360', { x: 50, y: 50, to: { x: 50, y: 50, zoom: 1.4 } }, [224, 126], true],
    ['the source\'s own size, which can be odd', '211x119', { x: 0, y: 0, to: { x: 0, y: 0, zoom: 2 } }, [211, 119]],
  ])('moves over %s', (_name, source, crop, [width, height], reverse = false) => {
    const { picture } = framingMoveFilters(crop, W, H, { frames: 24, reverse });
    expect(run('-f', 'lavfi', '-i', `color=gray:s=${source}`, '-vf', picture, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-')).toHaveLength(width * height);
  });

  it('runs `perspective` once for each moving shot, never on the footage a dissolve adds', () => {
    const moving = clip('take.mp4', 1, 2, { crop: { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } } });
    const dissolving = { ...moving, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.5 } };
    const { args } = build([dissolving, dissolving, moving]);
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph.match(/perspective=/g)).toHaveLength(3);
    const footage = graph.match(/\[(lead|past)\dsrc\]trim=[^[]*/g);
    expect(footage).toHaveLength(4);
    expect(footage.join()).not.toContain('perspective');
  });

  it('makes the picture small before `reverse`, which holds every frame of the clip', () => {
    const { args } = build([clip('take.mp4', 1, 3, { reverse: true, crop: { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } } })]);
    expect(args[args.indexOf('-filter_complex') + 1]).toMatch(/,crop=.*,scale=.*,copy,reverse,.*perspective=/);
  });
});
