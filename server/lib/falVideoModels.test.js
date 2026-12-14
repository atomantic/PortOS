import { describe, it, expect } from 'vitest';
import {
  FAL_AUDIO_VIDEO_MODEL,
  FAL_CLIP_REFINEMENT_MODEL,
  FAL_KLING_O3_EDIT_MODEL,
  FAL_LIPSYNC_VIDEO_MODEL,
  FAL_VIDEO_MODELS,
  buildFalVideoRequest,
  coerceFalVideoSeconds,
  estimateFalVideoCostUsd,
  falCapabilityHint,
  falExtendModel,
  falExtendSourceProblem,
  falImageVideoQuotes,
  falVideoClipQuote,
  getFalVideoModel,
} from './falVideoModels.js';

// The catalog is a serialization boundary with a real per-family matrix: each
// fal family spells duration, resolution, image and audio differently, and a
// wrong type is either a 422 or — worse — a silently ignored key on a billed
// render. These pin the wire bodies against fal's OpenAPI schemas and the
// estimates against fal's published prices (FAL_VIDEO_PRICING_VERIFIED_AT).

const build = (modelId, extra = {}) => buildFalVideoRequest({ modelId, prompt: 'a lighthouse at dusk', imageUrl: 'data:image/png;base64,AA==', ...extra });

describe('buildFalVideoRequest — per-family wire bodies', () => {
  it('prices extension source and output at the baseline rate until a wider canvas is measured', () => {
    const quote = (dimensions) => buildFalVideoRequest({
      modelId: FAL_CLIP_REFINEMENT_MODEL, extensionDirection: 'after', videoUrl: 'source.mp4',
      prompt: 'Continue the pan', sourceSec: 5, seconds: 5, resolution: '720p', ...dimensions,
    }).estimatedCostUsd;
    expect(quote({})).toBe(2.838);
    expect(quote({ width: 0, height: 0 })).toBe(2.838);
    expect(quote({ width: 1920, height: 0 })).toBe(2.838);
    expect(quote({ width: 1920, height: 900 })).toBe(3.4056);
  });

  it('Hailuo-02: string enum duration covering the request, resolution enum, no aspect_ratio or audio key', () => {
    const { body, seconds } = build('fal-ai/minimax/hailuo-02/standard/image-to-video', { seconds: 7.5, width: 1920, height: 1080, negativePrompt: 'blur' });
    expect(seconds).toBe(10);
    expect(body).toEqual({
      prompt: 'a lighthouse at dusk\nAvoid: blur', image_url: 'data:image/png;base64,AA==', duration: '10', resolution: '768P',
    });
  });

  it('MiniMax H3: integer duration clamped to 5–15, case-insensitive resolution, the required prompt_expansion_mode', () => {
    expect(build('minimax/h3-max/image-to-video', { seconds: 3, resolution: '1080p' }).body).toEqual({
      prompt: 'a lighthouse at dusk', image_url: 'data:image/png;base64,AA==', duration: 5, resolution: '1080P', prompt_expansion_mode: 'balanced',
    });
    expect(build('minimax/h3-max-turbo/image-to-video', { seconds: 40 }).body.duration).toBe(15);
  });

  it('MiniMax H3: a promptExpansion override replaces the fixed mode; other models and unknown modes ignore it', () => {
    expect(build('minimax/h3-max/image-to-video', { promptExpansion: 'disabled' }).body.prompt_expansion_mode).toBe('disabled');
    expect(build('minimax/h3-max/image-to-video', { promptExpansion: 'bogus' }).body.prompt_expansion_mode).toBe('balanced');
    expect(build('fal-ai/kling-video/v3/pro/image-to-video', { promptExpansion: 'disabled' }).body).not.toHaveProperty('prompt_expansion_mode');
  });

  it('Kling v3 Pro: start_image_url, string duration, native negative prompt, provider audio off unless asked', () => {
    expect(build('fal-ai/kling-video/v3/pro/image-to-video', { seconds: 4.2, negativePrompt: 'text overlay' }).body).toEqual({
      prompt: 'a lighthouse at dusk', negative_prompt: 'text overlay', start_image_url: 'data:image/png;base64,AA==',
      duration: '5', generate_audio: false,
    });
    expect(build('fal-ai/kling-video/v3/pro/image-to-video', { generateAudio: true }).body.generate_audio).toBe(true);
  });

  it('omits the negative prompt for a model whose catalog mode is null', () => {
    expect(build('minimax/h3-max/lip-sync/image-to-video', { negativePrompt: 'blur', audioUrl: 'https://example.com/audio.wav' }).body)
      .not.toHaveProperty('negative_prompt');
  });

  it('Veo 3.1 Fast: "Ns" duration enum and the nearest of its two aspect ratios', () => {
    expect(build('fal-ai/veo3.1/fast/image-to-video', { seconds: 5, width: 1080, height: 1920 }).body).toMatchObject({
      duration: '6s', aspect_ratio: '9:16', resolution: '720p', generate_audio: false,
    });
  });

  it('Seedance 2.5: always an explicit length (never "auto"), no aspect for image-to-video, 21:9 for text-to-video', () => {
    const i2v = build('bytedance/seedance-2.5/image-to-video');
    expect(i2v.body).toEqual({
      prompt: 'a lighthouse at dusk', image_url: 'data:image/png;base64,AA==', duration: '5', resolution: '720p', generate_audio: false,
    });
    const t2v = buildFalVideoRequest({ modelId: 'bytedance/seedance-2.5/text-to-video', prompt: 'x', seconds: 12, aspectRatio: '21:9' });
    expect(t2v.body).toMatchObject({ duration: '12', aspect_ratio: '21:9' });
  });

  it('reference-to-video: the start frame becomes the first reference, audio references ride their own list', () => {
    const { body } = build('bytedance/seedance-2.5/reference-to-video', {
      referenceImageUrls: ['https://example.com/b.png'], referenceAudioUrls: ['https://example.com/a.wav'],
    });
    expect(body.image_urls).toEqual(['data:image/png;base64,AA==', 'https://example.com/b.png']);
    expect(body.audio_urls).toEqual(['https://example.com/a.wav']);
    expect(body).not.toHaveProperty('image_url');
    // H3 Max reference opens exactly on its start frame; the song slice is "Audio 1".
    const h3 = build('minimax/h3-max/reference-to-video', { width: 1080, height: 1350, referenceAudioUrls: ['https://example.com/a.wav'] }).body;
    expect(h3).toMatchObject({
      image_url: 'data:image/png;base64,AA==', reference_audio_urls: ['https://example.com/a.wav'], aspect_ratio: '3:4', duration: 5,
    });
    expect(h3).not.toHaveProperty('reference_image_urls');
  });

  it('lip-sync: frame + audio + resolution only — no prompt field even when one is supplied', () => {
    const req = buildFalVideoRequest({
      modelId: FAL_LIPSYNC_VIDEO_MODEL, prompt: 'singer', imageUrl: 'i', audioUrl: 'a', audioSec: 12, resolution: '2k', enableTranscription: true,
    });
    expect(req.body).toEqual({ image_url: 'i', audio_url: 'a', enable_transcription: true, resolution: '2K' });
    expect(req.seconds).toBeNull();
    expect(req.estimatedCostUsd).toBe(3.84);
  });

  it('OmniHuman v1.5: frame + audio, an optional prompt and its own resolution enum', () => {
    expect(FAL_AUDIO_VIDEO_MODEL).toBe('fal-ai/bytedance/omnihuman/v1.5');
    const req = buildFalVideoRequest({ modelId: FAL_AUDIO_VIDEO_MODEL, prompt: 'drummer', imageUrl: 'i', audioUrl: 'a', audioSec: 3.735, resolution: '720P' });
    expect(req.body).toEqual({ prompt: 'drummer', image_url: 'i', audio_url: 'a', resolution: '720p' });
    expect(req.seconds).toBeNull();
    expect(estimateFalVideoCostUsd({ modelId: FAL_AUDIO_VIDEO_MODEL, seconds: 4 })).toBe(0.64);
    // LTX audio-to-video runs locally; fal never offers it.
    expect(FAL_VIDEO_MODELS.some((m) => /ltx/i.test(m.id))).toBe(false);
  });

  it('refuses a request the model cannot honor before anything is paid for; an uncurated id is not built', () => {
    const refused = (fn) => { try { fn(); } catch (err) { return err.code; } return null; };
    expect(refused(() => buildFalVideoRequest({ modelId: 'fal-ai/kling-video/v3/pro/image-to-video', prompt: 'x' }))).toBe('FAL_MODEL_INPUT');
    expect(refused(() => buildFalVideoRequest({ modelId: 'fal-ai/minimax/hailuo-02/standard/text-to-video', prompt: 'x', imageUrl: 'i' }))).toBe('FAL_MODEL_INPUT');
    expect(refused(() => buildFalVideoRequest({ modelId: FAL_LIPSYNC_VIDEO_MODEL, imageUrl: 'i' }))).toBe('FAL_MODEL_INPUT');
    expect(refused(() => build('fal-ai/veo3.1/fast/image-to-video', { prompt: '' }))).toBe('FAL_MODEL_INPUT');
    expect(() => build('fal-ai/minimax/hailuo-02/standard/image-to-video', { referenceImageUrls: ['https://example.com/ref.png'] }))
      .toThrow(/takes no extra reference images/);
    expect(buildFalVideoRequest({ modelId: 'example/uncurated-model', prompt: 'x' })).toBeNull();
  });
});

describe('estimateFalVideoCostUsd — list prices per family', () => {
  it('prices each family from its published rate, billing the coerced length', () => {
    // Hailuo-02: $0.045/s at 768P — a 7s request renders (and bills) 10s.
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', seconds: 7 })).toBe(0.45);
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', seconds: 6, resolution: '512P' })).toBe(0.102);
    // H3 Max at list price (not the launch promo), H3 Turbo half that.
    expect(estimateFalVideoCostUsd({ modelId: 'minimax/h3-max/image-to-video', seconds: 6, resolution: '1080P' })).toBe(0.96);
    expect(estimateFalVideoCostUsd({ modelId: 'minimax/h3-max-turbo/image-to-video', seconds: 5, resolution: '480P' })).toBe(0.125);
    // Kling / Veo: the billed audio-off vs audio-on rates (Veo bills silence at the audio rate).
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/kling-video/v3/pro/image-to-video', seconds: 5 })).toBe(0.7);
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/kling-video/v3/pro/image-to-video', seconds: 5, generateAudio: true })).toBe(1.05);
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/veo3.1/fast/image-to-video', seconds: 4 })).toBe(0.6);
    expect(estimateFalVideoCostUsd({ modelId: 'fal-ai/veo3.1/fast/image-to-video', seconds: 8, resolution: '4k', generateAudio: true })).toBe(2.8);
  });

  it('Seedance bills video tokens: the 16:9 per-second figure, scaled up (never down) for a wider canvas', () => {
    expect(estimateFalVideoCostUsd({ modelId: 'bytedance/seedance-2.5/image-to-video', seconds: 5, resolution: '720p' })).toBe(2.365);
    expect(estimateFalVideoCostUsd({ modelId: 'bytedance/seedance-2.5/text-to-video', seconds: 4, resolution: '480p', width: 1080, height: 1080 })).toBe(0.882);
    expect(estimateFalVideoCostUsd({ modelId: 'bytedance/seedance-2.5/text-to-video', seconds: 4, resolution: '1080p', width: 2520, height: 1080 })).toBeCloseTo(4 * 1.164 * (21 / 9) / (16 / 9), 3);
  });

  it('lip-sync bills its audio length (at least the 5s minimum), ×1.2 past 15s', () => {
    expect(estimateFalVideoCostUsd({ modelId: FAL_LIPSYNC_VIDEO_MODEL, seconds: 5.05, resolution: '1080P' })).toBe(0.808);
    expect(estimateFalVideoCostUsd({ modelId: FAL_LIPSYNC_VIDEO_MODEL, seconds: 3, resolution: '768P' })).toBe(0.4);
    expect(estimateFalVideoCostUsd({ modelId: FAL_LIPSYNC_VIDEO_MODEL, seconds: 20, resolution: '768P' })).toBe(1.92);
  });

  it('reports unknown (null) rather than guessing: uncurated model, lip-sync with no audio length', () => {
    expect(estimateFalVideoCostUsd({ modelId: 'example/uncurated-model', seconds: 6 })).toBeNull();
    expect(estimateFalVideoCostUsd({ modelId: FAL_LIPSYNC_VIDEO_MODEL })).toBeNull();
  });

  it('every curated model prices its default request', () => {
    for (const model of FAL_VIDEO_MODELS) {
      const seconds = model.duration.kind === 'audio' ? 10 : coerceFalVideoSeconds(model, null);
      expect(estimateFalVideoCostUsd({ modelId: model.id, seconds }), model.id).toBeGreaterThan(0);
      expect(getFalVideoModel(model.id)).toBe(model);
    }
  });
});

describe('per-clip quotes — what a shot actually bills', () => {
  const HAILUO = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
  const KLING = 'fal-ai/kling-video/v3/pro/image-to-video';

  it('bills a short shot at the model\'s shortest clip, not the shot length', () => {
    expect(falVideoClipQuote({ modelId: HAILUO, seconds: 2 })).toMatchObject({ requestedSec: 2, billedSec: 6, minBilledSec: 6, perSec: 0.045, costUsd: 0.27 });
    expect(falVideoClipQuote({ modelId: KLING, seconds: 2 })).toMatchObject({ billedSec: 3, minBilledSec: 3, perSec: 0.14, costUsd: 0.42 });
    expect(falVideoClipQuote({ modelId: 'example/uncurated-model', seconds: 2 })).toBeNull();
  });

  it('lists start-frame models cheapest first, only end-frame capable ones when asked', () => {
    const all = falImageVideoQuotes({ seconds: 2 });
    const rank = (id) => all.findIndex((q) => q.modelId === id);
    expect(rank(HAILUO)).toBeLessThan(rank(KLING));
    expect(all.map((q) => q.costUsd)).toEqual([...all.map((q) => q.costUsd)].sort((a, b) => a - b));
    const endFrame = falImageVideoQuotes({ seconds: 2, endFrame: true });
    expect(endFrame.every((q) => q.endFrame && getFalVideoModel(q.modelId).endImage)).toBe(true);
    expect(endFrame.map((q) => q.modelId)).toContain(KLING);
    expect(endFrame.map((q) => q.modelId)).not.toContain('fal-ai/veo3.1/fast/image-to-video');
  });
});

// Regression: a 2,000+ character prompt reached Hailuo-02, which fal refused with a 422 only after the job was queued.
describe('buildFalVideoRequest — prompt length caps', () => {
  // AGENTS.md: a model's input is never cut out of sight; over the cap is refused before fal is paid.
  it('refuses a prompt over the model limit, counting its Avoid clause', () => {
    const prompt = 'x'.repeat(1995);
    expect(() => build('fal-ai/minimax/hailuo-02/standard/image-to-video', { prompt, negativePrompt: 'blur' }))
      .toThrow(/2,007 characters with its "Avoid:" clause; .* takes 2,000/);
  });

  it('leaves a prompt within the limit, and a model without a known limit, untouched', () => {
    expect(build('fal-ai/minimax/hailuo-02/standard/image-to-video', { prompt: 'a', negativePrompt: 'blur' }).body.prompt).toBe('a\nAvoid: blur');
    const long = 'x '.repeat(1500).trim();
    expect(build('fal-ai/veo3.1/fast/image-to-video', { prompt: long }).body.prompt).toBe(long);
  });
});

describe('falCapabilityHint', () => {
  it('marks reference models and plain text/image models apart', () => {
    expect(falCapabilityHint(getFalVideoModel('minimax/h3-max/reference-to-video'))).toBe('refs ≤9 · end frame · audio refs');
    expect(falCapabilityHint(getFalVideoModel('fal-ai/minimax/hailuo-02/standard/image-to-video'))).toMatch(/^no refs/);
    expect(falCapabilityHint(null)).toBe('');
  });
});

describe('Veo 3.1 extend (#16150)', () => {
  const EXTEND = 'fal-ai/veo3.1/fast/extend-video';
  const good = { durationSec: 8, width: 1280, height: 720 };

  // Uniquely catches an extend offer on a model that declares none, or the wire shape drifting from fal's schema.
  it('offers extend only for a clip whose recorded model declares it, and sends a silent 7s 720p request', () => {
    expect(falExtendModel('fal:fal-ai/veo3.1/fast/image-to-video')?.id).toBe(EXTEND);
    expect(falExtendModel('fal-ai/kling-video/v3/pro/image-to-video')).toBeNull();
    expect(falExtendModel('wan-2.2')).toBeNull();
    const built = buildFalVideoRequest({ modelId: EXTEND, prompt: 'She turns to the door', videoUrl: 'https://cdn.example/clip.mp4', aspectRatio: '16:9' });
    expect(built.body).toEqual({
      prompt: 'She turns to the door', video_url: 'https://cdn.example/clip.mp4', duration: '7s', resolution: '720p', aspect_ratio: '16:9', generate_audio: false,
    });
    expect(built.estimatedCostUsd).toBe(1.05);
  });

  it('refuses a missing source clip, and a source clip on a model that takes none', () => {
    expect(() => buildFalVideoRequest({ modelId: EXTEND, prompt: 'x' })).toThrow(/source clip/);
    expect(() => buildFalVideoRequest({ modelId: 'fal-ai/veo3.1/fast/image-to-video', prompt: 'x', imageUrl: 'u', videoUrl: 'v' })).toThrow(/no source video/);
  });

  // Uniquely catches a paid request for a source fal would reject.
  it('refuses an over-length, wrong-shape, small or unmeasured source before anything is paid for', () => {
    const model = getFalVideoModel(EXTEND);
    expect(falExtendSourceProblem(model, good)).toBeNull();
    expect(falExtendSourceProblem(model, { ...good, width: 720, height: 1280 })).toBeNull();
    expect(falExtendSourceProblem(model, { ...good, durationSec: 8.5 })).toMatch(/at most 8s/);
    expect(falExtendSourceProblem(model, { ...good, width: 1000, height: 1000 })).toMatch(/16:9 or 9:16/);
    expect(falExtendSourceProblem(model, { durationSec: 4, width: 854, height: 480 })).toMatch(/at least 720p/);
    expect(falExtendSourceProblem(model, {})).toMatch(/could not be measured/);
  });
});

describe('Seedance clip refinement does not change reference generation', () => {
  const edit = {
    modelId: FAL_CLIP_REFINEMENT_MODEL, prompt: '  Match @Image1 in @Video1.  ',
    videoUrl: 'https://example.com/source.mp4', referenceImageUrls: ['https://example.com/hat.jpg'],
  };

  it('sends only the exact prompt and selected assets with the native editing task', () => {
    const plan = buildFalVideoRequest({ ...edit, editing: true, seconds: 7, aspectRatio: '16:9' });
    expect(plan).toMatchObject({ estimatedCostUsd: null, seconds: null });
    expect(plan.body).toEqual({
      task: 'editing', prompt: edit.prompt, video_urls: [edit.videoUrl],
      image_urls: edit.referenceImageUrls, resolution: '720p', generate_audio: false,
    });
    expect(() => buildFalVideoRequest(edit)).toThrow('takes no source video');
  });

  it('fails closed for a non-edit model or missing clip', () => {
    expect(() => buildFalVideoRequest({ ...edit, editing: true, modelId: 'other' })).toThrow('supports clip refinement');
    expect(() => buildFalVideoRequest({ ...edit, editing: true, videoUrl: null })).toThrow('source clip to edit');
  });

  it('builds Kling O3 Pro dedicated video-to-video edit payloads and enforces its limits', () => {
    const klingEdit = {
      modelId: FAL_KLING_O3_EDIT_MODEL,
      prompt: 'Edit @Video1 so she looks directly into the lens, matching @Image1.',
      videoUrl: 'https://example.com/source.mp4',
      referenceImageUrls: ['https://example.com/face.png'],
    };
    const plan = buildFalVideoRequest({ ...klingEdit, editing: true });
    expect(plan).toMatchObject({ estimatedCostUsd: null, seconds: null, resolution: null, generateAudio: false });
    expect(plan.body).toEqual({
      prompt: klingEdit.prompt,
      video_url: klingEdit.videoUrl,
      image_urls: klingEdit.referenceImageUrls,
      keep_audio: false,
    });
    expect(() => buildFalVideoRequest(klingEdit)).toThrow('use Refine clip');
    expect(() => buildFalVideoRequest({ ...klingEdit, editing: true, prompt: 'x'.repeat(2501) })).toThrow('2,500');
    expect(() => buildFalVideoRequest({ ...klingEdit, editing: true, referenceImageUrls: ['a', 'b', 'c', 'd', 'e'] })).toThrow('at most 4');
  });
});
