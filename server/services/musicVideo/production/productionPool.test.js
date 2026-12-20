import { describe, expect, it } from 'vitest';
import { assertFootageVideoModelsCapable, assertPoolEligible, chooseProductionRoute, stepCostModelId, stepPriceUsd } from './productionPool.js';

// Blank local-video pins are the install default. The renderer already resolves
// that omission; Start must accept the same route instead of demanding an id.
const envFor = (resolveVideoModel) => ({
  settings: { imageGen: { local: { pythonPath: '/opt/example/python' } } },
  imageModels: [],
  isVideoModeUsable: () => true,
  resolveVideoModel,
});

describe('local video pool eligibility', () => {
  it('accepts a blank model pin when the install default resolves', async () => {
    const resolveVideoModel = async (id) => (
      id ? { model: null, modelId: id } : { model: { id: 'example-default' }, modelId: 'example-default' }
    );
    await expect(assertPoolEligible([{ kind: 'video', mode: 'local' }], envFor(resolveVideoModel))).resolves.toBeUndefined();
  });

  it('refuses an install default this machine cannot run', async () => {
    const resolveVideoModel = async () => ({
      model: { id: 'example-default', hardwareCompatibility: { state: 'unavailable', reasons: ['needs a GPU'] } },
      modelId: 'example-default',
    });
    await expect(assertPoolEligible([{ kind: 'video', mode: 'local' }], envFor(resolveVideoModel)))
      .rejects.toThrow(/example-default.*cannot run on this hardware/);
  });
});

describe('text-only local video models (footage needs image-to-video)', () => {
  const textOnly = async (id) => ({ model: { id, name: 'Example Text Model', supportedModes: ['text'] }, modelId: id });
  const route = { kind: 'video', mode: 'local', model: 'example-text' };
  it('refuses a text-only pin at Start, naming the model and the missing capability', async () => {
    await expect(assertPoolEligible([route], envFor(textOnly))).rejects.toThrow(/Example Text Model.*image-to-video/);
  });
  it('refuses it for an autopilot start with a 400, but ignores unpinned and image-capable routes', async () => {
    await expect(assertFootageVideoModelsCapable([route], envFor(textOnly)))
      .rejects.toMatchObject({ status: 400, code: 'VIDEO_MODEL_TEXT_ONLY', message: expect.stringMatching(/Example Text Model.*image-to-video/) });
    const capable = async (id) => ({ model: { id, supportedModes: ['text', 'image'] }, modelId: id });
    await expect(assertFootageVideoModelsCapable([route], envFor(capable))).resolves.toBeUndefined();
    await expect(assertFootageVideoModelsCapable([{ kind: 'video', mode: 'local' }], envFor(textOnly))).resolves.toBeUndefined();
  });
});

describe('local image pool eligibility', () => {
  const route = { kind: 'image', mode: 'local' };
  const imageEnv = (models, pin) => ({
    ...envFor(() => {}), imageModels: models,
    settings: { imageGen: { local: { pythonPath: '/opt/example/python', modelId: pin } } },
  });
  it('resolves a blank pin and checks reference conditioning against the same installed model', async () => {
    const env = imageEnv([{ id: 'example-image', pipelineClass: 'QwenImage21Pipeline' }], 'example-image');
    await expect(assertPoolEligible([route], env)).resolves.toBeUndefined();
    const { chooseProductionRoute } = await import('./productionPool.js');
    await expect(chooseProductionRoute({ pool: [route] }, { kind: 'image', conditioning: 1 }, env))
      .resolves.toMatchObject({ route });
    env.imageModels[0].pipelineClass = 'ExamplePipeline';
    await expect(chooseProductionRoute({ pool: [route] }, { kind: 'image', conditioning: 1 }, env))
      .resolves.toMatchObject({ route: null, reasons: [expect.stringContaining('example-image')] });
  });
  it('never falls back for an unavailable named pin, or accepts an incompatible default', async () => {
    const env = imageEnv([{ id: 'example-image' }]);
    await expect(assertPoolEligible([{ ...route, model: 'missing-image' }], env)).rejects.toThrow(/missing-image.*not installed/);
    env.imageModels[0].hardwareCompatibility = { state: 'unavailable', reasons: ['needs a GPU'] };
    await expect(assertPoolEligible([route], env)).rejects.toThrow(/example-image.*cannot run/);
    await expect(assertPoolEligible([route], imageEnv([]))).rejects.toThrow(/not installed/);
  });

  it('allows a capable route to use its first references when a shot selects more than it can take', async () => {
    const { chooseProductionRoute } = await import('./productionPool.js');
    const agy = { kind: 'image', mode: 'agy' };
    const env = { ...envFor(() => {}), settings: { imageGen: { agy: { enabled: true } } } };
    await expect(chooseProductionRoute({ pool: [agy] }, { kind: 'image', conditioning: 5 }, env)).resolves.toMatchObject({ route: agy });
    const flux3 = imageEnv([{ id: 'example-flux3', runner: 'flux3' }], 'example-flux3');
    await expect(chooseProductionRoute({ pool: [route] }, { kind: 'image', conditioning: 5 }, flux3)).resolves.toMatchObject({ route });
  });
});

describe('fal step pricing names the model it priced', () => {
  it('prices the same shared Runway span dispatch submits and keeps unbounded input-image charges unknown', () => {
    const source = { sceneId: 'source', startSec: 0, endSec: 1 };
    const project = { videoSettings: { runwayDuration: 5 }, scenes: [source,
      { sceneId: 'return', startSec: 8, endSec: 9, sourceTake: { sceneId: 'source' } }] };
    const route = { kind: 'video', mode: 'runway', model: 'gen4.5' };
    expect(stepPriceUsd({ route, project, scene: source, stepKind: 'clip' })).toBe(1.08);
    expect(stepPriceUsd({ route: { ...route, model: 'hailuo3' }, project,
      scene: { ...source, clipReferenceIds: ['reference'] }, stepKind: 'clip' })).toBeNull();
  });
  it('charges nothing when the shot plays another take', () => {
    const route = { kind: 'video', mode: 'fal', model: null };
    const project = { videoSettings: {} };
    const scene = { sceneId: 'b', startSec: 4, endSec: 5, sourceTake: { sceneId: 'a' } };
    expect(stepPriceUsd({ route, project, scene, stepKind: 'clip' })).toBe(0);
    expect(stepPriceUsd({ route, project, scene, stepKind: 'frame' })).toBe(0);
  });

  it('does not treat an output-only H3 quote as a bounded reference-input price', () => {
    const project = { videoSettings: {}, visualSpec: { references: [{ id: 'rider', imageId: 'rider.png', role: 'character', condition: true }] } };
    const route = { kind: 'video', mode: 'fal', model: 'minimax/h3-max/reference-to-video' };
    const scene = { sceneId: 's', startSec: 0, endSec: 3, referenceImageId: 'frame.png' };
    expect(stepPriceUsd({ route, project, scene, stepKind: 'clip' })).toBeNull();
    expect(stepPriceUsd({ route, project, scene: { ...scene, clipReferenceIds: [] }, stepKind: 'clip' })).toBe(0.4);
  });

  it('records the end-frame upgrade on an end-frame clip and the default elsewhere', () => {
    const KLING = 'fal-ai/kling-video/v3/pro/image-to-video';
    const project = { videoSettings: { falEndFrameModelId: KLING } };
    const route = { kind: 'video', mode: 'fal', model: null };
    const shot = { sceneId: 's', startSec: 0, endSec: 2 };
    const step = (scene) => ({ route, project, scene, stepKind: 'clip' });
    expect([stepCostModelId(step(shot)), stepPriceUsd(step(shot))]).toEqual(['fal-ai/minimax/hailuo-02/standard/image-to-video', 0.27]);
    expect([stepCostModelId(step({ ...shot, endImageId: 'sketch.png' })), stepPriceUsd(step({ ...shot, endImageId: 'sketch.png' }))]).toEqual([KLING, 0.42]);
    expect(stepCostModelId({ route: { kind: 'video', mode: 'local' }, project, scene: shot, stepKind: 'clip' })).toBeNull();
  });
});

describe('Grok clips this Mac cannot save unattended (#24727)', () => {
  const grok = { kind: 'video', mode: 'grok' };
  const fal = { kind: 'video', mode: 'fal' };
  const refused = { ...envFor(async () => ({ model: null })), grokRestrictedVideo: { imageToVideo: 'unavailable', referenceToVideo: 'ok', version: '2.0.25' } };
  const requirement = { kind: 'video' };

  it('skips the Grok route and queues on the next route in the pool', async () => {
    await expect(chooseProductionRoute({ pool: [grok, fal] }, requirement, refused)).resolves.toMatchObject({ route: fal });
  });
  it('names the build when Grok is the only clip route, and Start refuses it once', async () => {
    const choice = await chooseProductionRoute({ pool: [grok] }, requirement, refused);
    expect(choice.route).toBeNull();
    expect(choice.reasons[0]).toMatch(/^Grok 2\.0\.25 on this Mac cannot save clips for unattended runs/);
    await expect(assertPoolEligible([grok], refused)).rejects.toMatchObject({ code: 'PRODUCTION_ROUTE_INELIGIBLE' });
  });
  it('queues as today for a version outside the table', async () => {
    const ok = { ...refused, grokRestrictedVideo: { imageToVideo: 'ok', referenceToVideo: 'ok', version: '3.0.0' } };
    await expect(chooseProductionRoute({ pool: [grok] }, requirement, ok)).resolves.toMatchObject({ route: grok });
  });
});
