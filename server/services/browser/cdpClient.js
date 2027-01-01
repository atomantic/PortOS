/**
 * Browser CDP client base layer: persisted browser config (with its mtime
 * cache), endpoint resolution, the shared CDP HTTP helper, page listing and the
 * WebSocket command session. Sits below browserService.js (the facade) and the
 * browser/ submodules so none of them import the facade back.
 */
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../../lib/runtimeEnv.js';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ensureDir, safeJSONParse, PATHS, readJSONFileStrict, unreadableStoreError, atomicWrite } from '../../lib/fileUtils.js';
import { PORTS } from '../../lib/ports.js';
import { normalizeBrowserConfig } from '../../lib/browserConfig.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { ServerError } from '../../lib/errorHandler.js';
import { readResponseJson } from '../../lib/readResponseJson.js';
import { runtimeUpdateEvents } from '../runtimeUpdateEvents.js';

export const HEALTH_TIMEOUT_MS = 3000;
export const NAVIGATE_TIMEOUT_MS = 10000;
const CDP_DEFAULT_TIMEOUT_MS = 10000;
export const CDP_EVALUATE_TIMEOUT_MS = 60000;


const CONFIG_FILE = join(PATHS.data, 'browser-config.json');

export const browserEvents = new EventEmitter();

const DEFAULT_PROFILE_DIR = PATHS.browserProfile;
export const DEFAULT_DOWNLOAD_DIR = PATHS.browserDownloads;

const DEFAULT_CONFIG = {
  cdpPort: PORTS.CDP,
  cdpHost: process.env.CDP_HOST || '127.0.0.1',
  healthPort: PORTS.CDP_HEALTH,
  // Default HEADED — the managed CDP browser is meant to be visible (see
  // browser/server.js, which already launches headed unless `headless === true`).
  // Keeping this fallback headed matches that and the shipped seed.
  headless: false,
  userDataDir: DEFAULT_PROFILE_DIR,
  downloadDir: DEFAULT_DOWNLOAD_DIR
};

/**
 * The sidecar binds the ports ecosystem.config.cjs gives it, so on a
 * shared-sidecar install the saved config cannot move them. The saved values
 * only describe an isolated server's own CDP listener.
 */
export function effectiveBrowserEndpoints(config) {
  if (usesInstallSidecars()) return { cdpHost: '127.0.0.1', cdpPort: PORTS.CDP, healthPort: PORTS.CDP_HEALTH };
  return { cdpHost: config.cdpHost, cdpPort: config.cdpPort, healthPort: config.healthPort };
}

export function browserCdpAddress(config) {
  const endpoints = effectiveBrowserEndpoints(config);
  const shared = usesInstallSidecars();
  const host = (!shared && process.env.CDP_HOST) || endpoints.cdpHost;
  const port = Number((!shared && process.env.CDP_PORT) || endpoints.cdpPort);
  const connectHost = ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host;
  return { host: connectHost, port, origin: `http://${connectHost === '::1' ? '[::1]' : connectHost}:${port}` };
}

export function canUseBrowserCdp(config) {
  return usesInstallSidecars() || Boolean(process.env.CDP_HOST || process.env.CDP_PORT)
    || config.cdpHost !== '127.0.0.1' || config.cdpPort !== PORTS.CDP;
}

export function assertBrowserAllowed(allowed) {
  if (!allowed) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
}

let cachedConfig = null;
let cachedConfigMtimeMs = null;
let browserMutationInFlight = false;

export async function withBrowserMutation(action) {
  if (browserMutationInFlight) throw new ServerError('A browser operation is already running.', { status: 409, code: 'BROWSER_OPERATION_BUSY' });
  browserMutationInFlight = true;
  try { return await action(); }
  finally { browserMutationInFlight = false; }
}

// ---------- Config persistence ----------

async function getConfigMtimeMs() {
  const info = await stat(CONFIG_FILE).catch(() => null);
  return info?.isFile() ? info.mtimeMs : null;
}

export async function loadConfig({ strict = false } = {}) {
  const mtimeMs = await getConfigMtimeMs();
  if (!strict && cachedConfig && cachedConfigMtimeMs === mtimeMs) return cachedConfig;
  const { ok, value: parsed } = await readJSONFileStrict(CONFIG_FILE, null, { allowArray: false, logError: !strict });
  if (!ok && strict) throw unreadableStoreError(CONFIG_FILE);
  const config = normalizeBrowserConfig(parsed ? { ...DEFAULT_CONFIG, ...parsed } : { ...DEFAULT_CONFIG });
  // Display readers serve defaults for an unreadable file, but never cache them:
  // a repaired file must be picked up even when its mtime is unchanged.
  if (!ok) return config;
  cachedConfig = config;
  cachedConfigMtimeMs = mtimeMs;
  return cachedConfig;
}

// Every write path refuses while the stored bytes are unreadable, so defaults
// served to display readers are never persisted over the real config.
async function assertConfigWritable() {
  const { ok } = await readJSONFileStrict(CONFIG_FILE, null, { allowArray: false });
  if (!ok) throw unreadableStoreError(CONFIG_FILE);
}

async function saveConfigUnlocked(config) {
  await ensureDir(PATHS.data);
  await assertConfigWritable();
  const nextConfig = normalizeBrowserConfig({ ...DEFAULT_CONFIG, ...config });
  await atomicWrite(CONFIG_FILE, nextConfig);
  cachedConfig = nextConfig;
  cachedConfigMtimeMs = await getConfigMtimeMs();
  browserEvents.emit('mutation:started');
  browserEvents.emit('config:changed', cachedConfig);
  runtimeUpdateEvents.emit('changed', { browserChanged: true });
  return cachedConfig;
}

export async function saveConfig(config) {
  return withBrowserMutation(() => saveConfigUnlocked(config));
}

export async function getConfig(options) {
  return loadConfig(options);
}

export async function updateConfig(updates) {
  return withBrowserMutation(async () => {
    const current = await loadConfig();
    return saveConfigUnlocked({ ...current, ...updates });
  });
}

// ---------- CDP shared helpers ----------

export async function cdpRequest(path, options = {}) {
  const config = await loadConfig();
  assertBrowserAllowed(canUseBrowserCdp(config));
  const url = `${browserCdpAddress(config).origin}${path}`;
  const { timeout, ...rest } = options;
  return fetchWithTimeout(url, rest, timeout || CDP_DEFAULT_TIMEOUT_MS);
}

// Returns raw CDP page objects (includes webSocketDebuggerUrl, unlike getOpenPages), and not only
// tabs: pinnedNavigation looks up a hidden one of type 'other' here. Filter with isCdpTab.
export async function listCdpPages({ strict = false } = {}) {
  const response = await cdpRequest('/json/list', { timeout: HEALTH_TIMEOUT_MS }).catch(() => null);
  if (!response || !response.ok) {
    if (strict) throw new Error('Browser pages unavailable');
    return [];
  }
  const pages = await readResponseJson(response, { fallback: null, emptyValue: null });
  if (!Array.isArray(pages)) {
    if (strict) throw new Error('Browser pages unavailable');
    return [];
  }
  return pages;
}

/**
 * A request/response CDP session over one target's websocket. `send(method,
 * params, sessionId)` resolves with the command's `result` or rejects (the
 * rejection carries the raw CDP error as `cdpError`, never in its message);
 * `on(method, fn)` subscribes to events as `fn(params, sessionId)`; `isOpen()`
 * tells whether events can still arrive; `onClose(fn)` runs when the connection
 * ends from either side; `close()` tears it down and rejects anything pending.
 * `sessionId` names a flattened child session and is absent for the target
 * itself. Rejects when the socket cannot open within `commandTimeoutMs`.
 */
export async function openCdpSession(webSocketDebuggerUrl, { commandTimeoutMs = CDP_DEFAULT_TIMEOUT_MS } = {}) {
  if (!usesInstallSidecars()) assertBrowserAllowed(canUseBrowserCdp(await loadConfig()));
  if (!webSocketDebuggerUrl) throw new Error('CDP target has no debugger websocket');
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;
  let closed = false;
  const failPending = (error) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };
  ws.on('message', (data) => {
    const msg = safeJSONParse(data.toString(), null, { context: 'cdp-session' });
    if (!msg) return;
    const entry = msg.id != null ? pending.get(msg.id) : null;
    if (entry) {
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(Object.assign(new Error(`CDP ${entry.method} failed`), { cdpError: msg.error }));
      else entry.resolve(msg.result ?? {});
      return;
    }
    if (msg.method) for (const fn of listeners.get(msg.method) ?? []) fn(msg.params ?? {}, msg.sessionId);
  });
  ws.on('close', () => { closed = true; failPending(new Error('CDP session closed')); });
  ws.on('error', () => { closed = true; failPending(new Error('CDP session failed')); });
  await new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('close', onClose);
      fn(arg);
    };
    const onOpen = () => settle(resolve);
    const onError = () => settle(reject, new Error('CDP session failed'));
    const onClose = () => settle(reject, new Error('CDP session closed'));
    const timer = setTimeout(() => { ws.terminate(); settle(reject, new Error('CDP session open timed out')); }, commandTimeoutMs);
    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
  return {
    send(method, params = {}, sessionId = undefined) {
      if (closed) return Promise.reject(new Error('CDP session closed'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const failSend = (error) => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          clearTimeout(entry.timer);
          reject(error);
        };
        const timer = setTimeout(() => failSend(new Error(`CDP ${method} timed out`)), commandTimeoutMs);
        pending.set(id, { method, resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ id, method, params, sessionId }), (err) => {
            if (err) failSend(new Error(`CDP ${method} send failed`));
          });
        } catch {
          failSend(new Error(`CDP ${method} send failed`));
        }
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    isOpen: () => !closed,
    onClose(fn) { ws.once('close', () => fn()); },
    close() {
      closed = true;
      failPending(new Error('CDP session closed'));
      try { ws.close(); } catch {}
    },
  };
}

// ---------- CDP version info ----------

export async function getCdpVersion() {
  const response = await cdpRequest('/json/version', { timeout: HEALTH_TIMEOUT_MS }).catch(() => null);
  if (!response || !response.ok) return null;
  // Preserve the null-on-failure contract: the /version route 503s when this is
  // falsy, so a malformed body must stay null, not become a truthy {}.
  return readResponseJson(response, { fallback: null, emptyValue: null });
}
