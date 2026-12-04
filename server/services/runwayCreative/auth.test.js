import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeRunwayCreativeAuth, disconnectRunwayCreativeAuth, getRunwayCreativeAccessToken, runwayCreativeStatus, startRunwayCreativeAuth } from './auth.js';

const store = vi.hoisted(() => ({ value: null }));
vi.mock('../../lib/fileUtils.js', async (original) => ({
  ...await original(),
  PATHS: { settings: '/synthetic' }, ensureDir: async () => {},
  tryReadFileStrict: async () => ({ ok: true, value: store.value }), atomicWrite: async (_path, value) => { store.value = value; },
  unlinkGuarded: async () => { store.value = null; },
}));
vi.mock('../../lib/vaultCrypto.js', () => ({
  ensureVaultKey: async () => {}, encryptValue: (plaintext) => Buffer.from(plaintext).toString('base64'),
  decryptValue: (ciphertext) => Buffer.from(ciphertext, 'base64').toString(),
}));

afterEach(async () => { vi.unstubAllGlobals(); await disconnectRunwayCreativeAuth(); });
const origin = 'https://portos.example.test:5555';

describe('Runway OAuth', () => {
  it('pins Runway, verifies PKCE, uses state once and refreshes without exposing the token', async () => {
    const wire = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('error');
      if (url.endsWith('/register')) {
        expect(JSON.parse(init.body).redirect_uris).toEqual([`${origin}/media/runway`]);
        return Response.json({ client_id: 'portos-test' });
      }
      expect(url).toBe('https://mcp.runwayml.com/token');
      if (init.body.get('grant_type') === 'refresh_token') return Response.json({ access_token: 'fresh', expires_in: 3600 });
      const hash = createHash('sha256').update(init.body.get('code_verifier')).digest('base64url');
      expect(hash).toBe(authorization.searchParams.get('code_challenge'));
      return Response.json({ access_token: 'short', refresh_token: 'refresh-me', expires_in: 1 });
    });
    vi.stubGlobal('fetch', wire);
    const authorization = new URL((await startRunwayCreativeAuth(origin)).authorizationUrl);
    expect(authorization.origin).toBe('https://mcp.runwayml.com');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    const input = { origin, code: 'test-code', state: authorization.searchParams.get('state') };
    expect(await completeRunwayCreativeAuth(input)).toEqual({ connected: true });
    await expect(completeRunwayCreativeAuth(input)).rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_STATE' });
    expect(await runwayCreativeStatus()).toEqual({ connected: true });
    expect(await Promise.all([getRunwayCreativeAccessToken(), getRunwayCreativeAccessToken()])).toEqual(['fresh', 'fresh']);
    expect(wire).toHaveBeenCalledTimes(3);
  });

  it('invalidates a pending callback after disconnect', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ client_id: 'portos-test' })));
    const url = new URL((await startRunwayCreativeAuth(origin)).authorizationUrl);
    await disconnectRunwayCreativeAuth();
    await expect(completeRunwayCreativeAuth({ origin, code: 'unused', state: url.searchParams.get('state') })).rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_STATE' });
    expect(await runwayCreativeStatus()).toEqual({ connected: false });
  });
});
