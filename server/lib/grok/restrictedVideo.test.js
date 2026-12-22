import { describe, it, expect } from 'vitest';
import { grokRestrictedVideoUnavailable, isGrokRestrictedRender } from './restrictedVideo.js';

describe('grokRestrictedVideoUnavailable', () => {
  it('flags the reproduced macOS builds and tools only', () => {
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: '2.0.21', tool: 'image_to_video' })).toBe(true);
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: '2.0.25', tool: 'image_to_video' })).toBe(true);
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: '2.0.21', tool: 'reference_to_video' })).toBe(true);
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: '2.0.25', tool: 'reference_to_video' })).toBe(false);
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: '2.1.0', tool: 'image_to_video' })).toBe(false);
    expect(grokRestrictedVideoUnavailable({ platform: 'linux', version: '2.0.21', tool: 'image_to_video' })).toBe(false);
    expect(grokRestrictedVideoUnavailable({ platform: 'darwin', version: null, tool: 'image_to_video' })).toBe(false);
  });
});

describe('isGrokRestrictedRender', () => {
  it('restricts only Mind research drafts', () => {
    expect(isGrokRestrictedRender({ mindResearch: true })).toBe(true);
    expect(isGrokRestrictedRender({ mode: 'grok', musicVideo: { projectId: 'p' } })).toBe(false);
    expect(isGrokRestrictedRender()).toBe(false);
  });
});
