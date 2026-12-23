/** Parameterized dynamic registration + PKCE OAuth client factory for Streamable MCP servers. */
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fetchWithTimeout } from './fetchWithTimeout.js';
import { atomicWrite, ensureDir, PATHS, tryReadFileStrict, unlinkGuarded } from './fileUtils.js';
import { createFileWriteQueue } from './fileWriteQueue.js';
import { createOAuthStateStore } from './oauthState.js';
import { readResponseJson } from './readResponseJson.js';
import { z } from './schema/index.js';
import { decryptValue, encryptValue, ensureVaultKey } from './vaultCrypto.js';

const credentialSchema = z.object({
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable(),
  expiresAt: z.number().nullable(),
});

export function createMcpOAuthClient({
  fileName,
  callbackPath,
  authServer,
  registerPath = '/register',
  authorizePath = '/authorize',
  tokenPath = '/token',
  resource,
  scope,
  scopeOnRegister = false,
  scopeOnRefresh = false,
  error,
  label,
  reconnectMessage,
  reconnectCode,
  expiredStateMessage,
  expiredStateCode,
}) {
  const file = join(PATHS.settings, fileName);
  const pending = createOAuthStateStore();
  const serialize = createFileWriteQueue();
  let generation = 0;

  const reconnect = () => error(reconnectMessage, reconnectCode, 409);

  async function post(path, data, contentType) {
    const response = await fetchWithTimeout(`${authServer}${path}`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': contentType }, body: data,
    }, 15_000).catch(() => { throw error(`Could not reach ${label} to sign in.`); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (path === tokenPath && [400, 401, 403].includes(response.status)) throw reconnect();
      throw error(`${label} sign-in returned HTTP ${response.status}.`);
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
      throw error(`${label} did not return a supported sign-in token.`);
    }
    return parsed.data;
  }

  async function load() {
    const { ok, value } = await tryReadFileStrict(file);
    if (!ok) throw error(`Could not read the local ${label} connection.`);
    if (value == null) return null;
    try { return credentialSchema.parse(JSON.parse(decryptValue(value))); }
    catch { throw reconnect(); }
  }

  async function save(value) {
    await ensureVaultKey();
    await ensureDir(PATHS.settings);
    await atomicWrite(file, encryptValue(JSON.stringify(value)), { mode: 0o600 });
  }

  async function start(origin) {
    const attempt = ++generation;
    const redirectUri = new URL(callbackPath, origin).href;
    const { client_id: clientId } = await post(registerPath, JSON.stringify({
      client_name: 'PortOS', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
      ...(scopeOnRegister ? { scope } : {}),
    }), 'application/json') || {};
    if (typeof clientId !== 'string' || !clientId) throw error(`${label} did not register PortOS.`);
    const verifier = randomBytes(32).toString('base64url');
    const state = pending.issue({ generation: attempt, redirectUri, clientId, verifier });
    const url = new URL(`${authServer}${authorizePath}`);
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      scope, resource,
    }).toString();
    return { authorizationUrl: url.href };
  }

  async function complete({ code, state, origin }) {
    const entry = pending.consume(state);
    if (!entry || entry.redirectUri !== new URL(callbackPath, origin).href || entry.generation !== generation) {
      throw error(expiredStateMessage, expiredStateCode, 400);
    }
    const token = await post(tokenPath, new URLSearchParams({
      client_id: entry.clientId, code, code_verifier: entry.verifier, redirect_uri: entry.redirectUri,
      grant_type: 'authorization_code', resource,
    }), 'application/x-www-form-urlencoded');
    return serialize(async () => {
      if (entry.generation !== generation) throw reconnect();
      await save(credential(entry.clientId, token));
      return { connected: true };
    });
  }

  async function status() {
    const stored = await load();
    return { connected: !!stored && (!!stored.refreshToken || stored.expiresAt === null || stored.expiresAt > Date.now()) };
  }

  const getAccessToken = () => serialize(async () => {
    const stored = await load();
    if (!stored) throw reconnect();
    if (stored.expiresAt === null || stored.expiresAt > Date.now() + 30_000) return stored.accessToken;
    if (!stored.refreshToken) throw reconnect();
    const token = await post(tokenPath, new URLSearchParams({
      client_id: stored.clientId,
      ...(scopeOnRefresh ? { scope } : {}),
      refresh_token: stored.refreshToken,
      grant_type: 'refresh_token',
      resource,
    }), 'application/x-www-form-urlencoded');
    const fresh = credential(stored.clientId, token, stored);
    await save(fresh);
    return fresh.accessToken;
  });

  function disconnect() {
    ++generation;
    return serialize(async () => {
      await unlinkGuarded(file).catch((err) => { if (err.code !== 'ENOENT') throw err; });
      return { connected: false };
    });
  }

  return { start, complete, status, getAccessToken, disconnect };
}
