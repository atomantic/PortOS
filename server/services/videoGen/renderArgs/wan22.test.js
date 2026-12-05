import { describe, expect, it, vi } from 'vitest';
import { buildWan22CudaArgs } from './wan22.js';

vi.mock('../runtimes.js', () => ({
  WAN22_CUDA_HELPER_SCRIPT: 'generate_wan22_cuda.py',
  WAN22_CUDA_VENV_PYTHON: 'python',
  assertByovRuntimeInstalled: vi.fn(),
}));

const render = {
  model: { runtime: 'wan22_cuda', repo: 'example/wan', revision: 'pinned', supportedModes: ['text'] },
  wanModelPath: '/cached/wan',
  mode: 'text',
  prompt: 'light rain',
  width: 832,
  height: 480,
  numFrames: 81,
  fps: 24,
  steps: 12,
  seed: 1,
  outputPath: 'video.mp4',
};

describe('buildWan22CudaArgs', () => {
  it('passes the resolved Windows executable as a single argument', async () => {
    const ffmpegPath = 'C:/Program Files/FFmpeg/bin/ffmpeg.exe';
    const { args } = await buildWan22CudaArgs({ ...render, ffmpegPath });
    expect(args.slice(args.indexOf('--ffmpeg'), args.indexOf('--ffmpeg') + 2)).toEqual(['--ffmpeg', ffmpegPath]);
  });

  it('fails before launching Python when libx264 is unavailable', async () => {
    await expect(buildWan22CudaArgs(render)).rejects.toThrow(expect.objectContaining({ code: 'FFMPEG_MISSING' }));
  });
});
