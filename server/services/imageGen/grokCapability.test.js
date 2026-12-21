import { describe, it, expect, vi, beforeEach } from 'vitest';

const detectGrokVersion = vi.fn();
const probe = { fail: false };
vi.mock('./grokCatalog.js', () => ({
  detectGrokVersion: async (...args) => { if (probe.fail) throw new Error('missing'); return detectGrokVersion(...args); },
}));

const { grokRestrictedVideoStatus, assertGrokUnattendedClipAllowed } = await import('./grokCapability.js');

beforeEach(() => { detectGrokVersion.mockReset(); probe.fail = false; });

describe('grok restricted video capability', () => {
  it('reports unavailable for a known-refused build and ok for others or an unprobeable CLI', async () => {
    detectGrokVersion.mockResolvedValue('2.0.21');
    expect(await grokRestrictedVideoStatus({ platform: 'darwin' })).toMatchObject({ imageToVideo: 'unavailable', referenceToVideo: 'unavailable', version: '2.0.21' });
    detectGrokVersion.mockResolvedValue('3.0.0');
    expect((await grokRestrictedVideoStatus({ platform: 'darwin' })).imageToVideo).toBe('ok');
    probe.fail = true;
    expect(await grokRestrictedVideoStatus({ platform: 'darwin' })).toMatchObject({ imageToVideo: 'ok', version: null });
  });

  it('refuses an unattended image clip before queueing, but not operator renders or runs outside the table', async () => {
    detectGrokVersion.mockResolvedValue('2.0.25');
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: true, platform: 'darwin' }))
      .rejects.toMatchObject({ status: 409, code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE' });
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: true, operator: true, platform: 'darwin' })).resolves.toBeUndefined();
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: false, platform: 'darwin' })).resolves.toBeUndefined();
    detectGrokVersion.mockResolvedValue('2.9.0');
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: true, platform: 'darwin' })).resolves.toBeUndefined();
  });

  it('checks the tool the render uses: 2.0.25 refuses image_to_video but not reference_to_video (#25028)', async () => {
    detectGrokVersion.mockResolvedValue('2.0.25');
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: true, platform: 'darwin', tool: 'referenceToVideo', shots: 3 })).resolves.toBeUndefined();
    detectGrokVersion.mockResolvedValue('2.0.21');
    await expect(assertGrokUnattendedClipAllowed({ hasSourceImage: true, platform: 'darwin', tool: 'referenceToVideo', shots: 3 }))
      .rejects.toMatchObject({ code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE', message: expect.stringContaining('3 shots') });
  });
});
