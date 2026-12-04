import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeSunoAuth, disconnectSunoAuth, getSunoAccessToken, startSunoAuth, sunoStatus } from './auth.js';
import { SUNO_AUTH_SERVER, SUNO_RESOURCE, SUNO_SCOPE } from './client.js';

const store = vi.hoisted(() => ({ value: null }));
vi.mock('../../lib/fileUtils.js', async (original) => ({
  ...await original(),
  PATHS: { settings: '/synthetic' },
  ensureDir: async () => {},
  tryReadFileStrict: async () => ({ ok: true, value: store.value }),
  atomicWrite: async (_path, value) => { store.value = value; },
  unlinkGuarded: async () => { store.value = null; },
}));
vi.mock('../../lib/vaultCrypto.js', () => ({
  ensureVaultKey: async () => {}, encryptValue: (plaintext) => Buffer.from(plaintext).toString('base64'),
  decryptValue: (ciphertext) => Buffer.from(ciphertext, 'base64').toString(),
}));
afterEach(async () => { vi.unstubAllGlobals(); await disconnectSunoAuth(); });

describe('Suno official OAuth', () => {
  it('pins the issuer and resource, requests no download grant, and refreshes once', async () => {
    const origin = 'https://portos.example.test:5555';
    const redirectUri = `${origin}/music/generate/render?engine=suno`;
    const wire = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('error');
      if (url === `${SUNO_AUTH_SERVER}/register/`) {
        const body = JSON.parse(init.body);
        expect(body.redirect_uris).toEqual([redirectUri]);
        expect(body.scope.split(' ')).not.toContain('download');
        return Response.json({ client_id: 'synthetic-portos' });
      }
      expect(url).toBe(`${SUNO_AUTH_SERVER}/token/`);
      expect(init.body.get('resource')).toBe(SUNO_RESOURCE);
      if (init.body.get('grant_type') === 'refresh_token') return Response.json({ access_token: 'fresh', expires_in: 3600 });
      expect(init.body.get('redirect_uri')).toBe(redirectUri);
      expect(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url')).toBe(authorization.searchParams.get('code_challenge'));
      return Response.json({ access_token: 'short', refresh_token: 'refresh-me', expires_in: 1 });
    });
    vi.stubGlobal('fetch', wire);
    const authorization = new URL((await startSunoAuth(origin)).authorizationUrl);
    expect(authorization.href).toContain(`${SUNO_AUTH_SERVER}/authorize/`);
    expect(authorization.searchParams.get('scope')).toBe(SUNO_SCOPE);
    expect(authorization.searchParams.get('scope').split(' ')).not.toContain('download');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    const input = { origin, state: authorization.searchParams.get('state'), code: 'synthetic-code' };
    expect(await completeSunoAuth(input)).toEqual({ connected: true });
    await expect(completeSunoAuth(input)).rejects.toMatchObject({ code: 'SUNO_MCP_STATE' });
    expect(await sunoStatus()).toEqual({ connected: true });
    expect(await Promise.all([getSunoAccessToken(), getSunoAccessToken()])).toEqual(['fresh', 'fresh']);
    expect(wire).toHaveBeenCalledTimes(3);
  });
});
