/**
 * The key each local model server PortOS launched is running with, one owner-only file per server.
 *
 * A file exists from the moment PortOS launches a keyed server until PortOS stops it, so a missing file
 * means "send nothing": a server still running under an older launch line, or one the user started.
 * A `<server>.address` file records `host:port` for a server whose port the user can change.
 * The files sit under `data/cache/`, which backups exclude and peer sync never reads.
 */

import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './fileCore.js';
import { PATHS } from './paths.js';
import { PORTS } from './ports.js';

// The servers that check a Bearer key, by their loopback port. `null`: the port recorded at launch.
const BEARER_PORTS = Object.freeze({ mkserve: PORTS.MKSERVE, omlx: PORTS.OMLX, mtplx: null });

export const localServerKeyPath = (server) => join(PATHS.data, 'cache', 'local-server-keys', server);
const addressPath = (server) => `${localServerKeyPath(server)}.address`;
const OWNER_ONLY = { mode: 0o600, dirMode: 0o700 };

export async function publishLocalServerKey(server, key, address = null) {
  if (address) await atomicWrite(addressPath(server), address, OWNER_ONLY);
  await atomicWrite(localServerKeyPath(server), key, OWNER_ONLY);
}

export const clearLocalServerKey = (server) => Promise.all(
  [localServerKeyPath(server), addressPath(server)].map((path) => rm(path, { force: true })),
);

// Synchronous because spawn environments are composed synchronously.
function readStateFile(path, server) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') console.log(`⚠️ Could not read the ${server} server key state (${error.code})`);
    return '';
  }
}

/** `''` when PortOS holds no key for `server`. */
export const readLocalServerKey = (server) => readStateFile(localServerKeyPath(server), server);

/** The `host:port` PortOS launched `server` on, or `''`. */
export const readLocalServerAddress = (server) => readStateFile(addressPath(server), server);

/** The key to send with a request to `url`, or `''` for every address but a keyed server PortOS launched. */
export function localServerKeyForUrl(url) {
  if (typeof url !== 'string' && !(url instanceof URL)) return '';
  if (!URL.canParse(url)) return '';
  const { protocol, hostname, port } = new URL(url);
  if (protocol !== 'http:' || (hostname !== '127.0.0.1' && hostname !== 'localhost')) return '';
  const server = Object.keys(BEARER_PORTS).find((id) => port !== ''
    && port === String(BEARER_PORTS[id] ?? readLocalServerAddress(id).split(':').pop()));
  return server ? readLocalServerKey(server) : '';
}

/**
 * Make every in-process `fetch` to a keyed server carry its key, so no caller (chat, streaming, model
 * lists, probes, benchmarks, warmups) has to. It replaces any credential the caller set for that address:
 * the server accepts only its own key, and a provider's placeholder would be refused.
 */
export function installLocalServerKeyFetch(target = globalThis) {
  const send = target.fetch;
  target.fetch = function fetchWithLocalServerKey(input, init) {
    const key = localServerKeyForUrl(input instanceof Request ? input.url : input);
    if (!key) return send(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('authorization', `Bearer ${key}`);
    headers.delete('x-api-key');
    return send(input, { ...init, headers });
  };
}

function keyedOpencodeConfig(content) {
  // Only PortOS composes this string, so a value it cannot parse names no server.
  let config;
  try { config = JSON.parse(content); } catch { return content; }
  let changed = false;
  for (const entry of Object.values(config?.provider || {})) {
    const key = localServerKeyForUrl(entry?.options?.baseURL);
    if (!key) continue;
    entry.options.apiKey = key;
    changed = true;
  }
  return changed ? JSON.stringify(config) : content;
}

// Which variable each program reads its key from, by the variable that carries the address.
const ENV_CREDENTIALS = [
  ['ANTHROPIC_BASE_URL', ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']],
  ['OPENAI_BASE_URL', ['OPENAI_API_KEY']],
  ['PORTOS_PI_ENDPOINT_BASE_URL', ['PORTOS_PI_ENDPOINT_API_KEY']],
];

/** `env` with the key added for each keyed server a spawned program is pointed at. */
export function withLocalServerKeyEnv(env) {
  const next = { ...env };
  if (next.OPENCODE_CONFIG_CONTENT) next.OPENCODE_CONFIG_CONTENT = keyedOpencodeConfig(next.OPENCODE_CONFIG_CONTENT);
  for (const [address, names] of ENV_CREDENTIALS) {
    const key = localServerKeyForUrl(next[address]);
    if (key) for (const name of names) next[name] = key;
  }
  return next;
}
