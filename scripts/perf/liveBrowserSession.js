/**
 * Browser-side pieces shared by the live-install audits (liveBrowserAudit.mjs,
 * scripts/audit/pages.js, scripts/audit/endpoints.js): the credential preflight
 * plus browser launch, and the "page has useful content" gate. The write-blocking
 * transport itself stays in liveTraffic.js.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { NEXT_STEPS, preflightLiveTransport, resolveLiveOrigin } from './liveTraffic.js';
import { requestApi, resolveCredentials } from '../portos-api.js';

export const CDP_EVENTS = ['requestWillBeSent', 'responseReceived', 'dataReceived', 'loadingFinished', 'loadingFailed',
  'webSocketCreated', 'webSocketClosed', 'webSocketFrameSent', 'webSocketFrameReceived'];
export const STAGE_TIMEOUT_MS = 30000;

// Completed-data state: the shell is mounted and no loading skeleton
// (PageSkeleton / Skeleton render role=status aria-busy=true) remains.
const settled = () => document.getElementById('main-content') !== null
  && document.querySelector('[role="status"][aria-busy="true"]') === null;

// Useful content also requires no HTTP request still in flight (route chunks,
// API reads, media): right after an in-app navigation the previous page's
// settled DOM is still mounted, so the DOM check alone would pass early.
// Socket.IO polling is excluded: an engine.io long-poll is held open by design
// (it is transport, not page content) and would otherwise stall the gate
// whenever the websocket upgrade is slow. Its bytes are still accounted.
export async function waitForUsefulContent(page, traffic, signal) {
  const deadline = performance.now() + STAGE_TIMEOUT_MS;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (;;) {
    const contentPending = Object.keys(traffic.pendingByEndpoint()).some(endpoint => endpoint !== '/socket.io/');
    if (!contentPending && await page.evaluate(settled)) return;
    if (performance.now() > deadline) throw new Error('useful content not reached');
    await delay(50, undefined, { signal });
  }
}

/**
 * Resolve the origin and credential, confirm them, and launch the browser.
 * Never throws for an expected environment gap: `{ unverified: reason }` names
 * the NEXT_STEPS entry. On success the caller owns `browser.close()` (`launch: false` skips the browser).
 */
export async function openLiveSession({ env = process.env, chromium, request = requestApi, launch = true }) {
  const { url, token } = await resolveCredentials(env);
  let origin;
  try { origin = resolveLiveOrigin(url); } catch (error) { return { unverified: error.reason || 'invalid-origin' }; }
  const preflight = await preflightLiveTransport({ origin, token, request });
  if (!preflight.ok) return { unverified: preflight.reason };
  const delegated = preflight.mode === 'delegated-session';
  const transport = {
    mode: preflight.mode, origin: 'loopback-http',
    credentialSource: !delegated ? 'none' : env.PORTOS_API_TOKEN ? 'PORTOS_API_TOKEN' : 'agent-key-file',
  };
  if (!launch) return { origin, token: delegated ? token : null, transport };
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(env.LIVE_AUDIT_BROWSER
      ? { executablePath: env.LIVE_AUDIT_BROWSER } : { channel: 'chrome' }) });
  } catch { return { unverified: 'browser-unavailable' }; }
  return { origin, token: delegated ? token : null, transport, browser };
}

/** The operator-facing stop message for an UNVERIFIED reason. */
export const nextStepFor = reason => NEXT_STEPS[reason] || NEXT_STEPS['whoami-unreadable'];
