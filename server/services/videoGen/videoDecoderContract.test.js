import { describe, expect, it, vi } from 'vitest';
import { buildLtx2Args } from './renderArgs/ltx.js';
import { assertVideoDecoderSupported } from './videoDecoderContract.js';

vi.mock(import('./runtimes.js'), async (importOriginal) => ({
  ...await importOriginal(),
  assertByovRuntimeInstalled: vi.fn(),
}));

const ltx25 = { id: 'ltx25_mlx_q8', runtime: 'ltx25' };

describe('LTX diffusion decoder contract', () => {
  it.each(['image', 'text', 'ic-ingredients-25'])('accepts a local LTX 2.5 %s render', (mode) => {
    expect(() => assertVideoDecoderSupported({ ltxVideoDecoder: 'diffusion' }, ltx25, mode)).not.toThrow();
  });

  it.each([
    ['local', 'a2v', ltx25, 1], ['local', 'fflf', ltx25, 1],
    ['local', 'image', ltx25, 2], ['local', 'image', { runtime: 'ltx2' }, 1],
    ['remote', 'image', ltx25, 1], ['fal', 'image', ltx25, 1],
  ])('refuses unsupported %s/%s requests', (backend, mode, model, chunks) => {
    expect(() => assertVideoDecoderSupported({ ltxVideoDecoder: 'diffusion', chunks }, model, mode, backend))
      .toThrow(expect.objectContaining({ code: 'VIDEO_DECODER_UNSUPPORTED' }));
  });

  it('passes both opt-in flags to the bridge, with no decoder override by default', async () => {
    const options = { model: ltx25, ltxModelPath: '/cache/ltx', prompt: 'a shot',
      width: 768, height: 448, numFrames: 73, fps: 24, steps: 30, guidance: 3, seed: 1, mode: 'image',
      sourceImagePath: '/fixtures/shot.png', outputPath: '/tmp/shot.mp4', disableAudio: true };
    expect((await buildLtx2Args(options)).args).not.toContain('--video-decoder');
    const { args } = await buildLtx2Args({ ...options, ltxVideoDecoder: 'diffusion' });
    expect(args).toContain('--no-audio');
    expect(args[args.indexOf('--video-decoder') + 1]).toBe('diffusion');
  });
});
