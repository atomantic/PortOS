import { describe, expect, it, vi } from 'vitest';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { imageJob, localPinModelId, NO_LOCAL_IMAGE_MODEL, queueableImageParams, resolveQueueableImage } from './queueableParams.js';

// The shipped catalog, on a machine that can run every model: CI's Linux host can run none of the MLX ones.
vi.mock('../../lib/mediaModels.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, getImageModels: () => real.getImageModels().map((model) => ({ ...model, hardwareCompatibility: { state: 'available' } })) };
});

const PYTHON = '/opt/example/bin/python3';
const local = { imageGen: { mode: 'local', local: { pythonPath: PYTHON, modelId: 'schnell' } } };
const refusal = { what: 'test images', code: 'TEST_REFUSED' };

describe('queueableImageParams', () => {
  it('answers with the backend, the model and the job params', async () => {
    const job = await queueableImageParams(local, {}, { prompt: 'a lighthouse' }, refusal);
    expect(job).toMatchObject({ mode: 'local', model: 'schnell', localModel: { id: 'schnell' } });
    expect(job.params).toEqual({ prompt: 'a lighthouse', cleanC2PA: false, denoise: false, pythonPath: PYTHON, modelId: 'schnell' });
  });

  it('reads the record pin before the target default, and the target default before the install', async () => {
    const settings = {
      imageGen: { ...local.imageGen, codex: { enabled: true }, grok: { enabled: true } },
      renderDefaults: { [RENDER_TARGET.DECK]: { imageMode: 'grok' } },
    };
    const mode = async (route) => (await queueableImageParams(settings, { target: RENDER_TARGET.DECK, ...route }, {}, refusal)).mode;
    expect(await mode({ pin: { mode: 'codex', modelId: null } })).toBe('codex');
    expect(await mode({})).toBe('grok');
    expect(await mode({ target: null })).toBe('local');
  });

  it('refuses a switched-off install provider when the surface wants no substitute', async () => {
    const settings = { imageGen: { mode: 'codex', codex: { enabled: false }, grok: { enabled: true } } };
    await expect(queueableImageParams(settings, { usableInstallFallback: false }, {}, refusal))
      .rejects.toMatchObject({ status: 400, code: 'CODEX_IMAGEGEN_DISABLED' });
    expect((await queueableImageParams(settings, {}, {}, refusal)).mode).toBe('grok');
  });

  it('keeps each surface\'s own refusal wording, status and code', async () => {
    const refuse = (route, own) => queueableImageParams({}, route, {}, own);
    await expect(refuse({ mode: 'bogus' }, refusal))
      .rejects.toMatchObject({ status: 409, code: 'TEST_REFUSED', message: 'The bogus image backend cannot render test images' });
    await expect(refuse({ mode: 'bogus' }, { status: 400, code: 'OWN', message: 'Own words' }))
      .rejects.toMatchObject({ status: 400, code: 'OWN', message: 'Own words' });
    await expect(refuse({ mode: 'external' }, { ...refusal, allowExternal: false, message: (mode) => `No ${mode} here` }))
      .rejects.toMatchObject({ code: 'TEST_REFUSED', message: 'No external here' });
  });

  it('never substitutes a backend for an exact route, also one that names none', async () => {
    await expect(queueableImageParams(local, { mode: null, exact: true }, {}, refusal)).rejects.toMatchObject({ code: 'TEST_REFUSED' });
    expect((await queueableImageParams(local, { mode: 'local', exact: true }, {}, refusal)).mode).toBe('local');
  });

  it('takes the surface\'s exact local model instead of the inherited pins, and refuses an unknown one', async () => {
    const settings = { ...local, renderDefaults: { [RENDER_TARGET.DECK]: { imageMode: 'local', imageModel: 'dev' } } };
    const model = async (route) => (await queueableImageParams(settings, { target: RENDER_TARGET.DECK, ...route }, {}, refusal)).model;
    expect(await model({})).toBe('dev');
    expect(await model({ localModelId: null })).toBe('schnell');
    await expect(model({ localModelId: 'missing-model' })).rejects.toMatchObject({ status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL' });
  });

  it('refuses an unconfigured local runtime before anything is queued', async () => {
    await expect(queueableImageParams({ imageGen: { mode: 'local', local: { modelId: 'schnell' } } }, {}, {}, refusal))
      .rejects.toMatchObject({ status: 400, code: 'IMAGE_GEN_NOT_CONFIGURED' });
  });
});

describe('resolveQueueableImage and imageJob', () => {
  it('lets a surface pick its local model before it builds the job', async () => {
    const target = await resolveQueueableImage(local, {
      needsInputImages: false, pickLocalModel: () => ({ id: 'dev' }), noLocalModel: NO_LOCAL_IMAGE_MODEL,
    }, refusal);
    expect(target.localModel).toEqual({ id: 'dev' });
    expect((await imageJob(target, { prompt: 'p' })).params).toMatchObject({ prompt: 'p', modelId: 'dev', pythonPath: PYTHON });
  });

  it('refuses an exact model that is gone instead of the one the surface picked beside it', async () => {
    const target = await resolveQueueableImage(local, {
      needsInputImages: false, pickLocalModel: () => ({ id: 'dev' }), localModelId: 'missing-model',
    }, refusal);
    await expect(imageJob(target, { prompt: 'p' })).rejects.toMatchObject({ status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL' });
  });

  it('keeps cleaner flags the surface set, and adds none when it opts out', async () => {
    const settings = { imageGen: { mode: 'codex', codex: { enabled: true, denoise: true } } };
    const params = async (route, common) => (await queueableImageParams(settings, route, common, refusal)).params;
    expect(await params({}, {})).toMatchObject({ cleanC2PA: true, denoise: true });
    expect(await params({}, { cleanC2PA: false, denoise: false })).toMatchObject({ cleanC2PA: false, denoise: false });
    expect(await params({ savedCleaners: false }, {})).not.toHaveProperty('denoise');
  });
});

it('never hands a cloud backend\'s model pin to the local runner (#7363)', () => {
  expect(localPinModelId({ mode: 'codex', modelId: 'example-cloud' })).toBeNull();
  expect(localPinModelId({ mode: 'local', modelId: 'dev' })).toBe('dev');
  expect(localPinModelId({ mode: null, modelId: 'dev' })).toBe('dev');
});
