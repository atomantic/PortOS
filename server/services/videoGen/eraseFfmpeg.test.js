import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runFfmpegProcess } from '../../lib/ffmpeg.js';
import { extractSegmentVideo, finalizeEraseOutput, renderMaskVideo } from './eraseFfmpeg.js';

// The ffmpeg passes are checked through the arguments they would run: no process starts and no file is written.
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  findFfmpeg: vi.fn(async () => '/example/ffmpeg'),
  bt709TagFilter: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(async () => ({ ok: true })),
}));

const lastArgs = () => runFfmpegProcess.mock.calls.at(-1)[0].args;
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];
// The filter graph as ffmpeg reads it, one labelled chain per entry.
const chains = (args) => flagValue(args, '-filter_complex').split(';');

beforeEach(() => {
  runFfmpegProcess.mockClear();
});

describe('extractSegmentVideo', () => {
  // Uniquely catches an uploaded section that is cut one frame short or runs past the chosen range.
  it('uploads exactly the frames from the start frame for the frame count', async () => {
    await extractSegmentVideo('/example/source.mp4', '/example/section.mp4', { startFrame: 10, frameCount: 20 });
    expect(flagValue(lastArgs(), '-vf')).toBe('trim=start_frame=10:end_frame=30,setpts=PTS-STARTPTS');
  });
});

describe('finalizeEraseOutput', () => {
  const base = {
    sourcePath: '/example/source.mp4', erasedPath: '/example/erased.mp4', maskPngPath: '/example/mask.png',
    outPath: '/example/final.mp4', width: 640, height: 360, fps: 24, totalFrames: 100, startFrame: 10, segmentFrames: 20,
  };

  // Uniquely catches a returned picture that covers different frames from the uploaded section, or that
  // splices the wrong original frames back in before and after it.
  it('returns the erased frames over the same range that was uploaded, with the untouched frames around it', async () => {
    await finalizeEraseOutput(base);
    const parts = chains(lastArgs());
    expect(parts).toContain('[src_pre]trim=start_frame=0:end_frame=10,setpts=PTS-STARTPTS,format=yuv420p[seg_pre]');
    expect(parts).toContain('[src_post]trim=start_frame=30:end_frame=100,setpts=PTS-STARTPTS,format=yuv420p[seg_post]');
    expect(parts.some((p) => p.startsWith('[src_mid]trim=start_frame=10:end_frame=30,'))).toBe(true);
    expect(parts.some((p) => p.startsWith('[1:v]') && p.includes(',trim=end_frame=20,'))).toBe(true);
    expect(flagValue(lastArgs(), '-map')).toBe('[vout]');
    expect(parts.at(-1)).toBe('[seg_pre][seg_mid][seg_post]concat=n=3:v=1:a=0[vout]');
  });

  // Uniquely catches a picture that is laid over the original everywhere, instead of only where the mask paints.
  it('lays the erased picture over the original only through the painted mask', async () => {
    await finalizeEraseOutput(base);
    const args = lastArgs();
    expect(args.join(' ')).toContain('-map_metadata -1');
    expect(args).toContain('/example/mask.png');
    const parts = chains(args);
    expect(parts.some((p) => p.startsWith('[2:v]') && p.includes('format=gray'))).toBe(true);
    expect(parts).toContain('[erased_rgba][mask_gray]alphamerge[erased_alpha]');
    expect(parts).toContain('[orig_rgba][erased_alpha]overlay=0:0:shortest=1,format=yuv420p[seg_mid]');
  });

  // Uniquely catches a whole-frame replacement that ignores the mask when the caller asks for it.
  it('replaces the whole segment without a mask when the caller does not limit it to the mask', async () => {
    await finalizeEraseOutput({ ...base, compositeMaskOnly: false });
    const args = lastArgs();
    expect(args).not.toContain('/example/mask.png');
    const parts = chains(args);
    expect(parts).toContain('[erased_norm]format=yuv420p[seg_mid]');
    expect(parts.some((p) => p.includes('alphamerge'))).toBe(false);
  });
});

// ffmpeg stops, after the paid erase has run, on a label that is read but never written or written but never read.
describe('finalizeEraseOutput filter graph', () => {
  const sections = [['start', 0, 20], ['end', 80, 20], ['whole clip', 0, 100]];
  it.each(sections.flatMap((section) => [[...section, true], [...section, false]]))(
    'connects every label for the %s (from frame %i, %i frames, mask: %s)', async (_name, startFrame, segmentFrames, masked) => {
      await finalizeEraseOutput({
        sourcePath: '/example/source.mp4', erasedPath: '/example/erased.mp4', maskPngPath: masked ? '/example/mask.png' : null,
        outPath: '/example/final.mp4', width: 640, height: 360, fps: 24, totalFrames: 100, startFrame, segmentFrames,
      });
      const args = lastArgs();
      const written = [];
      const read = args.filter((_arg, i) => args[i - 1] === '-map').filter((label) => label.startsWith('['));
      for (const chain of chains(args)) {
        read.push(...chain.match(/^(?:\[[^\]]+\])+/)[0].match(/\[[^\]]+\]/g));
        written.push(...chain.match(/(?:\[[^\]]+\])+$/)[0].match(/\[[^\]]+\]/g));
      }
      // `[0:v]` names an input file, which no chain writes.
      expect(read.filter((label) => !/^\[\d+:/.test(label)).sort()).toEqual(written.sort());
      expect(new Set(written).size).toBe(written.length);
    });
});

describe('renderMaskVideo', () => {
  const geometry = { width: 640, height: 360, fps: 24, frameCount: 48 };

  // Uniquely catches a mask that is flipped when the caller did not ask for it.
  it('keeps the painted mask as written unless asked to invert it', async () => {
    await renderMaskVideo('/example/mask.png', '/example/mask.mp4', geometry);
    expect(flagValue(lastArgs(), '-vf')).not.toContain('negate');
  });

  // Uniquely catches an inversion that is dropped when the caller asks for it.
  it('inverts the mask only when asked', async () => {
    await renderMaskVideo('/example/mask.png', '/example/mask.mp4', { ...geometry, invert: true });
    expect(flagValue(lastArgs(), '-vf')).toContain('format=gray,negate,trim=end_frame=48');
  });
});
