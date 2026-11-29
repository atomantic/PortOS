import { describe, it, expect, vi } from 'vitest';
import { preflightHfAccess } from './hfAccessPreflight.js';

// The network is stubbed through the injected fetchImpl; no test reaches Hugging Face.
const respond = (status) => vi.fn(async () => ({ status }));

const gatedTarget = { repo: 'Org/Gated-Model', revision: 'a'.repeat(40), only: ['model.safetensors'] };
const publicTarget = { repo: 'Org/Open-Model', revision: null, only: [] };

describe('preflightHfAccess', () => {
  it('probes .gitattributes, not the public README, for a whole-repo target (regression: README is 200 on gated repos)', async () => {
    const fetchImpl = respond(200);
    await preflightHfAccess([publicTarget], { token: 'hf_test_token', fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://huggingface.co/Org/Open-Model/resolve/main/.gitattributes');
  });

  it('probes the first non-public file of an only list, so a leading LICENSE or README never masks the gated weight', async () => {
    const fetchImpl = respond(200);
    const target = { repo: 'Org/Gated-Model', revision: 'a'.repeat(40), only: ['README.md', 'LICENSE', 'weights/model.safetensors'] };
    await preflightHfAccess([target], { token: 'hf_test_token', fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(`https://huggingface.co/Org/Gated-Model/resolve/${'a'.repeat(40)}/weights/model.safetensors`);
  });

  it('reports HF_TOKEN_MISSING for a gated repo when the anonymous probe is refused, naming that repo', async () => {
    const fetchImpl = respond(401);
    const result = await preflightHfAccess([gatedTarget], { token: null, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].headers).toEqual({});
    expect(result).toMatchObject({ ok: false, code: 'HF_TOKEN_MISSING', kind: 'hf_token_missing', repo: 'Org/Gated-Model' });
    expect(result.message).toContain('https://huggingface.co/Org/Gated-Model');
  });

  it('lets an open repo through with no token, so a public target never triggers the token steps', async () => {
    const result = await preflightHfAccess([publicTarget], { token: null, fetchImpl: respond(200) });
    expect(result).toEqual({ ok: true });
  });

  it('names the gated repo, not a public target that comes first in the list (wrong license link)', async () => {
    const fetchImpl = vi.fn(async (url) => ({ status: url.includes('Org/Gated-Model') ? 401 : 200 }));
    const result = await preflightHfAccess([publicTarget, gatedTarget], { token: null, fetchImpl });
    expect(result).toMatchObject({ ok: false, code: 'HF_TOKEN_MISSING', repo: 'Org/Gated-Model' });
    expect(result.message).not.toContain('Org/Open-Model');
  });

  it('reports HF_GATED on a 403 with a token, with a clear license message', async () => {
    const result = await preflightHfAccess([gatedTarget], { token: 'hf_test_token', fetchImpl: respond(403) });
    expect(result).toMatchObject({ ok: false, code: 'HF_GATED', kind: 'gated_repo', repo: 'Org/Gated-Model' });
    expect(result.message).toContain('https://huggingface.co/Org/Gated-Model');
  });

  it('reports HF_TOKEN_INVALID on a 401 with a token present', async () => {
    const result = await preflightHfAccess([gatedTarget], { token: 'hf_test_token', fetchImpl: respond(401) });
    expect(result).toMatchObject({ ok: false, code: 'HF_TOKEN_INVALID', kind: 'hf_token_missing' });
  });

  it('lets the download proceed on success, a redirect, a 404 or a 5xx (unknown is not gated)', async () => {
    for (const status of [200, 302, 404, 503]) {
      const result = await preflightHfAccess([gatedTarget], { token: 'hf_test_token', fetchImpl: respond(status) });
      expect(result).toEqual({ ok: true });
    }
  });

  it('treats a network error or timeout as unknown and lets the download proceed', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNRESET'); });
    expect(await preflightHfAccess([gatedTarget], { token: 'hf_test_token', fetchImpl })).toEqual({ ok: true });
  });

  it('checks every target, so a gated second repo blocks even when the first is open', async () => {
    const fetchImpl = vi.fn(async (url) => ({ status: url.includes('Org/Gated-Model') ? 403 : 200 }));
    const result = await preflightHfAccess([publicTarget, gatedTarget], { token: 'hf_test_token', fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, code: 'HF_GATED', repo: 'Org/Gated-Model' });
  });

  it('probes the pinned revision and a declared file, never following redirects, and sends the token only to huggingface.co', async () => {
    const fetchImpl = respond(200);
    await preflightHfAccess([gatedTarget], { token: 'hf_test_token', fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://huggingface.co/Org/Gated-Model/resolve/${'a'.repeat(40)}/model.safetensors`);
    expect(init).toMatchObject({ method: 'HEAD', redirect: 'manual', headers: { Authorization: 'Bearer hf_test_token' } });
  });

  it('succeeds without a probe when there is nothing to fetch', async () => {
    const fetchImpl = respond(403);
    expect(await preflightHfAccess([], { token: null, fetchImpl })).toEqual({ ok: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
