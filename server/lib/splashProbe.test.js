import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./runtimeEnv.js', () => ({
  ISOLATED_SIDECARS_REASON: 'isolated',
  usesInstallSidecars: () => true,
}));

import { probeSplashEndpoint } from './splashProbe.js';

describe('probeSplashEndpoint', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('coalesces concurrent callers for the same expected model', async () => {
    const fetchMock = vi.fn(async (url) => url.endsWith('/ready')
      ? { ok: true, status: 200, json: async () => ({ status: 'ready' }) }
      : { ok: true, status: 200, json: async () => ({ data: [{ id: 'inkling2-mini', owned_by: 'splash', vision: false }] }) });
    vi.stubGlobal('fetch', fetchMock);

    const [first, second] = await Promise.all([probeSplashEndpoint(), probeSplashEndpoint()]);

    expect(first).toEqual({ state: 'external', model: 'inkling2-mini', vision: false });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
