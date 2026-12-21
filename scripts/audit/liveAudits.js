/**
 * The runs behind `audit:pages` and `audit:endpoints`. The CLI wrappers
 * (pages.js, endpoints.js) execute at import time like the other scripts/audit
 * entries, so tests and the script-link guard import this module instead.
 */
import { performance } from 'node:perf_hooks';
import { NAV_COMMANDS } from '../../server/lib/navManifest.js';
import { openLiveSession, nextStepFor } from '../perf/liveBrowserSession.js';
import { walkPages } from '../perf/livePageVisit.js';
import { createEndpointRedactor } from '../perf/liveTraffic.js';
import { requestApi } from '../portos-api.js';
import {
  ENDPOINT_RUNS, applySoloReads, buildPagesReport, largestFields, planPages, rankEndpoints, slowWalkReads, timeSummary,
} from './pageAuditCore.js';

export const PAGES_USAGE = 'Usage: npm run audit:pages -- [--width 1280|390] [--only <regex over nav paths>] [--area <feature area id>] [--with-endpoints [--runs 1..10]] [--json]';
export const ENDPOINTS_USAGE = 'Usage: npm run audit:endpoints -- [/api/path ...] [--width 1280] [--only <regex over nav paths>] [--area <feature area id>] [--runs 1..10] [--json]';
const READ_TIMEOUT_MS = 30000;
// Endpoint discovery walks only collect GET URLs: short settle tail, warm static bundles.
const DISCOVERY_WALK = Object.freeze({ collectDom: false, disableCache: false, tailMs: 250 });

/** One representative URL per redacted route label (first in sorted order), so `:id` and query variants read once. */
function urlsByRouteLabel(readUrls, redact, origin) {
  const byLabel = new Map();
  for (const url of [...readUrls].sort()) {
    const label = redact(origin + url);
    if (!byLabel.has(label)) byLabel.set(label, url);
  }
  return byLabel;
}

/**
 * One solo GET per endpoint, outside the walk's load: `endpoint -> ms` for the
 * reads that answered 200. An endpoint with no GET URL, or a failed read, gets
 * no entry, so the walk's time keeps counting against it.
 */
export async function readSoloTimes({ endpoints, urlsByLabel, origin, token, request = requestApi }) {
  const headers = { Accept: 'application/json', ...(token && { Authorization: `Bearer ${token}` }) };
  const soloMs = new Map();
  for (const endpoint of endpoints) {
    const url = urlsByLabel.get(endpoint);
    if (!url) continue;
    const started = performance.now();
    try {
      const response = await request(origin + url, { method: 'GET', headers, body: null, timeoutMs: READ_TIMEOUT_MS });
      if (response.status === 200) soloMs.set(endpoint, Math.round(performance.now() - started));
    } catch { /* no solo read: the walk's time stays flagged */ }
  }
  return soloMs;
}

/** Run the walk; returns the report, or `{ unverified, nextStep }` when the install cannot be audited. */
export async function runPagesAudit({ options, chromium, env = process.env, signal, commands = NAV_COMMANDS, request }) {
  const { pages, skipped } = planPages(commands, { only: options.only, area: options.area });
  const session = await openLiveSession({ env, chromium, ...(request && { request }) });
  if (session.unverified) return { unverified: session.unverified, nextStep: nextStepFor(session.unverified) };
  const { browser, origin, token } = session;
  const visited = [];
  try {
    const walked = await walkPages({ browser, origin, token, pages, width: options.width, signal, request, onPage: page => visited.push(page) });
    if (walked.unverified) return { unverified: walked.unverified, nextStep: nextStepFor(walked.unverified) };
    // A slow walk read counts only if a solo re-read is slow too (the walk shares its load with other pages).
    const redact = createEndpointRedactor({ origin, pages: [] });
    const urlsByLabel = urlsByRouteLabel(walked.readUrls, redact, origin);
    const endpoints = slowWalkReads(visited).map(({ endpoint }) => endpoint);
    const soloMs = signal?.aborted ? new Map() : await readSoloTimes({ endpoints, urlsByLabel, origin, token, request });
    const report = buildPagesReport({ width: options.width, planned: pages, skipped, visited: applySoloReads(visited, soloMs), blocked: walked.blocked, interrupted: Boolean(signal?.aborted) });
    // The concrete URLs stay in memory: only redacted labels reach the report.
    if (options.withEndpoints) report.endpointAudit = await measureEndpoints({ urls: [...urlsByLabel.values()], origin, token, runs: options.runs, signal, request: request ?? requestApi });
    return report;
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Read one endpoint `runs` times. The payload is measured and dropped. */
async function readEndpoint({ origin, token, url, label, runs, request }) {
  const headers = { Accept: 'application/json', ...(token && { Authorization: `Bearer ${token}` }) };
  const timesMs = [];
  let last;
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    try { last = await request(origin + url, { method: 'GET', headers, body: null, timeoutMs: READ_TIMEOUT_MS }); } catch { return { endpoint: label, status: 'error' }; }
    if (last.status !== 200) return { endpoint: label, status: last.status };
    timesMs.push(Math.round(performance.now() - started));
  }
  let payload;
  try { payload = JSON.parse(last.text); } catch { payload = undefined; }
  return { endpoint: label, status: 'ok', ...timeSummary(timesMs), bytes: last.bytes.length, fields: payload === undefined ? [] : largestFields(payload) };
}

/** Read every URL `runs` times and build the endpoint report. */
export async function measureEndpoints({ urls, origin, token, runs = ENDPOINT_RUNS, signal, request = requestApi }) {
  const redact = createEndpointRedactor({ origin, pages: [] });
  const endpoints = [];
  for (const url of urls) {
    if (signal?.aborted) break;
    endpoints.push(await readEndpoint({ origin, token, url, label: redact(origin + url), runs, request }));
  }
  const done = endpoints.length;
  return {
    version: 1, kind: 'live-endpoint-audit', live: true, runs, interrupted: Boolean(signal?.aborted),
    planned: urls.length, unreached: urls.slice(done).map(url => redact(origin + url)),
    endpoints: rankEndpoints(endpoints),
  };
}

/** Run the audit; returns the report, or `{ unverified, nextStep }` when the install cannot be audited. */
export async function runEndpointsAudit({ options, chromium, env = process.env, signal, commands = NAV_COMMANDS, request = requestApi }) {
  const explicit = options.endpoints.length > 0;
  const session = await openLiveSession({ env, chromium, request, launch: !explicit });
  if (session.unverified) return { unverified: session.unverified, nextStep: nextStepFor(session.unverified) };
  const { browser, origin, token } = session;
  let urls = options.endpoints;
  try {
    if (!explicit) {
      const { pages } = planPages(commands, { only: options.only, area: options.area });
      const walked = await walkPages({ browser, origin, token, pages, width: options.width, signal, request, ...DISCOVERY_WALK });
      if (walked.unverified) return { unverified: walked.unverified, nextStep: nextStepFor(walked.unverified) };
      urls = [...urlsByRouteLabel(walked.readUrls, createEndpointRedactor({ origin, pages: [] }), origin).values()];
    }
  } finally {
    await browser?.close().catch(() => {});
  }
  return measureEndpoints({ urls, origin, token, runs: options.runs, signal, request });
}
