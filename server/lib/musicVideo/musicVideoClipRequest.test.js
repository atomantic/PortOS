import { describe, expect, it } from 'vitest';
import { buildSceneClipRequest } from './musicVideoClipRequest.js';

const scene = {
  sceneId: 's1', shotMode: 'cutaway', prompt: 'A rider turns', referenceImageId: 'start.png',
  startSec: 0, endSec: 4, takes: [],
};
const project = { id: 'p1', scenes: [scene] };
const model = { id: 'example-ltx', runtime: 'ltx25' };
const ltxSettings = { backend: 'local', modelId: model.id, generationMode: 'ltxReferences' };

const request = (settings, input = {}) => buildSceneClipRequest({ scene, project, settings, ...input });

// #21620: the clip fields come from one table now. Each body is the one a shot
// requested before that change, from the same stored project settings.
describe('buildSceneClipRequest hosted clip fields keep their wire shape', () => {
  const tail = { mode: 'image', sourceImageFile: 'start.png', musicVideo: { projectId: 'p1', sceneId: 's1', compose: true, expectedShot: 'cutaway' } };
  const head = (backend) => ({ prompt: 'A rider turns', backend });
  it.each([
    [{ backend: 'fal', falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 10, falResolution: '768P' },
      { falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 10, falResolution: '768P' }],
    [{ backend: 'fal' }, { falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 6, falResolution: '768P' }],
    [{ backend: 'runway', runwayModelId: 'gen4_turbo', runwayDuration: 10, runwayResolution: '720p' },
      { runwayModelId: 'gen4_turbo', runwayDuration: 10, runwayResolution: '720p' }],
    [{ backend: 'runway' }, { runwayModelId: 'gen4.5', runwayDuration: 4, runwayResolution: '720p' }],
    [{ backend: 'higgsfield', higgsfieldModelId: 'kling-video/v4.0', higgsfieldDuration: 10, higgsfieldResolution: '1080p' },
      { higgsfieldModelId: 'kling-video/v4.0', higgsfieldResolution: '1080p', higgsfieldDuration: 10 }],
    [{ backend: 'higgsfield' }, { higgsfieldModelId: 'bytedance/seedance-2.5', higgsfieldDuration: 4 }],
    [{ backend: 'google', googleModelId: 'veo-3.1-generate-001', googleDuration: 8, googleResolution: '1080p' },
      { googleModelId: 'veo-3.1-generate-001', googleResolution: '1080p', googleDuration: 8 }],
    [{ backend: 'google' }, { googleModelId: 'veo-3.1-generate-001', googleDuration: 4 }],
  ])('%o', (settings, fields) => {
    expect(request(settings).body).toEqual({ ...head(settings.backend), ...fields, ...tail });
  });
});

describe('buildSceneClipRequest', () => {
  it.each([
    ['grok', 'grokDuration'],
    ['fal', 'falModelId'],
    ['runway', 'runwayModelId'],
    ['higgsfield', 'higgsfieldModelId'],
    ['google', 'googleModelId'],
  ])('includes %s fields in the clip body', (backend, field) => {
    const { body } = request({ backend });
    expect(body).toMatchObject({ backend, mode: 'image', sourceImageFile: 'start.png', [field]: expect.anything() });
  });

  it('sends a Gemini clip with no length or audio control', () => {
    const { body } = request({ backend: 'gemini' });
    expect(body).toMatchObject({ backend: 'gemini', mode: 'image', sourceImageFile: 'start.png' });
    for (const field of ['grokDuration', 'disableAudio', 'modelId']) expect(body).not.toHaveProperty(field);
  });

  it('sends a local clip with the saved model and clip-sound flag', () => {
    const { body } = request({ backend: 'local', modelId: 'ltx23_example' });
    expect(body).toMatchObject({ backend: 'local', modelId: 'ltx23_example', mode: 'image', disableAudio: true });
  });

  it.each([25, 49, 73, 97])('keeps the exact %i-frame local request when the card turns Ingredients off', (numFrames) => {
    const { body } = request(ltxSettings, {
      model,
      target: { backend: 'local', numFrames },
      card: { ltxReferences: false, expectedClipReferenceFiles: [] },
    });
    expect(body).toMatchObject({ backend: 'local', modelId: model.id, mode: 'image', sourceImageFile: 'start.png', numFrames });
    expect(body).not.toHaveProperty('icReferenceImageFiles');
  });

  // #24911: a sheet-driven shot has no general prompt; the card shows its composed sheet text, so Render sends it.
  it('renders a shot-sheet-driven clip with no general prompt, previewed as the card sends it', () => {
    const sheetScene = { ...scene, prompt: '', shotSheet: { promptFromSheet: true, view: 'Wide', action: 'She leaps' } };
    const sheetProject = { id: 'p1', scenes: [sheetScene] };
    const sent = buildSceneClipRequest({ scene: sheetScene, project: sheetProject, settings: { backend: 'fal' }, card: { prompt: '' } });
    expect(sent.error).toBeUndefined();
    expect(sent.body.prompt).toBe('');
    expect(sent.body.musicVideo).toMatchObject({ compose: true, promptAsTyped: true });
    // Not from the shot card (no prompt key), a blank shot is still refused.
    expect(buildSceneClipRequest({ scene: sheetScene, project: sheetProject, settings: { backend: 'fal' } }).error.code).toBe('MUSIC_VIDEO_CLIP_UNPROMPTED');
    const blank = { ...scene, prompt: '' };
    expect(buildSceneClipRequest({ scene: blank, project: { id: 'p1', scenes: [blank] }, settings: { backend: 'fal' }, card: { prompt: '' } }).error.code)
      .toBe('MUSIC_VIDEO_CLIP_UNPROMPTED');
  });

  it('keeps the Grok duration pin for an unnamed backend', () => {
    expect(request({ grokDuration: 10 }).body).toMatchObject({ grokDuration: 10, disableAudio: true });
  });

  it('falls back to the authored prompt and tags only a supplied card prompt as typed', () => {
    const settings = { backend: 'higgsfield' };
    const fallback = request(settings, { card: { prompt: '' } });
    expect(fallback.body.prompt).toBe('A rider turns');
    expect(fallback.body.musicVideo).not.toHaveProperty('promptAsTyped');

    const typed = request(settings, { card: { prompt: '  A rider turns slowly.  ', frameRoute: 'image', expectedClipReferenceFiles: [] } });
    expect(typed.body.prompt).toBe('  A rider turns slowly.  ');
    expect(typed.body.musicVideo).toMatchObject({ promptAsTyped: true, frameRoute: 'image', expectedClipReferenceFiles: [] });
    // The card's "Note on the last take" switch rides the request only when it is off (#24578).
    expect(typed.body.musicVideo).not.toHaveProperty('takeNote');
    expect(request(settings, { card: { takeNote: false } }).body.musicVideo.takeNote).toBe(false);
    // So does the "People in frame" switch (#24712).
    expect(typed.body.musicVideo).not.toHaveProperty('castLock');
    expect(request(settings, { card: { castLock: false } }).body.musicVideo.castLock).toBe(false);
  });

  it('uses project-default LTX references when the saved greybox set is omitted', () => {
    const shot = { ...scene, setReference: { subjectId: 'pier', greyboxShotId: 'wide' }, omittedCatalogSubjectIds: ['pier'] };
    const withReferences = { ...project, scenes: [shot], visualSpec: {
      references: [{ id: 'lead', imageId: 'lead.png', role: 'character', condition: true }],
    } };
    const { body } = request(ltxSettings, { scene: shot, project: withReferences, model });
    expect(body).toMatchObject({
      mode: 'ic-ingredients-25', icReferenceImageFiles: ['lead.png'], numFrames: 121,
      musicVideo: { expectedClipReferenceFiles: ['lead.png'] },
    });
    expect(body.musicVideo).not.toHaveProperty('promptAsTyped');
    expect(request(ltxSettings, { scene: { ...shot, omittedCatalogSubjectIds: [] }, project: withReferences, model }).body.mode)
      .toBe('image');
  });

  it('sends a card LTX reference clip with snapped frames and no end frame', () => {
    const { body } = request(ltxSettings, {
      scene: { ...scene, endImageId: 'end.png' },
      target: { numFrames: 123 },
      card: {
        prompt: 'Reference sheet: Rider.\n\nGenerated video: A rider turns',
        ltxReferences: true, songAudio: false, endFrame: false,
        expectedClipReferenceFiles: ['lead.png'], expectedClipReferenceLabels: ['Rider'],
      },
      model,
    });
    expect(body).toMatchObject({
      mode: 'ic-ingredients-25', modelId: model.id, numFrames: 129,
      icReferenceImageFiles: ['lead.png'], sourceImageFile: 'start.png',
      musicVideo: { expectedClipReferenceFiles: ['lead.png'], expectedClipReferenceLabels: ['Rider'] },
    });
    expect(body).not.toHaveProperty('lastImageFile');
  });

  it('refuses missing references, too few requested frames, and a shot past the frame limit', () => {
    expect(request(ltxSettings, { model }).error).toMatchObject({ code: 'MUSIC_VIDEO_CLIP_REFERENCE_MISSING', status: 422 });
    const card = { ltxReferences: true, expectedClipReferenceFiles: ['lead.png'] };
    expect(request(ltxSettings, { model, card, scene: { ...scene, clipLengthSec: 8 }, target: { numFrames: 121 } }).error)
      .toMatchObject({ code: 'MUSIC_VIDEO_CLIP_TOO_LONG', status: 422, message: expect.stringMatching(/too long for one LTX reference clip/) });
    expect(request(ltxSettings, { model, card, scene: { ...scene, preMusic: { durationSec: 45 } } }).error)
      .toMatchObject({ code: 'MUSIC_VIDEO_CLIP_TOO_LONG' });
  });
});

it('carries the shot decoder opt-in with the start frame and the no-audio request', () => {
  const settings = { backend: 'local', modelId: model.id };
  expect(request(settings, { model, card: { ltxVideoDecoder: 'diffusion' } }).body)
    .toMatchObject({ ltxVideoDecoder: 'diffusion', sourceImageFile: 'start.png', disableAudio: true });
  expect(request(settings, { model, card: { ltxVideoDecoder: 'conv' } }).body).not.toHaveProperty('ltxVideoDecoder');
});
