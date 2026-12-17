import { describe, expect, it } from 'vitest';
import { genEvtPrefix } from './mediaGenBridge.js';

describe('genEvtPrefix', () => {
  it('maps image, video, audio, and derived video jobs and skips training', () => {
    expect(genEvtPrefix({ kind: 'image' })).toBe('image-gen');
    expect(genEvtPrefix({ kind: 'video' })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'audio' })).toBe('audio-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: { musicVideo: { sceneId: 'sc-1' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-erase', params: { musicVideo: { sceneId: 'sc-2' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: {} })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'training' })).toBeNull();
  });
});
