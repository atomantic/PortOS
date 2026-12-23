import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const mocks = {
  ensureDir: vi.fn(async () => {}),
  atomicWrite: vi.fn(async () => {}),
  tryReadFile: vi.fn(async () => null),
  fetchWithTimeout: vi.fn(),
  getSelfHost: vi.fn(),
  getHttpsEnabledAtBoot: vi.fn(),
  ensureSecureDir: vi.fn(async () => {}),
  writeSecureJson: vi.fn(async () => {}),
  rm: vi.fn(async () => {}),
  rmdir: vi.fn(async () => {}),
  eraseEvents: vi.fn(async () => ({ deleted: 1 })),
};

vi.mock('../lib/fileCore.js', () => ({
  atomicWrite: (...args) => mocks.atomicWrite(...args),
}));

vi.mock('../lib/fileUtils.js', () => ({
  dataPath: (...parts) => `/tmp/${parts.join('/')}`,
  ensureDir: (...args) => mocks.ensureDir(...args),
  atomicWrite: (...args) => mocks.atomicWrite(...args),
  tryReadFile: (...args) => mocks.tryReadFile(...args),
}));
vi.mock('../lib/secureAuthStore.js', () => ({
  ensureSecureDir: (...args) => mocks.ensureSecureDir(...args),
  writeSecureJson: (...args) => mocks.writeSecureJson(...args),
}));
vi.mock('node:fs/promises', () => ({
  rm: (...args) => mocks.rm(...args),
  rmdir: (...args) => mocks.rmdir(...args),
}));

vi.mock('../lib/fetchWithTimeout.js', () => ({
  fetchWithTimeout: (...args) => mocks.fetchWithTimeout(...args),
}));

vi.mock('./humanActivity.js', () => ({ eraseEvents: (...args) => mocks.eraseEvents(...args) }));

vi.mock('../lib/peer/peerSelfHost.js', () => ({
  getSelfHost: (...args) => mocks.getSelfHost(...args),
}));

vi.mock('../lib/httpsState.js', () => ({
  getHttpsEnabledAtBoot: (...args) => mocks.getHttpsEnabledAtBoot(...args),
}));

import { withLiveRestore, isTokenExpired, withExpiry, getRedirectUri, getAuthStatus, getAccessToken, getAuthUrl, handleCallback, clearAuth, saveCredentials, SPOTIFY_SCOPES } from './spotifyAuth.js';

describe('clearAuth', () => {
  beforeEach(() => vi.clearAllMocks());

  it('removes the grant, derived snapshots, and legacy raw cache idempotently', async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(clearAuth()).resolves.toEqual({ cleared: true, deleted: 1 });
    }
    const files = ['playlists.json', 'liked-songs.json', 'sync-state.json', 'cache/recently-played.json', 'tokens.json']
      .map(file => [`/tmp/spotify/${file}`, { force: true }]);
    expect(mocks.rm.mock.calls).toEqual([...files, ...files]);
    expect(mocks.rmdir).toHaveBeenCalledWith('/tmp/spotify/cache');
    expect(mocks.eraseEvents.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ source: 'spotify', allowResync: false }]));
  });

  it('retains the grant for retry if timeline erasure fails', async () => {
    mocks.eraseEvents.mockRejectedValueOnce(new Error('Storage unavailable'));
    await expect(clearAuth()).rejects.toThrow('Storage unavailable');
    expect(mocks.rm).not.toHaveBeenCalledWith('/tmp/spotify/tokens.json', { force: true });
    await expect(clearAuth()).resolves.toEqual({ cleared: true, deleted: 1 });
  });
});

describe('spotifyAuth pure helpers', () => {
  describe('withExpiry', () => {
    it('stamps an absolute expires_at from expires_in seconds', () => {
      const now = 1_700_000_000_000;
      const tokens = withExpiry({ access_token: 'a', expires_in: 3600 }, now);
      expect(tokens.expires_at).toBe(now + 3600 * 1000);
      expect(tokens.access_token).toBe('a');
    });

    it('sets expires_at to null when expires_in is absent/non-numeric', () => {
      expect(withExpiry({ access_token: 'a' }).expires_at).toBeNull();
      expect(withExpiry({ access_token: 'a', expires_in: 'nope' }).expires_at).toBeNull();
    });
  });

  describe('isTokenExpired', () => {
    const now = 1_700_000_000_000;

    it('is false for a token comfortably before expiry', () => {
      expect(isTokenExpired({ access_token: 'a', expires_at: now + 600_000 }, now)).toBe(false);
    });

    it('is true within the refresh skew window', () => {
      expect(isTokenExpired({ access_token: 'a', expires_at: now + 30_000 }, now, 60_000)).toBe(true);
    });

    it('is true past expiry', () => {
      expect(isTokenExpired({ access_token: 'a', expires_at: now - 1 }, now)).toBe(true);
    });

    it('treats a missing access_token or expires_at as expired', () => {
      expect(isTokenExpired({ expires_at: now + 600_000 }, now)).toBe(true);
      expect(isTokenExpired({ access_token: 'a' }, now)).toBe(true);
      expect(isTokenExpired(null, now)).toBe(true);
    });
  });

  describe('getRedirectUri', () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...savedEnv };
      mocks.getSelfHost.mockReset().mockReturnValue(null);
      mocks.getHttpsEnabledAtBoot.mockReset().mockReturnValue({ value: false });
    });

    it('honors an explicit SPOTIFY_REDIRECT_URI override', () => {
      process.env.SPOTIFY_REDIRECT_URI = 'https://example.test/api/spotify/oauth/callback';
      expect(getRedirectUri()).toBe('https://example.test/api/spotify/oauth/callback');
    });

    it('uses a request origin when the caller supplies the public URL', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';

      expect(getRedirectUri({ origin: 'https://host-example.ts.net:5555/' }))
        .toBe('https://host-example.ts.net:5555/api/spotify/oauth/callback');
    });

    it('builds the callback path from PUBLIC_HOST/PORT otherwise', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      process.env.PUBLIC_HOST = 'myhost';
      process.env.PORT = '5555';
      expect(getRedirectUri()).toBe('http://myhost:5555/api/spotify/oauth/callback');
    });

    it('uses the active Tailscale host and HTTPS state when no override is configured', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';
      mocks.getSelfHost.mockReturnValue('host-example.ts.net');
      mocks.getHttpsEnabledAtBoot.mockReturnValue({ value: true });

      expect(getRedirectUri()).toBe('https://host-example.ts.net:5555/api/spotify/oauth/callback');
    });

    it('uses HTTP for an auto-detected host when HTTPS is disabled', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';
      mocks.getSelfHost.mockReturnValue('host-example.ts.net');
      mocks.getHttpsEnabledAtBoot.mockReturnValue({ value: false });

      expect(getRedirectUri()).toBe('http://host-example.ts.net:5555/api/spotify/oauth/callback');
    });

    it('falls back to localhost when no host is auto-detected', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';
      mocks.getSelfHost.mockReturnValue(null);

      expect(getRedirectUri()).toBe('http://localhost:5555/api/spotify/oauth/callback');
    });

    it('falls back to localhost when certificate metadata has an invalid hostname', () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';
      mocks.getSelfHost.mockReturnValue('undefined.example-tailnet.ts.net');

      expect(getRedirectUri()).toBe('http://localhost:5555/api/spotify/oauth/callback');
    });

    it('surfaces the derived URI in auth status', async () => {
      delete process.env.SPOTIFY_REDIRECT_URI;
      delete process.env.PUBLIC_HOST;
      process.env.PORT = '5555';
      mocks.getSelfHost.mockReturnValue('host-example.ts.net');
      mocks.getHttpsEnabledAtBoot.mockReturnValue({ value: true });

      await expect(getAuthStatus()).resolves.toMatchObject({
        redirectUri: 'https://host-example.ts.net:5555/api/spotify/oauth/callback',
      });
    });
  });
});

describe('getAccessToken', () => {
  afterEach(() => {
    mocks.ensureDir.mockClear();
    mocks.atomicWrite.mockClear();
    mocks.tryReadFile.mockReset().mockResolvedValue(null);
    mocks.fetchWithTimeout.mockReset();
  });

  const expiredTokens = JSON.stringify({ access_token: 'old', refresh_token: 'r1', expires_at: 1, accountId: 'old-account' });
  const credentials = JSON.stringify({ clientId: 'cid', clientSecret: 'secret' });

  // tryReadFile is called per file (tokens.json then credentials.json inside
  // requestToken); route by the requested path.
  const routeReads = () => mocks.tryReadFile.mockImplementation(async (path) => {
    if (String(path).endsWith('tokens.json')) return expiredTokens;
    if (String(path).endsWith('credentials.json')) return credentials;
    return null;
  });

  it('passes a finite timeout to fetchWithTimeout on refresh', async () => {
    routeReads();
    mocks.fetchWithTimeout.mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'fresh', expires_in: 3600 }),
    });

    await getAccessToken();

    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    const timeoutArg = mocks.fetchWithTimeout.mock.calls[0][2];
    expect(Number.isFinite(timeoutArg)).toBe(true);
    expect(timeoutArg).toBeGreaterThan(0);
  });

  it('single-flights concurrent refreshes into one token request', async () => {
    routeReads();
    let resolveFetch;
    mocks.fetchWithTimeout.mockReturnValue(new Promise((res) => { resolveFetch = res; }));

    const p1 = getAccessToken();
    const p2 = getAccessToken();
    // Wait until the shared refresh has actually issued its single fetch before
    // releasing it (both callers await getTokens/getCredentials first).
    while (mocks.fetchWithTimeout.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
    resolveFetch({ ok: true, json: async () => ({ access_token: 'fresh', expires_in: 3600 }) });

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe('fresh');
    expect(t2).toBe('fresh');
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each(['disconnect', 'reconnect'])('discards a pending refresh after %s', async (action) => {
    routeReads();
    mocks.writeSecureJson.mockClear();
    const response = Promise.withResolvers();
    const started = Promise.withResolvers();
    mocks.fetchWithTimeout.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const refresh = getAccessToken();
    await started.promise;
    const expectedWrites = [];
    if (action === 'disconnect') {
      await expect(clearAuth()).resolves.toEqual({ cleared: true, deleted: 1 });
    } else {
      const { url } = await getAuthUrl();
      const state = new URL(url).searchParams.get('state');
      const newTokens = { access_token: 'new-grant', refresh_token: 'new-refresh', expires_in: 3600 };
      mocks.fetchWithTimeout
        .mockResolvedValueOnce({ ok: true, json: async () => newTokens })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ account_id: 'new-account' }) });
      await expect(handleCallback({ code: 'new-code', state })).resolves.toEqual({ success: true });
      expectedWrites.push(['/tmp/spotify/tokens.json', expect.objectContaining({ ...newTokens, accountId: 'new-account' })]);
    }

    response.resolve({ ok: true, json: async () => ({ access_token: 'stale', expires_in: 3600 }) });
    await expect(refresh).resolves.toBeNull();
    expect(mocks.writeSecureJson.mock.calls).toEqual(expectedWrites);
  });

  it('discards a pending refresh when its Spotify app credentials are replaced', async () => {
    routeReads();
    mocks.writeSecureJson.mockClear();
    const response = Promise.withResolvers();
    const started = Promise.withResolvers();
    mocks.fetchWithTimeout.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const refresh = getAccessToken();
    await started.promise;
    const replacement = { clientId: 'new-id', clientSecret: 'new-secret' };
    const { redirectUri } = await saveCredentials(replacement);

    response.resolve({ ok: true, json: async () => ({ access_token: 'stale', expires_in: 3600 }) });
    await expect(refresh).resolves.toBeNull();
    expect(mocks.writeSecureJson.mock.calls).toEqual([['/tmp/spotify/credentials.json', { ...replacement, redirectUri }]]);
  });

  it('clears the single-flight guard so a later refresh can run again', async () => {
    routeReads();
    mocks.fetchWithTimeout
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'fresh', expires_in: 3600 }) });

    await expect(getAccessToken()).rejects.toThrow();
    // Guard released in finally → the next call issues a fresh request.
    await expect(getAccessToken()).resolves.toBe('fresh');
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it('tags a refresh rejected with invalid_grant as an invalid-grant ServerError', async () => {
    routeReads();
    mocks.fetchWithTimeout.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant', error_description: 'Refresh token revoked' }),
    });

    await expect(getAccessToken()).rejects.toMatchObject({
      message: 'Spotify rejected the saved authorization — reconnect Spotify.',
      code: 'INVALID_GRANT',
      status: 400,
      context: { isInvalidGrant: true },
    });
  });

  it('preserves underlying error text and status for network timeout', async () => {
    routeReads();
    mocks.fetchWithTimeout.mockRejectedValue(new Error('connection timed out'));

    await expect(getAccessToken()).rejects.toThrow('connection timed out');
  });
});

describe('handleCallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchWithTimeout.mockReset();
  });

  it.each([
    ['same account', { accountId: 'profile-account' }, false],
    ['different account', { accountId: 'old-account' }, true],
    ['same legacy account', {}, false],
    ['different legacy account', { access_token: 'other' }, true],
    ['legacy disconnect with residual history', null, true],
  ])('handles %s without mixing listening histories', async (_name, previous, erases) => {
    const oldTokens = previous ? { access_token: 'old', expires_at: Date.now() + 120_000, ...previous } : {};
    mocks.tryReadFile.mockImplementation(async path => JSON.stringify(path.endsWith('credentials.json')
      ? { clientId: 'cid', clientSecret: 'secret' }
      : oldTokens));
    mocks.fetchWithTimeout.mockImplementation(async (url, options) => {
      if (url.endsWith('/api/token')) return { ok: true, json: async () => ({ access_token: 'new-grant', expires_in: 3600 }) };
      expect(url).toBe('https://api.spotify.com/v1/me');
      const accountId = options.headers.Authorization === 'Bearer other' ? 'old-account' : 'profile-account';
      return { ok: true, json: async () => ({ account_id: accountId, id: 'unused-user-id' }) };
    });
    const { url } = await getAuthUrl();
    const state = new URL(url).searchParams.get('state');
    await expect(handleCallback({ code: 'new-code', state })).resolves.toEqual({ success: true });
    for (const file of ['playlists.json', 'sync-state.json']) {
      expect(mocks.rm.mock.calls.some(([path]) => path.endsWith(file))).toBe(erases);
    }
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/spotify/liked-songs.json', { force: true });
    expect(mocks.eraseEvents.mock.calls).toEqual(erases ? [[{ source: 'spotify', allowResync: true }]] : []);
    expect(mocks.writeSecureJson).toHaveBeenCalledWith('/tmp/spotify/tokens.json', expect.objectContaining({
      access_token: 'new-grant', accountId: 'profile-account',
    }));
  });

  it('refuses an authorization started before disconnect', async () => {
    const { url } = await getAuthUrl();
    const state = new URL(url).searchParams.get('state');
    await clearAuth();
    await expect(handleCallback({ code: 'stale-code', state })).resolves.toMatchObject({
      error: expect.stringMatching(/OAuth state/),
    });
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('requests playlist scopes for the expanded Brain integration', () => {
    expect(SPOTIFY_SCOPES).toEqual([
      'user-read-recently-played',
      'playlist-read-private',
      'playlist-read-collaborative',
      'user-library-read',
    ]);
  });

  it('refuses a replay during and after the first callback', async () => {
    mocks.tryReadFile.mockImplementation(async (path) => (
      String(path).endsWith('credentials.json')
        ? JSON.stringify({ clientId: 'cid', clientSecret: 'secret' })
        : null
    ));
    const url = new URL((await getAuthUrl({ origin: 'https://example.test' })).url);
    const state = url.searchParams.get('state');
    let resolveFetch;
    mocks.fetchWithTimeout
      .mockReturnValueOnce(new Promise((resolve) => { resolveFetch = resolve; }))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'legacy-profile-id' }) });

    const callback = { code: 'one-time-code', state };
    const first = handleCallback(callback);
    const refusal = { error: expect.stringMatching(/OAuth state/) };
    await expect(handleCallback(callback)).resolves.toEqual(refusal);
    resolveFetch({ ok: true, json: async () => ({ access_token: 'fresh', refresh_token: 'refresh', expires_in: 3600 }) });

    await expect(first).resolves.toEqual({ success: true });
    await expect(handleCallback(callback)).resolves.toEqual(refusal);
    await expect(handleCallback({ ...callback, state: 'z'.repeat(32) })).resolves.toEqual(refusal);
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(2);
    const [, options] = mocks.fetchWithTimeout.mock.calls[0];
    expect(new URLSearchParams(options.body).get('redirect_uri')).toBe(url.searchParams.get('redirect_uri'));
  });
});

describe('spotifyAuth withLiveRestore', () => {
  beforeEach(() => vi.clearAllMocks());

  it('holds auth writes for the transfer and invalidates pre-restore OAuth state', async () => {
    mocks.tryReadFile.mockImplementation(async (path) => (
      String(path).endsWith('credentials.json') ? JSON.stringify({ clientId: 'cid', clientSecret: 'secret' }) : null
    ));
    const { url } = await getAuthUrl({ origin: 'https://example.test' });
    const state = new URL(url).searchParams.get('state');

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const restoring = withLiveRestore(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    const clearing = clearAuth();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.rm).not.toHaveBeenCalled();

    release.resolve();
    await Promise.all([restoring, clearing]);
    expect(mocks.rm).toHaveBeenCalled();

    // The state was issued before the restore advanced the generation.
    await expect(handleCallback({ code: 'c', state })).resolves.toEqual({ error: expect.stringMatching(/OAuth state/) });
  });

  it('advances the generation and releases the lock when the restore throws', async () => {
    await expect(withLiveRestore(async () => { throw new Error('transfer failed'); })).rejects.toThrow('transfer failed');
    await expect(saveCredentials({ clientId: 'a', clientSecret: 'b' })).resolves.toMatchObject({ hasCredentials: true });
  });
});
