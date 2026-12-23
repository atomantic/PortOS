import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from './errorHandler.js';
import { createMcpOAuthClient } from './mcpOAuthClient.js';

const files = vi.hoisted(() => new Map());
const writeModes = vi.hoisted(() => new Map());

vi.mock('./fileUtils.js', async (original) => ({
  ...await original(),
  PATHS: { settings: '/synthetic' },
  ensureDir: async () => {},
  tryReadFileStrict: async (path) => ({ ok: true, value: files.has(path) ? files.get(path) : null }),
  atomicWrite: async (path, value, opts) => {
    files.set(path, value);
    writeModes.set(path, opts?.mode);
  },
  unlinkGuarded: async (path) => {
    if (!files.has(path)) {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    files.delete(path);
  },
}));

vi.mock('./vaultCrypto.js', () => ({
  ensureVaultKey: async () => {},
  encryptValue: (plaintext) => Buffer.from(plaintext).toString('base64'),
  decryptValue: (ciphertext) => Buffer.from(ciphertext, 'base64').toString(),
}));

const makeError = (message, code = 'TEST_MCP_ERROR', status = 502) => new ServerError(message, { status, code });
const origin = 'https://portos.example.test:5555';

function makeClient(overrides = {}) {
  return createMcpOAuthClient({
    fileName: 'provider-a.oauth.enc',
    callbackPath: '/callback/a',
    authServer: 'https://auth.example.test',
    resource: 'https://mcp.example.test/mcp',
    scope: 'mcp:read mcp:write',
    error: makeError,
    label: 'ProviderA',
    reconnectMessage: 'Connect ProviderA again.',
    reconnectCode: 'PROVIDER_A_RECONNECT',
    expiredStateMessage: 'ProviderA sign-in expired.',
    expiredStateCode: 'PROVIDER_A_STATE',
    ...overrides,
  });
}

beforeEach(() => {
  files.clear();
  writeModes.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createMcpOAuthClient', () => {
  it('preserves base URL path prefixes, trailing-slash endpoints, and optional scope flags', async () => {
    const authServer = 'https://api.example.test/v2/external/oauth';
    const client = makeClient({
      authServer,
      registerPath: '/register/',
      authorizePath: '/authorize/',
      tokenPath: '/token/',
      scopeOnRegister: true,
      scopeOnRefresh: true,
    });

    const wire = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('error');
      if (url === `${authServer}/register/`) {
        const body = JSON.parse(init.body);
        expect(body.scope).toBe('mcp:read mcp:write');
        return Response.json({ client_id: 'client-1' });
      }
      expect(url).toBe(`${authServer}/token/`);
      if (init.body.get('grant_type') === 'refresh_token') {
        expect(init.body.get('scope')).toBe('mcp:read mcp:write');
        return Response.json({ access_token: 'refreshed-token', expires_in: 3600 });
      }
      expect(init.body.get('scope')).toBeNull();
      const expectedChallenge = createHash('sha256').update(init.body.get('code_verifier')).digest('base64url');
      expect(expectedChallenge).toBe(authorization.searchParams.get('code_challenge'));
      return Response.json({ access_token: 'expiring-token', refresh_token: 'refresh-1', expires_in: 1 });
    });
    vi.stubGlobal('fetch', wire);

    const authorization = new URL((await client.start(origin)).authorizationUrl);
    expect(authorization.origin + authorization.pathname).toBe(`${authServer}/authorize/`);

    await client.complete({ origin, code: 'auth-code', state: authorization.searchParams.get('state') });
    expect(writeModes.get('/synthetic/provider-a.oauth.enc')).toBe(0o600);

    expect(await client.getAccessToken()).toBe('refreshed-token');
    expect(wire).toHaveBeenCalledTimes(3);
  });

  it('omits scope on register and refresh when optional scope flags are false', async () => {
    const client = makeClient({ scopeOnRegister: false, scopeOnRefresh: false });
    const wire = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('error');
      if (url.endsWith('/register')) {
        expect(JSON.parse(init.body)).not.toHaveProperty('scope');
        return Response.json({ client_id: 'client-no-scope' });
      }
      if (init.body.get('grant_type') === 'refresh_token') {
        expect(init.body.get('scope')).toBeNull();
        return Response.json({ access_token: 'fresh-no-scope', expires_in: 3600 });
      }
      return Response.json({ access_token: 'short-lived', refresh_token: 'refresh-2', expires_in: 1 });
    });
    vi.stubGlobal('fetch', wire);

    const authorization = new URL((await client.start(origin)).authorizationUrl);
    expect(authorization.searchParams.get('scope')).toBe('mcp:read mcp:write');
    await client.complete({ origin, code: 'code-1', state: authorization.searchParams.get('state') });
    expect(await client.getAccessToken()).toBe('fresh-no-scope');
  });

  it('rejects redirects and network errors on OAuth POST requests', async () => {
    const client = makeClient();
    const wire = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe('error');
      throw new TypeError('redirect mode is set to error');
    });
    vi.stubGlobal('fetch', wire);

    await expect(client.start(origin)).rejects.toMatchObject({
      message: 'Could not reach ProviderA to sign in.',
      code: 'TEST_MCP_ERROR',
    });
  });

  it('validates bearer token_type case-insensitively and rejects unsupported token types', async () => {
    const client = makeClient();
    let tokenResponse = { access_token: 'ok-token', token_type: 'BeArEr', expires_in: 3600 };
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/register')) return Response.json({ client_id: 'client-bearer' });
      return Response.json(tokenResponse);
    }));

    const firstAuth = new URL((await client.start(origin)).authorizationUrl);
    expect(await client.complete({ origin, code: 'c1', state: firstAuth.searchParams.get('state') })).toEqual({ connected: true });
    expect(await client.getAccessToken()).toBe('ok-token');

    tokenResponse = { access_token: 'bad-token', token_type: 'DPoP', expires_in: 3600 };
    const secondAuth = new URL((await client.start(origin)).authorizationUrl);
    await expect(client.complete({ origin, code: 'c2', state: secondAuth.searchParams.get('state') })).rejects.toMatchObject({
      message: 'ProviderA did not return a supported sign-in token.',
      code: 'TEST_MCP_ERROR',
    });
  });

  it('maps HTTP 400, 401, and 403 on token requests to reconnect errors', async () => {
    for (const status of [400, 401, 403]) {
      const client = makeClient();
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        if (url.endsWith('/register')) return Response.json({ client_id: 'client-err' });
        return new Response('unauthorized', { status });
      }));
      const auth = new URL((await client.start(origin)).authorizationUrl);
      await expect(client.complete({ origin, code: 'c', state: auth.searchParams.get('state') })).rejects.toMatchObject({
        message: 'Connect ProviderA again.',
        code: 'PROVIDER_A_RECONNECT',
        status: 409,
      });
    }
  });

  it('serializes concurrent getAccessToken refresh calls into a single token request', async () => {
    const client = makeClient();
    let refreshCount = 0;
    const wire = vi.fn(async (url, init) => {
      if (url.endsWith('/register')) return Response.json({ client_id: 'client-race' });
      if (init.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return Response.json({ access_token: `fresh-${refreshCount}`, expires_in: 3600 });
      }
      return Response.json({ access_token: 'expiring', refresh_token: 'refresh-race', expires_in: 1 });
    });
    vi.stubGlobal('fetch', wire);

    const auth = new URL((await client.start(origin)).authorizationUrl);
    await client.complete({ origin, code: 'c-race', state: auth.searchParams.get('state') });

    const tokens = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken(),
    ]);
    expect(tokens).toEqual(['fresh-1', 'fresh-1', 'fresh-1']);
    expect(refreshCount).toBe(1);
  });

  it('isolates pending state, generation counters, and tokens across provider instances', async () => {
    const providerA = makeClient({ fileName: 'provider-a.oauth.enc', callbackPath: '/cb/a' });
    const providerB = makeClient({
      fileName: 'provider-b.oauth.enc',
      callbackPath: '/cb/b',
      label: 'ProviderB',
      reconnectMessage: 'Connect ProviderB again.',
      reconnectCode: 'PROVIDER_B_RECONNECT',
      expiredStateMessage: 'ProviderB sign-in expired.',
      expiredStateCode: 'PROVIDER_B_STATE',
    });

    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/register')) return Response.json({ client_id: 'client-iso' });
      return Response.json({ access_token: 'token-b', expires_in: 3600 });
    }));

    const authB = new URL((await providerB.start(origin)).authorizationUrl);
    await providerA.start(origin);
    await providerA.disconnect();

    expect(await providerB.complete({ origin, code: 'ok', state: authB.searchParams.get('state') })).toEqual({ connected: true });
    expect(await providerB.getAccessToken()).toBe('token-b');
    expect(await providerA.status()).toEqual({ connected: false });
    expect(await providerB.status()).toEqual({ connected: true });
  });
});
