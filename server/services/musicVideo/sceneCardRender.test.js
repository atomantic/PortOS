/**
 * Shot-card frame references resolved on the server (#15583).
 * A request that names only the project, shot and slot must send the same
 * files and composed prompt as the body the card builder produces, and a
 * picked reference that cannot be loaded must be refused.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-scene-card-') }));
afterAll(cleanupTempDataRoots);

const catalog = vi.hoisted(() => ({ getIngredient: vi.fn(), listMediaForIngredient: vi.fn() }));
vi.mock('../catalog/catalogDB.js', () => catalog);

const getProject = vi.fn(async () => null);
const clipQueue = vi.hoisted(() => ({ submit: vi.fn(async () => ({ jobId: 'synthetic-clip-job' })) }));
vi.mock('../videoGen/submitJob.js', () => ({ submitVideoGenJob: clipQueue.submit }));
vi.mock('./projects/projects.js', () => ({ getProject: (...args) => getProject(...args) }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({ imageGen: { mode: 'codex', codex: { enabled: true, codexPath: '/bin/codex' } } })) }));
vi.mock('../universeBuilder/crud.js', () => ({ getUniverseRenderPin: vi.fn(async () => null), getUniverseVisualProfile: vi.fn(async () => null) }));
vi.mock('../storyboards/index.js', () => ({ getStoryboard: vi.fn(async () => null) }));

const { prepareGenerateParams } = await import('../imageGen/prepareParams.js');
const { buildSceneFrameGenerateBody } = await import('./sceneFrameReferences.js');
const { musicVideoLinkedReferenceId } = await import('../../lib/musicVideo/musicVideoConditioning.js');
const { validateRequest } = await import('../../lib/validateRequest.js');
const { musicVideoSceneClipRenderSchema, musicVideoSceneFrameRenderSchema } = await import('../../lib/musicVideo/routeValidation/scenes.js');
const { renderSceneClips } = await import('./sceneCardRender.js');

const names = (result) => result.data.referenceImagePaths.map((file) => file.split(/[\\/]/).at(-1));

async function prepared(project, data) {
  getProject.mockResolvedValue(project);
  return prepareGenerateParams({ data, files: undefined, referenceImageFields: [] });
}

const linkedPortrait = musicVideoLinkedReferenceId('portrait.png');

function cardProject(scenePatch = {}) {
  return {
    id: 'mv-card',
    concept: { subjects: [
      { id: 'lead', name: 'Lead', kind: 'character', ingredientId: 'cat-lead' },
      { id: 'pier', name: 'Pier', kind: 'place', ingredientId: 'cat-pier' },
    ] },
    visualSpec: { references: [{ id: 'plate', imageId: 'plate.png', role: 'set', label: 'Pier', condition: true }] },
    scenes: [{
      sceneId: 's1', prompt: 'harbor at dawn', framePrompt: 'harbor at dawn',
      frameReferenceIds: [linkedPortrait, 'plate'],
      setReference: { subjectId: 'pier', greyboxShotId: 'wide' },
      ...scenePatch,
    }],
  };
}

function installCardCatalog({ portrait = true } = {}) {
  catalog.getIngredient.mockResolvedValue({ type: 'place', payload: { greybox: { shots: [{ id: 'wide' }] } } });
  catalog.listMediaForIngredient.mockImplementation(async (id) => {
    if (id === 'cat-lead') return portrait ? [{ kind: 'portrait', mediaKey: 'portrait.png' }] : [];
    if (id === 'cat-pier') return [{ kind: 'reference', role: 'greybox-shot:wide', mediaKey: 'layout.png' }];
    return [];
  });
}

describe('shot-card clip body validation', () => {
  it('passes a selected end frame to a Higgsfield image shot', async () => {
    clipQueue.submit.mockClear();
    const project = { id: 'mv-card', videoSettings: { backend: 'higgsfield', higgsfieldModelId: 'kling-video/v3.0/pro' }, scenes: [
      { sceneId: 'source', startSec: 0, endSec: 5, referenceImageId: 'start.png', endImageId: 'end.png', prompt: 'The rider turns' },
    ] };
    await renderSceneClips(project, { sceneId: 'source' });
    expect(clipQueue.submit.mock.calls[0][0]).toMatchObject({ backend: 'higgsfield', sourceImageFile: 'start.png', lastImageFile: 'end.png' });
  });
  it('covers shared source windows in an LTX reference clip and refuses an explicitly shorter or oversized window', async () => {
    const mediaModels = await import('../../lib/mediaModels.js');
    const models = vi.spyOn(mediaModels, 'getVideoModels').mockReturnValue([{ id: 'example-ltx', runtime: 'ltx25' }]);
    try {
      clipQueue.submit.mockClear();
      const project = { id: 'mv-card', videoSettings: { backend: 'local', modelId: 'example-ltx' }, scenes: [
        { sceneId: 'source', startSec: 0, endSec: 1, referenceImageId: 'start.png', prompt: 'The rider turns' },
        { sceneId: 'return', startSec: 8, endSec: 9, sourceTake: { sceneId: 'source' } },
      ] };
      const input = { sceneId: 'source', card: { ltxReferences: true, expectedClipReferenceFiles: ['sheet.png'] } };
      await renderSceneClips(project, input);
      expect(clipQueue.submit.mock.calls[0][0]).toMatchObject({ mode: 'ic-ingredients-25', numFrames: 217 });
      clipQueue.submit.mockClear();
      await expect(renderSceneClips(project, { ...input, target: { numFrames: 121 } })).rejects.toMatchObject({
        code: 'MUSIC_VIDEO_CLIP_TOO_LONG', status: 422, message: expect.stringMatching(/too long for one LTX reference clip/),
      });
      project.scenes[1].endSec = 100;
      await expect(renderSceneClips(project, input)).rejects.toMatchObject({ code: 'MUSIC_VIDEO_CLIP_TOO_LONG' });
      expect(clipQueue.submit).not.toHaveBeenCalled();
    } finally {
      models.mockRestore();
    }
  });
  it('uses the same LTX inputs in short-form final-tier and prepared clip requests', async () => {
    const mediaModels = await import('../../lib/mediaModels.js');
    const models = vi.spyOn(mediaModels, 'getVideoModels').mockReturnValue([{ id: 'example-ltx', runtime: 'ltx25' }]);
    try {
      clipQueue.submit.mockClear();
      const scene = { sceneId: 'source', startSec: 0, endSec: 4, clipLengthSec: 8, referenceImageId: 'start.png', prompt: 'The rider turns',
        setReference: { subjectId: 'pier', greyboxShotId: 'wide' }, omittedCatalogSubjectIds: ['pier'] };
      const project = {
        id: 'mv-card', videoSettings: { backend: 'local', modelId: 'example-ltx', generationMode: 'ltxReferences' }, scenes: [scene],
        visualSpec: { references: [{ id: 'lead', imageId: 'lead.png', role: 'character', condition: true }] },
      };
      await renderSceneClips(project, { sceneId: 'source', tier: 'final' });
      const expected = { mode: 'ic-ingredients-25', numFrames: 193, icReferenceImageFiles: ['lead.png'] };
      const [short] = clipQueue.submit.mock.calls[0];
      expect(short).toMatchObject({ ...expected, musicVideo: { tier: 'final', expectedClipReferenceFiles: ['lead.png'] } });

      await renderSceneClips(project, { sceneId: 'source', backend: 'local', prompt: scene.prompt, sourceImageFile: scene.referenceImageId,
        mode: 'ic-ingredients-25', numFrames: 193, musicVideo: JSON.stringify({ compose: true }) });
      expect(clipQueue.submit.mock.calls[1][0]).toMatchObject({ ...expected, musicVideo: { expectedClipReferenceFiles: ['lead.png'] } });
    } finally {
      models.mockRestore();
    }
  });

  it('requests enough hosted footage for every return to a shared source', async () => {
    for (const [backend, field, seconds] of [['fal', 'falDuration', 10], ['runway', 'runwayDuration', 9], ['grok', 'grokDuration', 10]]) {
      clipQueue.submit.mockClear();
      const project = { id: 'mv-card', videoSettings: { backend, falDuration: 6, runwayDuration: 5 }, scenes: [
        { sceneId: 'source', startSec: 0, endSec: 1, referenceImageId: 'start.png', prompt: 'The rider turns' },
        { sceneId: 'return', startSec: 8, endSec: 9, sourceTake: { sceneId: 'source' } },
      ] };
      const result = await renderSceneClips(project, { sceneId: 'source' });
      expect(result.jobId).toBe('synthetic-clip-job');
      expect(clipQueue.submit.mock.calls[0][0][field]).toBe(seconds);
    }
  });

  it('snaps Google duration to the shortest covering Veo length when rendering a shot card', async () => {
    clipQueue.submit.mockClear();
    const project = { id: 'mv-card', videoSettings: { backend: 'google', googleModelId: 'veo-3.1-generate-001' }, scenes: [
      { sceneId: 'source', startSec: 0, endSec: 5, referenceImageId: 'start.png', prompt: 'The rider turns' },
    ] };
    const result = await renderSceneClips(project, { sceneId: 'source' });
    expect(result.jobId).toBe('synthetic-clip-job');
    expect(clipQueue.submit.mock.calls[0][0].googleDuration).toBe(6);
    expect(clipQueue.submit.mock.calls[0][0].googleModelId).toBe('veo-3.1-generate-001');
  });
  const videoBody = {
    mode: 'image', sourceImageFile: 'start.png', prompt: 'a rider turns', backend: 'grok',
    musicVideo: JSON.stringify({ projectId: 'mv-card', sceneId: 's1', compose: true }),
  };

  it('keeps a prepared video body', () => {
    const one = validateRequest(musicVideoSceneClipRenderSchema, videoBody);
    expect(one).toMatchObject(videoBody);
  });
});

describe('draft and final clip renders (#16136)', () => {
  const tierProject = (videoSettings) => ({ id: 'mv-card', videoSettings, scenes: [
    { sceneId: 'a', startSec: 0, endSec: 4, referenceImageId: 'a.png', prompt: 'The rider turns' },
    { sceneId: 'b', startSec: 4, endSec: 8, referenceImageId: 'b.png', prompt: 'The rider waves' },
  ] });
  const sent = () => clipQueue.submit.mock.calls.map(([body]) => body);

  it('honours the project ceiling, and a resolution the request names', async () => {
    clipQueue.submit.mockClear();
    const project = tierProject({ backend: 'fal', falModelId: 'bytedance/seedance-2.5/image-to-video', finalResolution: '720p' });
    await renderSceneClips(project, { sceneId: 'a', tier: 'final' });
    await renderSceneClips(project, { sceneId: 'a', tier: 'final', target: { higgsfieldResolution: '1080p', backend: 'higgsfield' } });
    expect(sent()[0]).toMatchObject({ falResolution: '720p', musicVideo: { tier: 'final' } });
    expect(sent()[1]).toMatchObject({ higgsfieldResolution: '1080p', musicVideo: { tier: 'final' } });
  });

  it('fills a prepared body only when it names no resolution, and leaves an untiered render unchanged', async () => {
    clipQueue.submit.mockClear();
    const project = tierProject({ backend: 'google' });
    const body = { mode: 'image', sourceImageFile: 'a.png', prompt: 'The rider turns', backend: 'google', googleModelId: 'veo-3.1-generate-001', googleDuration: 4 };
    await renderSceneClips(project, { sceneId: 'a', ...body, tier: 'final' });
    await renderSceneClips(project, { sceneId: 'a', ...body, googleResolution: '720p', tier: 'final' });
    await renderSceneClips(project, { sceneId: 'a', ...body });
    expect(sent()[0]).toMatchObject({ googleResolution: '1080p', musicVideo: { tier: 'final' } });
    expect(sent()[1]).toMatchObject({ googleResolution: '720p', musicVideo: { tier: 'final' } });
    expect(sent()[2].googleResolution).toBeUndefined();
    expect(sent()[2].musicVideo.tier).toBeUndefined();
  });

  it('refuses an unknown tier', () => {
    expect(() => validateRequest(musicVideoSceneClipRenderSchema, { tier: 'preview' })).toThrow();
  });
});

describe('shot-card frame references (#15583)', () => {
  it('keeps a validated one-take image model through preparation without changing the project pin', async () => {
    const scene = { sceneId: 's1', framePrompt: 'A rider at dawn', referenceImageId: 'selected.png' };
    const project = { id: 'mv-card', imageMode: 'codex', imageModelId: 'project-model', scenes: [scene] };
    const input = validateRequest(musicVideoSceneFrameRenderSchema, {
      slot: 'start', imageTarget: { mode: 'codex', cloudModel: 'one-take-model' },
    });
    const once = await prepared(project, await buildSceneFrameGenerateBody(project, scene, input));
    expect(once.data).toMatchObject({ mode: 'codex', cloudModel: 'one-take-model' });
    expect(once.data.musicVideo.replaceSelection).not.toBe(true);
    const later = await prepared(project, await buildSceneFrameGenerateBody(project, scene, { slot: 'start' }));
    expect(later.data.cloudModel).toBe('project-model');
  });

  it('uses an explicitly supplied start-frame source as the leading conditioning reference without requiring fromFrame', async () => {
    const project = { id: 'mv-card', scenes: [{ sceneId: 's1', framePrompt: 'A rider at dawn', referenceImageId: 'selected.png' }] };
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { referenceImageId: 'source-take.png' });
    expect(body.referenceImageFiles[0]).toBe('source-take.png');
    expect(body.musicVideo).toMatchObject({ leadImageId: 'source-take.png', fromFrame: true });
  });
  it('sends the same files and prompt for a linked portrait, a set plate and a greybox plate', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['layout.png', 'portrait.png', 'plate.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    installCardCatalog();
    const project = cardProject();
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' });
    expect(body.referenceImageFiles).toEqual(['layout.png', 'portrait.png', 'plate.png']);
    // The linked portrait is a character reference too, so the take can tell when it changes (#16473).
    expect(body.musicVideo.castInputs).toEqual({ ingredientId: null, guides: ['portrait.png'], sheets: [],
      characters: [{ id: expect.stringMatching(/^mvr-linked-/), imageId: 'portrait.png' }] });
    const { referenceImageFiles, castInputs, ...withoutFiles } = body;
    const viaCard = await prepared(project, body);
    const viaSlot = await prepared(project, withoutFiles);
    expect(names(viaSlot)).toEqual(names(viaCard));
    expect(names(viaSlot)).toEqual(['layout.png', 'portrait.png', 'plate.png']);
    expect(viaSlot.data.prompt).toBe(viaCard.data.prompt);
    expect(referenceImageFiles).toEqual(['layout.png', 'portrait.png', 'plate.png']);
    expect(castInputs.guides).toEqual(['portrait.png']);
  });

  it('refuses a picked linked asset that is not in the catalog, and a sent list that drops it', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['layout.png', 'portrait.png', 'plate.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    installCardCatalog({ portrait: false });
    const project = cardProject();
    await expect(buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' })).rejects.toMatchObject({
      code: 'MUSIC_VIDEO_FRAME_REFERENCE_MISSING',
    });
    await expect(buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' })).rejects.toThrow(/unavailable/);
    await expect(prepared(project, {
      prompt: 'harbor at dawn',
      musicVideo: { projectId: project.id, sceneId: 's1', compose: true },
    })).rejects.toMatchObject({ code: 'MUSIC_VIDEO_FRAME_REFERENCE_MISSING' });

    installCardCatalog();
    await expect(prepared(project, {
      prompt: 'harbor at dawn',
      referenceImageFiles: ['plate.png'],
      musicVideo: { projectId: project.id, sceneId: 's1', compose: true },
    })).rejects.toMatchObject({ code: 'MUSIC_VIDEO_FRAME_REFERENCE_MISSING' });
    const complete = await prepared(project, {
      prompt: 'harbor at dawn',
      referenceImageFiles: ['layout.png', 'portrait.png', 'plate.png'],
      musicVideo: { projectId: project.id, sceneId: 's1', compose: true },
    });
    expect(names(complete)).toEqual(['layout.png', 'portrait.png', 'plate.png']);
  });

  it('allows an explicit empty reference row', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    writeFileSync(join(PATHS.images, 'layout.png'), 'fixture');
    installCardCatalog();
    const project = cardProject({ frameReferenceIds: [] });
    const result = await prepared(project, {
      prompt: 'harbor at dawn',
      musicVideo: { projectId: project.id, sceneId: 's1', compose: true },
    });
    expect(names(result)).toEqual(['layout.png']);
  });

  it('sends only the flagged mood reference when the set plate is turned off', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['mood.png', 'set.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    catalog.getIngredient.mockResolvedValue(null);
    catalog.listMediaForIngredient.mockResolvedValue([]);
    const project = {
      id: 'mv-spec',
      concept: { style: 'grainy 16mm' },
      visualSpec: { references: [
        { id: 'r1', imageId: 'mood.png', role: 'character', label: 'Lead', condition: true },
        { id: 'r2', imageId: 'set.png', role: 'set', label: 'Pier', condition: false },
      ] },
      scenes: [{ sceneId: 's1', prompt: 'waves', framePrompt: 'harbor at dawn' }],
    };
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' });
    expect(body.referenceImageFiles).toEqual(['mood.png']);
    const { referenceImageFiles, castInputs, ...withoutFiles } = body;
    expect(names(await prepared(project, withoutFiles))).toEqual(names(await prepared(project, body)));
    expect(referenceImageFiles).toEqual(['mood.png']);
    expect(castInputs.guides).toEqual([]);
  });

  it('sends the approved character and the section plate even when that plate is unflagged', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['authored.png', 'character.png', 'harbor.png', 'roof.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    catalog.getIngredient.mockResolvedValue(null);
    catalog.listMediaForIngredient.mockResolvedValue([]);
    const project = {
      id: 'mv-spec',
      concept: { style: 'grainy 16mm' },
      castAndSets: { status: 'approved', direction: { songMap: [{ section: 0, setId: 'harbor' }, { section: 1, setId: 'roof' }] } },
      visualSpec: { references: [
        { id: 'authored', imageId: 'authored.png', condition: true },
        { id: 'mvr-cs-character', imageId: 'character.png', condition: true },
        { id: 'mvr-cs-set-harbor', imageId: 'harbor.png', condition: true },
        { id: 'mvr-cs-set-roof', imageId: 'roof.png', condition: false },
      ] },
      scenes: [{ sceneId: 's1', prompt: 'waves', framePrompt: 'harbor at dawn', sectionIndex: 1 }],
    };
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' });
    expect(body.referenceImageFiles).toEqual(['character.png', 'roof.png']);
    const { referenceImageFiles, ...withoutFiles } = body;
    expect(names(await prepared(project, withoutFiles))).toEqual(['character.png', 'roof.png']);
    expect(referenceImageFiles).toEqual(['character.png', 'roof.png']);
  });

  it('sends only the age-compatible cast guide', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['adult.png', 'child.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    catalog.getIngredient.mockResolvedValue(null);
    catalog.listMediaForIngredient.mockImplementation(async (id) => (id === 'cat-chr-x' ? [
      { mediaKey: 'adult.png', kind: 'reference', library: { variant: { age: 30 }, guide: true } },
      { mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } },
    ] : []));
    const project = {
      id: 'mv-age',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', prompt: 'a lighthouse', framePrompt: 'a lighthouse', characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }],
    };
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start' });
    expect(body.referenceImageFiles).toEqual(['child.png']);
    expect(body.musicVideo.castInputs).toEqual({ ingredientId: 'cat-chr-x', guides: ['child.png'], sheets: [], characters: [{ id: 'mvr-guide-child.png', imageId: 'child.png' }] });
    const { referenceImageFiles, ...withoutFiles } = body;
    expect(names(await prepared(project, withoutFiles))).toEqual(['child.png']);
    expect(referenceImageFiles).toEqual(['child.png']);
  });

  it('leads a refine with the start frame and then every picked reference', async () => {
    const { PATHS } = await import('../../lib/paths.js');
    mkdirSync(PATHS.images, { recursive: true });
    for (const file of ['start.png', 'a.png', 'b.png', 'c.png', 'd.png']) writeFileSync(join(PATHS.images, file), 'fixture');
    catalog.getIngredient.mockResolvedValue(null);
    catalog.listMediaForIngredient.mockResolvedValue([]);
    const references = ['a', 'b', 'c', 'd'].map((key) => ({ id: `r-${key}`, imageId: `${key}.png`, role: 'character', label: key, condition: true }));
    const project = {
      id: 'mv-refine',
      visualSpec: { references },
      scenes: [{ sceneId: 's1', prompt: 'harbor at dawn', framePrompt: 'harbor at dawn', referenceImageId: 'start.png', frameReferenceIds: references.map((ref) => ref.id) }],
    };
    const body = await buildSceneFrameGenerateBody(project, project.scenes[0], { slot: 'start', refine: 'remove the hand', referenceImageId: 'start.png' });
    expect(body.prompt).toBe('remove the hand');
    expect(body.referenceImageFiles).toEqual(['start.png', 'a.png', 'b.png', 'c.png', 'd.png']);
    const { referenceImageFiles, ...withoutFiles } = body;
    expect(names(await prepared(project, withoutFiles))).toEqual(['start.png', 'a.png', 'b.png', 'c.png', 'd.png']);
    expect(referenceImageFiles).toEqual(body.referenceImageFiles);
  });
});
