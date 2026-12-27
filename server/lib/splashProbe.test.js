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

  it('returns only the exact Splash-advertised aliases and their modality metadata when requested', async () => {
    const opaque = `local-gguf-${'a'.repeat(64)}`;
    const fetch = vi.fn(async url => Response.json(url.endsWith('/ready') ? { status: 'ready' } : {
      data: [
        { id: opaque, owned_by: 'splash', vision: true },
        { id: `local/${opaque}`, owned_by: 'splash', input_modalities: ['text', 'image'] },
        { id: 'foreign', owned_by: 'other', vision: true },
      ],
    }));
    vi.stubGlobal('fetch', fetch);
    expect(await probeSplashEndpoint(opaque, { port: 8010, includeModels: true })).toEqual({
      state: 'external', model: opaque, vision: true,
      models: [{ id: opaque, vision: true }, { id: `local/${opaque}`, vision: true }],
    });
  });

  it('returns not-ready when /ready says ready but /v1/models fails, times out, or returns invalid JSON', async () => {
    const ready = () => Response.json({ status: 'ready' });
    const cancel = vi.fn().mockResolvedValue(undefined);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(ready())
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' })));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8010 })).resolves.toEqual({ state: 'not-ready' });

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(ready())
      .mockResolvedValueOnce({ ok: false, status: 503, body: { cancel } }));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8011 })).resolves.toEqual({ state: 'not-ready' });
    expect(cancel).toHaveBeenCalledTimes(1);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(ready())
      .mockResolvedValueOnce(new Response('not-json', { status: 200 })));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8012 })).resolves.toEqual({ state: 'not-ready' });
  });

  it('returns not-ready when /ready says ready but /v1/models is empty or contains malformed entries', async () => {
    const ready = () => Response.json({ status: 'ready' });
    const listings = [
      { data: [] },
      { data: [{ id: 'llama3' }] },
      { data: [{ owned_by: 'ollama' }] },
      { data: [{ id: '   ', owned_by: 'ollama' }] },
      { data: [{ id: 'llama3', owned_by: '' }] },
      { data: [null] },
    ];
    for (const [index, payload] of listings.entries()) {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(ready())
        .mockResolvedValueOnce(Response.json(payload)));
      await expect(probeSplashEndpoint('inkling2-mini', { port: 8020 + index })).resolves.toEqual({ state: 'not-ready' });
    }
  });

  it('distinguishes positively identified unrelated HTTP listeners from /ready timeouts, 5xx, and auth/rate-limit errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' })));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8013 })).resolves.toEqual({ state: 'missing' });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
    }));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8014 })).resolves.toEqual({ state: 'missing' });

    for (const [index, status] of [401, 403, 408, 429, 503].entries()) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('blocked', { status })));
      await expect(probeSplashEndpoint('inkling2-mini', { port: 8030 + index })).resolves.toEqual({ state: 'unrecognized', indeterminate: true });
    }

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Not Found', { status: 404 })));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8016 })).resolves.toEqual({ state: 'unrecognized' });

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'ready' }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'llama3', owned_by: 'ollama' }] })));
    await expect(probeSplashEndpoint('inkling2-mini', { port: 8017 })).resolves.toEqual({ state: 'unrecognized' });
  });
});
