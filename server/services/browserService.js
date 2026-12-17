/**
 * Browser Service - manages the portos-browser CDP instance
 * Communicates with the portos-browser process (port 5557 health, port 5556 CDP)
 * Stores config in data/browser-config.json
 *
 * Storage: `file-primary` (`data/browser-profile/`) — machine-local, never
 * federated. A Chrome profile is inherently filesystem-oriented.
 */

import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { join } from 'path';
import { safeJSONParse, PATHS, sleep } from '../lib/fileUtils.js';
import { PORTS } from '../lib/ports.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { readResponseJson } from '../lib/readResponseJson.js';
import { scrubEphemeralSecretsDeep } from '../lib/secretText.js';
import { matchesTargetOrigin } from '../lib/cdpOriginMatch.js';
import { execPm2, listProcessesStrict } from './pm2.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';
import { getDownloads } from './browser/downloads.js';
import {
  browserEvents, effectiveBrowserEndpoints, browserCdpAddress, canUseBrowserCdp, assertBrowserAllowed,
  withBrowserMutation, loadConfig, saveConfig, getConfig, updateConfig, cdpRequest, listCdpPages,
  openCdpSession, getCdpVersion, DEFAULT_DOWNLOAD_DIR, HEALTH_TIMEOUT_MS, NAVIGATE_TIMEOUT_MS, CDP_EVALUATE_TIMEOUT_MS,
} from './browser/cdpClient.js';

// The CDP base layer lives in the browser/ submodule (cdpClient); re-exported so importers keep one address.
export {
  browserEvents, effectiveBrowserEndpoints, loadConfig, saveConfig, getConfig, updateConfig,
  cdpRequest, listCdpPages, openCdpSession, getCdpVersion,
} from './browser/cdpClient.js';

const PM2_SETTLE_MS = 1500;
const LOGS_TIMEOUT_MS = 5000;

// Auth/login redirect detection across providers (Microsoft, Okta, Google, generic)
const AUTH_PATTERNS = ['login.microsoftonline.com', 'okta.com', 'login.live.com', 'accounts.google.com', 'Sign in'];

const ECOSYSTEM_FILE = join(PATHS.root, 'ecosystem.config.cjs');

/** Prefer the explicitly configured CDP listener in isolation. */
export async function getBrowserHealthProbe(config) {
  config ??= await loadConfig();
  const { healthPort } = effectiveBrowserEndpoints(config);
  if (usesInstallSidecars() || healthPort !== PORTS.CDP_HEALTH) {
    return { url: `http://127.0.0.1:${healthPort}/health`, supervisor: true };
  }
  if (!canUseBrowserCdp(config)) return null;
  return { url: `${browserCdpAddress(config).origin}/json/version`, supervisor: false };
}

// ---------- Status / Health ----------

export async function getHealthStatus({ strict = false } = {}) {
  const config = await loadConfig();
  const probe = await getBrowserHealthProbe(config);
  if (!probe) return { connected: false, processRunning: false, status: 'unavailable', error: ISOLATED_SIDECARS_REASON };
  const endpoints = effectiveBrowserEndpoints(config);
  const response = await fetchWithTimeout(probe.url, {}, HEALTH_TIMEOUT_MS).catch(() => null);
  if (!probe.supervisor) {
    const { host, port } = browserCdpAddress(config);
    const version = response?.ok ? await readResponseJson(response) : null;
    const connected = typeof version?.webSocketDebuggerUrl === 'string';
    return { connected, processRunning: connected, cdpHost: host, cdpPort: port, headless: config.headless,
      ...(connected ? { status: 'healthy' } : { error: 'CDP check unreachable' }) };
  }

  if (!response || !response.ok) {
    // 503 while the supervisor is relaunching still carries the reason. The
    // Browser page already renders `error` when Chrome is down.
    const detail = response ? await readResponseJson(response) : null;
    const relaunching = detail?.status === 'relaunching';
    const lastError = typeof detail?.lastError === 'string' && detail.lastError ? detail.lastError : null;
    return {
      connected: false,
      processRunning: false,
      cdpPort: detail?.cdpPort || endpoints.cdpPort,
      cdpHost: detail?.cdpHost || endpoints.cdpHost,
      healthPort: endpoints.healthPort,
      cdpEndpoint: detail?.cdpEndpoint || `ws://${endpoints.cdpHost}:${endpoints.cdpPort}`,
      headless: detail?.headless ?? config.headless,
      status: typeof detail?.status === 'string' ? detail.status : undefined,
      ...(relaunching && Number.isInteger(detail.attempt) && detail.attempt > 0 ? { attempt: detail.attempt } : {}),
      error: relaunching && lastError
        ? lastError
        : (response ? `Health check returned ${response.status}` : 'Health check unreachable')
    };
  }

  const data = await readResponseJson(response);
  if (strict && (typeof data?.status !== 'string' || typeof data.cdpHost !== 'string' || !data.cdpHost.trim()
    || !Number.isInteger(data.cdpPort) || data.cdpPort < 1 || data.cdpPort > 65535 || typeof data.headless !== 'boolean')) throw new Error('Browser health unavailable');
  return {
    connected: data.status === 'healthy',
    processRunning: true,
    cdpPort: data.cdpPort || endpoints.cdpPort,
    cdpHost: data.cdpHost || endpoints.cdpHost,
    healthPort: endpoints.healthPort,
    cdpEndpoint: data.cdpEndpoint || `ws://${endpoints.cdpHost}:${endpoints.cdpPort}`,
    headless: data.headless ?? config.headless,
    status: data.status
  };
}

// ---------- PM2 process management ----------

async function pm2Action(action, args) {
  assertBrowserAllowed(usesInstallSidecars());
  console.log(`🌐 Browser PM2 ${action}: portos-browser`);
  // execPm2 runs `node pm2/bin/pm2` directly. Resolving bare `pm2` through a
  // shell picks up pm2.cmd on Windows, and that cmd.exe hop opens a console
  // window out of PortOS's console-less PM2 fork — see docs/WINDOWS_CONSOLE.md.
  browserEvents.emit('mutation:started');
  await execPm2([action, ...args]);
  console.log(`✅ Browser PM2 ${action} complete`);

  // Give PM2 a moment to settle
  await sleep(PM2_SETTLE_MS);

  const status = await getHealthStatus();
  browserEvents.emit('status:changed', status);
  runtimeUpdateEvents.emit('changed', { browserChanged: true });
  return status;
}

export async function launchBrowser() {
  // Use ecosystem file so PM2 has the full process config even after pm2 flush/delete
  return withBrowserMutation(() => pm2Action('start', [ECOSYSTEM_FILE, '--only', 'portos-browser']));
}

export async function stopBrowser() {
  return withBrowserMutation(() => pm2Action('stop', ['portos-browser']));
}

export async function restartBrowser({ beforeRestart, afterRestart } = {}) {
  assertBrowserAllowed(usesInstallSidecars());
  return withBrowserMutation(async () => {
    await beforeRestart?.();
    const result = await pm2Action('restart', ['portos-browser']);
    return afterRestart ? afterRestart(result) : result;
  });
}

// ---------- PM2 status (process-level) ----------

export async function getProcessStatus() {
  if (!usesInstallSidecars()) return { exists: null, status: 'isolated', pm2_id: null, reason: ISOLATED_SIDECARS_REASON };
  // `listProcessesStrict()` returns `null` when the PM2 read itself FAILED (vs
  // `[]` for a successful read with no processes) — the absent-vs-empty
  // contract from issue #968, now the one non-test owner of raw `pm2 jlist`
  // execution/parsing alongside `autofixer/shared.js` (#8164).
  const processes = await listProcessesStrict();

  if (processes === null) {
    // A failed read must never report `exists: false` — that claims the
    // browser process is confidently absent when its status is actually
    // unavailable (a transient PM2 blip should not read as "not installed").
    return { exists: null, status: 'unavailable', pm2_id: null };
  }

  const browserProc = processes.find(p => p.name === 'portos-browser');

  if (!browserProc) {
    return { exists: false, status: 'not_found', pm2_id: null };
  }

  return {
    exists: true,
    status: browserProc.status || 'unknown',
    pm2_id: browserProc.pm_id,
    pid: browserProc.pid,
    memory: browserProc.memory || 0,
    cpu: browserProc.cpu || 0,
    uptime: browserProc.uptime || null,
    restarts: browserProc.restarts || 0,
    unstableRestarts: browserProc.unstableRestarts || 0
  };
}

// ---------- Logs ----------

export async function getRecentLogs(lines = 50) {
  if (!usesInstallSidecars()) return { stdout: '', stderr: '', reason: ISOLATED_SIDECARS_REASON };
  const result = await execPm2(['logs', 'portos-browser', '--nostream', '--lines', String(lines)], {
    timeout: LOGS_TIMEOUT_MS
  }).catch(err => ({ failure: err?.message || 'pm2 logs failed' }));
  // A failed read must not look like an empty log.
  if (result.failure) return { stdout: '', stderr: '', reason: `Could not read browser logs: ${result.failure}` };
  return { stdout: result.stdout || '', stderr: result.stderr || '' };
}

export async function findOrOpenPage(targetUrl) {
  const target = new URL(targetUrl);
  const pages = await listCdpPages();
  const existing = pages.find(p => matchesTargetOrigin(p.url, target));
  if (existing) return existing;
  const response = await cdpRequest(`/json/new?${encodeURIComponent(targetUrl)}`, { method: 'PUT' });
  if (!response.ok) return null;
  // Preserve the null-on-failure contract: a malformed body stays null, not {}.
  const page = await readResponseJson(response, { fallback: null, emptyValue: null });
  if (page) browserEvents.emit('pages:changed');
  return page;
}

export function isAuthPage(page) {
  const url = page?.url || '';
  const title = page?.title || '';
  return AUTH_PATTERNS.some(p => url.includes(p) || title.includes(p));
}

export async function evaluateOnPage(page, expression, { timeout = CDP_EVALUATE_TIMEOUT_MS } = {}) {
  if (!usesInstallSidecars()) assertBrowserAllowed(canUseBrowserCdp(await loadConfig()));
  const wsUrl = page?.webSocketDebuggerUrl;
  if (!wsUrl) return null;

  const { default: WebSocket } = await import('ws');

  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeout);

    ws.on('open', () => {
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true }
        }), (err) => {
          if (err) finish(null);
        });
      } catch {
        finish(null);
      }
    });

    ws.on('message', (data) => {
      const msg = safeJSONParse(data.toString(), null, { context: 'cdp-ws' });
      if (!msg || msg.id !== 1) return;
      if (msg.error || msg.result?.exceptionDetails) return finish(null);
      // A vault password the model-blind fill typed into this browser must not
      // echo back through a later DOM read (#17397).
      finish(scrubEphemeralSecretsDeep(msg.result?.result?.value ?? null));
    });

    ws.on('error', () => finish(null));
    ws.on('close', () => finish(null));
  });
}

// ---------- CDP navigation ----------

export async function navigateToUrl(url) {
  const response = await cdpRequest(`/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    timeout: NAVIGATE_TIMEOUT_MS
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`CDP navigate failed (${response.status})`);
  }

  // A successful CDP /json/new always returns a target with an id; a malformed
  // 200 body must fail like a !ok navigate rather than return a truthy tab with
  // undefined id/url that a caller mistakes for a successful navigation.
  const page = await readResponseJson(response, { fallback: null, emptyValue: null });
  if (!page?.id) {
    throw new Error('CDP navigate returned a malformed response');
  }
  browserEvents.emit('pages:changed');
  console.log('🌐 Opened tab in CDP browser');
  return { id: page.id, title: page.title || '(loading)', url: page.url, type: page.type };
}

// ---------- Pinned navigation + downloads (extracted; re-exported for existing importers) ----------

export {
  hopMadeNoConnection, navigationWasCanceled, pickMainFrameHops,
  collectConnectedIps, collectWebSocketHosts, ssrfPinRefusalReason,
} from '../lib/browser/pinnedNavigation.js';
export { closeCdpPage, navigateToUrlPinned } from './browser/pinnedNavigation.js';
export { getDownloads, resolveDownload, deleteDownload } from './browser/downloads.js';

// ---------- CDP page listing (UI-shaped subset) ----------

export async function getOpenPages(options) {
  const pages = await listCdpPages(options);
  return pages.map(p => ({
    id: p.id,
    title: p.title || '(untitled)',
    url: p.url,
    type: p.type
  }));
}


// ---------- Full combined status ----------

export async function getFullStatus({ strict = false } = {}) {
  if (strict) return readObservedStatus();
  const [health, process, pages, version, config, downloads] = await Promise.all([
    getHealthStatus(),
    getProcessStatus(),
    getOpenPages().catch(() => []),
    getCdpVersion().catch(() => null),
    getConfig(),
    getDownloads().catch(() => ({ downloadDir: DEFAULT_DOWNLOAD_DIR, files: [] }))
  ]);

  return {
    ...health,
    process,
    pages,
    pageCount: pages.length,
    version,
    config,
    downloads
  };
}

// Observation never opens a CDP target or starts a process. Failed reads are
// distinct from confirmed empty/stopped state, so the shared cache can retain
// its last successful sample rather than publishing a false empty list.
async function readObservedStatus() {
  const [health, process, config, downloads] = await Promise.all([
    getHealthStatus({ strict: true }), getProcessStatus(), getConfig(), getDownloads({ strict: true })
  ]);
  if (process.status === 'unavailable') throw new Error('Browser process status unavailable');
  if (process.status === 'online' && health.error === 'Health check unreachable') {
    throw new Error('Browser health unavailable');
  }
  const pages = health.connected ? await getOpenPages({ strict: true }) : [];
  const version = health.connected ? await getCdpVersion() : null;
  if (health.connected && !version) throw new Error('Browser version unavailable');
  return { ...health, process, pages, pageCount: pages.length, version, config, downloads };
}
