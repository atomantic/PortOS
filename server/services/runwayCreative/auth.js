/** Dynamic registration + PKCE for the fixed Runway Creative authorization server. */
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { z } from '../../lib/schema/index.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { atomicWrite, ensureDir, PATHS, tryReadFileStrict, unlinkGuarded } from '../../lib/fileUtils.js';
import { createOAuthStateStore } from '../../lib/oauthState.js';
import { readResponseJson } from '../../lib/readResponseJson.js';
import { decryptValue, encryptValue, ensureVaultKey } from '../../lib/vaultCrypto.js';
import { RUNWAY_CREATIVE_ORIGIN, RUNWAY_CREATIVE_RESOURCE, RUNWAY_CREATIVE_SCOPE, creativeError } from './client.js';

const file = join(PATHS.settings, 'runway-creative.oauth.enc');
const callbackPath = '/media/runway';
const pending = createOAuthStateStore();
const serialize = createFileWriteQueue();
let generation = 0;
const credentialSchema = z.object({ clientId: z.string().min(1), accessToken: z.string().min(1), refreshToken: z.string().min(1).nullable(), expiresAt: z.number().nullable() });

const reconnect = () => creativeError('Connect your Runway Creative workspace again.', 'RUNWAY_CREATIVE_RECONNECT', 409);

async function post(path, data, contentType) {
  const response = await fetchWithTimeout(`${RUNWAY_CREATIVE_ORIGIN}${path}`, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': contentType }, body: data,
  }, 15_000).catch(() => { throw creativeError('Could not reach Runway to sign in.'); });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (path === '/token' && [400, 401, 403].includes(response.status)) throw reconnect();
    throw creativeError(`Runway sign-in returned HTTP ${response.status}.`);
  }
  return readResponseJson(response);
}

function credential(clientId, token, previous = null) {
  const parsed = credentialSchema.safeParse({
    clientId,
    accessToken: token?.access_token,
    refreshToken: token?.refresh_token ?? previous?.refreshToken ?? null,
    expiresAt: Number.isFinite(token?.expires_in) && token.expires_in > 0 ? Date.now() + token.expires_in * 1000 : null,
  });
  if (!parsed.success || (token.token_type != null && (typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer'))) {
    throw creativeError('Runway did not return a supported sign-in token.');
  }
  return parsed.data;
}

async function load() {
  const { ok, value } = await tryReadFileStrict(file);
  if (!ok) throw creativeError('Could not read the local Runway connection.');
  if (value == null) return null;
  try { return credentialSchema.parse(JSON.parse(decryptValue(value))); }
  catch { throw reconnect(); }
}

async function save(value) {
  await ensureVaultKey();
  await ensureDir(PATHS.settings);
  await atomicWrite(file, encryptValue(JSON.stringify(value)), { mode: 0o600 });
}

export async function startRunwayCreativeAuth(origin) {
  const attempt = ++generation;
  const redirectUri = new URL(callbackPath, origin).href;
  const { client_id: clientId } = await post('/register', JSON.stringify({
    client_name: 'PortOS', redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  }), 'application/json') || {};
  if (typeof clientId !== 'string' || !clientId) throw creativeError('Runway did not register PortOS.');
  const verifier = randomBytes(32).toString('base64url');
  const state = pending.issue({ generation: attempt, redirectUri, clientId, verifier });
  const url = new URL('/authorize', RUNWAY_CREATIVE_ORIGIN);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    scope: RUNWAY_CREATIVE_SCOPE, resource: RUNWAY_CREATIVE_RESOURCE,
  }).toString();
  return { authorizationUrl: url.href };
}

export async function completeRunwayCreativeAuth({ code, state, origin }) {
  const entry = pending.consume(state);
  if (!entry || entry.redirectUri !== new URL(callbackPath, origin).href || entry.generation !== generation) {
    throw creativeError('This Runway sign-in expired. Start again from Media Gen.', 'RUNWAY_CREATIVE_STATE', 400);
  }
  const token = await post('/token', new URLSearchParams({
    client_id: entry.clientId, code, code_verifier: entry.verifier, redirect_uri: entry.redirectUri,
    grant_type: 'authorization_code', resource: RUNWAY_CREATIVE_RESOURCE,
  }), 'application/x-www-form-urlencoded');
  return serialize(async () => {
    if (entry.generation !== generation) throw reconnect();
    await save(credential(entry.clientId, token));
    return { connected: true };
  });
}

export async function runwayCreativeStatus() {
  const stored = await load();
  return { connected: !!stored && (!!stored.refreshToken || stored.expiresAt === null || stored.expiresAt > Date.now()) };
}

export const getRunwayCreativeAccessToken = () => serialize(async () => {
  const stored = await load();
  if (!stored) throw reconnect();
  if (stored.expiresAt === null || stored.expiresAt > Date.now() + 30_000) return stored.accessToken;
  if (!stored.refreshToken) throw reconnect();
  const token = await post('/token', new URLSearchParams({
    client_id: stored.clientId, refresh_token: stored.refreshToken,
    grant_type: 'refresh_token', resource: RUNWAY_CREATIVE_RESOURCE,
  }), 'application/x-www-form-urlencoded');
  const fresh = credential(stored.clientId, token, stored);
  await save(fresh);
  return fresh.accessToken;
});

export function disconnectRunwayCreativeAuth() {
  ++generation;
  return serialize(async () => {
    await unlinkGuarded(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    return { connected: false };
  });
}
