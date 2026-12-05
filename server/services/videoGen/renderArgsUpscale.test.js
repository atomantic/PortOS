import { describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

// The generative-upscale runtimes are BYO-venv checkouts that do not exist on
// CI (and are the capability gate that keeps #6511 off until #6512/#6513 land),
// so the install assertion is stubbed for the argv tests and exercised on its
// own below. Paths are fixtures, never a real install's layout.
vi.mock('./runtimes.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertByovRuntimeInstalled: vi.fn(),
  LTX25_VENV_PYTHON: '/fixture/ltx-2.5-mlx/.venv/bin/python3',
  LTX25_UPSCALE_HELPER_SCRIPT: '/fixture/scripts/ml/upscale_ltx25.py',
  LTX25_CUDA_VENV_PYTHON: '/fixture/ltx-2.5-cuda/.venv/bin/python3',
  LTX25_CUDA_UPSCALE_HELPER_SCRIPT: '/fixture/scripts/ml/upscale_ltx25_cuda.py',
}));

const { buildArgs, buildLtxUpscaleArgs } = await import('./renderArgs.js');
const runtimes = await import('./runtimes.js');

// An existing file the builder can stat as the IC reference: this test itself,
// so nothing about the developer's install leaks into the fixture.
// fileURLToPath, NOT `new URL(...).pathname` — the latter yields `/D:/a/...` on
// Windows, which existsSync rejects.
const REFERENCE = fileURLToPath(import.meta.url);

const upscale = (extra = {}) => ({
  runtime: 'ltx25',
  sourceVideoPath: REFERENCE,
  baseModelPath: '/fixture/cache/ltx25-mlx-q8',
  icLoraWeightPath: '/fixture/cache/pixel-spatial-upscaler.safetensors',
  icMinReferences: 1,
  icMaxReferences: 1,
  width: 1728,
  height: 1024,
  numFrames: 121,
  fps: 24,
  seed: 4242,
  ...extra,
});

describe('buildLtxUpscaleArgs (#6511)', () => {
  it('builds the exact MLX argv, with the reference bounds passed explicitly', async () => {
    expect(await buildLtxUpscaleArgs({ ...upscale(), outputPath: '/fixture/out.mp4' })).toEqual({
      bin: '/fixture/ltx-2.5-mlx/.venv/bin/python3',
      args: [
        '/fixture/scripts/ml/upscale_ltx25.py',
        '--model', '/fixture/cache/ltx25-mlx-q8',
        '--ic-lora-path', '/fixture/cache/pixel-spatial-upscaler.safetensors',
        '--ic-reference', REFERENCE,
        '--ic-min-references', '1',
        '--ic-max-references', '1',
        '--width', '1728',
        '--height', '1024',
        '--num-frames', '121',
        '--fps', '24',
        '--seed', '4242',
        '--output', '/fixture/out.mp4',
      ],
    });
  });

  it('routes the CUDA runtime to its own interpreter and helper', async () => {
    const { bin, args } = await buildLtxUpscaleArgs({ ...upscale({ runtime: 'ltx25_cuda' }), outputPath: '/fixture/out.mp4' });
    expect(bin).toBe('/fixture/ltx-2.5-cuda/.venv/bin/python3');
    expect(args[0]).toBe('/fixture/scripts/ml/upscale_ltx25_cuda.py');
  });

  // The bounds are `run_ic_lora`'s contract and the weight registry is their
  // single source of truth across both languages. A job that lost them (an old
  // persisted job, a hand-edited media-jobs.json) must fail rather than let the
  // Python helper supply a second, drifting table.
  it.each([
    ['icMinReferences', { icMinReferences: undefined }],
    ['icMaxReferences', { icMaxReferences: null }],
    ['a non-integer bound', { icMinReferences: 1.5 }],
  ])('refuses to render when %s is missing', async (_label, extra) => {
    await expect(buildLtxUpscaleArgs({ ...upscale(extra), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'IC_LORA_REFERENCE_BOUNDS_MISSING' }));
  });

  // Same reason as the adapter refusal below, one layer up: the runner is handed
  // a RESOLVED snapshot dir, and every LTX loader turns an unstattable path into
  // `snapshot_download` — a ~68 GB pull nobody announced (#6512).
  it('refuses an un-cached base checkpoint rather than letting the runner resolve one', async () => {
    await expect(buildLtxUpscaleArgs({ ...upscale({ baseModelPath: null }), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'UPSCALE_BASE_MODEL_UNRESOLVED' }));
  });

  it('refuses an un-downloaded adapter rather than handing the pipeline a repo id', async () => {
    await expect(buildLtxUpscaleArgs({ ...upscale({ icLoraWeightPath: null }), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'IC_LORA_WEIGHT_UNRESOLVED' }));
  });

  it('refuses a source clip that is not on disk', async () => {
    await expect(buildLtxUpscaleArgs({ ...upscale({ sourceVideoPath: '/fixture/gone.mp4' }), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'IC_LORA_REFERENCE_MISSING' }));
  });

  it('refuses a runtime with no upscale runner', async () => {
    await expect(buildLtxUpscaleArgs({ ...upscale({ runtime: 'ltx2' }), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'UPSCALE_RUNTIME_UNSUPPORTED' }));
  });

  // The capability gate #6511 ships behind: with no venv installed there is no
  // generative upscale on this machine, whatever else the request carries.
  it('asserts the BYOV runtime is installed before building anything', async () => {
    runtimes.assertByovRuntimeInstalled.mockImplementationOnce(() => {
      throw Object.assign(new Error('LTX-2.5 MLX runtime is not installed.'), { code: 'LTX25_VENV_MISSING' });
    });
    await expect(buildLtxUpscaleArgs({ ...upscale(), outputPath: '/fixture/out.mp4' }))
      .rejects.toThrow(expect.objectContaining({ code: 'LTX25_VENV_MISSING' }));
  });
});

// A renamed or missing helper is invisible to every argv test above — they all
// run against fixture paths — and would ship an argv whose interpreter cannot
// open the script. Asserted against the REAL constants, unmocked.
describe('generative-upscale helper scripts', () => {
  it('names a runner that exists on disk for every supported runtime', async () => {
    const actual = await vi.importActual('./runtimes.js');
    expect(existsSync(actual.LTX25_UPSCALE_HELPER_SCRIPT)).toBe(true);
    expect(existsSync(actual.LTX25_CUDA_UPSCALE_HELPER_SCRIPT)).toBe(true);
  });
});

describe('buildArgs upscale dispatch', () => {
  // The upscale carries no video model, no prompt and no reference mode, so it
  // has to decline before any of buildArgs' render guards dereference one.
  it('routes an upscale request without a model or prompt', async () => {
    expect(await buildArgs({ upscale: upscale(), outputPath: '/fixture/out.mp4' }))
      .toEqual(await buildLtxUpscaleArgs({ ...upscale(), outputPath: '/fixture/out.mp4' }));
  });
});
