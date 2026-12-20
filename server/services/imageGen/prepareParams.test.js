/**
 * prepareGenerateParams — record render-target resolution (#3231 Phase 4).
 *
 * Scene reference-frame renders (`musicVideo` tag) and universe canon renders
 * (`universeRun` tag) can arrive with NO mode, so the mode must come from the
 * render-target ladder (record pin → renderDefaults[target] → install default)
 * and the layered model must land on `data.cloudModel`, which is what the
 * route's dispatch resolution reads. Only the ladder inputs are mocked; the
 * resolver itself runs for real.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-greybox-image-') }));
afterAll(cleanupTempDataRoots);

const greyboxCatalog = vi.hoisted(() => ({ getIngredient: vi.fn(), listMediaForIngredient: vi.fn() }));
vi.mock('../catalog/catalogDB.js', () => greyboxCatalog);

const getSettings = vi.fn(async () => ({}));
vi.mock('../settings.js', () => ({ getSettings: (...a) => getSettings(...a) }));

const getProject = vi.fn(async () => null);
vi.mock('../musicVideo/projects/projects.js', () => ({ getProject: (...a) => getProject(...a) }));

const getUniverseRenderPin = vi.fn(async () => null);
const getUniverseVisualProfile = vi.fn(async () => null);
vi.mock('../universeBuilder/crud.js', () => ({ getUniverseRenderPin: (...a) => getUniverseRenderPin(...a), getUniverseVisualProfile: (...a) => getUniverseVisualProfile(...a) }));

const getStoryboard = vi.fn(async () => null);
vi.mock('../storyboards/index.js', () => ({ getStoryboard: (...a) => getStoryboard(...a) }));

// The late input-image check runs for real; a test can drive one call through it (#23018).
vi.mock('./inputImageRoute.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, reconcileInputImageRoute: vi.fn(actual.reconcileInputImageRoute) };
});

const { prepareGenerateParams, selectLocalImageModel, selectLocalImageModelFromSettings } = await import('./prepareParams.js');
const { AGY_IMAGEGEN_DEFAULT_MODEL } = await import('./modes.js');

const CODEX_ON = { codex: { enabled: true, codexPath: '/bin/codex' } };
const run = (data) => prepareGenerateParams({ data, files: undefined, referenceImageFields: [] });

// Exercises the card's request builder and the backend preparation shared by preview and render.
it('refines an unselected take with references on or off without replacing the selection', async () => {
  const { buildSceneFrameGenerateBody } = await import('../musicVideo/sceneFrameReferences.js');
  const { musicVideoSceneFrameRenderSchema } = await import('../../lib/musicVideo/routeValidation/scenes.js');
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['candidate.png', 'cast.png', 'panel.png', 'style.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  const scene = { sceneId: 's1', referenceImageId: 'selected.png', endImageId: 'end.png', frameReferenceIds: ['cast'],
    panelArt: 'panel.png', takes: [{ kind: 'image', assetId: 'candidate.png' }] };
  const project = { id: 'mv-example', scenes: [scene],
    visualSpec: { references: [{ id: 'cast', imageId: 'cast.png', label: 'Example cast', role: 'character' }] },
    styleReferences: [{ imageId: 'style.png', caption: 'Soft lighting' }] };
  getProject.mockResolvedValue(project);
  const input = { referenceImageId: 'candidate.png', refine: 'Raise the hand' };
  const body = await buildSceneFrameGenerateBody(project, scene, input);
  const withReferences = await run(body);
  expect(withReferences.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['candidate.png', 'cast.png', 'style.png']);
  expect(withReferences.data.prompt).toContain('The other reference images');
  expect(body.musicVideo.replaceSelection).toBeUndefined();

  // Even stale shot picks and a missing greybox cannot block an image-only edit.
  scene.frameReferenceIds = ['missing-reference'];
  scene.setReference = { subjectId: 'missing-set', greyboxShotId: 'missing-camera' };
  for (const slot of ['start', 'end']) {
    const request = musicVideoSceneFrameRenderSchema.parse({ ...input, slot, includeReferences: false });
    const imageOnlyBody = await buildSceneFrameGenerateBody(project, scene, request);
    expect(imageOnlyBody).toMatchObject({ referenceImageFiles: ['candidate.png'], musicVideo: { includeReferences: false } });
    expect(imageOnlyBody.musicVideo.replaceSelection).toBeUndefined();
    const imageOnly = await run(structuredClone(imageOnlyBody));
    expect(imageOnly.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['candidate.png']);
    expect(imageOnly.data.musicVideo.castInputs).toMatchObject({ guides: [], sheets: [] });
    expect(imageOnly.data.prompt).not.toMatch(/other reference images|Soft lighting|greybox/i);
    // Preview has no explicit file list; the lead must still be the candidate.
    const preview = await prepareGenerateParams({ data: { ...imageOnlyBody, referenceImageFiles: undefined }, referenceImageFields: [], preview: true });
    expect(preview.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['candidate.png']);
    expect(preview.data.prompt).toBe(imageOnly.data.prompt);
  }
  expect(scene.referenceImageId).toBe('selected.png');
  expect(scene.endImageId).toBe('end.png');
});

describe('selectLocalImageModel', () => {
  it('keeps an explicit model pin', () => {
    const models = [
      { id: 'dev', hardwareCompatibility: { state: 'unavailable' } },
      { id: 'custom', hardwareCompatibility: { state: 'available' } },
    ];
    expect(selectLocalImageModel('custom', models).id).toBe('custom');
  });

  it('uses Qwen-Image 2.1 as the shipped default when it is available', () => {
    const models = [
      { id: 'other-model', hardwareCompatibility: { state: 'available' } },
      { id: 'qwen-image-2.1', hardwareCompatibility: { state: 'available' } },
    ];
    expect(selectLocalImageModel(undefined, models).id).toBe('qwen-image-2.1');
  });

  it('falls back from an unavailable shipped default to a compatible model', () => {
    const models = [
      { id: 'qwen-image-2.1', hardwareCompatibility: { state: 'unavailable' } },
      { id: 'custom', hardwareCompatibility: { state: 'available' } },
    ];
    expect(selectLocalImageModel(undefined, models).id).toBe('custom');
  });

  // The install-wide pin (settings.imageGen.local.modelId, Media Gen Settings →
  // Local). Without this rung the setting is a control that silently does
  // nothing for any render whose body omits modelId.
  it('prefers the install pin when the caller omits a model', () => {
    const models = [
      { id: 'dev', hardwareCompatibility: { state: 'available' } },
      { id: 'klein', hardwareCompatibility: { state: 'available' } },
    ];
    expect(selectLocalImageModel(undefined, models, 'klein').id).toBe('klein');
  });

  it('lets the caller\'s own model outrank the install pin', () => {
    const models = [
      { id: 'dev', hardwareCompatibility: { state: 'available' } },
      { id: 'klein', hardwareCompatibility: { state: 'available' } },
    ];
    expect(selectLocalImageModel('dev', models, 'klein').id).toBe('dev');
  });

  it('skips an install pin this host cannot run rather than rejecting the render', () => {
    // The user who saved the pin is not the caller of this render, so a stale
    // or incompatible pin must degrade, never 400.
    const models = [
      { id: 'dev', hardwareCompatibility: { state: 'available' } },
      { id: 'klein', hardwareCompatibility: { state: 'unavailable' } },
    ];
    expect(selectLocalImageModel(undefined, models, 'klein').id).toBe('dev');
    expect(selectLocalImageModel(undefined, models, 'retired-model').id).toBe('dev');
  });

  it('treats a record pin as a hardware-filtered preference before the install pin', () => {
    const models = [
      { id: 'dev', hardwareCompatibility: { state: 'available' } },
      { id: 'record-pin', hardwareCompatibility: { state: 'unavailable' } },
      { id: 'install-pin', hardwareCompatibility: { state: 'available' } },
    ];
    const settings = { imageGen: { local: { modelId: 'install-pin' } } };
    expect(selectLocalImageModelFromSettings(settings, undefined, models, 'record-pin').id).toBe('install-pin');
    expect(selectLocalImageModelFromSettings(settings, undefined, models, 'dev').id).toBe('dev');
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({});
  getProject.mockResolvedValue(null);
  getUniverseRenderPin.mockResolvedValue(null);
  getUniverseVisualProfile.mockResolvedValue(null);
});

it('removes a staged init copy when a named reference fails resolution', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  const uploadPath = join(lazyTempDataRoot('portos-greybox-image-'), 'init-upload.png');
  writeFileSync(uploadPath, 'fixture');
  getSettings.mockResolvedValueOnce({ imageGen: CODEX_ON });
  await expect(prepareGenerateParams({
    data: { mode: 'codex', prompt: 'p', referenceImageFiles: ['missing-fixture.png'] },
    files: { initImage: { path: uploadPath, mimetype: 'image/png' } },
    referenceImageFields: [],
  })).rejects.toMatchObject({ code: 'REFERENCE_IMAGE_NOT_FOUND' });
  expect(existsSync(uploadPath)).toBe(false);
  expect(readdirSync(PATHS.imageRefs)).toEqual([]);
});

describe('music-video render-target resolution (#3231 Phase 4)', () => {
  it('removes temp uploads when a direct caller fails during the music-video project lookup', async () => {
    const uploadPath = join(lazyTempDataRoot('portos-greybox-image-'), 'lookup-upload.png');
    writeFileSync(uploadPath, 'fixture');
    const failure = new Error('Fixture project lookup failed');
    getProject.mockRejectedValueOnce(failure);
    await expect(prepareGenerateParams({
      data: { prompt: 'p', musicVideo: { projectId: 'mv-1', sceneId: 's1' } },
      files: { initImage: { path: uploadPath } },
      referenceImageFields: [],
    })).rejects.toBe(failure);
    expect(existsSync(uploadPath)).toBe(false);
  });

  it('resolves the owning project record pin and stamps its model onto cloudModel', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', ...CODEX_ON } });
    getProject.mockResolvedValue({ id: 'mv-1', imageMode: 'codex', imageModelId: 'record-model' });
    const { data, mode } = await run({ prompt: 'p', musicVideo: { projectId: 'mv-1', sceneId: 's1' } });
    expect(getProject).toHaveBeenCalledWith('mv-1');
    expect(mode).toBe('codex');
    expect(data.cloudModel).toBe('record-model');
  });

  it("resolves renderDefaults['music-video'] when the record has no pin", async () => {
    getSettings.mockResolvedValue({
      imageGen: { mode: 'local', ...CODEX_ON },
      renderDefaults: { 'music-video': { imageMode: 'codex', imageModel: 'target-model' } },
    });
    getProject.mockResolvedValue({ id: 'mv-1' });
    const { data, mode } = await run({ prompt: 'p', musicVideo: { projectId: 'mv-1', sceneId: 's1' } });
    expect(mode).toBe('codex');
    expect(data.cloudModel).toBe('target-model');
  });

  it('an explicit request mode outranks the record pin (and its model does not leak)', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', ...CODEX_ON } });
    getProject.mockResolvedValue({ id: 'mv-1', imageMode: 'codex', imageModelId: 'record-model' });
    const { data, mode } = await run({ prompt: 'p', mode: 'local', musicVideo: { projectId: 'mv-1', sceneId: 's1' } });
    expect(mode).toBe('local');
    expect(data.cloudModel).toBeUndefined();
    // The project is read for style references, but its renderer pin cannot override the explicit mode.
    expect(getProject).toHaveBeenCalledOnce();
  });

  it('refuses an unreadable tagged project instead of bypassing its catalog approval with install defaults', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
    getProject.mockRejectedValue(new Error('gone'));
    await expect(run({ prompt: 'p', musicVideo: { projectId: 'mv-x', sceneId: 's1' } })).rejects.toThrow('gone');
  });

  it('renders without a musicVideo tag never touch the project store', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
    const { mode } = await run({ prompt: 'p' });
    expect(mode).toBe('external');
    expect(getProject).not.toHaveBeenCalled();
  });
});

describe('universe render-target resolution', () => {
  const AGY_ON = { agy: { enabled: true, agyPath: '/bin/agy' } };
  const tag = { universeId: 'uni-1', universeName: 'Example Universe', category: 'characters' };

  it("resolves the owning universe's record pin for a mode-less canon render", async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', ...AGY_ON } });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1', imageMode: 'agy', imageModelId: 'record-model' });
    const { data, mode } = await run({ prompt: 'p', universeRun: tag });
    expect(getUniverseRenderPin).toHaveBeenCalledWith('uni-1');
    expect(mode).toBe('agy');
    expect(data.cloudModel).toBe('record-model');
  });

  it("resolves renderDefaults['universe-bible'] when the universe has no pin", async () => {
    getSettings.mockResolvedValue({
      imageGen: { mode: 'local', ...AGY_ON },
      renderDefaults: { 'universe-bible': { imageMode: 'agy', imageModel: 'target-model' } },
    });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1' });
    const { data, mode } = await run({ prompt: 'p', universeRun: tag });
    expect(mode).toBe('agy');
    expect(data.cloudModel).toBe('target-model');
  });

  it('an explicit request mode outranks the universe pin (and its model does not leak)', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', ...AGY_ON } });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1', imageMode: 'agy', imageModelId: 'record-model' });
    const { data, mode } = await run({ prompt: 'p', mode: 'local', universeRun: tag });
    expect(mode).toBe('local');
    expect(data.cloudModel).toBeUndefined();
    expect(getUniverseRenderPin).not.toHaveBeenCalled();
  });

  it('falls through to the install default when the universe is gone', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
    getUniverseRenderPin.mockRejectedValue(new Error('gone'));
    const { mode } = await run({ prompt: 'p', universeRun: { ...tag, universeId: 'uni-x' } });
    expect(mode).toBe('external');
  });

  it('renders without a universeRun tag never touch the universe store', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
    await run({ prompt: 'p' });
    expect(getUniverseRenderPin).not.toHaveBeenCalled();
  });

  // Two tags on one payload used to run BOTH branches: the second overwrote the
  // first's mode while inheriting the model it had just stamped, producing a
  // mismatched mode/model pair and a wasted record read.
  it('resolves the first matching tag only when a payload carries two', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', ...AGY_ON, codex: { enabled: true } } });
    getProject.mockResolvedValue({ id: 'mv-1', imageMode: 'codex', imageModelId: 'mv-model' });
    getUniverseRenderPin.mockResolvedValue({ imageMode: 'agy', imageModelId: 'uni-model' });
    const { data, mode } = await run({
      prompt: 'p', musicVideo: { projectId: 'mv-1', sceneId: 's1' }, universeRun: tag,
    });
    expect(mode).toBe('codex');
    expect(data.cloudModel).toBe('mv-model');
    expect(getUniverseRenderPin).not.toHaveBeenCalled();
  });

  // #7366 — stamping the resolved id erases where it came from, and the route's
  // dispatch re-resolves from that id alone. Without the provenance riding
  // beside it, a shipped default materialized here reads as a deliberate choice
  // downstream and the agy retired-default re-point never runs — on exactly the
  // unattended surfaces (Music Video, Universe Bible) it exists to protect.
  it('stamps the shipped-default provenance beside the model it materialized', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', ...AGY_ON } });
    getUniverseRenderPin.mockResolvedValue({ imageMode: 'agy', imageModelId: null });
    const { data, mode } = await run({ prompt: 'p', universeRun: tag });
    expect(mode).toBe('agy');
    expect(data.cloudModel).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
    expect(data.cloudModelIsShippedDefault).toBe(true);
  });

  it('stamps provenance FALSE for a model the record itself pinned', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', ...AGY_ON } });
    // The record pins the shipped id by hand — a choice, so it must never be
    // re-pointed out from under the render.
    getUniverseRenderPin.mockResolvedValue({
      imageMode: 'agy', imageModelId: AGY_IMAGEGEN_DEFAULT_MODEL,
    });
    const { data } = await run({ prompt: 'p', universeRun: tag });
    expect(data.cloudModel).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
    expect(data.cloudModelIsShippedDefault).toBe(false);
  });

  it('falls through to the resolved install default when the universe is gone', async () => {
    getSettings.mockResolvedValue({ imageGen: { local: { pythonPath: '/usr/bin/python3' } } });
    getUniverseRenderPin.mockRejectedValue(new Error('gone'));
    const { mode } = await run({ prompt: 'p', universeRun: { ...tag, universeId: 'uni-x' } });
    expect(mode).toBe('local');
  });
});

// #23018: every input a generate request will carry is known before it is staged. A route resolved
// for a text-only request whose final inputs carry images is re-resolved once, unless it was pinned.
describe('late input-image check', () => {
  const tag = { universeId: 'uni-1', universeName: 'Example Universe', category: 'characters' };
  const SD_URL = { external: { sdapiUrl: 'http://192.0.2.10:7860' } };
  const inProduction = async (fn) => {
    const env = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';
    delete process.env.VITEST;
    try { return await fn(log); } finally {
      process.env.NODE_ENV = env.NODE_ENV;
      process.env.VITEST = env.VITEST;
      log.mockRestore();
    }
  };
  // Simulates a request that gained an image after routing: the check sees a final input.
  const gainImage = async () => {
    const { reconcileInputImageRoute } = await import('./inputImageRoute.js');
    const actual = (await vi.importActual('./inputImageRoute.js')).reconcileInputImageRoute;
    reconcileInputImageRoute.mockImplementationOnce((check) => actual({ ...check, carriesInputImages: true }));
    return reconcileInputImageRoute;
  };

  it('re-resolves an unpinned text-only route onto a backend that takes input images', async () => {
    getSettings.mockResolvedValue({ imageGen: { ...SD_URL, ...CODEX_ON } });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1' });
    expect((await run({ prompt: 'p', universeRun: tag })).mode).toBe('external');
    const check = await gainImage();
    const { mode } = await inProduction(async (log) => {
      const out = await run({ prompt: 'p', universeRun: tag });
      expect(log.mock.calls.flat().filter((line) => String(line).includes('gained input images'))).toEqual([
        '🖼️ image generate: the request gained input images after routing; external → codex',
      ]);
      return out;
    });
    expect(mode).toBe('codex');
    expect(check.mock.calls[0][0].route).toEqual({ mode: 'external', needsInputImages: false, pinned: false });
  });

  it('fails loudly under a test runner instead of re-resolving', async () => {
    getSettings.mockResolvedValue({ imageGen: { ...SD_URL, ...CODEX_ON } });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1' });
    await gainImage();
    await expect(run({ prompt: 'p', universeRun: tag })).rejects.toThrow(/image generate: the image backend was resolved for a text-only request/);
  });

  it('leaves a pinned route alone: a request pin and a record pin both win', async () => {
    getSettings.mockResolvedValue({ imageGen: { ...SD_URL, ...CODEX_ON } });
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1', imageMode: 'external' });
    for (const data of [{ prompt: 'p', mode: 'external' }, { prompt: 'p', universeRun: tag }]) {
      const check = await gainImage();
      const { mode } = await run(data);
      expect(mode).toBe('external');
      expect(check.mock.calls.at(-1)[0].route).toMatchObject({ mode: 'external', pinned: true });
    }
  });

  // The re-resolution is the resolver's own image-input answer, so it reaches a metered provider
  // only where an image-input request reaches it from the start (main's answer, per the caller table).
  it('re-resolves to exactly the backend an image-input request reaches from the start', async () => {
    const { resolveRenderTargetConfig } = await import('./cloudProviderConfig.js');
    const { RENDER_TARGET } = await import('../../lib/renderTargets.js');
    const { resolveDefaultImageMode } = await import('../../lib/image/imageGenCapabilities.js');
    const settings = { imageGen: { ...SD_URL, fal: { enabled: true, apiKey: 'example-key' } } };
    getSettings.mockResolvedValue(settings);
    getUniverseRenderPin.mockResolvedValue({ id: 'uni-1' });
    await gainImage();
    const { mode } = await inProduction(() => run({ prompt: 'p', universeRun: tag }));
    const fromTheStart = resolveRenderTargetConfig(settings, RENDER_TARGET.UNIVERSE_BIBLE, {
      fallbackMode: resolveDefaultImageMode(settings), usableInstallFallback: true, needsInputImages: true,
    }).mode;
    expect(mode).toBe(fromTheStart);
  });
});

// #21938 — an install that stores no settings.imageGen.mode must resolve the
// same default backend in preparation that generateImage resolves at execution
// time (#21639), not a flat external default. Preparation and dispatch
// otherwise split brains: input images refused with IMAGE_EDIT_UNSUPPORTED_MODE
// while execution renders local, and text-only renders bypassing mediaJobQueue.
describe('install default mode resolution (#21938)', () => {
  it('resolves an unset install mode to local when a python runtime is configured', async () => {
    getSettings.mockResolvedValue({ imageGen: { local: { pythonPath: '/usr/bin/python3' } } });
    const { mode } = await run({ prompt: 'p' });
    expect(mode).toBe('local');
  });

  it('resolves an unset install mode to the first enabled cloud CLI', async () => {
    getSettings.mockResolvedValue({ imageGen: { codex: { enabled: true, codexPath: '/bin/codex' } } });
    const { mode } = await run({ prompt: 'p' });
    expect(mode).toBe('codex');
  });

  it('admits a gallery init image on an unset-mode install configured for local', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    writeFileSync(join(PATHS.images, 'unset-mode-init.png'), 'fixture');
    getSettings.mockResolvedValue({ imageGen: { local: { pythonPath: '/usr/bin/python3' } } });
    const { mode, data } = await run({ prompt: 'p', modelId: 'qwen-image-2.1', initImageFile: 'unset-mode-init.png' });
    expect(mode).toBe('local');
    expect(data.initImagePath?.split(/[\\/]/).at(-1)).toBe('unset-mode-init.png');
  });
});

it('uses moodboard caption text on a backend without image-reference support', async () => {
  getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
  getProject.mockResolvedValue({ styleReferences: [{ imageId: 'style.png', caption: 'fine silver grain' }] });
  const { data, mode } = await run({ prompt: 'a lighthouse', musicVideo: { projectId: 'mv-1', sceneId: 's1' } });
  expect(mode).toBe('external');
  expect(data.prompt).toContain('fine silver grain');
  expect(data.referenceImagePaths).toBeUndefined();
});

// The renderer limit must not erase inputs before the existing capability gates see them.
it('refuses music-video references on renderers that cannot consume them', async () => {
  getProject.mockResolvedValue({ scenes: [{ sceneId: 's1' }] });
  const request = { prompt: 'a lighthouse', referenceImageFiles: ['lead.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } };
  getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
  await expect(run({ ...request })).rejects.toMatchObject({ code: 'IMAGE_EDIT_UNSUPPORTED_MODE' });
  getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
  await expect(run({ ...request, modelId: 'schnell' })).rejects.toMatchObject({ code: 'REFERENCE_IMAGES_FLUX2_ONLY' });
});

// Catches a dropped panel or a take snapshot claiming an identity removed by the renderer cap.
it('retains automatic panel art within the renderer cap and records only the sent cast inputs', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['start.png', 'a.png', 'b.png', 'c.png', 'd.png', 'panel.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  const sheets = ['a', 'b', 'c', 'd'].map((id) => ({ id: `mvr-cs-cast-${id}`, imageId: `${id}.png` }));
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ visualSpec: { references: sheets }, scenes: [{ sceneId: 's1', panelArt: 'panel.png' }] });
  const { data } = await run({ prompt: 'Raise the hand', referenceImageFiles: ['start.png', 'a.png', 'b.png', 'c.png', 'd.png', 'panel.png'],
    referenceStrengths: [1, 0.8, 0.7, 0.6, 0.5, 0.4],
    musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, refine: true, castInputs: { ingredientId: null, guides: [], sheets } } });
  expect(data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['start.png', 'a.png', 'b.png', 'c.png', 'panel.png']);
  expect(data.referenceImageStrengths).toEqual([1, 0.8, 0.7, 0.6, 0.4]);
  expect(data.musicVideo.castInputs.sheets).toEqual(sheets.slice(0, 3));
});

it('keeps separate strengths for repeated named references', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'same.png'), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ scenes: [{ sceneId: 's1' }] });
  const { data } = await run({ prompt: 'a lighthouse', referenceImageFiles: ['same.png', 'same.png'], referenceStrengths: [0.3, 0.9],
    musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  expect(data.referenceImageStrengths).toEqual([0.3, 0.9]);
});

// Catches the board preview/render losing the shot's real-world sizes read from Casting.
it('composes a board still with its subjects\' Casting sizes as the Real-world scale chip', async () => {
  getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
  greyboxCatalog.getIngredient.mockImplementation(async (id) => (id === 'cat-fence' ? { type: 'place', payload: { size: 'chain-link fence 4 ft tall' } } : null));
  getProject.mockResolvedValue({ concept: { subjects: [{ id: 'fence', kind: 'place', name: 'Example fence', ingredientId: 'cat-fence' }] }, scenes: [{ sceneId: 's1', setReference: { subjectId: 'fence' } }] });
  const { data } = await run({ prompt: 'Two kids at the fence', musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  const chip = data.promptAdditions.find((item) => item.id === 'real-world-scale');
  expect(chip.text).toContain('Example fence: chain-link fence 4 ft tall');
  expect(data.prompt).toContain(chip.text);
  greyboxCatalog.getIngredient.mockReset();
});

it('names a retained overflow face sheet in the composed board prompt', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'face.png'), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ visualSpec: { references: [] }, castAndSets: { status: 'approved', overflowFaceReferences: [
    { id: 'mvr-cs-face-example', imageId: 'face.png', role: 'character', label: 'Example face sheet' },
  ] }, scenes: [{ sceneId: 's1' }] });
  const { data } = await run({ prompt: 'Close-up', referenceImageFiles: ['face.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  expect(data.prompt).toContain('Reference image 1 is Example face sheet');
});

it('keeps FLUX.3 music-video references instead of treating the model as text-only', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  const files = Array.from({ length: 6 }, (_, i) => `flux3-${i}.png`);
  for (const file of files) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
  getProject.mockResolvedValue({ scenes: [{ sceneId: 's1' }] });
  const { data } = await run({ prompt: 'a lighthouse', modelId: 'flux3-klein-q4', width: 1536, height: 864,
    referenceImageFiles: files, musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  expect(data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(files);
  expect(data).toMatchObject({ width: 1024, height: 576 });
});

it('uses the configured cloud model limit and the request limit when a provider declares no maximum', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  const files = Array.from({ length: 11 }, (_, i) => `cloud-${i}.png`);
  for (const file of files) writeFileSync(join(PATHS.images, file), 'fixture');
  getProject.mockResolvedValue({ scenes: [{ sceneId: 's1' }] });
  for (const [mode, config] of [['fal', { enabled: true, model: 'fal-ai/nano-banana-pro' }], ['grok', { enabled: true }]]) {
    getSettings.mockResolvedValue({ imageGen: { mode, [mode]: config } });
    const { data } = await run({ prompt: 'a lighthouse', mode, referenceImageFiles: files,
      musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
    expect(data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(files);
  }
});

// Uniquely catches a board still sent with the director's text but without the
// server's composed look, or with the look and no chips for it (#11317).
it('composes a board still from the director\'s text and lists what it adds', async () => {
  getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
  getProject.mockResolvedValue({ concept: { style: 'grainy 16mm' }, styleReferences: [{ imageId: 'style.png', caption: 'fine silver grain' }],
    scenes: [{ sceneId: 's1', framePrompt: 'harbor at dawn' }] });
  const { data } = await run({ prompt: 'harbor at dawn', musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, fromFrame: true } });
  expect(data.prompt).toMatch(/^harbor at dawn, grainy 16mm\nStart from the first reference image.*\. Moodboard style only/s);
  expect(data.promptAdditions.map((item) => item.id)).toEqual(['project-style', 'rework-frame', 'mood-board-style']);
});

// Uniquely catches a rejected still's note never reaching the next render of its slot (#24578):
// the stored prompt carries it with its chip, an end frame reads its own slot's newest take, and a newer unnoted take sends none.
it('sends the note on the slot\'s last take with a board still, per slot', async () => {
  getSettings.mockResolvedValue({ imageGen: { mode: 'external' } });
  const takes = [
    { takeId: 't1', kind: 'image', assetId: 'a.png', note: 'too bright', createdAt: '2026-01-01T00:00:00Z' },
    { takeId: 't2', kind: 'endImage', assetId: 'b.png', note: 'less blur', createdAt: '2026-01-01T00:00:00Z' },
  ];
  const scene = { sceneId: 's1', framePrompt: 'harbor at dawn', endFramePrompt: 'harbor at dusk', takes };
  getProject.mockResolvedValue({ scenes: [scene] });
  const tag = { projectId: 'mv-1', sceneId: 's1', compose: true };
  const start = (await run({ prompt: 'harbor at dawn', musicVideo: tag })).data;
  expect(start.prompt).toContain('Change from the previous take: too bright');
  expect(start.prompt).not.toContain('less blur');
  expect(start.promptAdditions).toContainEqual({ id: 'take-note', label: 'Note on the last take', text: 'Change from the previous take: too bright' });
  const end = (await run({ prompt: 'harbor at dusk', musicVideo: { ...tag, slot: 'end' } })).data;
  expect(end.prompt).toContain('Change from the previous take: less blur');
  expect(end.promptAdditions.map((item) => item.id)).toContain('take-note');
  getProject.mockResolvedValue({ scenes: [{ ...scene, takes: [...takes, { takeId: 't3', kind: 'image', assetId: 'c.png', note: null, createdAt: '2026-01-02T00:00:00Z' }] }] });
  const next = (await run({ prompt: 'harbor at dawn', musicVideo: tag })).data;
  expect(next.prompt).not.toContain('Change from the previous take');
  expect((next.promptAdditions || []).map((item) => item.id)).not.toContain('take-note');
  // #24704: takeNote:false leaves the note out of either slot's render.
  getProject.mockResolvedValue({ scenes: [scene] });
  for (const extra of [{}, { slot: 'end' }]) {
    const off = (await run({ prompt: 'harbor', musicVideo: { ...tag, ...extra, takeNote: false } })).data;
    expect(off.prompt).not.toContain('Change from the previous take');
    expect((off.promptAdditions || []).map((item) => item.id)).not.toContain('take-note');
  }
});

// The preview and submission share this preparation path: a Casting guide must
// keep its identity and position even when an init image leads the inputs.
it('names Casting guides and project references in the order the backend receives them', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['init.png', 'guide.png', 'set.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({
    concept: { subjects: [{ ingredientId: 'cat-example', name: 'Example lead' }] },
    visualSpec: { references: [{ imageId: 'set.png', role: 'set', label: 'Example set' }] },
    scenes: [{ sceneId: 's1', characterVariant: { ingredientId: 'cat-example', age: 7 } }],
  });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ mediaKey: 'guide.png', kind: 'reference', library: { guide: true, variant: { age: 7 } } }]);
  const tag = { projectId: 'mv-1', sceneId: 's1', compose: true };
  const { data } = await run({ prompt: 'A crowd gathers', initImageFile: 'init.png', referenceImageFiles: ['guide.png', 'set.png'], musicVideo: tag });
  expect(data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['guide.png', 'set.png']);
  expect(data.prompt).toContain('Reference image 2 is Example lead · age 7: this exact person.');
  expect(data.prompt).toContain('Reference image 3 is the set reference "Example set"');
  expect(data.prompt).not.toContain('Reference image 1 is');
  expect(data.prompt).not.toContain('add nobody else');
  expect(data.promptAdditions.find((item) => item.id === 'reference-map').text).toContain('Reference image 2');

  // Without a separate init image, the explicitly picked frame keeps slot 1,
  // even when that file also appears in the project's reference catalog.
  const picked = await run({ prompt: 'A crowd gathers', referenceImageFiles: ['set.png', 'guide.png'], musicVideo: { ...tag, fromFrame: true } });
  expect(picked.data.prompt).not.toContain('Reference image 1 is');
  expect(picked.data.prompt).toContain('Reference image 2 is Example lead · age 7');

  // A missing catalog read leaves the project's own reference usable.
  greyboxCatalog.listMediaForIngredient.mockResolvedValue(null);
  const fallback = await run({ prompt: 'A crowd gathers', referenceImageFiles: ['guide.png', 'set.png'], musicVideo: tag });
  expect(fallback.data.prompt).not.toContain('Reference image 1 is');
  expect(fallback.data.prompt).toContain('Reference image 2 is the set reference "Example set"');

  const peer = await prepareGenerateParams({ data: { prompt: 'A crowd gathers', initImageFile: 'init.png', referenceImageFiles: ['set.png'], musicVideo: tag, mediaProviderPeerId: '00000000-0000-4000-8000-000000000001' }, referenceImageFields: [], preview: true });
  expect((peer.data.promptAdditions || []).map((item) => item.id)).not.toContain('reference-map');
});

// Composition must not describe the reduced inputs of a degraded render.
it('refuses incompatible composed FLUX.2 inputs and preserves supported reference positions', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'lead.png'), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
  getProject.mockResolvedValue({ visualSpec: { references: [{ imageId: 'lead.png', role: 'character', label: 'Example lead' }] }, scenes: [{ sceneId: 's1' }] });
  const request = { prompt: 'A crowd gathers', modelId: 'flux2-klein-9b', referenceImageFiles: ['lead.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } };
  const supported = await run({ ...request });
  expect(supported.data.prompt).toContain('Reference image 1 is Example lead');
  for (const extra of [{ initImageFile: 'init.png' }, { loraFilenames: ['example.safetensors'] }, { loraPaths: ['example.safetensors'] }]) {
    await expect(run({ ...request, ...extra })).rejects.toMatchObject({ status: 400, code: 'IMAGE_GEN_FLUX2_INPUTS_INCOMPATIBLE' });
  }
});

// Uniquely catches a panel-linked still sent without its live panel's picks, or naming the wrong reference as the sketch.
it('directs a panel-linked still by its live storyboard panel and names the sketch\'s reference slot', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['sheet.png', 'sketch.png', 'init.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ storyboardId: 'sb-1', scenes: [{ sceneId: 's1', panelId: 'panel-1', panelArt: 'sketch.png' }] });
  getStoryboard.mockResolvedValue({ id: 'sb-1', beats: [{ panels: [{ id: 'panel-1', action: 'She laces her skates alone', framing: 'wide', facing: 'front' }] }] });
  const { data } = await run({ prompt: '', referenceImageFiles: ['sheet.png', 'sketch.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  expect(getStoryboard).toHaveBeenCalledWith('sb-1');
  expect(data.prompt).toContain('She laces her skates alone\nFraming: wide establishing shot.');
  expect(data.prompt).toContain('Reference image 2 is the storyboard sketch');
  expect(data.promptAdditions.map((item) => item.id).slice(0, 3)).toEqual(['storyboard-action', 'storyboard-shot', 'storyboard-sketch']);
  const withInit = await run({ prompt: '', initImageFile: 'init.png', referenceImageFiles: ['sheet.png', 'sketch.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true } });
  expect(withInit.data.prompt).toContain('Reference image 3 is the storyboard sketch');
});

// Pins cleaner precedence where requests are prepared, without loading a backend.
describe('prepared image cleaner policy', () => {
  it('inherits saved per-mode flags and accepts explicit boolean overrides', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', external: { cleanC2PA: true, denoise: false } } });
    expect((await run({ prompt: 'p' })).data).toMatchObject({ cleanC2PA: true, denoise: false });
    expect((await run({ prompt: 'p', cleanC2PA: false, denoise: true })).data).toMatchObject({ cleanC2PA: false, denoise: true });
    expect((await run({ prompt: 'p', cleanC2PA: 'false', denoise: null })).data).toMatchObject({ cleanC2PA: true, denoise: false });
  });

  it('defaults cleanup on only for emitting modes and never opts into denoise', async () => {
    for (const mode of ['external', 'codex', 'grok']) {
      getSettings.mockResolvedValue({ imageGen: { mode, codex: { enabled: true }, grok: { enabled: true } } });
      expect((await run({ prompt: 'p' })).data).toMatchObject({ cleanC2PA: mode !== 'grok', denoise: false });
    }
  });
});

// Catches a board render whose preview includes the layout but whose actual image inputs omit it.
it('sends the live greybox capture before set plates, retains the edited frame first, and refuses a removed capture', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['layout.png', 'old-layout.png', 'plate.png', 'edit.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  const setReference = { subjectId: 'rink', greyboxShotId: 'wide' };
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ concept: { subjects: [{ id: 'rink', kind: 'place', ingredientId: 'cat-rink', name: 'Example Rink' }] }, scenes: [{ sceneId: 's1', setReference }] });
  greyboxCatalog.getIngredient.mockResolvedValue({ type: 'place', payload: { greybox: { anchors: [{ id: 'rail', label: 'Singer' }], shots: [{ id: 'wide', figures: [{ anchorId: 'rail', pose: 'waving' }] }] } } });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ kind: 'reference', role: 'greybox-shot:wide', mediaKey: 'layout.png' }]);
  const tag = { projectId: 'mv-1', sceneId: 's1', compose: true };
  const rendered = await run({ prompt: 'A wide shot', referenceImageFiles: ['plate.png'], musicVideo: tag });
  expect(rendered.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['layout.png', 'plate.png']);
  expect(rendered.data.promptAdditions.filter((item) => item.id === 'greybox-figure-0')).toHaveLength(1);
  expect(rendered.data.prompt).toContain('Reference image 1 is the set reference');
  expect(rendered.data.prompt).not.toContain('it shows no people');
  // Without the composer, the greybox blocking text is appended to the authored prompt once.
  const uncomposed = await run({ prompt: 'A wide shot', referenceImageFiles: ['plate.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1' } });
  expect(uncomposed.data.prompt).toMatch(/^A wide shot\n.*Singer stands at the "rail" mark, waving/s);
  expect(uncomposed.data.promptAdditions.filter((item) => item.id === 'greybox-figure-0')).toHaveLength(1);
  const refined = await run({ prompt: 'Raise the hand', referenceImageFiles: ['edit.png', 'plate.png'], musicVideo: { ...tag, refine: true } });
  expect(refined.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['edit.png', 'layout.png', 'plate.png']);
  expect(refined.data.prompt).toContain('Singer stands at the "rail" mark, waving');
  const refreshed = await run({ prompt: 'A wide shot', referenceImageFiles: ['old-layout.png', 'plate.png'], musicVideo: { ...tag, greyboxImageId: 'old-layout.png' } });
  expect(refreshed.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['layout.png', 'plate.png']);
  const editedOldCapture = await run({ prompt: 'Raise the hand', referenceImageFiles: ['old-layout.png', 'plate.png'], musicVideo: { ...tag, greyboxImageId: 'old-layout.png', refine: true } });
  expect(editedOldCapture.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1))).toEqual(['old-layout.png', 'layout.png', 'plate.png']);
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([]);
  await expect(run({ prompt: 'A wide shot', musicVideo: tag })).rejects.toMatchObject({ code: 'MUSIC_VIDEO_GREYBOX_UNAVAILABLE' });
});

// Catches a photo plate replacing the flat capture so the figures' positions never reach the still.
it('sends a camera photo plate first and its flat figure capture second, labeled layout only', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['layout.png', 'old-layout.png', 'photo.png', 'edit.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  getProject.mockResolvedValue({ concept: { subjects: [{ id: 'rink', kind: 'place', ingredientId: 'cat-rink', name: 'Example Rink' }] }, scenes: [{ sceneId: 's1', setReference: { subjectId: 'rink', greyboxShotId: 'wide' } }] });
  greyboxCatalog.getIngredient.mockResolvedValue({ type: 'place', payload: { greybox: { anchors: [{ id: 'rail', label: 'Singer' }], shots: [{ id: 'wide', plate: 'photo.png', figures: [{ anchorId: 'rail' }] }] } } });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ kind: 'reference', role: 'greybox-shot:wide', mediaKey: 'layout.png' }, { kind: 'reference', role: null, mediaKey: 'photo.png' }]);
  const tag = { projectId: 'mv-1', sceneId: 's1', compose: true };
  const names = (res) => res.data.referenceImagePaths.map((p) => p.split(/[\\/]/).at(-1));
  const rendered = await run({ prompt: 'A wide shot', referenceImageFiles: ['photo.png', 'old-layout.png'], musicVideo: { ...tag, greyboxImageId: 'photo.png', greyboxBlockingImageId: 'old-layout.png' } });
  expect(names(rendered)).toEqual(['photo.png', 'layout.png']);
  expect(rendered.data.prompt).toContain('Reference image 1 is the set reference');
  expect(rendered.data.prompt).toContain('Reference image 2 is the layout only');
  const refined = await run({ prompt: 'Raise the hand', referenceImageFiles: ['edit.png'], musicVideo: { ...tag, refine: true } });
  expect(names(refined)).toEqual(['edit.png', 'photo.png', 'layout.png']);
});

// Public preparation path used by prompt preview and actual submission.
it('snapshots universe photography for rendering and respects an explicit disabled override', async () => {
  const { naturalUniverseVisualProfile } = await import('../../lib/universe/universeVisualProfile.js');
  const profile = naturalUniverseVisualProfile();
  getUniverseVisualProfile.mockResolvedValue(profile);
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  const body = { prompt: 'A person beside a window', mode: 'codex', universeRun: { universeId: 'example-universe' } };
  const prepared = await run(body);
  expect(prepared.data.prompt).toContain(profile.generation.lighting);
  expect(prepared.data.visualProfile).toEqual(profile);
  expect(prepared.data.visualProfileRevision).toMatch(/^[a-f0-9]{64}$/);
  const disabled = await run({ ...body, visualProfileOverride: null });
  expect(disabled.data.prompt).toBe(body.prompt);
  expect(disabled.data.visualProfile).toBeUndefined();
});

it('leaves FableLoom authored intent for its compiler instead of composing photography twice', async () => {
  const { naturalUniverseVisualProfile } = await import('../../lib/universe/universeVisualProfile.js');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  const result = await run({ prompt: 'A cautious arrival', negativePrompt: 'authored avoid', visualProfileOverride: naturalUniverseVisualProfile(), fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' } });
  expect(result.data.prompt).toBe('A cautious arrival');
  expect(result.data.negativePrompt).toBe('authored avoid');
  expect(result.data.visualProfile).toBeUndefined();
  expect(result.data.visualProfileOverride).toBeDefined();
});

it('prepares catalog-linked frames from the live catalog without approval and refuses explicitly supplied historical sheets', async () => {
  const { PATHS } = await import('../../lib/paths.js');
  const { resolveCatalogCheckin } = await import('../musicVideo/catalogCheckin.js');
  mkdirSync(PATHS.images, { recursive: true });
  for (const file of ['catalog-live.png', 'catalog-updated.png', 'legacy-sheet.png', 'scene-start.png']) writeFileSync(join(PATHS.images, file), 'fixture');
  getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CODEX_ON } });
  const p = { id: 'mv-1', concept: { subjects: [{ id: 'lead', ingredientId: 'catalog-lead', kind: 'character' }] },
    castAndSets: { source: 'catalog', status: 'approved', images: { character: { imageId: 'legacy-sheet.png' } } }, scenes: [{ sceneId: 's1' }] };
  greyboxCatalog.getIngredient.mockResolvedValue({ id: 'catalog-lead', type: 'character', name: 'Lead', payload: {} });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ kind: 'portrait', mediaKey: 'catalog-live.png' }]);
  p.castAndSets.catalogApprovedBasis = (await resolveCatalogCheckin(p)).basis;
  getProject.mockResolvedValue(p);
  const request = () => ({ mode: 'codex', prompt: 'Lead walks', referenceImageFiles: ['catalog-live.png'], musicVideo: { projectId: 'mv-1', sceneId: 's1', catalogBasis: p.castAndSets.catalogApprovedBasis } });
  const prepared = await run(request());
  expect(prepared.data.referenceImagePaths).toEqual([join(PATHS.images, 'catalog-live.png')]);
  const edited = await run({ ...request(), referenceImageFiles: ['scene-start.png', 'catalog-live.png'],
    musicVideo: { ...request().musicVideo, fromFrame: true } });
  expect(edited.data.referenceImagePaths).toEqual([join(PATHS.images, 'scene-start.png'), join(PATHS.images, 'catalog-live.png')]);
  await expect(run({ ...request(), referenceImageFiles: ['legacy-sheet.png'] }))
    .rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_REFERENCE_CHANGED' });
  await expect(run({ ...request(), initImageFile: 'legacy-sheet.png' }))
    .rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_REFERENCE_CHANGED' });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ kind: 'portrait', mediaKey: 'catalog-updated.png' }]);
  // Both an already-prepared job and a stale page refuse replaced references.
  const { assertCatalogRenderParams } = await import('../musicVideo/clipCastReferences.js');
  await expect(assertCatalogRenderParams(prepared.data, p)).rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_REFERENCE_CHANGED' });
  await expect(run(request())).rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_REFERENCE_CHANGED' });
  await expect(run({ ...request(), musicVideo: { projectId: 'mv-1', sceneId: 's1' } }))
    .rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_REFERENCE_CHANGED' });
  const currentBasis = (await resolveCatalogCheckin(p)).basis;
  // Approval state remains irrelevant: current inputs still render.
  const refreshed = await run({ ...request(), referenceImageFiles: ['catalog-updated.png'],
    musicVideo: { ...request().musicVideo, catalogBasis: currentBasis } });
  expect(refreshed.data.referenceImagePaths).toEqual([join(PATHS.images, 'catalog-updated.png')]);
  expect(refreshed.data.musicVideoCatalogBasis).toBe(currentBasis);
  greyboxCatalog.getIngredient.mockResolvedValue(null);
  await expect(run(request())).rejects.toMatchObject({ code: 'CAST_SETS_CATALOG_UNRESOLVED' });
});
