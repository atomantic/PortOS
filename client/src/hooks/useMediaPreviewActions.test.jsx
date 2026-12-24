import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import useMediaPreviewActions from './useMediaPreviewActions';

const navigate = vi.fn();
vi.mock('../lib/router/index.js', () => ({ useNavigate: () => navigate }));
vi.mock('../components/ui/Toast');
vi.mock('../services/apiImageVideo', () => ({
  cleanGalleryImage: vi.fn(),
  extractLastFrame: vi.fn(),
  removeImageWatermark: vi.fn(),
  getGalleryImages: vi.fn(),
  getVideoHistoryItem: vi.fn(),
  // Hydration tries this first (mediaDetail.js's `fetchImageVariantGroup`,
  // #8341); an empty group falls back to `getGalleryImages` exactly like the
  // "not indexed" case the tests below exercise.
  listImageVariants: vi.fn(async () => ({ items: [] })),
}));

import { removeImageWatermark, cleanGalleryImage, extractLastFrame, getGalleryImages, getVideoHistoryItem } from '../services/apiImageVideo';
import toast from '../components/ui/Toast';
import { normalizeImage, normalizeVideo } from '../components/media/normalize';

const parseNav = () => {
  const url = navigate.mock.calls.at(-1)?.[0] || '';
  const [path, qs] = url.split('?');
  return { path, params: new URLSearchParams(qs) };
};

describe('useMediaPreviewActions.handleRemix', () => {
  beforeEach(() => navigate.mockReset());

  it('sends a saved image back to /media/image by filename only', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({
      kind: 'image',
      filename: 'example image.png',
      prompt: 'a paper kite above a garden',
      negativePrompt: 'blurry',
      modelId: 'flux2',
      width: 1024,
      height: 768,
      seed: 42,
      steps: 12,
      guidance: 3,
      quantize: '8',
      loraFilenames: ['example-lora.safetensors'],
      loraScales: [0.7],
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/image');
    expect(params.get('remix')).toBe('example image.png');
    expect([...params.keys()]).toEqual(['remix']);
  });

  it('keeps the legacy settings bundle for a filename-less image', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({
      kind: 'image',
      prompt: 'a paper kite above a garden',
      negativePrompt: 'blurry',
      modelId: 'flux2',
      width: 1024,
      height: 768,
      seed: 42,
      steps: 12,
      guidance: 3,
      quantize: '8',
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/image');
    expect(params.get('remix')).toBeNull();
    expect(params.get('prompt')).toBe('a paper kite above a garden');
    expect(params.get('negativePrompt')).toBe('blurry');
    expect(params.get('modelId')).toBe('flux2');
    expect(params.get('width')).toBe('1024');
    expect(params.get('height')).toBe('768');
    expect(params.get('seed')).toBe('42');
    expect(params.get('steps')).toBe('12');
    expect(params.get('guidance')).toBe('3');
    expect(params.get('quantize')).toBe('8');
  });

  // #6290: a saved video hands over its RECORD ID, not a render-settings
  // bundle. The bundle was a second restore implementation that had to be
  // extended for every new render field and wasn't — it silently dropped the
  // conditioner, speed profile and LoRAs — so the same clip came
  // back with different settings from History than from the Video Gen gallery.
  // Enumerating fields here again would re-open exactly that drift.
  it('sends a saved video back to /media/video by record id, with no settings bundle', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({
      kind: 'video',
      id: 'vid-1',
      prompt: 'a fox in rain',
      negativePrompt: 'blurry',
      modelId: 'ltx2-dev',
      width: 768,
      height: 512,
      numFrames: 121,
      fps: 24,
      raw: { seed: 42, steps: 8, guidanceScale: 3, tiling: 'none', disableAudio: true },
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/video');
    expect(params.get('remix')).toBe('vid-1');
    expect([...params.keys()]).toEqual(['remix']);
  });

  // Records that never got an id (and links already out in the wild) keep the
  // legacy field bundle. It is deliberately not extended with new fields.
  it('falls back to the legacy field bundle for a video with no record id', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({
      kind: 'video',
      prompt: 'a fox in rain',
      negativePrompt: 'blurry',
      modelId: 'ltx2-dev',
      width: 768,
      height: 512,
      numFrames: 121,
      fps: 24,
      raw: { seed: 42, steps: 8, guidanceScale: 3, tiling: 'none', disableAudio: true },
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/video');
    expect(params.get('remix')).toBeNull();
    expect(params.get('prompt')).toBe('a fox in rain');
    expect(params.get('negativePrompt')).toBe('blurry');
    expect(params.get('modelId')).toBe('ltx2-dev');
    expect(params.get('width')).toBe('768');
    expect(params.get('height')).toBe('512');
    expect(params.get('numFrames')).toBe('121');
    expect(params.get('fps')).toBe('24');
    expect(params.get('seed')).toBe('42');
    expect(params.get('steps')).toBe('8');
    expect(params.get('guidanceScale')).toBe('3');
    expect(params.get('tiling')).toBe('none');
    expect(params.get('disableAudio')).toBe('1');
  });

  it('skips the (no prompt) placeholder so an id-less remixed clip does not seed that literal', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({ kind: 'video', prompt: '(no prompt)', width: 512, height: 512 });
    const { params } = parseNav();
    expect(params.get('prompt')).toBeNull();
  });
});

describe('useMediaPreviewActions.handleRemix filing (#25007)', () => {
  beforeEach(() => navigate.mockReset());
  const filmShot = { workId: 'w1', draftId: 'd1', shotId: 's1' };

  it('carries the Film shot of a clip and of a still', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({ kind: 'video', id: 'vid-1', raw: { filmShot } });
    expect(Object.fromEntries(parseNav().params)).toEqual({ remix: 'vid-1', film: 'w1', filmDraft: 'd1', filmShot: 's1' });
    result.current.handleRemix({ kind: 'image', filename: 'a.png', raw: { filmShot } });
    expect(Object.fromEntries(parseNav().params)).toEqual({ remix: 'a.png', film: 'w1', filmDraft: 'd1', filmShot: 's1' });
  });
});

describe('useMediaPreviewActions.handleRemix for Runway Creative results', () => {
  beforeEach(() => navigate.mockReset());

  it('sends a Runway Creative clip to Runway Creative by history id', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({ kind: 'video', id: 'upload-ab12cd34', modelId: 'runway-creative:gen-4.5', prompt: 'dawn' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/media/video?backend=runway&remix=video:upload-ab12cd34');
  });

  it('sends a Runway Creative image to Runway Creative by filename', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({ kind: 'image', filename: 'upload-ab12cd34.png', modelId: 'runway-creative:gen4_image', prompt: 'dawn' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/media/video?backend=runway&remix=image:upload-ab12cd34.png');
  });

  it('still sends an ordinary clip to Video Gen and an ordinary image to Image Gen', () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix({ kind: 'video', id: 'vid-1', modelId: 'ltx2-dev', prompt: 'dawn' });
    expect(navigate).toHaveBeenLastCalledWith('/media/video?remix=vid-1');
    result.current.handleRemix({ kind: 'image', filename: 'plain.png', modelId: 'gpt-image-2', prompt: 'dawn' });
    expect(navigate).toHaveBeenLastCalledWith('/media/image?remix=plain.png');
  });
});

describe('useMediaPreviewActions.handleSendToImage', () => {
  beforeEach(() => navigate.mockReset());

  it('navigates to /media/image with the image queued as init + settings carried', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleSendToImage({
      kind: 'image', filename: 'cat.png', prompt: 'a cat', negativePrompt: 'blurry',
      modelId: 'flux2', width: 1024, height: 768, seed: 7, steps: 8, guidance: 3.5, quantize: '8',
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/image');
    expect(params.get('initImageFile')).toBe('cat.png');
    expect(params.get('prompt')).toBe('a cat');
    expect(params.get('negativePrompt')).toBe('blurry');
    expect(params.get('width')).toBe('1024');
    expect(params.get('seed')).toBe('7');
    // modelId is intentionally dropped — i2i may auto-switch backends, so the
    // source's model (possibly provider-specific) must not poison the target form.
    expect(params.get('modelId')).toBeNull();
    // Distinct from Remix — no `remix` param.
    expect(params.get('remix')).toBeNull();
  });

  it('skips the (no prompt) placeholder so it does not seed the next render', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleSendToImage({ kind: 'image', filename: 'x.png', prompt: '(no prompt)' });
    const { params } = parseNav();
    expect(params.get('initImageFile')).toBe('x.png');
    expect(params.get('prompt')).toBeNull();
  });

  it('is a no-op for videos and for items without a filename', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleSendToImage({ kind: 'video', filename: 'clip.mp4' });
    await result.current.handleSendToImage({ kind: 'image' });
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('useMediaPreviewActions.handleContinue', () => {
  beforeEach(() => { navigate.mockReset(); extractLastFrame.mockReset(); });

  it('carries the source clip prompt into the continuation form', async () => {
    extractLastFrame.mockResolvedValue({ filename: 'last.png' });
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleContinue({
      kind: 'video', id: 'vid-1', prompt: 'a neon alley, rain', width: 768, height: 512,
      raw: { negative_prompt: 'blurry' },
    });
    const { path, params } = parseNav();
    expect(path).toBe('/media/video');
    expect(params.get('sourceImageFile')).toBe('last.png');
    expect(params.get('prompt')).toBe('a neon alley, rain');
    expect(params.get('negativePrompt')).toBe('blurry');
    expect(params.get('width')).toBe('768');
  });

  it('leaves the prompt out for a clip we did not generate', async () => {
    extractLastFrame.mockResolvedValue({ filename: 'last.png' });
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleContinue({ kind: 'video', id: 'vid-2', prompt: '(no prompt)' });
    const { params } = parseNav();
    expect(params.get('sourceImageFile')).toBe('last.png');
    expect(params.get('prompt')).toBeNull();
  });

  // Uniquely catches a re-render of a music video's clip falling out of that video's collection.
  it('hands on the music video a clip was made for, on Continue and Remix', async () => {
    extractLastFrame.mockResolvedValue({ filename: 'last.png' });
    const clip = { kind: 'video', id: 'vid-3', prompt: 'a neon alley', raw: { musicVideo: { projectId: 'mv-example', sceneId: null } } };
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleContinue(clip);
    expect(parseNav().params.get('musicVideo')).toBe('mv-example');
    result.current.handleRemix(clip);
    expect(parseNav().params.get('remix')).toBe('vid-3');
    expect(parseNav().params.get('musicVideo')).toBe('mv-example');
    expect(parseNav().params.get('musicVideoShot')).toBeNull();
  });

  // Uniquely catches a Remix, Continue or Send to Video on a shot's take dropping the shot (#24722).
  it('hands on the shot a take belongs to, on Remix, Continue and Send to Video', async () => {
    extractLastFrame.mockResolvedValue({ filename: 'last.png' });
    const clip = { kind: 'video', id: 'vid-4', prompt: 'a neon alley', raw: { musicVideo: { projectId: 'mv-example', sceneId: 'shot-2' } } };
    const { result } = renderHook(() => useMediaPreviewActions());
    result.current.handleRemix(clip);
    expect(parseNav().params.get('remix')).toBe('vid-4');
    expect(parseNav().params.get('musicVideo')).toBe('mv-example');
    expect(parseNav().params.get('musicVideoShot')).toBe('shot-2');
    await result.current.handleContinue(clip);
    expect(parseNav().params.get('musicVideoShot')).toBe('shot-2');
    expect(parseNav().params.get('musicVideoSlot')).toBeNull();
    // A still made as the shot's end frame remixes back into that slot; a clip never carries a slot.
    result.current.handleRemix({ kind: 'image', filename: 'end.png', raw: { musicVideo: { projectId: 'mv-example', sceneId: 'shot-2', slot: 'end' } } });
    expect(parseNav().params.get('musicVideoSlot')).toBe('end');
    await result.current.handleSendToVideo({ kind: 'image', filename: 'end.png', prompt: 'p', raw: { musicVideo: { projectId: 'mv-example', sceneId: 'shot-2', slot: 'end' } } });
    expect(parseNav().params.get('musicVideoShot')).toBe('shot-2');
    expect(parseNav().params.get('musicVideoSlot')).toBeNull();
  });
});

// A compact gallery row (#8292) carries only a prompt preview; every handoff
// that copies prompt/settings must read the stored record instead.
describe('useMediaPreviewActions with compact gallery items', () => {
  const fullPrompt = 'a lighthouse at dusk, '.repeat(40) + 'ending detail';
  beforeEach(() => {
    navigate.mockReset(); extractLastFrame.mockReset(); getGalleryImages.mockReset();
    getVideoHistoryItem.mockReset(); toast.error.mockReset();
  });

  it('hands the full stored prompt and settings to Send to Video and Send to image', async () => {
    getGalleryImages.mockResolvedValue([{ filename: 'tower.png', prompt: fullPrompt, negativePrompt: 'fog', width: 832, height: 1216, seed: 9 }]);
    const item = normalizeImage({ compact: true, filename: 'tower.png', prompt: 'a lighthouse at dusk…' });
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleSendToVideo(item);
    let { params } = parseNav();
    expect(getGalleryImages).toHaveBeenCalledWith(['tower.png'], { silent: true });
    expect(params.get('prompt')).toBe(fullPrompt);
    expect(params.get('negativePrompt')).toBe('fog');
    expect(params.get('width')).toBe('832');
    await result.current.handleSendToImage(item);
    ({ params } = parseNav());
    expect(params.get('prompt')).toBe(fullPrompt);
    expect(params.get('seed')).toBe('9');
  });

  it('stops with an error instead of sending the preview when the record cannot be read', async () => {
    getGalleryImages.mockResolvedValue([]);
    getVideoHistoryItem.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleSendToVideo(normalizeImage({ compact: true, filename: 'gone.png', prompt: 'preview…' }));
    await result.current.handleContinue(normalizeVideo({ compact: true, id: 'vid-9', filename: 'v.mp4', prompt: 'preview…' }));
    expect(navigate).not.toHaveBeenCalled();
    expect(extractLastFrame).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it('continues a compact clip with its full prompt', async () => {
    getVideoHistoryItem.mockResolvedValue({ id: 'vid-3', filename: 'v.mp4', prompt: fullPrompt, width: 768, height: 512 });
    extractLastFrame.mockResolvedValue({ filename: 'last.png' });
    const { result } = renderHook(() => useMediaPreviewActions());
    await result.current.handleContinue(normalizeVideo({ compact: true, id: 'vid-3', filename: 'v.mp4', prompt: 'preview…' }));
    expect(getVideoHistoryItem).toHaveBeenCalledWith('vid-3', { silent: true });
    expect(parseNav().params.get('prompt')).toBe(fullPrompt);
  });
});

describe('useMediaPreviewActions.handleRemoveWatermark', () => {
  beforeEach(() => removeImageWatermark.mockReset());

  it('calls the API and fires onCleanComplete with the returned variant', async () => {
    const variant = { filename: 'cat_nowatermark.png', watermarkRemoved: true };
    removeImageWatermark.mockResolvedValue(variant);
    const onCleanComplete = vi.fn();
    const { result } = renderHook(() => useMediaPreviewActions({ onCleanComplete }));
    const returned = await result.current.handleRemoveWatermark({ filename: 'cat.png' });
    expect(removeImageWatermark).toHaveBeenCalledWith('cat.png');
    expect(onCleanComplete).toHaveBeenCalledWith(variant);
    expect(returned).toBe(variant);
  });

  it('throws when the image has no filename', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    await expect(result.current.handleRemoveWatermark({})).rejects.toThrow('Missing filename');
    expect(removeImageWatermark).not.toHaveBeenCalled();
  });
});

describe('useMediaPreviewActions.handleClean', () => {
  beforeEach(() => cleanGalleryImage.mockReset());

  it('runs the gallery clean endpoint (resize-squeeze) and returns the cleaned variant', async () => {
    const variant = { filename: 'cat_clean-resize-squeeze.png', cleanLevel: 'resize-squeeze' };
    cleanGalleryImage.mockResolvedValue(variant);
    const onCleanComplete = vi.fn();
    const { result } = renderHook(() => useMediaPreviewActions({ onCleanComplete }));
    const returned = await result.current.handleClean({ filename: 'cat.png' });
    expect(cleanGalleryImage).toHaveBeenCalledWith('cat.png', { silent: true });
    expect(onCleanComplete).toHaveBeenCalledWith(variant);
    expect(returned).toBe(variant);
  });

  it('throws when the image has no filename', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    await expect(result.current.handleClean({})).rejects.toThrow('Missing filename');
    expect(cleanGalleryImage).not.toHaveBeenCalled();
  });
});

describe('useMediaPreviewActions.handleSendToVideo filing', () => {
  beforeEach(() => navigate.mockReset());

  it('hands on the Film shot a still was made for, and nothing for an untagged still', async () => {
    const { result } = renderHook(() => useMediaPreviewActions());
    const filmShot = { workId: 'work-example', draftId: 'draft-example', shotId: 'shot-example' };
    await result.current.handleSendToVideo({ kind: 'image', filename: 'shot.png', raw: { filmShot } });
    const { params } = parseNav();
    expect(params.get('film')).toBe('work-example');
    expect(params.get('filmDraft')).toBe('draft-example');
    expect(params.get('filmShot')).toBe('shot-example');
    expect(params.get('sourceImageFile')).toBe('shot.png');

    await result.current.handleSendToVideo({ kind: 'image', filename: 'plain.png', raw: { filmShot: { workId: 'work-example' } } });
    expect([...parseNav().params.keys()]).toEqual(['sourceImageFile']);
  });
});
