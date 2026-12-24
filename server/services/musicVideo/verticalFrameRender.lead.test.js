/**
 * The framed vertical's lyric footer follows the singing of a final that opens
 * with a cold open: the master clock runs `leadSec` ahead of the song's lyrics.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, AAC_ENCODE_ARGS } from '../../lib/ffmpeg.js';
import { SOCIAL_VIDEO_ARGS } from './socialCuts.js';

const footerCalls = [];
vi.mock('../../lib/musicVideo/musicVideoVerticalFrame.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, verticalFrameDynamicSvg: (options) => { footerCalls.push(options); return actual.verticalFrameDynamicSvg(options); } };
});
const { renderVerticalFramedVideo } = await import('./verticalFrameRender.js');

let ffmpeg = null;
let dir = null;
beforeAll(async () => {
  ffmpeg = await findFfmpeg();
  if (ffmpeg) dir = mkdtempSync(join(tmpdir(), 'mv-vertical-lead-'));
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('renderVerticalFramedVideo with a cold open', () => {
  it('looks the footer up on the song clock, not the master clock', async () => {
    if (!ffmpeg) return;
    const master = join(dir, 'master.mp4');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x224466:s=1280x720:r=24:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', master]);
    footerCalls.length = 0;
    await renderVerticalFramedVideo({
      ffmpeg, masterPath: master, outputPath: join(dir, 'out.mp4'), startSec: 1, endSec: 2, leadSec: 1,
      frameOptions: { theme: 'cinema-matte', showLyrics: true }, lyrics: [{ text: 'Hold the light still', startSec: 0, endSec: 0.5 }],
      videoArgs: SOCIAL_VIDEO_ARGS, audioArgs: [...AAC_ENCODE_ARGS, '-movflags', '+faststart'],
    });
    expect(footerCalls[0]).toMatchObject({ timeSec: 0, startSec: 0, endSec: 1 });
    expect(footerCalls.at(-1).timeSec).toBeLessThan(1);
  }, 30000);
});
