import { describe, it, expect } from 'vitest';
import {
  videoModeContractError,
  videoChainUnsupportedError,
  modelHasVideoModeContract,
  __VIDEO_MODE_GATED_RUNTIMESForTests,
  MINIMAX_H3_MODES,
} from './modeContract.js';

// Fake registry entries — never a real install's media-models.json.
const wan = (supportedModes) => ({ runtime: 'wan22', name: 'Example Wan Profile', supportedModes });
const wanCuda = (supportedModes) => ({ runtime: 'wan22_cuda', name: 'Example Wan CUDA Profile', supportedModes });
const ltx25Cuda = (supportedModes) => ({ runtime: 'ltx25_cuda', name: 'Example LTX-2.5 CUDA Profile', supportedModes });
const fv = (supportedModes) => ({ runtime: 'fastvideo', name: 'Example FastVideo Model', supportedModes });
const h3 = (supportedModes) => ({ runtime: 'minimax_h3', name: 'Example H3', supportedModes });
const ref2va = (supportedModes = ['a2v']) => ({ runtime: 'minimax_h3_ref2va', name: 'Example H3 Ref2VA', supportedModes });

describe('videoModeContractError — shared gate', () => {
  it('gates exactly the runtimes that declare a contract row', () => {
    expect([...__VIDEO_MODE_GATED_RUNTIMESForTests].sort()).toEqual(['fastvideo', 'ltx25_cuda', 'minimax_h3', 'minimax_h3_cuda', 'minimax_h3_ref2va', 'wan22', 'wan22_cuda']);
    for (const runtime of __VIDEO_MODE_GATED_RUNTIMESForTests) {
      expect(modelHasVideoModeContract({ runtime }), runtime).toBe(true);
    }
    for (const runtime of ['ltx2', 'mlx_video', undefined]) {
      expect(modelHasVideoModeContract({ runtime }), String(runtime)).toBe(false);
    }
  });

  it.each(['ltx2', 'mlx_video', undefined])('leaves the %s runtime ungated', (runtime) => {
    expect(videoModeContractError({
      model: { runtime, name: 'Example Model' }, mode: 'extend', hasFirstImage: true,
    })).toBeNull();
  });

  it('enforces a pre-distilled model’s declared single-image mode and rejects extra conditioning', () => {
    const model = { runtime: 'ltx2', ltxPipeline: 'distilled', name: 'Distilled', supportedModes: ['text', 'image'] };
    expect(videoModeContractError({ model, mode: 'text' })).toBeNull();
    expect(videoModeContractError({ model, mode: 'image', hasFirstImage: true })).toBeNull();
    expect(videoModeContractError({ model, mode: 'image' })).toMatchObject({ code: 'LTX_DISTILLED_I2V_REQUIRES_IMAGE' });
    expect(videoModeContractError({ model, mode: 'image', hasFirstImage: true, hasLastImage: true })).toMatchObject({ code: 'LTX_DISTILLED_I2V_LAST_IMAGE_CONFLICT' });
    expect(videoModeContractError({ model: { ...model, supportedModes: ['text'] }, mode: 'image', hasFirstImage: true })).toMatchObject({ code: 'LTX_DISTILLED_MODE_UNSUPPORTED' });
    expect(videoModeContractError({ model, mode: 'text', hasFirstImage: true }))
      .toMatchObject({ code: 'LTX_DISTILLED_TEXT_MODE_SOURCE_CONFLICT' });
    expect(videoModeContractError({ model, mode: 'text', audioFile: 'audio.wav' }))
      .toMatchObject({ code: 'LTX_DISTILLED_MODE_UNSUPPORTED' });
  });

  it('returns null for a missing model rather than throwing', () => {
    expect(videoModeContractError({ model: null, mode: 'image' })).toBeNull();
  });

  it('resolves an unset mode from the presence of a first image', () => {
    // t2v-only profile + an image ⇒ the request really asked for i2v.
    expect(videoModeContractError({ model: wan(['text']), hasFirstImage: true }))
      .toMatchObject({ status: 400, code: 'WAN22_MODE_UNSUPPORTED' });
    expect(videoModeContractError({ model: wan(['text']), hasFirstImage: false })).toBeNull();
  });
});

describe('videoModeContractError — CUDA runtime ceilings', () => {
  it('enforces LTX-2.5 CUDA image/source pairing', () => {
    expect(videoModeContractError({ model: ltx25Cuda(['text', 'image']), mode: 'image' }))
      .toMatchObject({ code: 'LTX25_CUDA_I2V_REQUIRES_IMAGE' });
    expect(videoModeContractError({
      model: ltx25Cuda(['text', 'image']), mode: 'text', hasFirstImage: true,
    })).toMatchObject({ code: 'LTX25_CUDA_TEXT_MODE_SOURCE_CONFLICT' });
  });

  it('caps a hand-widened Wan CUDA entry at text mode', () => {
    expect(videoModeContractError({
      model: wanCuda(['text', 'image']), mode: 'image', hasFirstImage: true,
    })).toMatchObject({ code: 'WAN22_MODE_UNSUPPORTED' });
  });
});

describe('videoModeContractError — minimax_h3_ref2va', () => {
  it('requires both a source image and an audio file', () => {
    expect(videoModeContractError({ model: ref2va(), mode: 'a2v', audioFile: '/mock/audio.wav' }))
      .toMatchObject({ code: 'MINIMAX_H3_REF2VA_A2V_REQUIRES_IMAGE' });
    expect(videoModeContractError({ model: ref2va(), mode: 'a2v', hasFirstImage: true }))
      .toMatchObject({ code: 'MINIMAX_H3_REF2VA_A2V_REQUIRES_AUDIO' });
    expect(videoModeContractError({
      model: ref2va(), mode: 'a2v', hasFirstImage: true, audioFile: '/mock/audio.wav',
    })).toBeNull();
  });

  it('rejects non-a2v modes even when a registry was hand-widened', () => {
    expect(videoModeContractError({
      model: ref2va(['a2v', 'image']), mode: 'image', hasFirstImage: true,
    })).toMatchObject({ code: 'MINIMAX_H3_REF2VA_MODE_UNSUPPORTED' });
  });
});

describe('videoModeContractError — wan22 codes and messages', () => {
  it('rejects a mode the profile does not declare', () => {
    const err = videoModeContractError({ model: wan(['text']), mode: 'image', hasFirstImage: true });
    expect(err).toMatchObject({ status: 400, code: 'WAN22_MODE_UNSUPPORTED' });
    expect(err.message).toContain('Example Wan Profile does not support image-to-video');
  });

  // #3737: an entry that declares nothing resolves its runtime's modes rather
  // than declaring nothing — otherwise the server rejects in every mode while
  // the picker (which resolves the same table) offers the model in two.
  it('resolves an entry with no declared supportedModes from its runtime', () => {
    expect(videoModeContractError({ model: wan(undefined), mode: 'text' })).toBeNull();
    expect(videoModeContractError({ model: wan(undefined), mode: 'fflf' }))
      .toMatchObject({ code: 'WAN22_MODE_UNSUPPORTED' });
  });

  it('rejects text mode carrying a source image', () => {
    expect(videoModeContractError({ model: wan(['text', 'image']), mode: 'text', hasFirstImage: true }))
      .toMatchObject({ code: 'WAN22_TEXT_MODE_SOURCE_CONFLICT' });
  });

  it('phrases the missing-source message for the boundary that asked', () => {
    const staged = videoModeContractError({ model: wan(['image']), mode: 'image' });
    expect(staged).toMatchObject({ code: 'WAN22_I2V_REQUIRES_IMAGE' });
    expect(staged.message).toContain('upload one before running this model');
    // Past resolution the caller may already have supplied a gallery pick that
    // didn't resolve, so "upload one" alone would be misleading advice.
    const resolved = videoModeContractError({ model: wan(['image']), mode: 'image', sourceResolved: true });
    expect(resolved).toMatchObject({ code: 'WAN22_I2V_REQUIRES_IMAGE' });
    expect(resolved.message).toContain('choose an existing gallery image or upload one');
  });

  it('keeps a profile that never declares fflf indifferent to a stray last frame', () => {
    expect(videoModeContractError({
      model: wan(['text', 'image']), mode: 'image', hasFirstImage: true, hasLastImage: true,
    })).toBeNull();
  });

  it('ignores conditioning channels the wan lane rejects by runtime elsewhere', () => {
    expect(videoModeContractError({
      model: wan(['image']), mode: 'image', hasFirstImage: true,
      keyframes: [{ path: '/mock/a.png', index: 0 }], audioFile: '/mock/a.wav',
    })).toBeNull();
  });
});

describe('videoModeContractError — fastvideo codes and messages', () => {
  it('rejects a mode the profile does not declare', () => {
    const err = videoModeContractError({ model: fv(['text']), mode: 'image', hasFirstImage: true });
    expect(err).toMatchObject({ status: 400, code: 'FASTVIDEO_MODE_UNSUPPORTED' });
    expect(err.message).toContain('Example FastVideo Model does not support image-to-video');
  });

  it('resolves an entry with no declared supportedModes from its runtime', () => {
    expect(videoModeContractError({ model: fv(undefined), mode: 'text' })).toBeNull();
    expect(videoModeContractError({ model: fv(undefined), mode: 'fflf' }))
      .toMatchObject({ code: 'FASTVIDEO_MODE_UNSUPPORTED' });
  });

  it('rejects text mode carrying a source image', () => {
    expect(videoModeContractError({ model: fv(['text', 'image']), mode: 'text', hasFirstImage: true }))
      .toMatchObject({ code: 'FASTVIDEO_TEXT_MODE_SOURCE_CONFLICT' });
  });

  it('phrases the missing-source message for the boundary that asked', () => {
    const staged = videoModeContractError({ model: fv(['image']), mode: 'image' });
    expect(staged).toMatchObject({ code: 'FASTVIDEO_I2V_REQUIRES_IMAGE' });
    expect(staged.message).toContain('upload one before running this model');

    const resolved = videoModeContractError({ model: fv(['image']), mode: 'image', sourceResolved: true });
    expect(resolved).toMatchObject({ code: 'FASTVIDEO_I2V_REQUIRES_IMAGE' });
    expect(resolved.message).toContain('choose an existing gallery image or upload one');
  });
});

describe('videoModeContractError — minimax_h3 codes and messages', () => {
  it('caps a hand-widened supportedModes at the helper ceiling', () => {
    const err = videoModeContractError({ model: h3([...MINIMAX_H3_MODES, 'extend']), mode: 'extend' });
    expect(err).toMatchObject({ code: 'MINIMAX_H3_MODE_UNSUPPORTED' });
    expect(err.message).toContain('supports text, image, fflf modes only');
  });

  it('falls back to the ceiling when the entry declares no supportedModes', () => {
    expect(videoModeContractError({ model: h3(undefined), mode: 'fflf', hasFirstImage: true })).toBeNull();
  });

  it('honors a narrowed supportedModes', () => {
    const err = videoModeContractError({ model: h3(['text']), mode: 'fflf', hasFirstImage: true });
    expect(err).toMatchObject({ code: 'MINIMAX_H3_MODE_UNSUPPORTED' });
    expect(err.message).toContain('supports text modes only');
  });

  it.each([
    ['keyframes', { keyframes: [{ path: '/mock/a.png', index: 0 }] }],
    ['extend video', { extendFromVideo: '/mock/prior.mp4' }],
    ['audio file', { audioFile: '/mock/audio.wav' }],
    ['audio offset', { audioStartSec: 0 }],
    ['IC references', { icReferences: ['/mock/reference.mp4'] }],
  ])('folds %s conditioning into the mode gate', (_label, extra) => {
    expect(videoModeContractError({ model: h3(MINIMAX_H3_MODES), mode: 'text', ...extra }))
      .toMatchObject({ code: 'MINIMAX_H3_MODE_UNSUPPORTED' });
  });

  it.each([
    ['empty keyframes', { keyframes: [] }],
    ['empty IC references', { icReferences: [] }],
    ['unset audio offset', { audioStartSec: null }],
  ])('reads %s as absent, not present', (_label, extra) => {
    expect(videoModeContractError({ model: h3(MINIMAX_H3_MODES), mode: 'text', ...extra })).toBeNull();
  });

  it.each([
    [{ mode: 'text', hasFirstImage: true }, 'MINIMAX_H3_TEXT_MODE_SOURCE_CONFLICT'],
    [{ mode: 'text', hasLastImage: true }, 'MINIMAX_H3_TEXT_MODE_SOURCE_CONFLICT'],
    [{ mode: 'image' }, 'MINIMAX_H3_I2V_REQUIRES_IMAGE'],
    [{ mode: 'image', hasFirstImage: true, hasLastImage: true }, 'MINIMAX_H3_I2V_LAST_IMAGE_CONFLICT'],
    [{ mode: 'fflf' }, 'MINIMAX_H3_FFLF_REQUIRES_IMAGE'],
  ])('rejects %o with the H3-prefixed code', (fields, code) => {
    expect(videoModeContractError({ model: h3(MINIMAX_H3_MODES), ...fields }))
      .toMatchObject({ status: 400, code });
  });

  it.each([
    ['text with no images', { mode: 'text' }],
    ['image with a first frame', { mode: 'image', hasFirstImage: true }],
    ['fflf with a first frame only', { mode: 'fflf', hasFirstImage: true }],
    ['fflf with a last frame only', { mode: 'fflf', hasLastImage: true }],
    ['fflf with both frames', { mode: 'fflf', hasFirstImage: true, hasLastImage: true }],
  ])('accepts %s', (_label, fields) => {
    expect(videoModeContractError({ model: h3(MINIMAX_H3_MODES), ...fields })).toBeNull();
  });
});

describe('videoChainUnsupportedError', () => {
  it('allows a model that declares image mode, or declares nothing at all', () => {
    expect(videoChainUnsupportedError(wan(['text', 'image']))).toBeNull();
    expect(videoChainUnsupportedError({ runtime: 'ltx2', name: 'Example LTX' })).toBeNull();
  });

  it('keeps the wan-prefixed chain code and the generic one apart', () => {
    expect(videoChainUnsupportedError(wan(['text'])))
      .toMatchObject({ status: 400, code: 'WAN22_CHAIN_REQUIRES_IMAGE_MODE' });
    expect(videoChainUnsupportedError(h3(['text'])))
      .toMatchObject({ status: 400, code: 'VIDEO_CHAIN_REQUIRES_IMAGE_MODE' });
    expect(videoChainUnsupportedError({ runtime: 'mlx_video', name: 'Example Model', supportedModes: ['text'] }))
      .toMatchObject({ code: 'VIDEO_CHAIN_REQUIRES_IMAGE_MODE' });
  });
});
