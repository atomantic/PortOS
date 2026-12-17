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
  ENDPOINT_RUNS, buildPagesReport, largestFields, planPages, rankEndpoints, timeSummary,
} from './pageAuditCore.js';

export const PAGES_USAGE = 'Usage: npm run audit:pages -- [--width 1280|390] [--only <regex over nav paths>] [--json]';
export const ENDPOINTS_USAGE = 'Usage: npm run audit:endpoints -- [/api/path ...] [--width 1280] [--only <regex over nav paths>] [--json]';
const READ_TIMEOUT_MS = 30000;

/** Run the walk; returns the report, or `{ unverified, nextStep }` when the install cannot be audited. */
export async function runPagesAudit({ options, chromium, env = process.env, signal, commands = NAV_COMMANDS, request }) {
  const { pages, skipped } = planPages(commands, { only: options.only });
  const session = await openLiveSession({ env, chromium, ...(request && { request }) });
  if (session.unverified) return { unverified: session.unverified, nextStep: nextStepFor(session.unverified) };
  const { browser, origin, token } = session;
  const visited = [];
  try {
    const walked = await walkPages({ browser, origin, token, pages, width: options.width, signal, request, onPage: page => visited.push(page) });
    if (walked.unverified) return { unverified: walked.unverified, nextStep: nextStepFor(walked.unverified) };
    return buildPagesReport({ width: options.width, planned: pages, skipped, visited, blocked: walked.blocked, interrupted: Boolean(signal?.aborted) });
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Read one endpoint ENDPOINT_RUNS times. The payload is measured and dropped. */
async function readEndpoint({ origin, token, url, label, request }) {
  const headers = { Accept: 'application/json', ...(token && { Authorization: `Bearer ${token}` }) };
  const timesMs = [];
  let last;
  for (let run = 0; run < ENDPOINT_RUNS; run++) {
    const started = performance.now();
    try { last = await request(origin + url, { method: 'GET', headers, body: null, timeoutMs: READ_TIMEOUT_MS }); } catch { return { endpoint: label, status: 'error' }; }
    if (last.status !== 200) return { endpoint: label, status: last.status };
    timesMs.push(Math.round(performance.now() - started));
  }
  let payload;
  try { payload = JSON.parse(last.text); } catch { payload = undefined; }
  return { endpoint: label, status: 'ok', ...timeSummary(timesMs), bytes: last.bytes.length, fields: payload === undefined ? [] : largestFields(payload) };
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
      const { pages } = planPages(commands, { only: options.only });
      const walked = await walkPages({ browser, origin, token, pages, width: options.width, signal, request });
      if (walked.unverified) return { unverified: walked.unverified, nextStep: nextStepFor(walked.unverified) };
      urls = [...walked.readUrls].sort();
    }
  } finally {
    await browser?.close().catch(() => {});
  }
  const redact = createEndpointRedactor({ origin, pages: [] });
  const endpoints = [];
  for (const url of urls) {
    if (signal?.aborted) break;
    endpoints.push(await readEndpoint({ origin, token, url, label: redact(origin + url), request }));
  }
  const done = endpoints.length;
  return {
    version: 1, kind: 'live-endpoint-audit', live: true, runs: ENDPOINT_RUNS, interrupted: Boolean(signal?.aborted),
    planned: urls.length, unreached: urls.slice(done).map(url => redact(origin + url)),
    endpoints: rankEndpoints(endpoints),
  };
}

