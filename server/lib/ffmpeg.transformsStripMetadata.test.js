/** Every clip transform must leave the source's filming location and device tags behind (#27873). */
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildExtendCopyArgs, buildExtendSpliceArgs, buildTrimConcatArgs, cutVideoSegment, filterVideoFrames, findFfmpeg, findFfprobe,
  STRIP_METADATA_ARGS, trimVideoFromFrame, upscaleVideo2x,
} from './ffmpeg.js';
import { finalizeUpscaleOutput } from '../services/videoGen/upscaleFfmpeg.js';

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
const PLACE = '+12.3456-045.6789/';

const beforeOutput = (args, output) => args.slice(args.indexOf(output) - 16, args.indexOf(output)).join(' ');

describe('pure builders', () => {
  const stripped = STRIP_METADATA_ARGS.join(' ');

  it('strips metadata on every delivered output, after the codec and map options', () => {
    const concat = buildTrimConcatArgs({ inputs: [{ path: 'a' }, { path: 'b', startFrame: 2 }], outPath: 'out.mp4', fps: 10 });
    expect(beforeOutput(concat, 'out.mp4')).toContain(stripped);
    const options = { outPath: 'out.mp4', masterOutPath: 'out.flac', keepFrames: 5, fps: 10, audio: 'generated' };
    const splice = buildExtendSpliceArgs({ ...options, sourcePath: 'a', generatedPath: 'b', newStartFrame: 5, width: 64, height: 32 });
    const copy = buildExtendCopyArgs({ ...options, listPath: 'list', generatedPath: 'b' });
    for (const args of [splice, copy]) {
      expect(beforeOutput(args, 'out.mp4')).toContain(stripped);
      expect(beforeOutput(args, 'out.flac')).toContain(stripped);
    }
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('clip transforms on a located, rotated phone clip', () => {
  let dir;
  let source;
  const run = (args) => execFileSync(ffmpeg, ['-v', 'error', ...args]);
  const probe = (file) => {
    const { streams, format } = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }));
    const video = streams.find((stream) => stream.codec_type === 'video');
    const rotation = video.side_data_list?.find((data) => data.rotation !== undefined)?.rotation ?? 0;
    const size = Math.abs(rotation) === 90 ? [video.height, video.width] : [video.width, video.height];
    return { size, rotation, color: video.color_space, tags: JSON.stringify([format.tags, ...streams.map((stream) => stream.tags)]) };
  };
  const expectClean = async (file) => {
    const bytes = await readFile(file);
    expect(bytes.includes('12.3456'), file).toBe(false);
    expect(bytes.includes('ExampleHandler'), file).toBe(false);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-transform-meta-'));
    const plain = join(dir, 'plain.mp4');
    source = join(dir, 'phone.mov');
    run(['-f', 'lavfi', '-i', 'testsrc2=s=64x32:r=10:d=0.5', '-f', 'lavfi', '-i', 'sine=d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', plain]);
    // QuickTime writes the place as text, so a byte search can find it.
    run(['-display_rotation', '90', '-i', plain, '-c', 'copy', '-metadata', `location=${PLACE}`, '-metadata:s:a:0', 'handler_name=ExampleHandler', '-y', source]);
    expect((await readFile(source)).includes('12.3456')).toBe(true);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('trim, filter, cut, upscale and upscale finishing drop the tags and keep the displayed orientation', async () => {
    const out = (name) => join(dir, `${name}.mp4`);
    expect(await trimVideoFromFrame(source, out('trim'), { startFrame: 1, fps: 10 })).toMatchObject({ ok: true });
    expect(await filterVideoFrames(source, out('filter'), { filter: 'hue=s=0' })).toMatchObject({ ok: true });
    expect(await cutVideoSegment(source, out('cut'), { startSec: 0, endSec: 0.3 })).toMatchObject({ ok: true });
    await copyFile(source, out('upscale'));
    expect(await upscaleVideo2x(out('upscale'))).toMatchObject({ ok: true });
    expect(await finalizeUpscaleOutput(out('trim'), out('finish'), { width: 32, height: 64, frameCount: 4, audioSourcePath: source })).toMatchObject({ ok: true });

    const display = probe(source).size;
    expect(display).toEqual([32, 64]);
    for (const name of ['trim', 'filter', 'cut', 'upscale', 'finish']) {
      await expectClean(out(name));
      expect(probe(out(name)).color, name).toBe('bt709');
      expect(probe(out(name)).size, name).toEqual(name === 'upscale' ? display.map((side) => side * 2) : display);
    }
  });

  it('a stream-copy concat drops the tags and keeps the rotation a plain copy would', async () => {
    const list = join(dir, 'list.txt');
    await writeFile(list, `file '${source}'\nfile '${source}'`);
    const join2 = (name, extra) => {
      run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', ...extra, '-y', join(dir, name)]);
      return probe(join(dir, name));
    };
    const reference = join2('concat-plain.mp4', []);
    const stripped = join2('concat-stripped.mp4', STRIP_METADATA_ARGS);
    expect(stripped.rotation).toBe(reference.rotation);
    await expectClean(join(dir, 'concat-stripped.mp4'));
  });
});
