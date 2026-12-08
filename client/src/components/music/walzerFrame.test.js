import { describe, expect, it, vi } from 'vitest';
import { WALZER_FRAME_CSP, buildWalzerFrameDoc } from './walzerFrame';
import { WALZER_ENGINE_BASE, WALZER_LOCAL_AUDIO_BASE, createWalzerSession } from './walzerPlayer';

describe('walzerFrame and walzerPlayer', () => {
  it('ships a zero-network CSP in the compile iframe document', () => {
    const doc = new DOMParser().parseFromString(buildWalzerFrameDoc('/* compiler */'), 'text/html');
    const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    expect(csp).toBe(WALZER_FRAME_CSP);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toMatch(/https?:\/\//i);
  });

  it('escapes closing script tags in compiler source', () => {
    const html = buildWalzerFrameDoc('const x = "</script>";');
    expect(html).not.toContain('"</script>"');
    expect(html).toContain('<\\/script>');
  });

  it('points Player at the local engine and sample cache and blocks external hosts', async () => {
    let capturedOptions;
    const loader = { fetcher: null };
    const mockPlayer = {
      loader,
      missing: [],
      load: vi.fn(async () => {}),
      play: vi.fn(async () => {}),
      update: vi.fn(async () => ({ applied: true })),
      dispose: vi.fn(),
    };
    const PlayerCtor = vi.fn(function FakePlayer(opts) {
      capturedOptions = opts;
      return mockPlayer;
    });
    const fakeContext = { state: 'suspended', resume: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    const AudioContextCtor = vi.fn(function FakeAudioContext() { return fakeContext; });
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));

    const session = createWalzerSession({ AudioContextCtor, PlayerCtor, fetchImpl });
    await session.play({ score: { version: 2, events: [] }, sources: {}, deferred: [] });

    expect(capturedOptions.base).toBe(WALZER_ENGINE_BASE);
    expect(capturedOptions.audio).toBe(WALZER_LOCAL_AUDIO_BASE);
    expect(capturedOptions.context).toBe(fakeContext);
    expect(fakeContext.resume).toHaveBeenCalledTimes(1);
    expect(mockPlayer.load).toHaveBeenCalledTimes(1);
    expect(mockPlayer.play).toHaveBeenCalledWith(0);

    // Same-origin local sample cache URL is allowed with same-origin credentials.
    await loader.fetcher('/api/music/walzer/audio/uzu-bd-0.flac?v=36e6d37ee8d2', {});
    expect(fetchImpl).toHaveBeenCalledWith(
      `${window.location.origin}/api/music/walzer/audio/uzu-bd-0.flac?v=36e6d37ee8d2`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );

    // External host (such as GitHub raw) is blocked.
    await expect(
      loader.fetcher('https://raw.githubusercontent.com/DominikScholz/walzer/main/public/audio/uzu-bd-0.flac'),
    ).rejects.toThrow(/Blocked external Walzer sample request/);

    session.stop();
    expect(mockPlayer.dispose).toHaveBeenCalledTimes(1);
    expect(fakeContext.close).toHaveBeenCalledTimes(1);
  });
});
