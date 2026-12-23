/**
 * Music Video production run (#9066) — the browserless scene lanes. Pins the
 * contract the orchestration test doubles out: a step renders on EXACTLY its
 * pool route (a disabled backend refuses instead of resolving to another),
 * carries the step's job tag for correlation, and conditions on the visual
 * spec's references like the board does. The real render-target resolver runs;
 * only the queue and the video submit service are doubled.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

import { basename, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { PATHS } from '../../../lib/paths.js';

vi.mock('../../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-greybox-production-') }));
afterAll(cleanupTempDataRoots);
const greyboxCatalog = vi.hoisted(() => ({ getIngredient: vi.fn(), listMediaForIngredient: vi.fn() }));
vi.mock('../../catalog/catalogDB.js', () => greyboxCatalog);

const enqueueJob = vi.fn(async () => ({ jobId: 'job-image' }));
const submitVideoGenJob = vi.fn(async () => ({ jobId: 'job-video' }));
vi.mock('../../mediaJobQueue/index.js', () => ({ enqueueJob: (...a) => enqueueJob(...a) }));
vi.mock('../../videoGen/submitJob.js', () => ({ submitVideoGenJob: (...a) => submitVideoGenJob(...a) }));
// The shipped catalog, on a machine that can run every model: CI's Linux host can run none of the MLX ones.
vi.mock('../../../lib/mediaModels.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, getImageModels: () => real.getImageModels().map((model) => ({ ...model, hardwareCompatibility: { state: 'available' } })) };
});
// Which local model a route renders on: an LTX-2.5 pin, else the install default.
vi.mock('../../videoGen/modelSelection.js', () => ({
  resolveVideoModelSelection: async (modelId) => (modelId === 'ltx25_example'
    ? { modelId, model: { id: modelId, runtime: 'ltx25' } }
    : { modelId: 'fastmetal_example', model: { id: 'fastmetal_example', runtime: 'fastmetal' } }),
}));
vi.mock('./productionService.js', () => ({ assertProductionSubmission: vi.fn(async () => {}) }));
const assertRevisionOpen = vi.fn(async () => {});
vi.mock('../revisionService.js', () => ({ assertRevisionOpen: (...a) => assertRevisionOpen(...a) }));
vi.mock('../../../lib/image/imageCleanDefaults.js', () => ({ resolveImageCleaners: () => ({ cleanC2PA: false, denoise: false }) }));

const { dispatchProductionStep, dispatchStoryboardStillClip } = await import('./productionDispatch.js');
const { assertProductionSubmission } = await import('./productionService.js');
const { musicVideoLinkedReferenceId } = await import('../../../lib/musicVideo/musicVideoConditioning.js');

const project = {
  id: 'mv-example',
  concept: { style: 'noir' },
  visualSpec: { references: [{ imageId: 'ref-example.png', condition: true }, { imageId: 'mood.png', condition: false }] },
  scenes: [],
};
const scene = { sceneId: 'mvs-a', framePrompt: 'a lighthouse', prompt: 'waves roll', startSec: 0, endSec: 4, referenceImageId: 'frame-example.png' };
const tag = { projectId: 'mv-example', sceneId: 'mvs-a', productionRunId: 'mvpr-example', productionStepKey: 'frame:mvs-a:base:1' };
const settings = { imageGen: { mode: 'local', local: { pythonPath: '/opt/example/python' }, codex: { enabled: true, model: 'codex-image' }, grok: { enabled: false } } };

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('storyboard clip audio', () => {
  it('preserves the hosted cutaway choice without falling back to the project audio mode', async () => {
    await dispatchStoryboardStillClip({ project: { ...project, videoSettings: { backend: 'local', generationMode: 'suppliedAudio' } },
      scene, backend: 'grok', songAudio: false });
    expect(submitVideoGenJob).toHaveBeenCalledWith(expect.objectContaining({ backend: 'grok',
      musicVideo: expect.objectContaining({ songAudio: false, expectedShot: 'cutaway' }) }), {});
  });

  it('keeps Local song audio and omits its incompatible end frame', async () => {
    await dispatchStoryboardStillClip({ project, scene: { ...scene, endImageId: 'end.png' },
      backend: 'local', model: 'ltx25_example', songAudio: true });
    const body = submitVideoGenJob.mock.calls[0][0];
    expect(body.musicVideo).toMatchObject({ songAudio: true, expectedShot: 'cutaway' });
    expect(body).not.toHaveProperty('lastImageFile');
  });

  it('preserves absence for older queued storyboard requests', async () => {
    await dispatchStoryboardStillClip({ project, scene, backend: 'local' });
    expect(submitVideoGenJob.mock.calls[0][0].musicVideo).not.toHaveProperty('songAudio');
  });
});

describe('production scene dispatch (#9066)', () => {
  it('queues External text frames and refuses references or missing setup before submission', async () => {
    const route = { kind: 'image', mode: 'external', model: null };
    const configured = { imageGen: { external: { sdapiUrl: 'https://example.test' } } };
    const textProject = { ...project, visualSpec: { references: [] } };
    const dispatch = (inputProject, config) => dispatchProductionStep({
      stepKind: 'frame', project: inputProject, scene, route, tag, settings: config,
    });
    await expect(dispatch(project, configured)).rejects.toMatchObject({ code: 'PRODUCTION_ROUTE_INELIGIBLE' });
    await expect(dispatch(textProject, settings)).rejects.toMatchObject({ code: 'IMAGE_GEN_NOT_CONFIGURED' });
    expect(enqueueJob).not.toHaveBeenCalled();

    await expect(dispatch(textProject, configured)).resolves.toEqual({ jobId: 'job-image' });
    const { params } = enqueueJob.mock.calls[0][0];
    expect(params).toMatchObject({ mode: 'external', sdTarget: expect.stringMatching(/^[a-f0-9]{64}$/), musicVideo: tag });
    expect(params).not.toHaveProperty('pythonPath');
  });

  it('enqueues a frame on the chosen cloud route with the step tag and the conditioning references', async () => {
    await dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
    const { kind, params, owner } = enqueueJob.mock.calls[0][0];
    expect(kind).toBe('image');
    expect(owner).toBe('music-video-production:mvpr-example');
    expect(params).toMatchObject({ mode: 'codex', musicVideo: tag, referenceImageStrengths: [1] });
    // Frames are requested at the project's aspect (16:9 by default), never left to the backend.
    expect(params).toMatchObject({ width: 1536, height: 864 });
    expect(params.prompt).toMatch(/^a lighthouse, noir/);
    expect(params.referenceImagePaths).toHaveLength(1);
    expect(params.referenceImagePaths[0]).toMatch(/ref-example\.png$/);
  });

  // Catches a run's frame ignoring the director's note on the slot's last take (#24578); it follows the run's own repair notes.
  it('sends the director\'s note on the last start-frame take after the run\'s repair notes', async () => {
    const noted = { ...scene, stillFixes: { text: 'too dark' },
      takes: [{ takeId: 't1', kind: 'image', assetId: 'old.png', note: 'too bright', createdAt: '2026-01-01T00:00:00Z' }] };
    await dispatchProductionStep({ stepKind: 'frame', project: { ...project, scenes: [noted] }, scene: noted, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
    const { params } = enqueueJob.mock.calls[0][0];
    expect(params.promptAdditions.map((item) => item.id).slice(-2)).toEqual(['repair-notes', 'take-note']);
    expect(params.prompt.endsWith('Change from the previous take: too bright')).toBe(true);
  });

  // A blank pool pin resolves the install model before applying its reference capacity.
  it('conditions a frame on the install-default local model', async () => {
    const models = await import('../../../lib/mediaModels.js');
    const pin = { id: 'example-flux2', runner: 'flux2', hardwareCompatibility: { state: 'available' } };
    const fallback = { id: 'qwen-image-2.1', pipelineClass: 'QwenImage21Pipeline', hardwareCompatibility: { state: 'available' } };
    const catalog = vi.spyOn(models, 'getImageModels').mockReturnValue([pin, fallback]);
    const localSettings = { imageGen: { mode: 'local', local: { pythonPath: '/opt/example/python', modelId: pin.id } } };
    const dispatch = () => dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'local', model: null }, tag, settings: localSettings });
    await dispatch();
    expect(enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({ modelId: pin.id, referenceImagePaths: [expect.stringMatching(/ref-example\.png$/)] });
    catalog.mockReturnValue([{ ...pin, hardwareCompatibility: { state: 'unavailable' } }, fallback]);
    await dispatch();
    expect(enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({ modelId: fallback.id, referenceImagePaths: [expect.stringMatching(/ref-example\.png$/)] });
  });

  it('refuses a route that is off, absent or names a model that is gone, and queues nothing', async () => {
    const dispatch = (route) => dispatchProductionStep({ stepKind: 'frame', project: { ...project, visualSpec: { references: [] } }, scene, route: { kind: 'image', model: null, ...route }, tag, settings });
    await expect(dispatch({ mode: 'grok' })).rejects.toMatchObject({ status: 400, code: 'GROK_IMAGEGEN_DISABLED' });
    await expect(dispatch({ mode: null })).rejects.toMatchObject({
      status: 409, code: 'PRODUCTION_ROUTE_INELIGIBLE', message: 'The null image backend is not available; the run will not substitute local',
    });
    await expect(dispatch({ mode: 'local', model: 'missing-model' })).rejects.toMatchObject({ status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('uses a compatible wide frame size for FLUX.3 production', async () => {
    await dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'local', model: 'flux3-klein-q4' }, tag, settings });
    expect(enqueueJob.mock.calls[0][0].params).toMatchObject({ modelId: 'flux3-klein-q4', width: 1024, height: 576 });
  });

  it('keeps automatic storyboard art in the limited renderer inputs', async () => {
    const references = ['a', 'b', 'c', 'd'].map((id) => ({ id, imageId: `${id}.png`, condition: true }));
    await dispatchProductionStep({ stepKind: 'frame', project: { ...project, visualSpec: { references } },
      scene: { ...scene, panelArt: 'panel.png' }, route: { kind: 'image', mode: 'agy', model: null }, tag,
      settings: { imageGen: { agy: { enabled: true } } } });
    expect(enqueueJob.mock.calls[0][0].params.referenceImagePaths.map((path) => basename(path))).toEqual(['a.png', 'b.png', 'panel.png']);
  });

  it('records both explicitly selected sheets when they share an image', async () => {
    const references = [{ id: 'mvr-cs-first', imageId: 'same.png' }, { id: 'mvr-cs-second', imageId: 'same.png' }];
    await dispatchProductionStep({ stepKind: 'frame', project: { ...project, visualSpec: { references } },
      scene: { ...scene, frameReferenceIds: references.map((ref) => ref.id) }, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
    expect(enqueueJob.mock.calls[0][0].params.musicVideo.castInputs.sheets).toEqual(references);
  });

  // Uniquely catches a production step spending a render without the sheet the director picked.
  it.each(['linked', 'guide'])('refuses an unresolved or missing picked %s asset, and sends it when restored', async (kind) => {
    const linkedProject = { ...project, concept: { subjects: [{ id: 'lead', kind: 'character', name: 'Lead', ingredientId: 'cat-chr-lead' }] } };
    const filename = `${kind}-lead-face.png`;
    const linkedScene = { ...scene, characterVariant: { ingredientId: 'cat-chr-lead' }, frameReferenceIds: [kind === 'guide' ? `mvr-guide-${filename}` : musicVideoLinkedReferenceId(filename)] };
    const step = { stepKind: 'frame', project: linkedProject, scene: linkedScene, route: { kind: 'image', mode: 'codex', model: null }, tag, settings };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    greyboxCatalog.listMediaForIngredient.mockRejectedValueOnce(new Error('offline'));
    await expect(dispatchProductionStep(step)).rejects.toMatchObject({ code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
    expect(enqueueJob).not.toHaveBeenCalled();

    const faceRow = [{ kind: 'reference', role: 'sheet:face', mediaKey: filename, library: { guide: true } }];
    greyboxCatalog.listMediaForIngredient.mockResolvedValueOnce([{ ...faceRow[0], library: { review: { status: 'bad' } } }]);
    await expect(dispatchProductionStep(step)).rejects.toMatchObject({ code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
    expect(enqueueJob).not.toHaveBeenCalled();
    greyboxCatalog.listMediaForIngredient.mockResolvedValueOnce(faceRow);
    await expect(dispatchProductionStep(step)).rejects.toMatchObject({ code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
    expect(enqueueJob).not.toHaveBeenCalled();

    mkdirSync(PATHS.images, { recursive: true });
    writeFileSync(join(PATHS.images, filename), 'png');
    greyboxCatalog.listMediaForIngredient.mockResolvedValueOnce(faceRow);
    await dispatchProductionStep(step);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(enqueueJob.mock.calls[0])).toContain(filename);
  });

  it('never conditions a frame on a mood board import or a Pinterest pin, even when flagged', async () => {
    const outside = { ...project, visualSpec: { references: [
      { id: 'mvr-board-1', imageId: 'board-still.png', condition: true },
      { id: 'picked', imageId: 'pinterest-0123456789abcdef.jpg', condition: true },
      { id: 'own', imageId: 'ref-example.png', condition: true },
    ] } };
    await dispatchProductionStep({ stepKind: 'frame', project: outside, scene, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
    expect(enqueueJob.mock.calls[0][0].params.referenceImagePaths.map((path) => basename(path))).toEqual(['ref-example.png']);
  });

  it('conditions an approved check-in frame on its character and mapped plate, even beyond the global cap', async () => {
    const checkedIn = { ...project,
      castAndSets: { status: 'approved', direction: { songMap: [{ section: 0, setId: 'harbor' }, { section: 1, setId: 'roof' }] } },
      visualSpec: { references: [
        { id: 'authored', imageId: 'authored.png', condition: true },
        { id: 'mvr-cs-character', imageId: 'character.png', role: 'character', condition: true },
        { id: 'mvr-cs-set-harbor', imageId: 'harbor.png', condition: true },
        { id: 'mvr-cs-set-roof', imageId: 'roof.png', condition: false },
      ] },
    };
    for (const [sectionIndex, plate] of [[0, 'harbor'], [1, 'roof']]) {
      await dispatchProductionStep({ stepKind: 'frame', project: checkedIn, scene: { ...scene, sectionIndex },
        route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
      const params = enqueueJob.mock.calls.at(-1)[0].params;
      expect(params.referenceImagePaths.map((path) => basename(path))).toEqual(['character.png', `${plate}.png`]);
      expect(params.referenceImageStrengths).toEqual([1, 1]);
      expect(params.musicVideo.castInputs).toEqual({
        ingredientId: null,
        guides: [],
        sheets: [{ id: 'mvr-cs-character', imageId: 'character.png' }, { id: `mvr-cs-set-${plate}`, imageId: `${plate}.png` }],
        // The character sheet it was sent, so the take can tell when that sheet changes (#16473); a set plate is not one.
        characters: [{ id: 'mvr-cs-character', imageId: 'character.png' }],
      });
    }
  });

  it("adds the sheets of the supporting cast a shot names, within the cap", async () => {
    const checkedIn = { ...project,
      castAndSets: { status: 'approved', direction: {
        songMap: [{ section: 0, setId: 'harbor' }],
        cast: [{ id: 'rico', name: 'Rico', role: 'drummer' }, { id: 'mara', name: 'Mara', role: 'tattoo artist' }],
      } },
      visualSpec: { references: [
        { id: 'mvr-cs-character', imageId: 'character.png', condition: true },
        { id: 'mvr-cs-set-harbor', imageId: 'harbor.png', condition: true },
        { id: 'mvr-cs-cast-rico', imageId: 'rico.png', condition: false },
        { id: 'mvr-cs-cast-mara', imageId: 'mara.png', condition: false },
        // The director's own hand-made sheet, named by its label.
        { id: 'own-bassist', imageId: 'bassist.png', role: 'character', label: 'Lou — bassist sheet', condition: false },
        { id: 'mvr-board-2', imageId: 'board-face.png', role: 'character', label: 'Lou', condition: false },
      ] },
    };
    const paths = async (framePrompt) => {
      await dispatchProductionStep({ stepKind: 'frame', project: checkedIn, scene: { ...scene, sectionIndex: 0, framePrompt },
        route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
      return enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths.map((path) => basename(path));
    };
    expect(await paths('The drummer counts in while Lou tunes')).toEqual(['character.png', 'harbor.png', 'rico.png', 'bassist.png']);
    // Codex takes five references, so all three named sheets fit after the lead and the set.
    expect(await paths('Rico, Mara and Lou crowd the booth')).toEqual(['character.png', 'harbor.png', 'rico.png', 'mara.png', 'bassist.png']);
    expect(await paths('She watches the harbor alone')).toEqual(['character.png', 'harbor.png']);
  });

  it('appends style images after identities up to the renderer limit (Codex: five) and carries a text look', async () => {
    await dispatchProductionStep({ stepKind: 'frame', project: { ...project,
      styleReferences: Array.from({ length: 8 }, (_, i) => ({ imageId: `style-${i}.png`, caption: 'teal shadows, fine grain' })),
    }, scene, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
    const params = enqueueJob.mock.calls[0][0].params;
    expect(params.referenceImagePaths.map((p) => basename(p))).toEqual(['ref-example.png', 'style-0.png', 'style-1.png', 'style-2.png', 'style-3.png']);
    expect(params.prompt).toContain('teal shadows, fine grain');
    expect(params.referenceImageStrengths).toEqual([1, 1, 1, 1, 1]);
  });

  it('refuses a disabled backend instead of rendering on another one', async () => {
    await expect(dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'grok', model: null }, tag, settings }))
      .rejects.toThrow(/disabled/);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('renders a local frame on the pool\'s exact model', async () => {
    await dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'local', model: 'flux2-klein-9b' }, tag, settings });
    expect(enqueueJob.mock.calls[0][0].params).toMatchObject({ modelId: 'flux2-klein-9b', pythonPath: '/opt/example/python' });
    expect(enqueueJob.mock.calls[0][0].params).not.toHaveProperty('mode');
  });

  it('refuses an image after provider preparation when the production plan changed before enqueue', async () => {
    assertProductionSubmission.mockRejectedValueOnce(Object.assign(new Error('Plan changed'), { code: 'PRODUCTION_BASIS_CHANGED' }));
    await expect(dispatchProductionStep({ stepKind: 'frame', project, scene,
      route: { kind: 'image', mode: 'codex', model: null }, tag, settings })).rejects.toMatchObject({ code: 'PRODUCTION_BASIS_CHANGED' });
    expect(assertProductionSubmission).toHaveBeenCalledWith(tag.projectId, tag.productionRunId, tag.productionStepKey,
      { sceneId: tag.sceneId, kind: 'image' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('dispatches a standalone auto-review frame (no production run): the revision guard runs, the production reservation does not (#10014)', async () => {
    const revisionTag = { projectId: 'mv-example', sceneId: 'mvs-a', revisionId: 'mvr-example' };
    await dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'codex', model: null }, tag: revisionTag, settings });
    expect(assertRevisionOpen).toHaveBeenCalledWith('mv-example', 'mvr-example', { sceneId: 'mvs-a', kind: 'image' });
    expect(assertProductionSubmission).not.toHaveBeenCalled();
    expect(enqueueJob.mock.calls[0][0]).toMatchObject({ kind: 'image', owner: 'music-video-auto-review:mvr-example', params: { musicVideo: revisionTag } });
    // A refused revision guard keeps the job out of the queue.
    assertRevisionOpen.mockRejectedValueOnce(Object.assign(new Error('Spend limit'), { code: 'AUTO_REVIEW_SPEND_LIMIT' }));
    await expect(dispatchProductionStep({ stepKind: 'frame', project, scene, route: { kind: 'image', mode: 'codex', model: null }, tag: revisionTag, settings }))
      .rejects.toMatchObject({ code: 'AUTO_REVIEW_SPEND_LIMIT' });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('submits a clip with an explicit backend so the install pin ladder cannot substitute one', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    await dispatchProductionStep({ stepKind: 'clip', project, scene, route: { kind: 'video', mode: 'grok', model: null }, tag: clipTag, settings });
    expect(submitVideoGenJob).toHaveBeenCalledWith(expect.objectContaining({
      backend: 'grok', mode: 'image', sourceImageFile: 'frame-example.png', grokDuration: 6, musicVideo: { ...clipTag, compose: true }, prompt: 'waves roll',
    }), {});
  });

  // Uniquely catches a supplied-audio route rendering prompt motion instead of its shot's song window.
  it('submits a supplied-audio local clip as audio-to-video from its song window', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    await dispatchProductionStep({ stepKind: 'clip', project, scene, route: { kind: 'video', mode: 'local', model: 'example-ltx', audio: 'supplied' }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[0][0]).toMatchObject({ backend: 'local', mode: 'a2v', _suppliedAudio: true, modelId: 'example-ltx', sourceImageFile: 'frame-example.png' });
    expect(submitVideoGenJob.mock.calls[0][0].disableAudio).toBeUndefined();
  });

  // Uniquely catches a References run clip dropping the shot's references or sending a short clip, song audio or end frame.
  it('submits a References-bound local clip as ic-ingredients-25 with the shot clip references (#15482)', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const route = { kind: 'video', mode: 'local', model: 'ltx25_example', references: 'ltx' };
    const refProject = { ...project, visualSpec: { references: [{ id: 'mvr-a', imageId: 'ref-example.png', role: 'character', label: 'Lou', condition: true }] } };
    await dispatchProductionStep({ stepKind: 'clip', project: refProject, scene: { ...scene, endImageId: 'end.png' }, route, tag: clipTag, settings });
    const body = submitVideoGenJob.mock.calls[0][0];
    expect(body).toMatchObject({ backend: 'local', mode: 'ic-ingredients-25', modelId: 'ltx25_example', numFrames: 121, icReferenceImageFiles: ['ref-example.png'], disableAudio: true });
    expect(body.musicVideo.expectedClipReferenceFiles).toEqual(['ref-example.png']);
    expect(body).not.toHaveProperty('lastImageFile');
    // A model that is not LTX 2.5 renders as the plain clip it always did.
    await dispatchProductionStep({ stepKind: 'clip', project: refProject, scene, route: { ...route, model: 'fastmetal_example' }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[1][0]).toMatchObject({ mode: 'image' });
    expect(submitVideoGenJob.mock.calls[1][0]).not.toHaveProperty('icReferenceImageFiles');
  });

  // Uniquely catches a References run clip going out with no reference sheet.
  it('refuses a References clip whose shot has no clip reference', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    await expect(dispatchProductionStep({ stepKind: 'clip', project: { ...project, visualSpec: { references: [] } }, scene,
      route: { kind: 'video', mode: 'local', model: 'ltx25_example', references: 'ltx' }, tag: clipTag, settings }))
      .rejects.toMatchObject({ code: 'PRODUCTION_CLIP_REFERENCES_MISSING' });
    expect(submitVideoGenJob).not.toHaveBeenCalled();
  });

  // Uniquely catches a production run rendering a cold-open shot with Clip sound silent (the shot card keeps its sound).
  it('keeps a local clip\'s sound only on a cold-open shot playing its clip sound', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const route = { kind: 'video', mode: 'local', model: 'example-ltx' };
    await dispatchProductionStep({ stepKind: 'clip', project, scene: { ...scene, preMusic: { durationSec: 4, clipVolume: 1 } }, route, tag: clipTag, settings });
    await dispatchProductionStep({ stepKind: 'clip', project, scene, route, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls.map(([body]) => body.disableAudio)).toEqual([false, true]);
  });

  it('submits a fal clip as exactly the take the step was priced for (falSceneTake)', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const falProject = { ...project, videoSettings: { backend: 'fal', falModelId: 'fal-ai/veo3.1/fast/image-to-video', falResolution: '1080p' } };
    // A 4s cutaway on Veo 3.1 Fast (4/6/8s clips) renders 4s at the draft tier's resolution (#16178), not the pinned 1080p.
    await dispatchProductionStep({ stepKind: 'clip', project: falProject, scene, route: { kind: 'video', mode: 'fal', model: null }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[0][0]).toMatchObject({
      backend: 'fal', falModelId: 'fal-ai/veo3.1/fast/image-to-video', falDuration: 4, falResolution: '720p',
    });
    // A performance take sends only its lip-sync resolution (also at the draft tier): its length follows the song slice.
    await dispatchProductionStep({
      stepKind: 'clip', project: falProject, scene: { ...scene, shotMode: 'performance' },
      route: { kind: 'video', mode: 'fal', model: null }, tag: clipTag, settings,
    });
    const performance = submitVideoGenJob.mock.calls[1][0];
    expect(performance).toMatchObject({ backend: 'fal', falResolution: '480P' });
    expect(performance).not.toHaveProperty('falDuration');
    expect(performance).not.toHaveProperty('falModelId');
  });

  // Uniquely catches a production run rendering a tiered lane at the saved resolution untagged (#16178).
  it('renders a tiered fal clip at the draft tier and tags the job, leaving an untiered lane untagged', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const falProject = { ...project, videoSettings: { backend: 'fal', falModelId: 'bytedance/seedance-2.5/image-to-video', falResolution: '1080p' } };
    await dispatchProductionStep({ stepKind: 'clip', project: falProject, scene, route: { kind: 'video', mode: 'fal', model: null }, tag: clipTag, settings });
    const tiered = submitVideoGenJob.mock.calls[0][0];
    expect(tiered.falResolution).toBe('480p');
    expect(tiered.musicVideo.tier).toBe('draft');
    await dispatchProductionStep({ stepKind: 'clip', project, scene, route: { kind: 'video', mode: 'grok', model: null }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[1][0].musicVideo).not.toHaveProperty('tier');
  });

  it('starts a Vivix cutaway at the draft size on the route\'s model, and leaves a performance shot untiered', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const vivixProject = { ...project, videoSettings: { backend: 'vivix', vivixResolution: '1440p', vivixModelId: 'vivix-w1.2' } };
    const route = { kind: 'video', mode: 'vivix', model: 'vivix-w1.2-fast' };
    await dispatchProductionStep({ stepKind: 'clip', project: vivixProject, scene, route, tag: clipTag, settings });
    const draft = submitVideoGenJob.mock.calls[0][0];
    expect(draft).toMatchObject({ backend: 'vivix', vivixModelId: 'vivix-w1.2-fast', vivixResolution: '720p', vivixDuration: 5 });
    expect(draft.musicVideo.tier).toBe('draft');
    await dispatchProductionStep({ stepKind: 'clip', project: vivixProject, scene: { ...scene, shotMode: 'performance' }, route, tag: clipTag, settings });
    const performance = submitVideoGenJob.mock.calls[1][0];
    expect(performance).not.toHaveProperty('vivixResolution');
    expect(performance.musicVideo).not.toHaveProperty('tier');
  });

  it('refuses a production clip whose end frame is out of date (#20700)', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const stale = { ...scene, endFramePrompt: 'a pencil sketch', endImageId: 'end-example.png',
      takes: [{ takeId: 'take-end', kind: 'endImage', assetId: 'end-example.png', prompt: 'an older cutout' }] };
    const falProject = { ...project, videoSettings: { backend: 'fal', falModelId: 'fal-ai/kling-video/v3/pro/image-to-video' } };
    await expect(dispatchProductionStep({ stepKind: 'clip', project: falProject, scene: stale, route: { kind: 'video', mode: 'fal', model: null }, tag: clipTag, settings }))
      .rejects.toMatchObject({ code: 'PRODUCTION_PLATE_STALE' });
    expect(submitVideoGenJob).not.toHaveBeenCalled();
  });

  // Uniquely catches a style-break end frame (#11173) never reaching fal, or
  // reaching a model or renderer that takes none.
  it('sends the scene end frame only to a fal model that takes one', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const styleBreak = { ...scene, endImageId: 'end-example.png' };
    const onModel = (falModelId) => ({ ...project, videoSettings: { backend: 'fal', falModelId } });
    const fal = { kind: 'video', mode: 'fal', model: null };
    await dispatchProductionStep({ stepKind: 'clip', project: onModel('fal-ai/kling-video/v3/pro/image-to-video'), scene: styleBreak, route: fal, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[0][0]).toMatchObject({ backend: 'fal', mode: 'image', sourceImageFile: 'frame-example.png', lastImageFile: 'end-example.png' });
    await dispatchProductionStep({ stepKind: 'clip', project: onModel('fal-ai/veo3.1/fast/image-to-video'), scene: styleBreak, route: fal, tag: clipTag, settings });
    await dispatchProductionStep({ stepKind: 'clip', project, scene: styleBreak, route: { kind: 'video', mode: 'grok', model: null }, tag: clipTag, settings });
    await dispatchProductionStep({ stepKind: 'clip', project: onModel('fal-ai/kling-video/v3/pro/image-to-video'), scene, route: fal, tag: clipTag, settings });
    for (const call of submitVideoGenJob.mock.calls.slice(1)) expect(call[0]).not.toHaveProperty('lastImageFile');
  });

  // Uniquely catches a local LTX clip that drops a shot's end frame (#11258),
  // or one sent to a single-frame local model that would ignore it anyway.
  it('ends a local clip on the end frame only on a model that anchors the last frame', async () => {
    const clipTag = { ...tag, productionStepKey: 'clip:mvs-a:base:1' };
    const styleBreak = { ...scene, endImageId: 'end-example.png' };
    await dispatchProductionStep({ stepKind: 'clip', project, scene: styleBreak, route: { kind: 'video', mode: 'local', model: 'ltx25_example' }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[0][0]).toMatchObject({ backend: 'local', mode: 'fflf', sourceImageFile: 'frame-example.png', lastImageFile: 'end-example.png' });
    await dispatchProductionStep({ stepKind: 'clip', project, scene: styleBreak, route: { kind: 'video', mode: 'local', model: null }, tag: clipTag, settings });
    expect(submitVideoGenJob.mock.calls[1][0]).toMatchObject({ backend: 'local', mode: 'image' });
    expect(submitVideoGenJob.mock.calls[1][0]).not.toHaveProperty('lastImageFile');
  });
});

// Catches batch/autopilot frames bypassing the selected layout or failing to record its figure instructions.
it('conditions batch frames on the live greybox and records its additions', async () => {
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'layout.png'), 'fixture');
  greyboxCatalog.getIngredient.mockResolvedValue({ type: 'place', payload: { greybox: { anchors: [{ id: 'rail', label: 'Singer' }], shots: [{ id: 'wide', figures: [{ anchorId: 'rail', pose: 'waving' }] }] } } });
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([{ kind: 'reference', mediaKey: 'layout.png', role: 'greybox-shot:wide' }]);
  const selected = { ...scene, setReference: { subjectId: 'rink', greyboxShotId: 'wide' } };
  const cast = { ...project, concept: { ...project.concept, subjects: [{ id: 'rink', kind: 'place', ingredientId: 'cat-rink', name: 'Example Rink' }] } };
  await dispatchProductionStep({ stepKind: 'frame', project: cast, scene: selected, route: { kind: 'image', mode: 'codex', model: null }, tag, settings });
  const params = enqueueJob.mock.calls.at(-1)[0].params;
  expect(basename(params.referenceImagePaths[0])).toBe('layout.png');
  expect(params.promptAdditions).toContainEqual(expect.objectContaining({ id: 'greybox-figure-0' }));
  expect(params.prompt).toContain('Singer stands at the "rail" mark, waving');
  greyboxCatalog.listMediaForIngredient.mockResolvedValue([]);
  enqueueJob.mockClear();
  await expect(dispatchProductionStep({ stepKind: 'frame', project: cast, scene: selected, route: { kind: 'image', mode: 'codex', model: null }, tag, settings })).rejects.toMatchObject({ code: 'MUSIC_VIDEO_GREYBOX_UNAVAILABLE' });
  expect(enqueueJob).not.toHaveBeenCalled();
});
