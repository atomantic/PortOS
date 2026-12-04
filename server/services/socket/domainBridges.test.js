import { describe, expect, it } from 'vitest';
import { redactPrivateSecurityReviewItem } from './domainBridges.js';
import { genEvtPrefix } from './mediaGenBridge.js';

describe('redactPrivateSecurityReviewItem', () => {
  it('strips payload fields for privateSecurity review items while keeping id and flag', () => {
    const item = {
      id: 'rev-example-1',
      title: 'Sensitive finding',
      description: 'Private body',
      metadata: { privateSecurity: true, detail: 'redacted-secret' },
    };
    expect(redactPrivateSecurityReviewItem(item)).toEqual({
      id: 'rev-example-1',
      metadata: { privateSecurity: true },
    });
  });

  it('returns non-private items unchanged', () => {
    const normal = { id: 'rev-example-2', title: 'Regular item', metadata: { privateSecurity: false } };
    expect(redactPrivateSecurityReviewItem(normal)).toBe(normal);
    expect(redactPrivateSecurityReviewItem({ id: 'rev-example-3' })).toEqual({ id: 'rev-example-3' });
  });
});

describe('genEvtPrefix', () => {
  it('maps image, video, audio, and music-video upscale/erase jobs and skips training', () => {
    expect(genEvtPrefix({ kind: 'image' })).toBe('image-gen');
    expect(genEvtPrefix({ kind: 'video' })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'audio' })).toBe('audio-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: { musicVideo: { sceneId: 'sc-1' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-erase', params: { musicVideo: { sceneId: 'sc-2' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: {} })).toBeNull();
    expect(genEvtPrefix({ kind: 'training' })).toBeNull();
  });
});
