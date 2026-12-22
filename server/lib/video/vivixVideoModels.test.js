import { describe, expect, it } from 'vitest';
import {
  VIVIX_FRAME_ROLE_LINE, buildVivixAvatarRequest, buildVivixVideoRequest, vivixAvatarClipQuote, vivixShotRequestFields, vivixVideoClipQuote,
} from './vivixVideoModels.js';

describe('buildVivixVideoRequest', () => {
  it('builds a text job with the clamped length, tier, nearest ratio and a folded negative prompt', () => {
    const out = buildVivixVideoRequest({ prompt: 'a fox', negativePrompt: 'text', seconds: 3.2, resolution: '4k', width: 1920, height: 1080, seed: '7' });
    expect(out.route).toBe('text');
    expect(out.body).toEqual({
      model: 'vivix-w1.2', seed: 7,
      jobs: [{ prompt: 'a fox\nAvoid: text', duration: 5, resolution: '720p', aspect_ratio: '16:9' }],
    });
    expect(out.estimatedCostUsd).toBe(0.025);
  });

  it('sends start and end frames as keyframes', () => {
    const { route, body } = buildVivixVideoRequest({ prompt: 'p', seconds: 15, imageUrl: 'https://a', endImageUrl: 'https://b', aspectRatio: '9:16' });
    expect(route).toBe('frame');
    expect(body.jobs[0]).toMatchObject({ first_frame_image: 'https://a', last_frame_image: 'https://b', duration: 15, aspect_ratio: '9:16' });
  });

  it('moves a start frame into reference slot 1 beside references and says so in the prompt', () => {
    const out = buildVivixVideoRequest({ prompt: 'p', imageUrl: 'https://f', referenceImageUrls: ['https://r1'], audioUrls: ['https://s'], seconds: 6, audioSec: 6 });
    expect(out.route).toBe('reference');
    expect(out.frameAsReference).toBe(true);
    expect(out.body.jobs[0].first_frame_image).toBeUndefined();
    expect(out.body.jobs[0].ref_images).toEqual([{ url: 'https://f' }, { url: 'https://r1' }]);
    expect(out.body.jobs[0].ref_audios).toEqual([{ url: 'https://s' }]);
    expect(out.body.jobs[0].prompt).toBe(`p\n${VIVIX_FRAME_ROLE_LINE}`);
  });

  it('refuses inputs Vivix cannot take rather than dropping them', () => {
    expect(() => buildVivixVideoRequest({ prompt: 'p', imageUrl: 'https://f', endImageUrl: 'https://e', referenceImageUrls: ['https://r'] })).toThrow(/end frame/);
    expect(() => buildVivixVideoRequest({ prompt: 'p', referenceImageUrls: Array(9).fill('https://r') })).toThrow(/at most 8/);
    expect(() => buildVivixVideoRequest({ modelId: 'nope', prompt: 'p' })).toThrow(/not a Vivix/);
    expect(() => buildVivixVideoRequest({ prompt: '  ' })).toThrow(/Prompt/);
  });
});

describe('vivixVideoClipQuote', () => {
  it('adds the image and audio reference fees to the per-second rate', () => {
    expect(vivixVideoClipQuote({ modelId: 'vivix-w1.2', seconds: 10, resolution: '1080p' }).costUsd).toBe(0.1);
    // 7 images: base $0.015 plus two more; 12 s of audio: three started 5 s blocks.
    expect(vivixVideoClipQuote({ modelId: 'vivix-w1.2', seconds: 10, referenceImages: 7, referenceAudioSec: 12 }).costUsd).toBe(0.104);
    expect(vivixVideoClipQuote({ modelId: 'vivix-w1.2', seconds: 0 })).toBeNull();
  });
});

describe('A1 avatar', () => {
  it('needs a frame and audio, and prices A credits per second', () => {
    expect(() => buildVivixAvatarRequest({ prompt: 'p', audioUrl: 'https://a' })).toThrow(/start frame/);
    expect(() => buildVivixAvatarRequest({ prompt: 'p', imageUrl: 'https://i' })).toThrow(/audio/);
    const { body } = buildVivixAvatarRequest({ prompt: 'sings', imageUrl: 'https://i', audioUrl: 'https://a', width: 1080, height: 1920 });
    expect(body).toEqual({ model: 'vivix-a1', prompt: 'sings', first_frame_image: 'https://i', audio: 'https://a', resolution: '720p', video_ratio: '9:16' });
    expect(vivixAvatarClipQuote(4).credits).toBe(10);
  });
});

describe('vivixShotRequestFields', () => {
  it('covers the shot with a whole-second length and refuses one past the model cap', () => {
    expect(vivixShotRequestFields({}, 6.2)).toMatchObject({ vivixModelId: 'vivix-w1.2', vivixDuration: 7 });
    expect(vivixShotRequestFields({}, 2)).toMatchObject({ vivixDuration: 5 });
    expect(() => vivixShotRequestFields({}, 16)).toThrow(/at most 15/);
  });
});
