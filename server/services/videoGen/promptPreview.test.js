import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FAL_STORYBOARD_GUIDANCE_MODEL } from '../../lib/storyboard/storyboardGuidance.js';
import { resolveGalleryImage } from '../../lib/fileUtils.js';
import { getSettings } from '../settings.js';
import { falVideoSentPrompt } from './fal.js';
import { grokVideoSentPrompt } from './grok.js';
import { previewVideoPrompt } from './promptPreview.js';
import { detectGrokCatalog, GROK_CATALOGS } from '../imageGen/grokCatalog.js';

vi.mock('../imageGen/grokCatalog.js', async (importOriginal) => ({ ...(await importOriginal()), detectGrokCatalog: vi.fn() }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn() }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()), resolveGalleryImage: vi.fn(),
}));
vi.mock('../musicVideo/render/renderPool.js', () => ({ applyProjectRenderPool: async (body) => body }));

const prompt = 'A figure walks through the hall';
const negativePrompt = 'Blurred faces';
const style = { id: 'style', label: 'Style', text: 'Soft lighting' };
const musicVideo = { projectId: 'project-1', sceneId: 'scene-1', compose: true, promptAsTyped: true };
const guidance = { guidanceImageFile: 'panel.png', referenceImageFiles: ['cast.png', 'set.png'] };

beforeEach(() => {
  vi.resetAllMocks();
  getSettings.mockResolvedValue({
    imageGen: { grok: { enabled: true, aspectRatio: '16:9' } },
    videoGen: { fal: { apiKey: 'example-key' } },
  });
  resolveGalleryImage.mockReturnValue(null);
  detectGrokCatalog.mockResolvedValue(GROK_CATALOGS.legacy);
});

describe('previewVideoPrompt', () => {
  it('shows the as-written remote handoff even when the requested local provider is disabled', async () => {
    getSettings.mockResolvedValueOnce({});
    expect(await previewVideoPrompt({
      backend: 'grok', mediaProviderPeerId: 'example-peer', prompt: `  ${prompt}  `, negativePrompt,
      promptAdditions: [style, { id: 'empty', label: 'Empty', text: '  ' }],
    })).toEqual({ backend: 'remote', remote: true, sentPrompt: `  ${prompt}  `, sentNegativePrompt: negativePrompt, promptAdditions: [style] });
    expect(resolveGalleryImage).not.toHaveBeenCalled();
  });

  it('gives held Grok uploads the same roles as staged render inputs', async () => {
    const result = await previewVideoPrompt({
      backend: 'grok', prompt, negativePrompt, promptAdditions: [style], grokDuration: 6, width: 720, height: 1280,
      previewUploads: ['sourceImage', 'referenceImage1'], referenceLabel1: 'the figure - profile',
    });
    const { record } = grokVideoSentPrompt({
      catalog: GROK_CATALOGS.legacy, prompt, negativePrompt, promptAdditions: [style], duration: 6, aspectRatio: '16:9', width: 720, height: 1280,
      sourceImagePath: '/example/staged-first.png', castReferences: [{ path: '/example/staged-ref.png', label: 'the figure - profile' }],
    });
    expect(result).toEqual({ backend: 'grok', ...record });
    expect(result.sentPrompt).toContain('reference_to_video');
    expect(resolveGalleryImage).not.toHaveBeenCalled();
  });

  it('lists the text a long Grok video adds after its first clip and shows the prompt of every clip', async () => {
    const request = { backend: 'grok', prompt, promptAdditions: [style], previewUploads: ['sourceImage'] };
    const oneClip = await previewVideoPrompt({ ...request, grokDuration: 15 });
    const { segmentPrompts, ...long } = await previewVideoPrompt({ ...request, grokDuration: 30 });
    const text = 'Continue from the starting frame, which is the previous clip\'s last frame. Do not reset the scene.';

    expect(oneClip).not.toHaveProperty('segmentPrompts');
    expect(long).toEqual({
      ...oneClip, promptAdditions: [...oneClip.promptAdditions, { id: 'continue-clip', label: 'Continue from the previous clip', text }],
    });
    expect(segmentPrompts).toEqual([oneClip.sentPrompt, oneClip.sentPrompt.replace(prompt, `${prompt}\n\n${text}`)]);
  });

  it('previews missing Grok gallery assets as storyboard guidance with render-equivalent roles', async () => {
    const result = await previewVideoPrompt({ backend: 'grok', prompt, ...guidance });
    const { record } = grokVideoSentPrompt({
      catalog: GROK_CATALOGS.legacy, prompt, aspectRatio: '16:9', guidanceImagePath: '/example/panel.png', referenceImagePaths: ['/example/cast.png', '/example/set.png'],
    });
    expect(result).toEqual({ backend: 'grok', ...record });
    expect(result.promptAdditions).toContainEqual(expect.objectContaining({ id: 'storyboard-guidance' }));
    expect(result.sentPrompt).toContain('image_edit');
  });

  it('previews the unified CLI catalog the render would use (#21493)', async () => {
    detectGrokCatalog.mockResolvedValue(GROK_CATALOGS.unified);
    const result = await previewVideoPrompt({ backend: 'grok', prompt, ...guidance });
    expect(result.sentPrompt).toContain('GenerateImage');
    expect(result.sentPrompt).not.toContain('image_edit');
  });

  it('uses the default fal guidance model and passes the panel and reference count to the render builder', async () => {
    const result = await previewVideoPrompt({ backend: 'fal', prompt, negativePrompt, ...guidance, falDuration: 5, promptAdditions: [style] });
    const { record } = falVideoSentPrompt({
      modelId: FAL_STORYBOARD_GUIDANCE_MODEL, prompt, negativePrompt, guidanceReferences: 2, seconds: 5, promptAdditions: [style],
    });
    expect(result).toEqual({ backend: 'fal', ...record });
    expect(result.promptAdditions).toContainEqual(expect.objectContaining({ id: 'storyboard-guidance' }));
  });

  it('previews the exact folded fal prompt through the render builder', async () => {
    const modelId = 'fal-ai/minimax/hailuo-02/standard/text-to-video';
    const result = await previewVideoPrompt({ backend: 'fal', prompt, negativePrompt, falModelId: modelId });
    const { record } = falVideoSentPrompt({ modelId, prompt, negativePrompt });
    expect(result).toEqual({ backend: 'fal', ...record });
    expect(result.sentPrompt).toBe(`${prompt}\nAvoid: ${negativePrompt}`);
  });

  it('refuses a storyboard guidance panel alongside a held start frame', async () => {
    await expect(previewVideoPrompt({ backend: 'grok', prompt, ...guidance, previewUploads: ['sourceImage'] }))
      .rejects.toMatchObject({ status: 400, code: 'STORYBOARD_GUIDANCE_INVALID' });
  });

  it('refuses an explicitly disabled Grok backend', async () => {
    getSettings.mockResolvedValueOnce({});
    await expect(previewVideoPrompt({ backend: 'grok', prompt }))
      .rejects.toMatchObject({ status: 400, code: 'GROK_IMAGEGEN_DISABLED' });
  });

  it('previews a shot on the project default renderer, and refuses one without a resolvable frame', async () => {
    await expect(previewVideoPrompt({ prompt, musicVideo })).rejects.toMatchObject({ status: 400, code: 'MUSIC_VIDEO_SOURCE_REQUIRED' });
  });

  it('previews a sheet-driven shot card that sends no general prompt', async () => {
    await expect(previewVideoPrompt({ prompt: '', musicVideo })).rejects.toMatchObject({ status: 400, code: 'MUSIC_VIDEO_SOURCE_REQUIRED' });
  });

  it('refuses to preview a typed Grok shot without a resolvable source', async () => {
    await expect(previewVideoPrompt({ backend: 'grok', prompt, musicVideo, sourceImageFile: 'missing.png' }))
      .rejects.toMatchObject({ status: 400, code: 'MUSIC_VIDEO_SOURCE_REQUIRED' });
  });

  it('previews Grok gallery supporting images alongside a start frame via reference_to_video', async () => {
    resolveGalleryImage.mockImplementation((file) => `/example/${file}`);
    const result = await previewVideoPrompt({
      backend: 'grok', prompt, sourceImageFile: 'start.png', referenceImageFiles: ['characters.png'],
    });
    expect(result.backend).toBe('grok');
    expect(result.sentPrompt).toContain('reference_to_video');
    expect(result.sentPrompt).toContain('first_frame');
    expect(result.sentPrompt).toContain('<IMAGE_1>');
  });

  it('refuses Grok or Gemini gallery supporting images without a start frame in preview', async () => {
    await expect(previewVideoPrompt({ backend: 'grok', prompt, referenceImageFiles: ['characters.png'] }))
      .rejects.toMatchObject({ status: 400, code: 'VIDEO_REFERENCE_IMAGES_NEED_SOURCE' });
    getSettings.mockResolvedValueOnce({ videoGen: { gemini: { enabled: true } } });
    await expect(previewVideoPrompt({ backend: 'gemini', prompt, referenceImageFiles: ['characters.png'] }))
      .rejects.toMatchObject({ status: 400, code: 'VIDEO_REFERENCE_IMAGES_NEED_SOURCE' });
  });

  it('previews Gemini gallery supporting images alongside a start frame and enforces the 7-image cap', async () => {
    getSettings.mockResolvedValue({ videoGen: { gemini: { enabled: true } } });
    resolveGalleryImage.mockImplementation((file) => `/example/${file}`);
    const ok = await previewVideoPrompt({
      backend: 'gemini', prompt, sourceImageFile: 'start.png', referenceImageFiles: ['characters.png'],
    });
    expect(ok).toMatchObject({ backend: 'gemini', sentPrompt: prompt });
    await expect(previewVideoPrompt({
      backend: 'gemini', prompt, sourceImageFile: 'start.png',
      referenceImageFiles: Array.from({ length: 8 }, (_, i) => `char-${i}.png`),
    })).rejects.toMatchObject({ status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY' });
  });
});

describe('fal @ImageN reference slots (#25123)', () => {
  const modelId = 'bytedance/seedance-2.5/reference-to-video';
  const refs = [{ label: 'wheel.png' }, { label: 'pier.png' }];
  const build = (text, extra = {}) => falVideoSentPrompt({
    modelId, prompt: text, referenceCount: 2, clipReferenceLabels: refs, seconds: 5, generateAudio: false, ...extra,
  });

  it('reports an @Image slot the request does not send, with the ordered inputs', () => {
    const { inputFindings, record } = build('The wheel turns in front of @Image8.');
    expect(inputFindings).toHaveLength(1);
    expect(inputFindings[0]).toMatchObject({ token: '@Image8', index: 8, slotCount: 2 });
    expect(inputFindings[0].inputs.map((input) => input.label)).toEqual(['wheel.png', 'pier.png']);
    expect(record.inputFindings).toEqual(inputFindings);
  });

  it('flags zero and two-digit indexes once, accepts the first and last slot and repeats', () => {
    expect(build('@Image0 and @Image12 and @Image12').inputFindings.map((f) => f.token)).toEqual(['@Image0', '@Image12']);
    const ok = build('@Image1 meets @Image2, then @Image1 again');
    expect(ok.inputFindings).toEqual([]);
    expect(ok.record.inputFindings).toBeUndefined();
  });

  it('leaves plain prose, emails and a corrected token alone', () => {
    expect(build('Image 8 is a poster; mail a@Image8.com').inputFindings).toEqual([]);
    expect(build('The wheel turns in front of @Image2.').inputFindings).toEqual([]);
  });

  it('counts a loose start frame as the first slot', () => {
    const { inputFindings } = build('@Image3 shows the pier', { hasImage: true });
    expect(inputFindings).toEqual([]);
  });

  it('previews the finding through previewVideoPrompt', async () => {
    const result = await previewVideoPrompt({
      backend: 'fal', prompt: 'Turn toward @Image5', falModelId: modelId, referenceImageFiles: ['a.png', 'b.png'],
    });
    expect(result.inputFindings?.[0]?.token).toBe('@Image5');
  });
});
