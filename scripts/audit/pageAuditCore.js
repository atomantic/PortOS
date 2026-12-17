/**
 * Pure logic for the running-install audits (`audit:pages`, `audit:endpoints`):
 * page selection, per-page metrics, thresholds, ranking, report assembly and
 * rendering. Nothing here touches a browser or the network, and nothing it
 * returns carries a record name, identifier, host or response value: pages are
 * source-declared nav paths, endpoints are source route patterns and fields are
 * sanitized names with byte counts.
 */
import { parseArgs } from 'node:util';

/** Pages that start a host session or paid generation when merely opened. */
const HOST_SESSION_PAGES = [
  [/^\/shell(?:\/|$|\?)/, 'host-shell-session'],
  [/^\/browser(?:\/|$|\?)/, 'host-browser-session'],
  [/^\/post\/wordplay(?:\/|$|\?)/, 'paid-generation'],
];

export const THRESHOLDS = Object.freeze({
  settleMs: 3000, requests: 100, pageBytes: 1024 * 1024, endpointMs: 1000, endpointBytes: 256 * 1024, elements: 5000,
});
export const ENDPOINT_RUNS = 4;
const CONTROL_ROLES = 'button|link|textbox|checkbox|radio|combobox|switch|slider|spinbutton|searchbox|tab|menuitem|option';
const UNNAMED_CONTROL = new RegExp(`^\\s*- (?:${CONTROL_ROLES})(?=\\s*(?:\\[|:|$))`, 'gm');

const isStaticPath = path => !/[:*]/.test(path.split('?')[0]);

/** `{ pages, skipped }`: static nav pages to visit, and host-session pages left out (both honor `only`). */
export function planPages(commands, { only } = {}) {
  const pages = [];
  const skipped = [];
  const seen = new Set();
  for (const { path } of commands) {
    if (seen.has(path) || !isStaticPath(path) || (only && !only.test(path))) continue;
    seen.add(path);
    const hostSession = HOST_SESSION_PAGES.find(([pattern]) => pattern.test(path));
    if (hostSession) skipped.push({ path, reason: hostSession[1] });
    else pages.push(path);
  }
  return { pages, skipped };
}

/** Count of controls the accessibility tree (an ARIA snapshot) shows without an accessible name. */
export function countUnnamedControls(ariaSnapshot) {
  return (String(ariaSnapshot).match(UNNAMED_CONTROL) || []).length;
}

/**
 * Sideways overflow in pixels, only when the document actually scrolled sideways
 * (`scrolledX` is the scroll offset after asking for it): `main` clips its own
 * overflow, so a wide `scrollWidth` alone is not a defect.
 */
export const overflowPx = ({ scrollWidth, clientWidth, scrolledX }) => (scrolledX > 0 ? Math.max(0, scrollWidth - clientWidth) : 0);

/** A navigation that never reached the server at all (restart, crash) rather than a page defect. */
export const isConnectionRefused = error => /ERR_CONNECTION_(?:REFUSED|RESET|CLOSED)|ERR_EMPTY_RESPONSE|ECONNREFUSED|ECONNRESET/.test(String(error?.message ?? error));

/**
 * Per-endpoint request timing and the exact read URLs a page loaded. `label`
 * is the source-route redactor; exact URLs stay in memory (`readUrls`) so the
 * endpoint audit can re-read them, and never reach a report.
 */
export function createTimingTracker({ label }) {
  const open = new Map();
  const endpoints = new Map();
  const reads = new Set();
  const row = endpoint => {
    if (!endpoints.has(endpoint)) endpoints.set(endpoint, { ms: 0, bytes: 0 });
    return endpoints.get(endpoint);
  };
  return {
    event(name, event) {
      const id = event.requestId;
      if (name === 'requestWillBeSent') {
        if (open.has(id)) open.delete(id);
        const { url, method = 'GET' } = event.request;
        open.set(id, { start: event.timestamp, endpoint: label(url, method), url, method, ok: true });
      } else if (name === 'responseReceived') {
        const request = open.get(id);
        if (request) request.ok = event.response.status < 400;
      } else if (name === 'loadingFinished' || name === 'loadingFailed') {
        const request = open.get(id);
        if (!request) return;
        open.delete(id);
        if (name === 'loadingFailed' || !request.endpoint.startsWith('/api/')) return;
        const entry = row(request.endpoint);
        entry.ms = Math.max(entry.ms, Math.round((event.timestamp - request.start) * 1000));
        entry.bytes = Math.max(entry.bytes, event.encodedDataLength || 0);
        if (request.method === 'GET' && request.ok) {
          const { pathname, search } = new URL(request.url);
          reads.add(pathname + search);
        }
      }
    },
    endpoints: () => [...endpoints].map(([endpoint, value]) => ({ endpoint, ...value })),
    readUrls: () => [...reads].sort(),
  };
}

const top = (rows, key, count = 3) => rows.filter(r => r[key] > 0).sort((a, b) => b[key] - a[key] || a.endpoint.localeCompare(b.endpoint))
  .slice(0, count).map(({ endpoint, [key]: value }) => ({ endpoint, [key === 'ms' ? 'ms' : 'bytes']: value }));

/** Join CDP traffic (per-endpoint rows keyed by redacted label), timings and DOM facts into one page record. */
export function summarizePage({ path, status, settleMs, rows, timings, dom, consoleErrors }) {
  const entries = Object.entries(rows).filter(([endpoint]) => endpoint !== '/socket.io/');
  const sum = key => entries.reduce((total, [, row]) => total + row[key], 0);
  const counted = key => entries.filter(([, row]) => row[key] > 0).map(([endpoint, row]) => ({ endpoint, count: row[key] }))
    .sort((a, b) => b.count - a.count || a.endpoint.localeCompare(b.endpoint));
  return {
    path, status, settleMs,
    requests: sum('requests'), bytes: sum('encodedBytes'),
    slowest: top(timings, 'ms'), largest: top(timings, 'bytes'),
    duplicates: counted('duplicates'), httpErrors: counted('httpErrors'),
    failedRequests: entries.reduce((total, [, row]) => total + Math.max(0, row.failed - row.canceled), 0),
    consoleErrors, elements: dom.elements, headings: dom.headings,
    overflowPx: overflowPx(dom), unnamedControls: dom.unnamedControls,
  };
}

/** Threshold breaches for one page record: `{ kind, value, threshold }`, value over threshold. */
export function flagsFor(page, limits = THRESHOLDS) {
  const flags = [];
  const over = (kind, value, threshold) => { if (value > threshold) flags.push({ kind, value, threshold }); };
  const present = (kind, value) => { if (value > 0) flags.push({ kind, value, threshold: 0 }); };
  if (page.status !== 'ok') flags.push({ kind: page.status, value: page.settleMs ?? 0, threshold: 0 });
  over('settle-ms', page.settleMs ?? 0, limits.settleMs);
  over('requests', page.requests, limits.requests);
  over('page-bytes', page.bytes, limits.pageBytes);
  over('endpoint-ms', page.slowest[0]?.ms ?? 0, limits.endpointMs);
  over('endpoint-bytes', page.largest[0]?.bytes ?? 0, limits.endpointBytes);
  over('elements', page.elements, limits.elements);
  present('duplicate-requests', page.duplicates.reduce((total, { count }) => total + count, 0));
  present('http-errors', page.httpErrors.reduce((total, { count }) => total + count, 0));
  present('failed-requests', page.failedRequests);
  present('console-errors', page.consoleErrors);
  present('horizontal-overflow-px', page.overflowPx);
  present('unnamed-controls', page.unnamedControls);
  return flags;
}

const severity = flags => flags.reduce((worst, { value, threshold }) => Math.max(worst, threshold ? value / threshold : 1), 0);

/** Pages with at least one breach, worst first: most breaches, then largest overshoot, then path. */
export function rankPages(pages, limits = THRESHOLDS) {
  return pages.map(page => ({ ...page, flags: flagsFor(page, limits) })).filter(page => page.flags.length)
    .sort((a, b) => b.flags.length - a.flags.length || severity(b.flags) - severity(a.flags) || a.path.localeCompare(b.path));
}

/** Blocked-write rows from the transport's `reason\0endpoint` keys, largest first. */
export function blockedRows(blocked) {
  return [...blocked].map(([key, count]) => {
    const [reason, endpoint] = key.split('\0');
    return { reason, endpoint, count };
  }).sort((a, b) => b.count - a.count || a.endpoint.localeCompare(b.endpoint));
}

/**
 * The aggregate report. `visited` holds every finished page; `planned` minus
 * visited is what an interrupted or refused run never reached, kept apart from
 * pages that were measured.
 */
export function buildPagesReport({ width, planned, skipped, visited, blocked, interrupted = false }) {
  const done = new Set(visited.map(page => page.path));
  return {
    version: 1, kind: 'live-page-audit', live: true, width, interrupted,
    planned: planned.length, visitedCount: visited.length,
    unreached: planned.filter(path => !done.has(path)),
    skipped, thresholds: THRESHOLDS,
    blocked: blockedRows(blocked), flagged: rankPages(visited), pages: visited,
  };
}

const kib = bytes => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KiB`);
const cell = value => String(value).replace(/\|/g, '\\|');

/** Markdown for the default (non-JSON) output: only pages over a threshold. */
export function renderPagesReport(report) {
  const lines = [`# Live page audit (${report.width}px)`, '',
    `Visited ${report.visitedCount} of ${report.planned} pages; ${report.flagged.length} over a threshold.`
    + (report.interrupted ? ' Interrupted: finished pages are kept.' : '')];
  if (report.unreached.length) lines.push('', `Never reached (${report.unreached.length}): ${report.unreached.join(', ')}`);
  if (report.skipped.length) lines.push('', `Skipped host-session pages: ${report.skipped.map(({ path, reason }) => `${path} (${reason})`).join(', ')}`);
  lines.push('', report.blocked.length
    ? `Blocked requests: ${report.blocked.map(({ reason, endpoint, count }) => `${reason} ${endpoint} x${count}`).join('; ')}`
    : 'Blocked requests: none');
  if (report.flagged.length) {
    lines.push('', '| Page | Settle | Requests | Size | Slowest | Largest | Findings |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const page of report.flagged) {
      const slow = page.slowest[0] ? `${page.slowest[0].endpoint} ${page.slowest[0].ms} ms` : '-';
      const large = page.largest[0] ? `${page.largest[0].endpoint} ${kib(page.largest[0].bytes)}` : '-';
      const findings = page.flags.map(({ kind, value }) => `${kind}=${value}`).join(', ');
      lines.push(`| ${[page.path, `${page.settleMs ?? '-'} ms`, page.requests, kib(page.bytes), slow, large, findings].map(cell).join(' | ')} |`);
    }
  }
  return lines.join('\n');
}

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;
// Keys that are record ids rather than schema names (long digit runs or hex).
const ID_LIKE = /\d{4,}|[a-f0-9]{8,}/i;

/** A field name safe to print: schema-looking keys only; data-shaped keys collapse to `:key`. */
export const safeFieldName = name => (FIELD_NAME.test(name) && !ID_LIKE.test(name) ? name : ':key');

const size = value => Buffer.byteLength(JSON.stringify(value) ?? '');

/**
 * Largest fields by name and encoded size. Objects report their own keys
 * (arrays inside them report per-element keys as `key[].name`); arrays report
 * element keys as `[].name`. Values are measured, never returned.
 */
export function largestFields(payload, limit = 5) {
  const totals = new Map();
  const add = (name, bytes) => totals.set(name, (totals.get(name) ?? 0) + bytes);
  const walkRows = (prefix, rows) => {
    for (const row of rows) {
      if (row && typeof row === 'object' && !Array.isArray(row)) for (const [key, value] of Object.entries(row)) add(`${prefix}[].${safeFieldName(key)}`, size(value));
    }
  };
  if (Array.isArray(payload)) walkRows('', payload);
  else if (payload && typeof payload === 'object') {
    for (const [key, value] of Object.entries(payload)) {
      const name = safeFieldName(key);
      add(name, size(value));
      if (Array.isArray(value)) walkRows(name, value);
    }
  }
  return [...totals].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, limit);
}

/** Median-free summary of timed reads: every run's ms plus min and max. */
export const timeSummary = timesMs => ({ timesMs, minMs: Math.min(...timesMs), maxMs: Math.max(...timesMs) });

/** Slowest first; endpoints whose reads failed are listed by status only. */
export function rankEndpoints(rows) {
  return [...rows].sort((a, b) => (b.maxMs ?? -1) - (a.maxMs ?? -1) || (b.bytes ?? 0) - (a.bytes ?? 0) || a.endpoint.localeCompare(b.endpoint));
}

export function renderEndpointsReport(report) {
  const lines = ['# Live endpoint audit', '',
    `Read ${report.endpoints.length} of ${report.planned} endpoints ${ENDPOINT_RUNS} times each.`
    + (report.interrupted ? ' Interrupted: finished endpoints are kept.' : '')];
  if (report.unreached.length) lines.push('', `Never read (${report.unreached.length}): see --json`);
  lines.push('', '| Endpoint | Times (ms) | Size | Largest fields |', '| --- | --- | --- | --- |');
  for (const row of report.endpoints) {
    const fields = (row.fields || []).map(({ name, bytes }) => `${name} ${kib(bytes)}`).join(', ') || '-';
    const times = row.status === 'ok' ? row.timesMs.join(' / ') : `HTTP ${row.status}`;
    lines.push(`| ${[row.endpoint, times, row.status === 'ok' ? kib(row.bytes) : '-', fields].map(cell).join(' | ')} |`);
  }
  return lines.join('\n');
}

const COMMON_OPTIONS = { width: { type: 'string', default: '1280' }, only: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } };
const API_READ = /^\/api(?:\/[A-Za-z0-9._~%:@-]+)+(?:\?[^\s#]*)?$/;

/** CLI flags shared by both commands; `--only` is a regular expression over nav paths. Throws on bad input. */
export function parseAuditCliArgs(argv, { positionals = false } = {}) {
  const { values, positionals: rest } = parseArgs({ args: argv, options: COMMON_OPTIONS, allowPositionals: positionals });
  const width = Number(values.width);
  if (!/^\d+$/.test(values.width) || width < 320 || width > 3840) throw new Error('--width must be an integer from 320 to 3840');
  let only;
  if (values.only !== undefined) {
    try { only = new RegExp(values.only); } catch { throw new Error('--only must be a valid regular expression'); }
  }
  for (const target of rest) if (!API_READ.test(target)) throw new Error('Endpoint arguments must be /api paths such as /api/system/health');
  return { width, only, json: Boolean(values.json), help: Boolean(values.help), endpoints: rest };
}
