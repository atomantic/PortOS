import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, findFfprobe } from '../../../lib/ffmpeg.js';
import { FILTER_GRAPH_ARG_LIMIT, filterFileOptionFor, filterGraphViaFile } from '../../../lib/ffmpegFilterGraph.js';
import {
  MUSIC_VIDEO_TRANSITION_STYLES, glitchFrameParams, groupedEffectFrames, indexTransitionFrames, mergeGlitchFrames, musicVideoTransitionFilter, sceneTransitions, shotGlitchFrames, shotRewindWindows, transitionFrameAt, transitionGlitchFrames,
} from '../../../lib/musicVideo/musicVideoTransitions.js';
import { buildMusicVideoFfmpegArgs } from './render.js';
import { applySceneUpdate, varySceneWipes } from '../projects/projectsLogic.js';

const ffmpeg = await findFfmpeg();
const filterFileOption = ffmpeg ? await filterFileOptionFor(ffmpeg, '-vf') : '-/vf';
const ffprobe = await findFfprobe();
const dir = mkdtempSync(join(tmpdir(), 'portos-mv-transitions-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// The unchanged 30-input fixture spawned up to 601 native threads with ffmpeg
// 8.1.1 defaults; explicitly budgeting each decoder, encoder and filter pool
// reduced the observed peak to 16. These tiny frames need no native fan-out.
// Bound synchronous children too: Vitest's timer cannot interrupt execFileSync.
const FFMPEG_BUDGET_MS = 25000; // Leave 5s of the existing 30s test budget for diagnostics/cleanup.
// The long-edit encode is ~4s idle but single-threaded, so a saturated full-suite run (hundreds of workers) stretches it past 25s.
const LONG_EDIT_BUDGET_MS = 110000;
const LONG_EDIT_TEST_TIMEOUT_MS = LONG_EDIT_BUDGET_MS + 10000;
const run = (args, timeout = FFMPEG_BUDGET_MS) => execFileSync(ffmpeg, [
  '-v', 'error', '-nostdin', '-filter_threads', '1', '-filter_complex_threads', '1',
  // Decoder options apply to the NEXT input; one leading -threads only caps
  // the first of the long edit's 30 inputs. The final option caps the encoder.
  ...args.slice(0, -1).flatMap((arg) => arg === '-i' ? ['-threads', '1', arg] : [arg]),
  '-threads', '1', args.at(-1),
], { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
const FPS = 12;
const W = 96;
const H = 64;

describe('overlapping transition filter lanes', () => {
  const size = { width: 1280, height: 720 };
  const rewinds = [0, 1].map((index) => ({ style: 'vhs-rewind', index, strength: 1, frame: 10 }));
  const empty = { style: 'vhs-glitch', index: 0, strength: 0, frame: 50 };

  it('omits a lane that paints nothing', () => {
    const expected = musicVideoTransitionFilter(rewinds, size);
    expect(expected).toContain('[gl0s]');
    expect(musicVideoTransitionFilter([empty, ...rewinds], size)).toBe(expected);
    expect(musicVideoTransitionFilter([...rewinds, empty], size)).toBe(expected);
  });

  it('returns null when even the overlapping smear bands are too small to paint', () => {
    const tinyRewinds = rewinds.map((effect) => ({ ...effect, index: 7, strength: 0 }));
    expect(musicVideoTransitionFilter(tinyRewinds, { width: 2, height: 2 })).toBeNull();
  });

  const cases = Object.entries(MUSIC_VIDEO_TRANSITION_STYLES)
    .flatMap(([style, { frames }]) => [0, 0.25, 1].map((strength) => ({ style, frames, strength })));

  it.each(cases)('balances lane labels for $style at strength $strength', ({ style, frames, strength }) => {
    for (const dimensions of [{ width: 2, height: 2 }, { width: W, height: H }, size]) {
      for (const start of [10, 50]) {
        const effects = frames.map((_, index) => ({ style, index, strength, frame: start + index }));
        const graph = musicVideoTransitionFilter([empty, ...effects, ...rewinds], dimensions);
        if (graph === null) continue;
        expect(typeof graph).toBe('string');
        const labels = (pads) => pads.match(/\[gl\w+\]/g) ?? [];
        const chains = graph.split(';');
        const definitions = chains.flatMap((chain) => labels(chain.match(/(?:\[\w+\])+$/)?.[0] ?? ''));
        const uses = chains.flatMap((chain) => labels(chain.match(/^(?:\[\w+\])+/)?.[0] ?? ''));
        expect(new Set(definitions).size).toBe(definitions.length);
        expect(uses.sort()).toEqual(definitions.sort());
        const laneInputs = labels(chains[0]).filter((label) => label !== '[glbase]');
        expect(laneInputs).toEqual(laneInputs.map((_, index) => `[gl${index}s]`));
      }
    }
  });

  it('builds render arguments for overlapping rewinds and a separate zero-strength glitch', () => {
    const fps = 24;
    const scene = { sceneId: 's0', startSec: 0, endSec: 3, glitches: [
      { atSec: 9 / fps, style: 'vhs-rewind' },
      { atSec: 10 / fps, style: 'vhs-rewind' },
    ] };
    const plan = (shotGlitches) => buildMusicVideoFfmpegArgs([{
      videoPath: 'shot.mp4', ...size, fps, duration: 3, sourceSec: 3, loop: false, inSec: 0, outSec: 3,
      sceneId: scene.sceneId, frameFit: 'fill', shotGlitches,
    }], 'song.wav', 'out.mp4', { audioDurationSec: 3 });
    const { shotGlitches } = sceneTransitions(scene);
    const expected = plan(shotGlitches).args;
    expect(expected.join(' ')).toContain('[gl0s]');
    expect(plan([
      ...shotGlitches, { atSec: 50 / fps, lengthSec: 1 / fps, style: 'vhs-glitch', strength: 0 },
    ]).args).toEqual(expected);
  });
});

// Uniquely catches where a glitch lands: which cut a shot's in/out names, an
// intercut partner or a split shot glitching mid-shot, and the video's ends.
describe('transitionGlitchFrames', () => {
  const piece = (sceneId, startFrame, endFrame, extra = {}) => ({ sceneId, startFrame, endFrame, ...extra });
  const framesOf = (sections) => transitionGlitchFrames(sections).map((g) => `${g.frame}:${g.style}`);

  it('puts a shot\'s glitch out on its cut to the next shot, and the outgoing choice wins over the next shot\'s in', () => {
    expect(framesOf([piece('a', 0, 24, { transitionOut: 'vhs-glitch' }), piece('b', 24, 48, { transitionIn: 'vhs-dropout' })]))
      .toEqual(['23:vhs-glitch', '24:vhs-glitch', '25:vhs-glitch']);
    expect(framesOf([piece('a', 0, 24), piece('b', 24, 48, { transitionIn: 'vhs-dropout' })])).toEqual(['23:vhs-dropout', '24:vhs-dropout']);
  });

  it('glitches the opening and closing frames for the first shot\'s in and the last shot\'s out', () => {
    expect(framesOf([piece('a', 0, 24, { transitionIn: 'vhs-dropout', transitionOut: 'vhs-dropout' })])).toEqual(['0:vhs-dropout', '1:vhs-dropout', '22:vhs-dropout', '23:vhs-dropout']);
  });

  it('skips intercut partners and glitches a split shot only around the whole shot', () => {
    const sections = [
      piece('a', 0, 10, { transitionIn: 'vhs-dropout', transitionOut: 'vhs-glitch' }),
      piece('b', 10, 20, { partner: true, transitionOut: 'vhs-tracking' }),
      piece('a', 20, 30, { transitionIn: 'vhs-dropout', transitionOut: 'vhs-glitch' }),
      piece('c', 30, 40),
    ];
    expect(framesOf(sections)).toEqual(['0:vhs-dropout', '1:vhs-dropout', '29:vhs-glitch', '30:vhs-glitch', '31:vhs-glitch']);
  });
});

// Uniquely catches where an in-shot glitch lands: its time counted from the
// shot's start, its stretch over a set length, staying inside the shot, and a
// split or intercut shot painting it once.
describe('shotGlitchFrames', () => {
  const FPS24 = 24;
  const piece = (scene, extra = {}) => ({ sceneId: scene.sceneId, startFrame: Math.round(scene.startSec * FPS24),
    endFrame: Math.round(scene.endSec * FPS24), ...sceneTransitions(scene), ...extra });
  const framesOf = (pieces) => shotGlitchFrames(pieces, FPS24).map((g) => `${g.frame}:${g.index}`);

  it('starts the glitch at its time in the shot and stretches the style over a set length', () => {
    const shot = { sceneId: 'a', startSec: 10, endSec: 14, glitches: [{ atSec: 2, style: 'color-block' }] };
    expect(framesOf([piece(shot)])).toEqual(['288:0', '289:1', '290:2', '291:3']);
    const long = { ...shot, glitches: [{ atSec: 2, style: 'color-block', lengthSec: 0.25 }] };
    expect(framesOf([piece(long)])).toEqual(['288:0', '289:0', '290:1', '291:2', '292:2', '293:3']);
  });

  it('never paints past the shot, whether timed or stretched past its end', () => {
    const late = { sceneId: 'a', startSec: 0, endSec: 1, glitches: [{ atSec: 5, style: 'vhs-dropout' }] };
    expect(framesOf([piece(late)])).toEqual(['23:0']);
    const long = { sceneId: 'a', startSec: 0, endSec: 1, glitches: [{ atSec: 0.9, style: 'color-block', lengthSec: 0.5 }] };
    expect(framesOf([piece(long), piece({ sceneId: 'b', startSec: 1, endSec: 2 })])).toEqual(['21:0', '22:0', '23:0']);
  });

  it('paints a split shot\'s glitch once, only on its own pieces, and none for an intercut partner', () => {
    const shot = { sceneId: 'a', startSec: 0, endSec: 4, glitches: [{ atSec: 1, style: 'vhs-dropout' }, { atSec: 1.5, style: 'vhs-dropout' }] };
    const other = { sceneId: 'b', startSec: 4, endSec: 8, glitches: [{ atSec: 1, style: 'vhs-dropout' }] };
    const pieces = [{ ...piece(shot), endFrame: 36 }, { ...piece(other, { partner: true }), startFrame: 36, endFrame: 48 }, { ...piece(shot), startFrame: 48, endFrame: 96 }];
    expect(framesOf(pieces)).toEqual(['24:0', '25:1']);
  });

  // Uniquely catches a repeat drifting off the song clock, spilling past the
  // shot, or counting as many effects; and strength 0 still painting.
  it('repeats an effect on the song clock inside its shot, and strength 0 switches it off', () => {
    const shot = { sceneId: 'a', startSec: 10, endSec: 12, glitches: [{ atSec: 0.5, style: 'vhs-dropout', count: 5, everySec: 0.5, strength: 0.4 }] };
    expect(framesOf([piece(shot)])).toEqual(['252:0', '253:1', '264:0', '265:1', '276:0', '277:1']);
    expect(shotGlitchFrames([piece(shot)], FPS24).every((g) => g.strength === 0.4)).toBe(true);
    // One stored effect stays one effect on the shot, however often it plays.
    expect(sceneTransitions(shot).shotGlitches).toHaveLength(1);
    expect(sceneTransitions({ ...shot, glitches: [{ ...shot.glitches[0], strength: 0 }] })).toEqual({});
    // An effect saved before these controls plays exactly as it did.
    expect(sceneTransitions({ ...shot, glitches: [{ atSec: 0.5, style: 'vhs-dropout' }] }).shotGlitches).toEqual([{ atSec: 10.5, style: 'vhs-dropout' }]);
  });

  it('gives only a light leak its color and edge, and leaves a full-strength effect as declared', () => {
    const shot = { sceneId: 'a', startSec: 0, endSec: 4, glitches: [
      { atSec: 1, style: 'light-leak', color: '#00FF00', edge: 'bottom' },
      { atSec: 3, style: 'film-burn', color: '#00ff00', edge: 'bottom' },
    ] };
    const frames = shotGlitchFrames([piece(shot)], FPS24);
    const leak = transitionFrameAt(frames, 24).params;
    expect(leak.glows.map((g) => [g.side, g.color])).toEqual([['bottom', '00ff00'], ['bottom', '73ff73']]);
    expect(transitionFrameAt(frames, 72).params).toBe(MUSIC_VIDEO_TRANSITION_STYLES['film-burn'].frames[0]);
    // A gate jump at half strength rolls half as far and its frame line follows the roll.
    const half = glitchFrameParams({ style: 'gate-jump', index: 1, strength: 0.5 });
    expect(half.roll).toBeCloseTo(0.225);
    expect(half.blocks[0]).toMatchObject({ y: expect.closeTo(0.205), alpha: 1 });
    const shutter = glitchFrameParams({ style: 'shutter', index: 2, strength: 0.5 });
    expect(shutter.blocks.map((b) => [b.y, b.h])).toEqual([[0, 0.25], [0.75, 0.25]]);
  });
});

describe('rewind footage and catch up', () => {
  const effect = { atSec: 2 / FPS, style: 'vhs-rewind', rewindFootage: true };
  const shot = { startSec: 1, endSec: 2, glitches: [effect] };

  it('keeps overlapping repeats inside the shot and leaves legacy streaks, zero strength and lip sync alone', () => {
    const windows = scene => shotRewindWindows(sceneTransitions(scene).shotGlitches, FPS, 12, 24);
    expect(windows({ ...shot, glitches: [{ ...effect, count: 3, everySec: 0.5 }] })).toEqual([
      { start: 14, mapping: [0, 2, 2, 0, 3, 5] },
      { start: 20, mapping: [0, 2, 0, 3] },
    ]);
    expect(windows({ ...shot, shotMode: 'performance' })).toEqual([]);
    expect(windows({ ...shot, glitches: [{ ...effect, strength: 0 }] })).toEqual([]);
    expect(windows({ ...shot, glitches: [{ style: 'vhs-rewind', atSec: 0 }] })).toEqual([]);
    expect(windows({ ...shot, glitches: [{ ...effect, atSec: 9 / FPS }] })).toEqual([]);
  });

  it.skipIf(!ffmpeg)('decodes backward movement and fast catch-up in the cut and shot preview with unchanged audio', () => {
    // Every source frame is 16 luma units brighter than its predecessor. Read the frame
    // numbers back through H.264 and the faint tracking bands, including the next cut.
    const videoPath = join(dir, 'ramp.mp4');
    const song = join(dir, 'clock.wav');
    run(['-f', 'lavfi', '-i', `nullsrc=s=${W}x${H}:r=${FPS}:d=1,geq=lum=20+16*N:cb=128:cr=128`, '-y', videoPath]);
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-y', song]);
    const render = (name, rewindFootage, segment) => {
      const output = join(dir, `${name}.mp4`);
      const clips = [0, 1, 2].map(i => ({
        sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1,
        ...(i === 1 ? sceneTransitions({ ...shot, glitches: [{ ...effect, strength: 0.02, rewindFootage }] }) : {}),
      }));
      const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 3, segment });
      run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
      const luma = run(['-i', output, '-vf', 'extractplanes=y', '-f', 'rawvideo', '-']);
      const size = W * H;
      const frames = Array.from({ length: luma.length / size }, (_, i) => {
        const sum = luma.subarray(i * size, (i + 1) * size).reduce((a, b) => a + b, 0);
        // Some encoders undershoot the first luma value. Round to the nearest frame without producing -0.
        return Math.floor((sum / size - 20) / 16 + 0.5);
      });
      return { frames, audio: segment ? null : run(['-i', output, '-vn', '-f', 's16le', '-']) };
    };
    const normal = Array.from({ length: FPS }, (_, i) => i);
    const moved = [0, 1, 2, 4, 6, 4, 2, 4, 7, 9, 10, 11];
    const dry = render('bands', false);
    const cut = render('shuttle', true);
    expect(dry.frames).toEqual([...normal, ...normal, ...normal]);
    expect(cut.frames).toEqual([...normal, ...moved, ...normal]);
    expect(cut.audio.equals(dry.audio)).toBe(true);
    expect(render('preview', true, { index: 1 }).frames).toEqual(moved);
  });
});

// Per-frame pixel spread of a raw gray video: ~0 on a flat colour, high once glitched.
function frameSpreads(path, timeout) {
  const raw = run(['-i', path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], timeout);
  const size = W * H;
  return Array.from({ length: raw.length / size }, (_, f) => {
    const px = raw.subarray(f * size, (f + 1) * size);
    const mean = px.reduce((sum, v) => sum + v, 0) / size;
    return Math.sqrt(px.reduce((sum, v) => sum + (v - mean) ** 2, 0) / size);
  });
}

// Uniquely catches the glitch filter chain failing in ffmpeg, landing on the
// wrong frames, or adding time to the edit.
describe.skipIf(!ffmpeg)('a VHS glitch on a cut in the final render', () => {
  it('softens a timed edge into violet, then stretches a scanline under the tracking gap at the cut', () => {
    const pieces = [
      { sceneId: 'a', startFrame: 0, endFrame: 24, ...sceneTransitions({
        startSec: 0, endSec: 1, transitionOut: 'vhs-tear', glitches: [{ atSec: 0.25, style: 'focus-smear' }],
      }) },
      { sceneId: 'b', startFrame: 24, endFrame: 48 },
    ];
    const events = mergeGlitchFrames(transitionGlitchFrames(pieces), shotGlitchFrames(pieces, 24));
    const filter = musicVideoTransitionFilter(events, { width: W, height: H });
    // Neutral chart with a vertical edge and alternating pairs of dark and light rows.
    const raw = run(['-f', 'lavfi', '-i', `color=s=${W}x${H}:r=24:d=2,geq=lum='if(lt(X,W/2),28,120)+80*lt(mod(Y,4),2)':cb=128:cr=128`,
      '-vf', filter, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
    const pixels = W * H;
    const stride = pixels * 3 / 2;
    const luma = (f, x, y) => raw[f * stride + y * W + x];
    expect(raw.length).toBe(48 * stride);
    // Peak smear at frame 10. Both axes soften and the gray center gains blue and red.
    expect(Math.abs(luma(10, 45, 31) - luma(10, 49, 31))).toBeLessThan(48);
    expect(Math.abs(luma(10, 20, 31) - luma(10, 20, 33))).toBeLessThan(48);
    const center = 10 * stride + pixels + (H / 4 * W / 2 + W / 4);
    expect(raw[center]).toBeGreaterThan(145);
    expect(raw[center + pixels / 4]).toBeGreaterThan(132);
    // Dark band, then one bright row pulled across both kinds of stripe.
    expect(luma(24, 70, 25)).toBeLessThan(65);
    for (const y of [31, 33, 35, 37]) expect(luma(24, 20, y)).toBeGreaterThan(80);
    for (const f of [5, 15, 20, 28]) expect([luma(f, 47, 31), luma(f, 48, 31), luma(f, 47, 33)]).toEqual([28, 120, 108]);
  });

  it('loses and reacquires color across a cut while the luma of every frame keeps advancing', () => {
    const cuts = transitionGlitchFrames([
      { sceneId: 'a', startFrame: 0, endFrame: 12, transitionOut: 'vhs-color-loss' },
      { sceneId: 'b', startFrame: 12, endFrame: 24 },
    ]);
    const filter = musicVideoTransitionFilter(cuts, { width: W, height: H });
    const raw = run(['-f', 'lavfi', '-i', `color=s=${W}x${H}:r=24:d=1,geq=lum=64+N:cb=96:cr=176`,
      '-vf', filter, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
    const pixels = W * H;
    const stride = pixels * 3 / 2;
    const chroma = (frame) => raw[frame * stride + pixels + W / 4];
    expect(raw.length).toBe(24 * stride);
    for (let f = 0; f < 24; f++) expect(raw[f * stride]).toBe(64 + f);
    expect([8, 11, 12, 13, 18].map(chroma)).toEqual([96, 128, 128, 128, 96]);
    expect(chroma(14)).toBeLessThan(chroma(15));
    expect(chroma(16)).toBeLessThan(chroma(18));
  });

  it('collapses to black and powers back on the chosen cut frames in the footage filter', () => {
    const fps = 24;
    const cuts = transitionGlitchFrames([
      { sceneId: 'a', startFrame: 0, endFrame: 12, transitionOut: 'crt-off' },
      { sceneId: 'b', startFrame: 12, endFrame: 24, transitionOut: 'crt-on' },
      { sceneId: 'c', startFrame: 24, endFrame: 36 },
    ]);
    const filter = musicVideoTransitionFilter(cuts, { width: W, height: H });
    const frameCount = 36;
    const raw = run(['-f', 'lavfi', '-i', `color=gray:s=${W}x${H}:r=${fps}`,
      '-vf', filter, '-frames:v', String(frameCount), '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    const pixel = (frame, x, y) => raw[(frame * H + y) * W + x];
    const brightnesses = (frame) => [pixel(frame, 1, 1), pixel(frame, 6, H / 2 - 1), pixel(frame, W / 2 - 1, H / 2 - 1)];
    expect(raw.length).toBe(frameCount * W * H);
    const clean = brightnesses(6);
    expect(clean.every(value => value > 100)).toBe(true);
    expect(brightnesses(9)).toEqual([0, expect.any(Number), expect.any(Number)]);
    expect(pixel(9, 6, H / 2 - 1)).toBeGreaterThan(160); // horizontal line
    expect(brightnesses(11)).toEqual([0, 0, expect.any(Number)]);
    expect(pixel(11, W / 2 - 1, H / 2 - 1)).toBeGreaterThan(200); // dot
    expect(brightnesses(12)).toEqual([0, 0, 0]); // power-off cut
    expect(brightnesses(13)).toEqual(clean);
    expect(brightnesses(23)).toEqual([0, 0, 0]); // just before power-on cut
    expect(brightnesses(24)).toEqual(brightnesses(11)); // dot on the beat
    expect(brightnesses(26)).toEqual(brightnesses(9)); // horizontal line again
    expect(brightnesses(30)).toEqual(clean);
  });

  // A rewind's smeared bands also split the stream inside the chain and lay it back.
  it.each([['vhs-glitch', [11, 12, 13]], ['channel-change', [9, 10, 11, 12, 13, 14, 15]], ['vhs-rewind', [8, 9, 10, 11, 12, 13, 14, 15]]])('%s repaints only the frames around the cut and keeps every frame of the edit', (style, expected) => {
    const song = join(dir, 'song.wav');
    const clips = ['0x2050a0', '0xa05020'].map((color, i) => {
      const videoPath = join(dir, `clip${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill' };
    });
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    clips[0].transitionOut = style;
    const output = join(dir, `${style}.mp4`);
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    expect(plan.totalDuration).toBe(2);
    expect(plan.sections.map((s) => [s.startSec, s.endSec])).toEqual([[0, 1], [1, 2]]);
    const spreads = frameSpreads(output);
    expect(spreads).toHaveLength(2 * FPS);
    expect(spreads.map((s, f) => (s > 4 ? f : null)).filter((f) => f != null)).toEqual(expected);
  });
});

// Uniquely catches smeared bands nesting each split inside the previous band's overlay: ffmpeg's cost then grows
// exponentially with the bands, and a film with a few rewinds at different strengths never finishes rendering.
describe.skipIf(!ffmpeg)('rewinds at several strengths in one render', () => {
  it('stacks coincident bands on the picture produced by the preceding effect', () => {
    const effects = [
      { frame: 2, style: 'camera-flash', index: 1 },
      { frame: 2, style: 'vhs-rewind', index: 2, strength: 1 },
      { frame: 2, style: 'vhs-rewind', index: 3, strength: 0.5 },
    ];
    const render = (chain) => run(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS}:d=0.5`,
      '-filter_complex', `[0:v]format=yuv420p,${chain}[v]`, '-map', '[v]', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
    const sequential = effects.map((effect, i) => musicVideoTransitionFilter([effect], { width: W, height: H }).replaceAll('smr', `effect${i}smr`)).join(',');
    expect(render(musicVideoTransitionFilter(effects, { width: W, height: H }))).toEqual(render(sequential));
  });

  it('finish within the budget and repaint only their own frames', () => {
    const [w, h] = [320, 180];
    const rewind = (start, strength) => MUSIC_VIDEO_TRANSITION_STYLES['vhs-rewind'].frames.map((_, index) => ({ frame: start + index, style: 'vhs-rewind', index, strength }));
    const glitches = [...rewind(2, 1), ...rewind(12, 0.5), ...rewind(22, 0.25)];
    const chain = musicVideoTransitionFilter(glitches, { width: w, height: h });
    expect(chain.match(/overlay=/g).length).toBeGreaterThanOrEqual(20);
    const output = join(dir, 'rewinds.mp4');
    run(['-f', 'lavfi', '-i', `color=0x2050a0:s=${w}x${h}:r=${FPS}:d=3`, '-filter_complex', `[0:v]format=yuv420p,${chain}[v]`,
      '-map', '[v]', '-pix_fmt', 'yuv420p', '-y', output]);
    const raw = run(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    const size = w * h;
    const changed = Array.from({ length: raw.length / size }, (_, f) => {
      const px = raw.subarray(f * size, (f + 1) * size);
      const mean = px.reduce((sum, v) => sum + v, 0) / size;
      return Math.sqrt(px.reduce((sum, v) => sum + (v - mean) ** 2, 0) / size) > 4 ? f : null;
    }).filter((f) => f != null);
    expect(raw.length / size).toBe(3 * FPS);
    expect(changed.every((f) => glitches.some((g) => g.frame === f))).toBe(true);
    expect(changed).toEqual(expect.arrayContaining([2, 3, 4, 5, 6, 7, 8, 9]));
  });
});

// Uniquely catches a wipe moving its cut or adding time, landing on other
// frames in a shot segment than in the whole-film render, or a glitch stacking on it.
describe.skipIf(!ffmpeg)('a wipe on a cut in the final render', () => {
  // Centre pixel of each frame: red until the iris reaches it, then blue.
  const centres = (path) => {
    const raw = run(['-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const size = W * H * 3;
    const at = ((H / 2) * W + W / 2) * 3;
    return Array.from({ length: raw.length / size }, (_, f) => (raw[f * size + at] > 128 ? 'r' : 'b')).join('');
  };
  const edge = (path) => {
    const raw = run(['-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const size = W * H * 3;
    // The frame's corner stays on the outgoing shot until the iris's last frames.
    return Array.from({ length: raw.length / size }, (_, f) => (raw[f * size] > 128 ? 'r' : 'b')).join('');
  };
  it('keeps the cut and every frame, and paints the same frames shot by shot', () => {
    const song = join(dir, 'wipe-song.wav');
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    const clips = ['0xd02020', '0x2020d0'].map((color, i) => {
      const videoPath = join(dir, `wipe-clip${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill' };
    });
    Object.assign(clips[0], sceneTransitions({ wipeOut: { style: 'iris', lengthSec: 0.5 } }));
    Object.assign(clips[1], sceneTransitions({ transitionIn: 'vhs-glitch' }));
    const output = join(dir, 'wipe.mp4');
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    expect(plan.sections.map((s) => [s.startSec, s.endSec])).toEqual([[0, 1], [1, 2]]);
    // The centre turns at the cut's first frame; the corner only once the iris has covered the frame.
    expect(centres(output)).toBe(`${'r'.repeat(FPS)}${'b'.repeat(FPS)}`);
    const corner = edge(output);
    expect(corner).toHaveLength(2 * FPS);
    expect(corner.slice(0, FPS + 5)).toBe('r'.repeat(FPS + 5));
    expect(corner.slice(FPS + 6)).toBe('b'.repeat(FPS - 6));
    // The incoming shot's glitch in gives way to the outgoing shot's wipe.
    const raw = run(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const size = W * H * 3;
    expect(raw[FPS * 2 * size - 3]).toBeLessThan(80);

    const segmentPath = join(dir, 'wipe-segment.mp4');
    const segment = buildMusicVideoFfmpegArgs(clips, song, segmentPath, { audioDurationSec: 2, segment: { index: 1 } });
    run(segment.args.filter((arg, i) => !(arg === '-progress' || segment.args[i - 1] === '-progress')));
    expect(edge(segmentPath)).toBe(corner.slice(FPS));
  });
});

// Uniquely catches the held outgoing frame losing its own grade (regaining its
// source color at the cut under the incoming shot's grade), whole film or segment.
// Grain puts the held, incoming and finishing grades' labeled graphs in one filter graph.
describe.skipIf(!ffmpeg)('a wipe between differently graded shots', () => {
  it.each([['neutral', 0], ['golden-hour', 0.012]])("keeps each shot's grade on its own picture through the wipe, with %s incoming at grain %d", (preset, grain) => {
    const song = join(dir, 'wipe-grade-song.wav');
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    const clips = ['0xd02020', '0x2020d0'].map((color, i) => {
      const videoPath = join(dir, `wipe-grade-clip${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill' };
    });
    Object.assign(clips[0], sceneTransitions({ wipeOut: { style: 'iris', lengthSec: 0.5 } }));
    const grade = { preset, grain, sections: [{ sceneId: 's0', preset: 'monochrome' }] };
    const corners = (path) => {
      const raw = run(['-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const size = W * H * 3;
      // 'g' gray (the graded outgoing shot), 'b' the incoming shot, 'r' an ungraded red.
      return Array.from({ length: raw.length / size }, (_, f) => {
        const [r, g, b] = raw.subarray(f * size, f * size + 3);
        return b > r + 60 ? 'b' : r > g + 60 ? 'r' : 'g';
      }).join('');
    };
    const centre = (path) => {
      const raw = run(['-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const size = W * H * 3;
      const at = ((H / 2) * W + W / 2) * 3;
      return Array.from({ length: raw.length / size }, (_, f) => (raw[f * size + at + 2] > raw[f * size + at] + 60 ? 'b' : 'x')).join('');
    };
    const output = join(dir, 'wipe-grade.mp4');
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2, grade });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    // Every grade's labels are its own: each opens once and closes once.
    const labels = plan.args[plan.args.indexOf('-filter_complex') + 1].match(/\[grade\w*\]/g) ?? [];
    expect(labels.every((label) => labels.filter((other) => other === label).length === 2)).toBe(true);
    const film = corners(output);
    expect(film.slice(0, FPS + 5)).toBe('g'.repeat(FPS + 5));
    expect(film.slice(FPS + 6)).toBe('b'.repeat(FPS - 6));
    // The incoming shot keeps its own grade from its first frame.
    expect(centre(output).slice(FPS)).toBe('b'.repeat(FPS));
    const segmentPath = join(dir, 'wipe-grade-segment.mp4');
    const segment = buildMusicVideoFfmpegArgs(clips, song, segmentPath, { audioDurationSec: 2, grade, segment: { index: 1 } });
    run(segment.args.filter((arg, i) => !(arg === '-progress' || segment.args[i - 1] === '-progress')));
    expect(corners(segmentPath)).toBe(film.slice(FPS));
  });
});

// Uniquely catches the encode's output rate drifting from the project's fps
// (ffmpeg 7.0 picked 25 fps and re-timed the graph's frames, #11476).
describe('the render pins the output frame rate', () => {
  const clipsAt = (fps, videoPath = 'c.mp4') => [0, 1].map((i) => ({ sceneId: `s${i}`, videoPath, width: W, height: H, fps, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill' }));

  it('passes the plan fps as an explicit output rate', () => {
    const { args, fps } = buildMusicVideoFfmpegArgs(clipsAt(FPS), 's.wav', 'o.mp4', { audioDurationSec: 2 });
    expect(fps).toBe(FPS);
    expect(args[args.indexOf('-r') + 1]).toBe(String(FPS));
    expect(args.indexOf('-r')).toBeGreaterThan(args.indexOf('-filter_complex'));
    expect(args.indexOf('-r')).toBeLessThan(args.indexOf('-c:v'));
  });

  it.skipIf(!ffmpeg || !ffprobe)('encodes a stream whose r_frame_rate is the plan fps with one frame per graph frame', () => {
    const song = join(dir, 'fps-song.wav');
    const clips = ['0x2050a0', '0xa05020'].map((color, i) => {
      const videoPath = join(dir, `fps-clip${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { ...clipsAt(FPS, videoPath)[i] };
    });
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    const output = join(dir, 'fps.mp4');
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    const probe = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=r_frame_rate,nb_read_frames', '-of', 'json', output],
    { timeout: FFMPEG_BUDGET_MS, killSignal: 'SIGKILL' }).toString();
    const stream = JSON.parse(probe).streams[0];
    expect(stream.r_frame_rate).toBe(`${FPS}/1`);
    expect(Number(stream.nb_read_frames)).toBe(2 * FPS);
  });
});

// Uniquely catches a film or camera effect's filters failing in ffmpeg, adding
// time, or painting outside its frames around the cut.
describe.skipIf(!ffmpeg)('film and camera effects on a cut in the final render', () => {
  const renderRgb = (name, transitionOut) => {
    const song = join(dir, 'song.wav');
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    const clips = ['0x2050a0', '0xa05020'].map((color, i) => {
      const videoPath = join(dir, `fx${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill' };
    });
    if (transitionOut) clips[0].transitionOut = transitionOut;
    const output = join(dir, `${name}.mp4`);
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    expect(plan.totalDuration).toBe(2);
    return run(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  };
  it.each(['film-burn', 'light-leak', 'gate-jump', 'shutter', 'film-scratches', 'color-split'])('%s repaints only its frames around the cut', (style) => {
    const clean = renderRgb('fx-clean', null);
    const fx = renderRgb(`fx-${style}`, style);
    expect(fx.length).toBe(clean.length);
    const size = W * H * 3;
    const changed = Array.from({ length: fx.length / size }, (_, f) => f)
      .filter((f) => fx.subarray(f * size, (f + 1) * size).some((v, i) => Math.abs(v - clean[f * size + i]) > 6));
    const { lead, frames } = MUSIC_VIDEO_TRANSITION_STYLES[style];
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((f) => f >= FPS - lead && f < FPS - lead + frames.length)).toBe(true);
  });
});

// Uniquely catches a long edit exceeding the cross-platform argument budget:
// the graph must go by file and still render all 360 frames.
describe.skipIf(!ffmpeg)('effects on every cut of a long edit', () => {
  // Catches ffmpeg refusing the graph at filter init: one style's frames on 100+ cuts
  // used to reach its expression depth limit through a flat a+b+c timeline.
  it('accepts one glitch style on hundreds of cuts', () => {
    const pieces = Array.from({ length: 300 }, (_, i) => ({ sceneId: `s${i}`, startFrame: i * 24, endFrame: (i + 1) * 24, transitionOut: 'vhs-rewind' }));
    const filter = musicVideoTransitionFilter(transitionGlitchFrames(pieces), { width: W, height: H });
    const graph = join(dir, 'many-cuts.txt');
    writeFileSync(graph, filter);
    run(['-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${FPS}:d=0.1,format=yuv420p`, filterFileOption, graph, '-f', 'null', '-']);
  });

  it('passes the filter graph to ffmpeg in a file and renders every frame', async () => {
    const deadline = performance.now() + LONG_EDIT_BUDGET_MS;
    const timings = [];
    let version = 'unprobed';
    let graphBytes = 0;
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (ms <= 0) throw new Error(`Long-edit cumulative ${LONG_EDIT_BUDGET_MS}ms subprocess budget exhausted`);
      return ms;
    };
    const measured = async (phase, fn) => {
      const start = performance.now();
      try {
        return await fn();
      } catch (err) {
        // Avoid echoing the graph/argv: report the failing phase and a bounded
        // ffmpeg stderr tail, including ETIMEDOUT and SIGKILL on a deadline.
        const stderr = String(err.stderr || '').trim().slice(-1000).replace(/\r?\n/g, ' | ');
        throw new Error(`Long-edit ${phase} failed: ${err.code || err.message}; signal=${err.signal || 'none'}; ${stderr}`);
      } finally {
        timings.push(`${phase}=${Math.round(performance.now() - start)}ms`);
      }
    };
    try {
      version = await measured('version', () => execFileSync(ffmpeg, ['-version'], { timeout: Math.min(5000, remaining()), killSignal: 'SIGKILL' }).toString().split('\n')[0]);
      const song = join(dir, 'long-song.wav');
      await measured('audio-fixture', () => run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-y', song], remaining()));
      const videoPath = join(dir, 'long-clip.mp4');
      await measured('video-fixture', () => run(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath], remaining()));
      const styles = ['light-leak', 'vhs-rewind', 'film-burn'];
      const clips = Array.from({ length: 30 }, (_, i) => ({
        videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill',
        ...sceneTransitions({ sceneId: `s${i}`, startSec: i, endSec: i + 1, transitionIn: styles[i % 3], transitionOut: styles[(i + 1) % 3], glitches: [{ atSec: 0.5, style: styles[(i + 2) % 3] }] }),
        sceneId: `s${i}`,
      }));
      const output = join(dir, 'long-edit.mp4');
      const plan = await measured('graph-plan', () => buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 30 }));
      const graph = plan.args[plan.args.indexOf('-filter_complex') + 1];
      expect(Buffer.byteLength(graph)).toBeGreaterThan(FILTER_GRAPH_ARG_LIMIT);
      graphBytes = Buffer.byteLength(graph);
      const encode = await measured('graph-file', () => filterGraphViaFile(ffmpeg, plan.args, join(dir, 'long-edit.filtergraph')));
      expect(encode.args).not.toContain('-filter_complex');
      expect(encode.args).not.toContain(graph);
      expect(readFileSync(encode.file, 'utf8')).toBe(graph);
      await measured('encode', () => run(encode.args.filter((arg, i) => !(arg === '-progress' || encode.args[i - 1] === '-progress')), remaining()));
      expect(await measured('decode', () => frameSpreads(output, remaining()))).toHaveLength(30 * FPS);
    } finally {
      console.log(`⏱️ Long-edit ${version}; workers=${process.env.PORTOS_PREGATE_MAX_WORKERS || process.env.PORTOS_CI_MAX_WORKERS || 'runner default'}; threads=1/input,1/output,1/filter; budget=${LONG_EDIT_BUDGET_MS}ms; graph=${graphBytes}B; ${timings.join(', ')}`);
    }
  }, LONG_EDIT_TEST_TIMEOUT_MS);
});

// Uniquely catches the in-shot glitch filters failing in ffmpeg, landing on
// the wrong frames, or adding time to the edit.
describe.skipIf(!ffmpeg)('a color block glitch inside a shot in the final render', () => {
  it('repaints only the frames from its time in the shot and keeps every frame of the edit', () => {
    const song = join(dir, 'song.wav');
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    const scenes = [{ sceneId: 's0', startSec: 0, endSec: 1, glitches: [{ atSec: 0.5, style: 'color-block', lengthSec: 0.25 }] }, { sceneId: 's1', startSec: 1, endSec: 2 }];
    const clips = ['0x2050a0', '0xa05020'].map((color, i) => {
      const videoPath = join(dir, `shot${i}.mp4`);
      run(['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
      return { sceneId: `s${i}`, videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill', ...sceneTransitions(scenes[i]) };
    });
    const output = join(dir, 'color-block.mp4');
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 2 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    expect(plan.totalDuration).toBe(2);
    const spreads = frameSpreads(output);
    expect(spreads).toHaveLength(2 * FPS);
    expect(spreads.map((s, f) => (s > 1 ? f : null)).filter((f) => f != null)).toEqual([6, 7, 8]);
  });
});

// Uniquely catches a leak's color or entry edge reaching the animatic but not
// the export, and a strength that does not weaken the exported wash.
describe.skipIf(!ffmpeg)('a light leak inside a shot in the final render', () => {
  const renderLeak = (name, glitch) => {
    const song = join(dir, 'song.wav');
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', song]);
    const videoPath = join(dir, 'leak-shot.mp4');
    run(['-f', 'lavfi', '-i', `color=0x404040:s=${W}x${H}:r=${FPS}:d=1`, '-pix_fmt', 'yuv420p', '-y', videoPath]);
    const scene = { sceneId: 's0', startSec: 0, endSec: 1, glitches: [{ atSec: 0.1, style: 'light-leak', ...glitch }] };
    const clips = [{ sceneId: 's0', videoPath, width: W, height: H, fps: FPS, duration: 1, sourceSec: 1, loop: false, inSec: 0, outSec: 1, frameFit: 'fill', ...sceneTransitions(scene) }];
    const output = join(dir, `${name}.mp4`);
    const plan = buildMusicVideoFfmpegArgs(clips, song, output, { audioDurationSec: 1 });
    run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
    const raw = run(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    // The wash peaks on the style's fifth frame (0.1 s in at 12 fps is frame 1).
    const frame = raw.subarray(5 * W * H * 3, 6 * W * H * 3);
    const at = (x, y) => [...frame.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
    return { left: at(2, H / 2), right: at(W - 3, H / 2) };
  };
  it('washes in from the chosen edge in the chosen color, weaker at a lower strength', () => {
    const corner = renderLeak('leak-default', {});
    // The default leak still pours in from the left and top.
    expect(corner.left[0]).toBeGreaterThan(corner.right[0] + 20);
    const green = renderLeak('leak-green-right', { color: '#00ff00', edge: 'right' });
    expect(green.right[1]).toBeGreaterThan(green.left[1] + 20);
    expect(green.right[1]).toBeGreaterThan(green.right[0] + 20);
    const faint = renderLeak('leak-green-right-faint', { color: '#00ff00', edge: 'right', strength: 0.3 });
    expect(faint.right[1]).toBeLessThan(green.right[1] - 10);
    expect(faint.right[1]).toBeGreaterThan(faint.left[1]);
  });

  it('renders the new optical light styles (screen edge bleed and radial corner flare) cleanly in ffmpeg', () => {
    const clip = join(dir, 'dark-light-styles.mp4');
    const song = join(dir, 'dark-light-styles.wav');
    run(['-f', 'lavfi', '-i', `color=0x181820:s=${W}x${H}:r=${FPS}:d=2`, '-pix_fmt', 'yuv420p', '-y', clip]);
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', song]);
    for (const style of ['light-bleed', 'corner-flare', 'edge-fog', 'light-streak', 'overexpose']) {
      const output = join(dir, `${style}-shot.mp4`);
      const scene = { sceneId: 's0', startSec: 0, endSec: 2, glitches: [{ atSec: 0.5, style, color: '#f9c57b', edge: 'right' }] };
      const plan = buildMusicVideoFfmpegArgs([{
        sceneId: 's0', videoPath: clip, width: W, height: H, fps: FPS, duration: 2, sourceSec: 2, loop: false, inSec: 0, outSec: 2, frameFit: 'fill',
        ...sceneTransitions(scene),
      }], song, output, { audioDurationSec: 2 });
      run(plan.args.filter((arg, i) => !(arg === '-progress' || plan.args[i - 1] === '-progress')));
      const raw = run(['-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const frameBytes = W * H * 3;
      // Peak frame around index 5 of the 11-frame style (frame 6 + 5 = 11) should be noticeably brighter than frame 0.
      const sumLuma = (f) => {
        let sum = 0;
        for (let p = 0; p < frameBytes; p += 3) sum += raw[f * frameBytes + p] + raw[f * frameBytes + p + 1] + raw[f * frameBytes + p + 2];
        return sum / (W * H * 3);
      };
      expect(sumLuma(11), style).toBeGreaterThan(sumLuma(0) + 12);
    }
  });
});

// Uniquely catches radial flare edge mirroring/rotation and tinted-style color inheritance.
describe('new optical light styles', () => {
  it('re-anchors radial flares to the chosen edge and applies custom color with lighter core', () => {
    const left = glitchFrameParams({ style: 'corner-flare', index: 5, color: 'f9c57b', edge: 'left' });
    const right = glitchFrameParams({ style: 'corner-flare', index: 5, color: 'f9c57b', edge: 'right' });
    const top = glitchFrameParams({ style: 'corner-flare', index: 5, color: 'f9c57b', edge: 'top' });
    const bottom = glitchFrameParams({ style: 'corner-flare', index: 5, color: 'f9c57b', edge: 'bottom' });
    expect(left.glows[0]).toMatchObject({ shape: 'radial', color: 'f9c57b', blend: 'screen' });
    expect(left.glows[1].color).not.toBe('f9c57b');
    expect(right.glows[0].x).toBeCloseTo(1 - left.glows[0].x);
    expect(top.glows[0].y).toBeCloseTo(left.glows[0].x);
    expect(bottom.glows[0].y).toBeCloseTo(1 - left.glows[0].x);
  });

  it('stacks multiple overlapping effects on the same frame in order for preview and document renders', () => {
    const piece = {
      sceneId: 's1', startFrame: 0, endFrame: 48,
      ...sceneTransitions({
        sceneId: 's1', startSec: 0, endSec: 2,
        glitches: [
          { atSec: 0, style: 'corner-flare', lengthSec: 2, color: '#f9c57b', edge: 'left' },
          { atSec: 0, style: 'edge-fog', lengthSec: 2, color: '#e83814', edge: 'right' },
        ],
      }),
    };
    const merged = mergeGlitchFrames(shotGlitchFrames([piece], 24));
    const hit = transitionFrameAt(merged, 24);
    expect(hit.params.layers).toHaveLength(2);
    expect(hit.params.layers[0].glows[0]).toMatchObject({ shape: 'radial', color: 'f9c57b' });
    expect(hit.params.layers[1].glows[0]).toMatchObject({ side: 'right', color: 'e83814' });

    const grouped = groupedEffectFrames(merged);
    const frame24 = grouped.find((e) => e.frame === 24);
    expect(frame24.params.layers).toHaveLength(2);
  });

  it('indexes glitch frames in a Map with identical single, stacked, null, and invalid-style lookups without mutating entries', () => {
    expect(indexTransitionFrames(null).size).toBe(0);
    expect(indexTransitionFrames(undefined).size).toBe(0);
    expect(indexTransitionFrames([]).size).toBe(0);
    expect(transitionFrameAt(indexTransitionFrames([]), 0)).toBeNull();

    const single = Object.freeze({ frame: 5, style: 'film-burn', index: 0 });
    const firstLayer = Object.freeze({ frame: 24, style: 'corner-flare', index: 5, color: 'f9c57b', edge: 'left' });
    const secondLayer = Object.freeze({ frame: 24, style: 'edge-fog', index: 5, color: 'e83814', edge: 'right' });
    const invalidSingle = Object.freeze({ frame: 40, style: 'not-a-style', index: 0 });
    const invalidStackA = Object.freeze({ frame: 41, style: 'not-a-style', index: 0 });
    const invalidStackB = Object.freeze({ frame: 41, style: 'also-invalid', index: 0 });
    const list = [single, firstLayer, secondLayer, invalidSingle, invalidStackA, invalidStackB];
    const indexed = indexTransitionFrames(list);

    expect(indexed).toBeInstanceOf(Map);
    expect(indexed.size).toBe(4);

    // Single effect matches array lookup and caches resolved object on repeat access.
    const singleHit = transitionFrameAt(indexed, 5);
    expect(singleHit).toEqual(transitionFrameAt(list, 5));
    expect(singleHit.params).toBe(MUSIC_VIDEO_TRANSITION_STYLES['film-burn'].frames[0]);
    expect(transitionFrameAt(indexed, 5)).toBe(singleHit);

    // Stacked effects preserve layer order and match array lookup.
    const stackedHit = transitionFrameAt(indexed, 24);
    expect(stackedHit).toEqual(transitionFrameAt(list, 24));
    expect(stackedHit.params.layers).toHaveLength(2);
    expect(stackedHit.params.layers[0].glows[0]).toMatchObject({ shape: 'radial', color: 'f9c57b' });
    expect(stackedHit.params.layers[1].glows[0]).toMatchObject({ side: 'right', color: 'e83814' });
    expect(transitionFrameAt(indexed, 24)).toBe(stackedHit);

    // Missing frames and frames where all entries have invalid styles resolve to null.
    expect(transitionFrameAt(indexed, 999)).toBeNull();
    expect(transitionFrameAt(indexed, 40)).toBeNull();
    expect(transitionFrameAt(indexed, 41)).toBeNull();
    expect(transitionFrameAt(list, 40)).toBeNull();
    expect(transitionFrameAt(list, 41)).toBeNull();
  });

  it('resolves indexed transitionFrameAt lookups in O(1) without scanning other frames, re-reading cached entries, or touching the source array', () => {
    let frameReads = 0;
    let styleReads = 0;
    const makeEntry = (frame, style, extra) => {
      const entry = { index: frame % 6, ...extra };
      Object.defineProperty(entry, 'frame', {
        enumerable: true,
        get() {
          frameReads++;
          return frame;
        },
      });
      Object.defineProperty(entry, 'style', {
        enumerable: true,
        get() {
          styleReads++;
          return style;
        },
      });
      return entry;
    };

    const totalFrames = 5000;
    const large = [];
    for (let frame = 0; frame < totalFrames; frame++) {
      large.push(makeEntry(frame, 'corner-flare', { color: 'f9c57b', edge: 'left' }));
      if (frame % 3 === 0) large.push(makeEntry(frame, 'edge-fog', { color: 'e83814', edge: 'right' }));
    }

    const indexed = indexTransitionFrames(large);

    // Parity against the array path, and verify the instrumentation detects O(N) array scans.
    for (const sample of [0, 123, 124, 2500, totalFrames - 1]) {
      const indexedHit = transitionFrameAt(indexed, sample);
      frameReads = 0;
      const arrayHit = transitionFrameAt(large, sample);
      expect(frameReads).toBeGreaterThanOrEqual(large.length);
      expect(indexedHit).toEqual(arrayHit);
    }

    // Missing frames perform zero entry property reads.
    frameReads = 0;
    styleReads = 0;
    expect(transitionFrameAt(indexed, totalFrames + 100)).toBeNull();
    expect(frameReads).toBe(0);
    expect(styleReads).toBe(0);

    // 600 distinct cold lookups read only their own frame entry (1 spread read per frame), never scanning the full timeline.
    const coldFrames = Array.from({ length: 600 }, (_, i) => ((i + 1) * 7) % totalFrames).filter((f) => ![0, 123, 124, 2500, totalFrames - 1].includes(f));
    frameReads = 0;
    styleReads = 0;
    const resolved = coldFrames.map((f) => transitionFrameAt(indexed, f));
    expect(resolved.every(Boolean)).toBe(true);
    expect(frameReads).toBe(coldFrames.length);
    expect(styleReads).toBeLessThanOrEqual(coldFrames.length * 4);

    // Repeat lookups hit the per-frame cache with zero property reads and identical object references.
    frameReads = 0;
    styleReads = 0;
    for (let i = 0; i < coldFrames.length; i++) {
      expect(transitionFrameAt(indexed, coldFrames[i])).toBe(resolved[i]);
    }
    expect(frameReads).toBe(0);
    expect(styleReads).toBe(0);

    // Indexed lookups never access the original array after indexing (even for previously uncached frames).
    const uncachedFrame = 4998;
    expect(coldFrames).not.toContain(uncachedFrame);
    large.length = 0;
    const afterClear = transitionFrameAt(indexed, uncachedFrame);
    expect(afterClear).not.toBeNull();
    expect(afterClear.frame).toBe(uncachedFrame);
    expect(afterClear.params.layers).toHaveLength(2);
  });
});

// Uniquely catches the scene PATCH refusing the new fields, keeping a cleared one, or taking an unknown style.
describe('a shot\'s transitions on the board', () => {
  const project = { id: 'mv-1', scenes: [{ sceneId: 's1', order: 0, startSec: 0, endSec: 4, takes: [] }] };
  it('saves a glitch on either side, clears it with null and refuses an unknown style', () => {
    const { project: set } = applySceneUpdate(project, 's1', { transitionIn: 'vhs-dropout', transitionOut: 'vhs-glitch' });
    expect(set.scenes[0]).toMatchObject({ transitionIn: 'vhs-dropout', transitionOut: 'vhs-glitch' });
    const { project: cleared } = applySceneUpdate(set, 's1', { transitionOut: null });
    expect(cleared.scenes[0].transitionOut).toBeNull();
    expect(() => applySceneUpdate(project, 's1', { transitionOut: 'crossfade' })).toThrow();
  });

  it('saves a wipe with its length and edge, clears it with null and refuses an unknown style or length', () => {
    const { project: set } = applySceneUpdate(project, 's1', { wipeOut: { style: 'heart', lengthSec: 0.5, color: '#ff3366' } });
    expect(set.scenes[0].wipeOut).toEqual({ style: 'heart', lengthSec: 0.5, color: '#ff3366' });
    expect(applySceneUpdate(set, 's1', { wipeOut: null }).project.scenes[0].wipeOut).toBeNull();
    expect(() => applySceneUpdate(project, 's1', { wipeOut: { style: 'crossfade' } })).toThrow();
    expect(() => applySceneUpdate(project, 's1', { wipeOut: { style: 'iris', lengthSec: 5 } })).toThrow();
  });

  it('varies wipes over a run of shots, replacing their glitches out and leaving the last cut alone', () => {
    const scenes = Array.from({ length: 6 }, (_, i) => ({ sceneId: `s${i}`, order: i, startSec: i, endSec: i + 1, takes: [], transitionOut: 'vhs-glitch' }));
    const { project: varied, scenes: changed } = varySceneWipes({ id: 'mv-1', scenes }, { fromSceneId: 's1', count: 1000, styles: ['iris', 'push-left', 'clock'], color: '#00ff00', seed: 4 });
    // s1..s4 have a cut out; the last shot has none.
    expect(changed.map((scene) => scene.sceneId)).toEqual(['s1', 's2', 's3', 's4']);
    const styles = varied.scenes.slice(1, 5).map((scene) => scene.wipeOut.style);
    styles.slice(1).forEach((style, i) => expect(style).not.toBe(styles[i]));
    varied.scenes.slice(1, 5).forEach((scene) => {
      expect(scene.transitionOut).toBeNull();
      expect('color' in scene.wipeOut).toBe(scene.wipeOut.style === 'iris');
    });
    expect(varied.scenes[0].transitionOut).toBe('vhs-glitch');
    expect(varied.scenes[5].wipeOut ?? null).toBeNull();
  });

  it('saves in-shot glitches, clears them with null and refuses an unknown style', () => {
    const glitches = [{ atSec: 1.5, style: 'color-block', lengthSec: 0.5 }];
    const { project: set } = applySceneUpdate(project, 's1', { glitches });
    expect(set.scenes[0].glitches).toEqual(glitches);
    expect(applySceneUpdate(set, 's1', { glitches: null }).project.scenes[0].glitches).toBeNull();
    expect(() => applySceneUpdate(project, 's1', { glitches: [{ atSec: 1, style: 'crossfade' }] })).toThrow();
  });

  it('saves an effect\'s strength, repeats and leak color and edge, and refuses them out of range', () => {
    const glitches = [{ atSec: 0.5, style: 'light-leak', strength: 0.6, count: 4, everySec: 0.75, color: '#ffb36b', edge: 'right' }];
    expect(applySceneUpdate(project, 's1', { glitches }).project.scenes[0].glitches).toEqual(glitches);
    for (const bad of [{ strength: 1.5 }, { count: 0 }, { count: 65 }, { everySec: 0.01 }, { color: 'orange' }, { edge: 'middle' }]) {
      expect(() => applySceneUpdate(project, 's1', { glitches: [{ atSec: 1, style: 'gate-jump', ...bad }] }), JSON.stringify(bad)).toThrow();
    }
  });
});
