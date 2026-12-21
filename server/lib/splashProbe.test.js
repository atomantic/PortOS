import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./runtimeEnv.js', () => ({
  ISOLATED_SIDECARS_REASON: 'isolated',
  usesInstallSidecars: () => true,
}));

import { probeSplashEndpoint } from './splashProbe.js';
import { SPLASH_COMPANION_ORIGIN, SPLASH_ORIGIN } from './splashRuntime.js';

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

  it('probes the same model independently when each port reports a different context', async () => {
    const id = 'muse-glimmer-1.5-30b';
    const fetch = vi.fn(async (url) => Response.json(url.endsWith('/ready') ? { status: 'ready' } : {
      data: [{ id, owned_by: 'splash', max_model_len: url.startsWith(SPLASH_COMPANION_ORIGIN) ? 131072 : 262144 }],
    }));
    vi.stubGlobal('fetch', fetch);
    const [primary, companion] = await Promise.all([probeSplashEndpoint(id), probeSplashEndpoint(id, { companion: true })]);
    expect(primary).toMatchObject({ model: id, servedContextWindow: 262144 });
    expect(companion).toMatchObject({ model: id, servedContextWindow: 131072 });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
      `${SPLASH_ORIGIN}/ready`, `${SPLASH_COMPANION_ORIGIN}/ready`,
      `${SPLASH_ORIGIN}/v1/models`, `${SPLASH_COMPANION_ORIGIN}/v1/models`,
    ]));
  });
});
