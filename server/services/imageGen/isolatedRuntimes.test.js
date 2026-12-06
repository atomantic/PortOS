import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PATHS } from '../../lib/fileUtils.js';
import { imageRuntimeFor } from './isolatedRuntimes.js';
import { MOSS_MANIFEST } from './mossRuntime.js';
import { buildArgs, generateImage } from './local.js';

const models = vi.hoisted(() => []);
vi.mock('../../lib/mediaModels.js', async (load) => ({ ...await load(), getImageModels: () => models }));
vi.mock('./localRuntime.js', () => ({
  diagnoseLocalRuntime: vi.fn(async () => ({ readiness: 'unavailable', reason: 'Fixture runtime is unavailable' })),
}));

const request = {
  prompt: 'A lake at dawn', width: 512, height: 768, steps: 6, seed: 7, guidance: 2, quantize: '8',
  pythonPath: '/legacy/python3', outputPath: '/out/image.png', platform: 'darwin',
  flux3ModelPath: '/cache/flux3-snapshot',
  minimaxRuntime: { python: '/runtime/bin/python3', repoDir: '/runtime', revision: 'runtime-pin' },
};
const configuredEnv = { HF_TOKEN: 'fixture-configured', PYTHONPATH: '/fixture/inherited' };
const envKeys = ['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HF_HUB_OFFLINE', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV',
  'PYTHONNOUSERSITE', 'MOSS_FIXTURE', 'FLUX2VAE_FIXTURE', 'MLX_ENABLE_TF32'];
const ambientEnv = { HF_TOKEN: 'fixture-ambient', HUGGING_FACE_HUB_TOKEN: 'fixture-second-alias', HF_HUB_OFFLINE: '0',
  PYTHONPATH: '/fixture/site', PYTHONHOME: '/fixture/home', VIRTUAL_ENV: '/fixture/venv', PYTHONNOUSERSITE: '0',
  MOSS_FIXTURE: 'enabled', FLUX2VAE_FIXTURE: 'enabled', MLX_ENABLE_TF32: '1' };
const { HF_TOKEN: _ambientHfToken, HUGGING_FACE_HUB_TOKEN: _ambientHfHubToken, ...ambientNonSecretEnv } = ambientEnv;
const renderOptions = ['--prompt', request.prompt, '--width', '512', '--height', '768', '--steps', '6', '--seed', '7', '--output', request.outputPath];

// Baseline argv, env and refusal codes from the pre-table dispatch in local.js and localArgs.js.
const cases = [
  {
    model: { id: 'flux3-klein-q4', runner: 'flux3', repo: 'example/flux3' }, id: 'flux3',
    bin: join(PATHS.data, 'python', 'venv-flux3', 'bin', 'python3'),
    args: ['-I', '-m', 'mflux.models.flux3.cli.flux3_generate', '--model', '/cache/flux3-snapshot', '--base-model', 'flux3-image-klein',
      ...renderOptions, '--metadata', '--low-ram'],
    env: { ...ambientNonSecretEnv, ...configuredEnv, HF_HUB_OFFLINE: '1', PYTHONPATH: undefined, PYTHONHOME: undefined,
      VIRTUAL_ENV: undefined, PYTHONNOUSERSITE: '1' },
    code: 'FLUX3_NOT_READY',
  },
  {
    model: { id: 'minimax-h3-image-bf16', runner: 'minimax-h3-image', repo: 'example/minimax', revision: 'image-pin',
      repoFiles: ['image.safetensors'], requiredWeights: [{ repo: 'example/encoder', revision: 'encoder-pin', files: ['encoder.safetensors'] }] },
    id: 'minimax-h3-image', bin: '/runtime/bin/python3',
    args: [join(PATHS.root, 'scripts', 'ml', 'generate_minimax_h3_image.py'), '--runtime-dir', '/runtime', '--runtime-revision', 'runtime-pin',
      '--model-repo', 'example/minimax', '--model-revision', 'image-pin', '--text-encoder-repo', 'example/encoder',
      '--text-encoder-revision', 'encoder-pin', '--text-encoder-file', 'encoder.safetensors', ...renderOptions],
    env: { ...ambientEnv, HF_TOKEN: undefined, HUGGING_FACE_HUB_TOKEN: undefined, HF_HUB_OFFLINE: '1', PYTHONPATH: undefined,
      PYTHONHOME: undefined, PYTHONNOUSERSITE: '1' },
    code: 'MINIMAX_H3_IMAGE_NOT_READY',
  },
  {
    model: { id: 'moss-image-sft-bf16', runner: 'moss-swift' }, id: 'moss-swift',
    bin: join(PATHS.data, 'repos', 'moss-swift-runtime', `v${MOSS_MANIFEST.adapterVersion}-${MOSS_MANIFEST.sourceRevision}`, 'moss-image'),
    args: ['--snapshot', join('/fixture/cache', `models--${MOSS_MANIFEST.repo.replaceAll('/', '--')}`, 'snapshots', MOSS_MANIFEST.revision),
      '--prompt', request.prompt, '--negative', '', '--width', '512', '--height', '768', '--steps', '6', '--guidance', '2',
      '--seed', '7', '--output', request.outputPath],
    env: { ...ambientNonSecretEnv, MOSS_FIXTURE: undefined, FLUX2VAE_FIXTURE: undefined, MLX_ENABLE_TF32: undefined },
    code: 'MOSS_NOT_READY',
  },
  {
    model: { id: 'dev', runner: 'mflux' }, id: null, bin: join('/legacy', 'mflux-generate'),
    args: ['--model', 'dev', '--prompt', request.prompt, '--height', '768', '--width', '512', '--steps', '6', '--seed', '7',
      '--quantize', '8', '--output', request.outputPath, '--metadata', '--guidance', '2'],
    env: configuredEnv, code: 'IMAGE_GEN_NOT_CONFIGURED',
  },
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each(cases)('preserves argv, child env and readiness refusal for $model.id', async ({ model, id, bin, args, env, code }) => {
  for (const [key, value] of Object.entries(ambientEnv)) vi.stubEnv(key, value);
  vi.stubEnv('HF_HUB_CACHE', '/fixture/cache');
  models.splice(0, models.length, model);
  const runtime = imageRuntimeFor(model);
  expect(runtime?.id ?? null).toBe(id);
  expect(buildArgs({ ...request, model })).toEqual({ bin, args, providerInputs: { initImagePath: null, referenceImagePaths: [] } });
  const childEnv = runtime ? runtime.env(runtime.includeHfChildEnv ? configuredEnv : undefined) : configuredEnv;
  expect(Object.fromEntries(envKeys.filter(key => Object.hasOwn(childEnv, key)).map(key => [key, childEnv[key]]))).toEqual(env);
  await expect(generateImage({ ...request, modelId: model.id, pythonPath: undefined })).rejects.toMatchObject({
    status: 400, code, message: id ? 'Fixture runtime is unavailable' : expect.stringContaining('Python path not configured'),
  });
});
