import { describe, it, expect } from 'vitest';
import { grokRestrictedVideoUnavailable, grokRestrictedVideoCapability, grokUnattendedClipsMessage } from './restrictedVideo.js';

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

  it('builds the capability block and the single blocking line', () => {
    expect(grokRestrictedVideoCapability({ platform: 'darwin', version: '2.0.25' }))
      .toEqual({ imageToVideo: 'unavailable', referenceToVideo: 'ok', version: '2.0.25' });
    expect(grokRestrictedVideoCapability({ platform: 'darwin', version: null }).imageToVideo).toBe('ok');
    expect(grokUnattendedClipsMessage({ version: '2.0.25', shots: 5 }))
      .toBe('Grok 2.0.25 on this Mac cannot save clips for unattended runs. Choose another clip route for 5 shots, or render them from the board.');
  });
});
