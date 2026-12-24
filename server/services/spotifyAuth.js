/**
 * Spotify OAuth (#2152) — authorization-code flow with refresh tokens for the
 * machine-local Spotify listening-history ingestion (see spotifySync.js).
 *
 * Design constraints:
 *
 * - **Zero new dependencies.** Spotify has no first-party Node SDK we need — the
 *   token exchange is two `fetch` POSTs to `accounts.spotify.com`, so we own the
 *   ~40 lines rather than pull a library (per the dependency policy). Node ≥18
 *   `fetch` is built in.
 * - **Confidential client.** The user creates their own Spotify developer app and
 *   pastes the client id/secret (stored under `data/spotify/`, mirroring
 *   `data/calendar/google-auth/`). We authenticate the token endpoint with HTTP
 *   Basic (`client_secret_basic`) — no PKCE needed for a server-side secret.
 * - **Machine-local.** Credentials + tokens live in `data/spotify/` JSON files,
 *   never federated. Derived `media.listen` events land in the machine-local
 *   `human_activity_events` table.
 * - **No cold-bootstrap side effects.** Nothing here runs at module load; the
 *   first token exchange only happens when the user completes the OAuth flow.
 *
 * The pure helpers (`isTokenExpired`, `withExpiry`, `getRedirectUri`) are exported
 * and unit-tested without any network or filesystem access.
 */
import { dataPath, tryReadFile } from '../lib/fileUtils.js';
import { rm, rmdir } from 'node:fs/promises';
import { ensureSecureDir, writeSecureJson } from '../lib/secureAuthStore.js';
import { ServerError } from '../lib/errorHandler.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { getSelfHost } from '../lib/peer/peerSelfHost.js';
import { getHttpsEnabledAtBoot } from '../lib/httpsState.js';
import { createOAuthStateStore, INVALID_OAUTH_STATE_MESSAGE } from '../lib/oauthState.js';
import { createMutex } from '../lib/asyncMutex.js';
import { PORTS } from '../lib/ports.js';
import { fetchSpotifyJson, SPOTIFY_API_BASE } from './spotify/api.js';

// Cap on each token-endpoint round-trip so a hung accounts.spotify.com can't
// stall an OAuth callback or a history-sync refresh indefinitely.
const TOKEN_TIMEOUT_MS = 15000;

const AUTH_DIR = dataPath('spotify');
const CREDENTIALS_FILE = dataPath('spotify', 'credentials.json');
const TOKENS_FILE = dataPath('spotify', 'tokens.json');
const PLAYLISTS_FILE = dataPath('spotify', 'playlists.json');
export const SPOTIFY_SYNC_STATE_FILE = dataPath('spotify', 'sync-state.json');
export const SPOTIFY_LIKED_SONGS_FILE = dataPath('spotify', 'liked-songs.json');
export const SPOTIFY_LIBRARY_SCOPE = 'user-library-read';
const LEGACY_CACHE_DIR = dataPath('spotify', 'cache');
const LEGACY_CACHE_FILE = dataPath('spotify', 'cache', 'recently-played.json');

// These are the minimal read-only scopes for history ingestion plus the
// playlist reference library. (`user-read-playback-state` would enable a
// future live "now playing" feature, so it remains out of scope.)
export const SPOTIFY_SCOPES = [
  'user-read-recently-played',
  'playlist-read-private',
  'playlist-read-collaborative',
  SPOTIFY_LIBRARY_SCOPE,
];

const ACCOUNTS_BASE = 'https://accounts.spotify.com';
const oauthState = createOAuthStateStore();
const withAuthLock = createMutex();
let authGeneration = 0;
let refreshPromise = null;

// Called under the auth lock after credentials or tokens change on disk.
function advanceAuthGeneration() {
  authGeneration += 1;
  refreshPromise = null;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests — no network, no filesystem).
// ---------------------------------------------------------------------------

/**
 * The redirect URI registered in the user's Spotify developer app. Mirrors
 * googleAuth's env-driven constant so it stays stable across the auth-url and
 * callback round-trip. Surfaced in the auth status so the user can copy the
 * exact string into the Spotify dashboard (it must match byte-for-byte).
 * An explicit request origin takes precedence over machine metadata so remote
 * Tailscale HTTPS users see the same callback URI the browser will use.
 */
export function getRedirectUri({ origin } = {}) {
  if (process.env.SPOTIFY_REDIRECT_URI) return process.env.SPOTIFY_REDIRECT_URI;
  const port = process.env.PORT || PORTS.API;
  if (origin) return `${origin.replace(/\/$/, '')}/api/spotify/oauth/callback`;
  if (process.env.PUBLIC_HOST) {
    return `http://${process.env.PUBLIC_HOST}:${port}/api/spotify/oauth/callback`;
  }
  const detectedHost = getSelfHost();
  const host = detectedHost && !/^(undefined|null)\b/i.test(detectedHost) ? detectedHost : null;
  if (!host) return `http://localhost:${port}/api/spotify/oauth/callback`;
  const scheme = getHttpsEnabledAtBoot().value ? 'https' : 'http';
  return `${scheme}://${host}:${port}/api/spotify/oauth/callback`;
}

/**
 * Stamp an absolute `expires_at` (epoch ms) onto a raw Spotify token response so
 * `isTokenExpired` can decide when to refresh. `expires_in` is seconds-from-now.
 */
export function withExpiry(tokens, now = Date.now()) {
  const expiresIn = Number(tokens?.expires_in);
  return {
    ...tokens,
    expires_at: Number.isFinite(expiresIn) ? now + expiresIn * 1000 : null,
  };
}

/**
 * True when the access token is missing or within `skewMs` of its expiry (so a
 * caller refreshes proactively). An unknown `expires_at` counts as expired — we
 * refresh rather than gamble on a stale token. `null`/absent token ⇒ expired.
 */
export function isTokenExpired(tokens, now = Date.now(), skewMs = 60000) {
  if (!tokens?.access_token) return true;
  if (!Number.isFinite(tokens?.expires_at)) return true;
  return now >= tokens.expires_at - skewMs;
}

// ---------------------------------------------------------------------------
// Credentials + tokens (machine-local files under data/spotify/).
// ---------------------------------------------------------------------------

async function ensureAuthDir() {
  await ensureSecureDir(AUTH_DIR);
}

export async function getCredentials() {
  await ensureAuthDir();
  const raw = await tryReadFile(CREDENTIALS_FILE);
  if (!raw) return null;
  return JSON.parse(raw);
}

export async function saveCredentials({ clientId, clientSecret }, options = {}) {
  return withAuthLock(async () => {
    await ensureAuthDir();
    const credentials = { clientId, clientSecret, redirectUri: getRedirectUri(options) };
    await writeSecureJson(CREDENTIALS_FILE, credentials);
    advanceAuthGeneration();
    console.log('🎧 Spotify OAuth credentials saved');
    return { hasCredentials: true, redirectUri: credentials.redirectUri };
  });
}

export async function getTokens() {
  await ensureAuthDir();
  const raw = await tryReadFile(TOKENS_FILE);
  if (!raw) return null;
  return JSON.parse(raw);
}

async function saveTokens(tokens) {
  await ensureAuthDir();
  await writeSecureJson(TOKENS_FILE, tokens);
}

// Runs under the auth lock, before publishing a new grant or completing disconnect.
// `allowResync` is for an account switch: the new account's recent plays still sync.
async function eraseSpotifyAccountData({ allowResync = false } = {}) {
  for (const path of [PLAYLISTS_FILE, SPOTIFY_LIKED_SONGS_FILE, SPOTIFY_SYNC_STATE_FILE, LEGACY_CACHE_FILE]) {
    await rm(path, { force: true });
  }
  await rmdir(LEGACY_CACHE_DIR).catch((error) => {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') throw error;
  });
  const { eraseEvents } = await import('./humanActivity.js');
  const { deleted, days } = await eraseEvents({ source: 'spotify', allowResync });
  try {
    if (days?.length) {
      const { refreshDigestsAfterErase } = await import('./activityDigest.js');
      await refreshDigestsAfterErase(days);
    }
  } finally {
    // The erasure stamp stops a paired machine's older copy from restoring the taste evidence.
    // Also after a failed refresh: a retry erases no events, so it would keep the saved prompts.
    const { aggregateTwinEvidence } = await import('./twinEnrichment.js');
    await aggregateTwinEvidence({ erased: true, deleted });
  }
  return { deleted };
}

export async function clearAuth() {
  return withAuthLock(async () => {
    const { deleted } = await eraseSpotifyAccountData();
    await rm(TOKENS_FILE, { force: true });
    advanceAuthGeneration();
    console.log('🎧 Spotify OAuth tokens cleared');
    return { cleared: true, deleted };
  });
}

// ---------------------------------------------------------------------------
// OAuth flow (side-effecting — network via fetch).
// ---------------------------------------------------------------------------

// Exchange with the Spotify token endpoint. `.json()` failures are caught inline
// (a non-JSON error body must not mask the real HTTP status).
async function requestToken(params) {
  const credentials = await getCredentials();
  if (!credentials?.clientId) {
    throw new ServerError('No Spotify OAuth credentials configured', { status: 400 });
  }
  const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64');
  const res = await fetchWithTimeout(`${ACCOUNTS_BASE}/api/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  }, TOKEN_TIMEOUT_MS);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errorBody = json.error_description || json.error || res.status;
    const isInvalidGrant = json.error === 'invalid_grant'
      || (typeof errorBody === 'string' && errorBody.toLowerCase().includes('invalid_grant'));
    const message = isInvalidGrant
      ? 'Spotify rejected the saved authorization — reconnect Spotify.'
      : `Spotify token request failed: ${errorBody}`;
    throw new ServerError(message, {
      status: 400,
      code: isInvalidGrant ? 'INVALID_GRANT' : undefined,
      context: { isInvalidGrant },
    });
  }
  return json;
}

export async function getAuthUrl(options = {}) {
  const generation = authGeneration;
  const credentials = await getCredentials();
  if (!credentials?.clientId) {
    throw new ServerError('No Spotify OAuth credentials configured', { status: 400 });
  }
  const redirectUri = getRedirectUri(options);
  const params = new URLSearchParams({
    client_id: credentials.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    state: oauthState.issue({ redirectUri, generation }),
    scope: SPOTIFY_SCOPES.join(' '),
    show_dialog: 'false',
  });
  return { url: `${ACCOUNTS_BASE}/authorize?${params.toString()}` };
}

async function getSpotifyAccountId(accessToken) {
  const profile = await fetchSpotifyJson(`${SPOTIFY_API_BASE}/me`, accessToken);
  // account_id is stable for the lifetime of the account. Older responses
  // expose only id.
  const accountId = profile.account_id || profile.id;
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new ServerError('Spotify returned no account identity', { status: 502 });
  }
  return accountId;
}

async function getPreviousAccountId(tokens) {
  if (tokens?.accountId) return tokens.accountId;
  if (!tokens?.access_token && !tokens?.refresh_token) return null;
  try {
    const accessToken = await getAccessToken();
    return accessToken ? await getSpotifyAccountId(accessToken) : null;
  } catch (error) {
    // A revoked legacy grant cannot establish ownership of its local data.
    if (error?.code === 'INVALID_GRANT' || error?.spotifyStatus === 401) return null;
    throw error;
  }
}

export async function handleCallback({ code, state, error }) {
  const pending = oauthState.consume(state);
  if (!pending || pending.generation !== authGeneration) return { error: INVALID_OAUTH_STATE_MESSAGE };
  if (error || !code) return { error: error || 'Missing authorization code' };

  const { generation } = pending;
  const tokens = await requestToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
  });
  if (generation !== authGeneration) return { error: INVALID_OAUTH_STATE_MESSAGE };
  if (!tokens.access_token) throw new ServerError('Spotify returned no access token', { status: 502 });
  const accountId = await getSpotifyAccountId(tokens.access_token);
  if (generation !== authGeneration) return { error: INVALID_OAUTH_STATE_MESSAGE };
  const previousTokens = await getTokens();
  const previousAccountId = await getPreviousAccountId(previousTokens);
  return withAuthLock(async () => {
    if (generation !== authGeneration) return { error: INVALID_OAUTH_STATE_MESSAGE };
    if (previousTokens && previousAccountId !== accountId) {
      await eraseSpotifyAccountData({ allowResync: true });
    } else {
      // Reauthorize the saved library against the new grant's scopes.
      await rm(SPOTIFY_LIKED_SONGS_FILE, { force: true });
    }
    await saveTokens({ ...withExpiry(tokens), accountId });
    advanceAuthGeneration();
    console.log('🎧 Spotify OAuth callback processed, tokens stored');
    return { success: true };
  });
}

async function refreshAccessToken(tokens, generation) {
  const refreshed = await requestToken({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
  });
  return withAuthLock(async () => {
    // The network request may have outlived a credential or grant change.
    if (generation !== authGeneration) return null;
    const merged = withExpiry({ ...tokens, ...refreshed });
    if (!refreshed.refresh_token) merged.refresh_token = tokens.refresh_token;
    await saveTokens(merged);
    console.log('🎧 Spotify OAuth access token refreshed');
    return merged.access_token;
  });
}

/**
 * Return a valid access token, refreshing via the stored refresh token when the
 * current one is expired/near-expiry. Returns `null` when the user hasn't
 * connected (no tokens) or the grant is unrecoverable (no refresh token) — the
 * caller surfaces a "connect in Settings" prompt rather than throwing.
 *
 * Spotify may OMIT `refresh_token` from a refresh response (it stays valid), so
 * the existing refresh token is preserved when the response doesn't carry one.
 *
 * Concurrent callers that all find the token expired share ONE refresh via the
 * module-level `refreshPromise` (single-flight), so the grant is rotated once.
 */
export async function getAccessToken() {
  const { accessToken } = await withAuthLock(async () => {
    const tokens = await getTokens();
    if (!tokens?.access_token && !tokens?.refresh_token) return { accessToken: null };
    if (!isTokenExpired(tokens)) return { accessToken: tokens.access_token };
    if (!tokens?.refresh_token) return { accessToken: null };

    if (!refreshPromise) {
      const pending = refreshAccessToken(tokens, authGeneration).finally(() => {
        if (refreshPromise === pending) refreshPromise = null;
      });
      refreshPromise = pending;
    }
    // Release the lock before awaiting the refresh, which needs it to commit.
    return { accessToken: refreshPromise };
  });
  return accessToken;
}

export async function getAuthStatus(options = {}) {
  const credentials = await getCredentials();
  const tokens = await getTokens();
  return {
    hasCredentials: !!credentials?.clientId,
    hasTokens: !!(tokens?.access_token || tokens?.refresh_token),
    expiresAt: Number.isFinite(tokens?.expires_at) ? new Date(tokens.expires_at).toISOString() : null,
    scope: tokens?.scope || null,
    redirectUri: getRedirectUri(options),
  };
}

export function getSpotifyAuthGeneration() {
  return authGeneration;
}

export async function getSpotifyLibraryGrant() {
  const generation = authGeneration;
  const tokens = await getTokens();
  if (!String(tokens?.scope || '').split(/\s+/).includes(SPOTIFY_LIBRARY_SCOPE)) return null;
  const accessToken = await getAccessToken();
  return accessToken && generation === authGeneration ? { accessToken, generation } : null;
}

/** Commit derived data only while the grant that authorized it is still current. */
export function commitSpotifyGrantWrite(generation, write) {
  return withAuthLock(async () => {
    if (generation !== authGeneration) return false;
    await write();
    return true;
  });
}
