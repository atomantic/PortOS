/**
 * Pure logic for the running-install audits (`audit:pages`, `audit:endpoints`):
 * page selection, per-page metrics, thresholds, ranking, report assembly and
 * rendering. Nothing here touches a browser or the network, and nothing it
 * returns carries a record name, identifier, host or response value: pages are
 * source-declared nav paths, endpoints are source route patterns, fields are
 * sanitized names with byte counts and image locators are class names (source
 * text), never a src, alt, text or id.
 */
import { parseArgs } from 'node:util';
import { areaForNavPath, getFeatureArea } from '../../server/lib/featureAreas.js';

/** Pages that start a host session or paid generation when merely opened. */
const HOST_SESSION_PAGES = [
  [/^\/shell(?:\/|$|\?)/, 'host-shell-session'],
  [/^\/browser(?:\/|$|\?)/, 'host-browser-session'],
  [/^\/post\/wordplay(?:\/|$|\?)/, 'paid-generation'],
];

export const THRESHOLDS = Object.freeze({
  settleMs: 3000, requests: 100, pageBytes: 1024 * 1024, endpointMs: 1000, endpointBytes: 256 * 1024, elements: 5000,
});
export const RELATIVE_MIN_PAGES = 20;
export const RELATIVE_FACTOR = 1.5;
export const REPORT_ROW_CAP = 20;
export const REQUEST_KINDS = Object.freeze(['script', 'stylesheet', 'font', 'image', 'media', 'api', 'other']);
export const ENDPOINT_RUNS = 4;
export const MAX_ENDPOINT_RUNS = 10;
export const LARGE_RESPONSE_BYTES = 512 * 1024;
/** An image is oversized when it transferred more than `bytes` and its natural area is `areaRatio` times its drawn area (or it is not drawn at all). */
export const OVERSIZED_IMAGE = Object.freeze({ areaRatio: 4, bytes: 200 * 1024, top: 5, locatorChars: 80 });
const CONTROL_ROLES = 'button|link|textbox|checkbox|radio|combobox|switch|slider|spinbutton|searchbox|tab|menuitem|option';
const UNNAMED_CONTROL = new RegExp(`^\\s*- (?:${CONTROL_ROLES})(?=\\s*(?:\\[|:|$))`, 'gm');
const MEDIA_KINDS = new Set(['script', 'stylesheet', 'font', 'image', 'media']);

const isStaticPath = path => !/[:*]/.test(path.split('?')[0]);

export const emptyByKind = () => Object.fromEntries(REQUEST_KINDS.map(kind => [kind, { count: 0, bytes: 0 }]));

/** Map a redacted endpoint and CDP resourceType into a report request kind. */
export function classifyRequestKind(endpoint, resourceType) {
  if (endpoint.startsWith('/api/')) return 'api';
  const normalized = String(resourceType || '').toLowerCase();
  return MEDIA_KINDS.has(normalized) ? normalized : 'other';
}

/** Rounded median of numeric values; returns 0 for an empty array. */
export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? Math.round(sorted[mid]) : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const toCountMap = value => {
  if (value instanceof Map) return value;
  if (value && typeof value === 'object') return new Map(Object.entries(value));
  return new Map();
};

/** `{ pages, skipped }`: static nav pages to visit, and host-session pages left out (both honor `only` and the feature `area` that owns the nav path). */
export function planPages(commands, { only, area } = {}) {
  const pages = [];
  const skipped = [];
  const seen = new Set();
  for (const { path } of commands) {
    if (seen.has(path) || !isStaticPath(path) || (only && !only.test(path))
      || (area && areaForNavPath(path)?.id !== area)) continue;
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
  const kinds = emptyByKind();
  const assets = [];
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
        const endpoint = label(url, method);
        const kind = endpoint === '/socket.io/' ? null : classifyRequestKind(endpoint, event.type);
        if (kind) kinds[kind].count++;
        open.set(id, { start: event.timestamp, endpoint, url, method, ok: true, kind });
      } else if (name === 'responseReceived') {
        const request = open.get(id);
        if (request) {
          request.ok = event.response.status < 400;
          if (request.kind === 'other' && event.type) {
            const nextKind = classifyRequestKind(request.endpoint, event.type);
            if (nextKind !== 'other') {
              kinds.other.count--;
              kinds[nextKind].count++;
              request.kind = nextKind;
            }
          }
        }
      } else if (name === 'loadingFinished' || name === 'loadingFailed') {
        const request = open.get(id);
        if (!request) return;
        open.delete(id);
        if (name === 'loadingFailed') return;
        if (request.kind) kinds[request.kind].bytes += event.encodedDataLength || 0;
        if (request.kind === 'image' || request.kind === 'media') assets.push({ endpoint: request.endpoint, bytes: event.encodedDataLength || 0, kind: request.kind });
        if (!request.endpoint.startsWith('/api/')) return;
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
    byKind: () => Object.fromEntries(REQUEST_KINDS.map(kind => [kind, { ...kinds[kind] }])),
    assets: () => assets.map(asset => ({ ...asset })),
    readUrls: () => [...reads].sort(),
  };
}

const LARGEST_ASSETS = 5;

// Class names are source text; a token shaped like a record id, or with characters beyond class syntax, is dropped.
const CLASS_TOKEN = /^-?[A-Za-z_][A-Za-z0-9_:/.%-]{0,63}$/;
const DATA_SHAPED_TOKEN = /\d{4,}|[a-f0-9]{8,}/i;
const dimension = value => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/** Locator from class names only: the element's own classes, then up to two classed ancestors, cut to the limit. */
export function classLocator(chains) {
  const text = (Array.isArray(chains) ? chains : []).slice(0, 3)
    .map(classes => (Array.isArray(classes) ? classes : []).filter(token => typeof token === 'string' && CLASS_TOKEN.test(token) && !DATA_SHAPED_TOKEN.test(token))
      .map(token => `.${token}`).join(''))
    .filter(Boolean).join(' in ');
  return text.slice(0, OVERSIZED_IMAGE.locatorChars) || '-';
}

/**
 * Oversized images (including hidden ones that were still fetched) from in-page facts (`naturalWidth`, `naturalHeight`,
 * `renderedWidth`, `renderedHeight`, `bytes`, `classes`). Only those fields are
 * read, so a `src` or `alt` that rides along can never reach the report.
 */
export function summarizeOversizedImages(images = []) {
  const found = [];
  for (const image of images) {
    const naturalWidth = dimension(image?.naturalWidth);
    const naturalHeight = dimension(image?.naturalHeight);
    const renderedWidth = dimension(image?.renderedWidth);
    const renderedHeight = dimension(image?.renderedHeight);
    const bytes = Number.isFinite(image?.bytes) ? image.bytes : 0;
    const drawn = renderedWidth * renderedHeight;
    // A hidden or collapsed image (drawn 0) was still fetched, so it counts by transfer size alone.
    if (bytes <= OVERSIZED_IMAGE.bytes || naturalWidth * naturalHeight < OVERSIZED_IMAGE.areaRatio * drawn) continue;
    found.push({ naturalWidth, naturalHeight, renderedWidth, renderedHeight, bytes, locator: classLocator(image.classes) });
  }
  found.sort((a, b) => b.bytes - a.bytes || a.locator.localeCompare(b.locator));
  return { count: found.length, bytes: found.reduce((total, { bytes }) => total + bytes, 0), top: found.slice(0, OVERSIZED_IMAGE.top) };
}
/**
 * Large image transfers (over the oversized-image byte floor) that no measured
 * element accounts for, such as CSS backgrounds or images created in script.
 * Elements sharing one URL make this a lower bound.
 */
function unmeasuredImageTransfers(assets, images) {
  const transfers = assets.filter(({ kind, bytes }) => kind === 'image' && bytes > OVERSIZED_IMAGE.bytes).length;
  const measured = images.filter(image => Number.isFinite(image?.bytes) && image.bytes > OVERSIZED_IMAGE.bytes).length;
  return Math.max(0, transfers - measured);
}

const top = (rows, key, count = 3) => rows.filter(r => r[key] > 0).sort((a, b) => b[key] - a[key] || a.endpoint.localeCompare(b.endpoint))
  .slice(0, count).map(({ endpoint, [key]: value }) => ({ endpoint, [key === 'ms' ? 'ms' : 'bytes']: value }));

/** Join CDP traffic (per-endpoint rows keyed by redacted label), timings and DOM facts into one page record. */
export function summarizePage({ path, status, settleMs, rows, timings, dom, consoleErrors, byKind = emptyByKind(), assets = [], images = [], blocked = {}, blockedWrites = {} }) {
  const entries = Object.entries(rows).filter(([endpoint]) => endpoint !== '/socket.io/');
  const blockedCount = toCountMap(blocked);
  const blockedWriteMap = toCountMap(blockedWrites);
  const blockedWriteEndpoints = [...blockedWriteMap].filter(([, count]) => count > 0)
    .map(([endpoint, count]) => ({ endpoint, count }))
    .sort((a, b) => b.count - a.count || a.endpoint.localeCompare(b.endpoint));
  const sum = key => entries.reduce((total, [, row]) => total + row[key], 0);
  const counted = key => entries.filter(([, row]) => row[key] > 0).map(([endpoint, row]) => ({ endpoint, count: row[key] }))
    .sort((a, b) => b.count - a.count || a.endpoint.localeCompare(b.endpoint));
  return {
    path, status, settleMs,
    requests: sum('requests'), bytes: sum('encodedBytes'),
    byKind,
    slowest: top(timings, 'ms'), largest: top(timings, 'bytes'),
    largestAssets: [...assets].sort((a, b) => b.bytes - a.bytes || a.endpoint.localeCompare(b.endpoint)).slice(0, LARGEST_ASSETS)
      .map(({ endpoint, bytes }) => ({ endpoint, bytes })),
    unmeasuredImageTransfers: unmeasuredImageTransfers(assets, images),
    oversizedImages: summarizeOversizedImages(images),
    duplicates: counted('duplicates'), httpErrors: counted('httpErrors'),
    failedRequests: entries.reduce((total, [endpoint, row]) => total + Math.max(0, row.failed - row.canceled - (blockedCount.get(endpoint) || 0)), 0),
    blockedWrites: blockedWriteEndpoints.reduce((total, { count }) => total + count, 0),
    blockedWriteEndpoints,
    consoleErrors, elements: dom.elements, headings: dom.headings,
    overflowPx: overflowPx(dom), unnamedControls: dom.unnamedControls,
  };
}

/** The slowest read that a solo re-read did not clear (see applySoloReads). */
const sustainedSlowest = page => page.slowest?.find(entry => !entry.walkOnly);

/** Endpoints whose slowest walk read breached the endpoint threshold, with the walk's time, slowest first. */
export function slowWalkReads(visited, limits = THRESHOLDS) {
  const walkMs = new Map();
  for (const page of visited) {
    for (const { endpoint, ms } of page.slowest ?? []) {
      if (ms > limits.endpointMs) walkMs.set(endpoint, Math.max(walkMs.get(endpoint) ?? 0, ms));
    }
  }
  return [...walkMs].map(([endpoint, ms]) => ({ endpoint, walkMs: ms }))
    .sort((a, b) => b.walkMs - a.walkMs || a.endpoint.localeCompare(b.endpoint));
}

/**
 * Apply solo re-reads (`soloMs`: endpoint -> ms, from a read outside the walk's
 * load). A slow walk read that the solo read clears is marked `walkOnly`: its
 * time stays visible, but it no longer counts toward endpoint-ms. An endpoint
 * with no solo read keeps counting.
 */
export function applySoloReads(visited, soloMs, limits = THRESHOLDS) {
  return visited.map(page => {
    if (!page.slowest?.length) return page;
    return {
      ...page,
      slowest: page.slowest.map(entry => {
        if (!(entry.ms > limits.endpointMs) || !soloMs.has(entry.endpoint)) return entry;
        const aloneMs = soloMs.get(entry.endpoint);
        return aloneMs <= limits.endpointMs ? { ...entry, aloneMs, walkOnly: true } : { ...entry, aloneMs };
      }),
    };
  });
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
  over('endpoint-ms', sustainedSlowest(page)?.ms ?? 0, limits.endpointMs);
  over('endpoint-bytes', page.largest[0]?.bytes ?? 0, limits.endpointBytes);
  over('elements', page.elements, limits.elements);
  present('oversized-images', page.oversizedImages?.count ?? 0);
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
 * Compute run medians and active thresholds. Requests and page-bytes scale to
 * 1.5x the run median once at least RELATIVE_MIN_PAGES pages are measured;
 * smaller walks fall back to the absolute THRESHOLDS.
 */
export function computeThresholds(visited) {
  const measured = visited.filter(page => page.status !== 'failed');
  const sample = measured.length ? measured : visited;
  const byKind = Object.fromEntries(REQUEST_KINDS.map(kind => [kind, {
    count: median(sample.map(page => page.byKind?.[kind]?.count ?? 0)),
    bytes: median(sample.map(page => page.byKind?.[kind]?.bytes ?? 0)),
  }]));
  const medians = {
    requests: median(sample.map(page => page.requests)),
    bytes: median(sample.map(page => page.bytes)),
    byKind,
  };
  const useRelative = visited.length >= RELATIVE_MIN_PAGES;
  const thresholds = useRelative
    ? {
        ...THRESHOLDS,
        requests: Math.round(medians.requests * RELATIVE_FACTOR),
        pageBytes: Math.round(medians.bytes * RELATIVE_FACTOR),
      }
    : { ...THRESHOLDS };
  return { thresholdMode: useRelative ? 'relative' : 'absolute', thresholds, medians };
}

/**
 * The aggregate report. `visited` holds every finished page; `planned` minus
 * visited is what an interrupted or refused run never reached, kept apart from
 * pages that were measured.
 */
export function buildPagesReport({ width, planned, skipped, visited, blocked, interrupted = false }) {
  const done = new Set(visited.map(page => page.path));
  const { thresholdMode, thresholds, medians } = computeThresholds(visited);
  return {
    version: 1, kind: 'live-page-audit', live: true, width, interrupted,
    planned: planned.length, visitedCount: visited.length,
    unreached: planned.filter(path => !done.has(path)),
    skipped, thresholdMode, thresholds, medians,
    blocked: blockedRows(blocked), flagged: rankPages(visited, thresholds), pages: visited,
  };
}

const kib = bytes => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KiB`);
const cell = value => String(value).replace(/\|/g, '\\|');

function pushTable(lines, title, headers, rows) {
  if (!rows.length) return;
  const shown = rows.slice(0, REPORT_ROW_CAP);
  lines.push('', `## ${title}`, '', `| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of shown) lines.push(`| ${row.map(cell).join(' | ')} |`);
  if (rows.length > REPORT_ROW_CAP) lines.push('', `… and ${rows.length - REPORT_ROW_CAP} more (see --json).`);
}

function groupDuplicates(pages) {
  const byEndpoint = new Map();
  for (const page of pages) {
    for (const { endpoint, count } of page.duplicates || []) {
      const entry = byEndpoint.get(endpoint) || { endpoint, pages: 0, max: 0, total: 0 };
      entry.pages++;
      entry.max = Math.max(entry.max, count);
      entry.total += count;
      byEndpoint.set(endpoint, entry);
    }
  }
  return [...byEndpoint.values()].sort((a, b) => b.pages - a.pages || b.total - a.total || a.endpoint.localeCompare(b.endpoint));
}

/** Markdown for the default (non-JSON) output: ranked tables grouped by finding kind. */
export function renderPagesReport(report) {
  const thresholds = report.thresholds || THRESHOLDS;
  const pages = report.pages || report.flagged || [];
  const lines = [`# Live page audit (${report.width}px)`, '',
    `Visited ${report.visitedCount} of ${report.planned} pages; ${report.flagged.length} over a threshold.`
    + (report.interrupted ? ' Interrupted: finished pages are kept.' : '')];
  if (report.thresholdMode === 'relative' && report.medians) {
    lines.push('', `Thresholds (relative, ${RELATIVE_FACTOR}x run median): requests > ${thresholds.requests} (median ${report.medians.requests}), page bytes > ${kib(thresholds.pageBytes)} (median ${kib(report.medians.bytes)}).`);
  } else {
    lines.push('', `Thresholds (absolute, fewer than ${RELATIVE_MIN_PAGES} pages measured): requests > ${thresholds.requests}, page bytes > ${kib(thresholds.pageBytes)}.`);
  }
  if (report.visitedCount > 0 && report.medians?.byKind) {
    const kindSummary = REQUEST_KINDS.map(kind => `${kind} ${report.medians.byKind[kind]?.count ?? 0} (${kib(report.medians.byKind[kind]?.bytes ?? 0)})`).join(', ');
    lines.push('', `Median requests by kind: ${kindSummary}.`);
  }
  if (report.unreached.length) lines.push('', `Never reached (${report.unreached.length}): ${report.unreached.join(', ')}`);
  if (report.skipped.length) lines.push('', `Skipped host-session pages: ${report.skipped.map(({ path, reason }) => `${path} (${reason})`).join(', ')}`);
  lines.push('', report.blocked.length
    ? `Blocked requests: ${report.blocked.map(({ reason, endpoint, count }) => `${reason} ${endpoint} x${count}`).join('; ')}`
    : 'Blocked requests: none');

  const slowReads = pages.map(page => ({ page, read: sustainedSlowest(page) })).filter(({ read }) => read && read.ms > thresholds.endpointMs)
    .sort((a, b) => b.read.ms - a.read.ms || a.page.path.localeCompare(b.page.path))
    .map(({ page, read }) => [page.path, read.endpoint, `${read.ms} ms`]);
  pushTable(lines, 'Slow first reads', ['Page', 'Endpoint', 'Time'], slowReads);

  const walkOnly = pages.flatMap(page => (page.slowest || []).filter(entry => entry.walkOnly)
    .map(entry => [page.path, entry.endpoint, `${entry.ms} ms`, `${entry.aloneMs} ms`]));
  pushTable(lines, 'Slow in walk, fast alone', ['Page', 'Endpoint', 'Walk', 'Alone'], walkOnly);

  const largeDom = pages.filter(page => page.elements > thresholds.elements)
    .sort((a, b) => b.elements - a.elements || a.path.localeCompare(b.path))
    .map(page => [page.path, page.elements]);
  pushTable(lines, 'Large DOM', ['Page', 'Elements'], largeDom);

  const duplicates = groupDuplicates(pages)
    .map(({ endpoint, pages: count, max, total }) => [endpoint, count, max, total]);
  pushTable(lines, 'Duplicate GETs', ['Endpoint', 'Pages', 'Max/page', 'Total'], duplicates);

  const unnamed = pages.filter(page => page.unnamedControls > 0)
    .sort((a, b) => b.unnamedControls - a.unnamedControls || a.path.localeCompare(b.path))
    .map(page => [page.path, page.unnamedControls]);
  pushTable(lines, 'Unnamed controls', ['Page', 'Unnamed controls'], unnamed);

  const errors = pages.map(page => {
    const httpCount = (page.httpErrors || []).reduce((sum, { count }) => sum + count, 0);
    return { page, httpCount, total: page.consoleErrors + httpCount + page.failedRequests };
  }).filter(({ total }) => total > 0)
    .sort((a, b) => b.total - a.total || a.page.path.localeCompare(b.page.path))
    .map(({ page, httpCount }) => [page.path, page.consoleErrors, httpCount, page.failedRequests]);
  pushTable(lines, 'Console and HTTP errors', ['Page', 'Console', 'HTTP errors', 'Failed'], errors);

  const writesOnLoad = pages.filter(page => (page.blockedWrites ?? 0) > 0)
    .sort((a, b) => b.blockedWrites - a.blockedWrites || a.path.localeCompare(b.path))
    .map(page => [
      page.path,
      page.blockedWrites,
      (page.blockedWriteEndpoints || []).map(({ endpoint, count }) => (count > 1 ? `${endpoint} x${count}` : endpoint)).join(', ') || '-',
    ]);
  pushTable(lines, 'Pages that write on load', ['Page', 'Blocked writes', 'Endpoints'], writesOnLoad);

  const slowSettle = pages.filter(page => (page.settleMs ?? 0) > thresholds.settleMs)
    .sort((a, b) => (b.settleMs ?? 0) - (a.settleMs ?? 0) || a.path.localeCompare(b.path))
    .map(page => [page.path, `${page.settleMs} ms`]);
  pushTable(lines, 'Slow settle', ['Page', 'Settle'], slowSettle);

  const heavyPages = pages.filter(page => page.requests > thresholds.requests || page.bytes > thresholds.pageBytes)
    .sort((a, b) => Math.max(b.requests / (thresholds.requests || 1), b.bytes / (thresholds.pageBytes || 1))
      - Math.max(a.requests / (thresholds.requests || 1), a.bytes / (thresholds.pageBytes || 1)) || a.path.localeCompare(b.path))
    .map(page => [page.path, page.requests, kib(page.bytes), page.byKind?.script?.count ?? 0, page.byKind?.api?.count ?? 0]);
  pushTable(lines, 'High requests or bytes', ['Page', 'Requests', 'Size', 'Scripts', 'API'], heavyPages);

  const assets = report.flagged.flatMap(page => (page.largestAssets || []).map(({ endpoint, bytes }) => [page.path, endpoint, bytes]))
    .sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0]))
    .map(([path, endpoint, bytes]) => [path, endpoint, kib(bytes)]);
  pushTable(lines, 'Largest images and media on flagged pages', ['Page', 'Asset endpoint', 'Size'], assets);

  const oversized = pages.filter(page => page.oversizedImages?.count > 0)
    .sort((a, b) => b.oversizedImages.bytes - a.oversizedImages.bytes || a.path.localeCompare(b.path))
    .flatMap(page => page.oversizedImages.top.map((image, index) => [
      page.path, index === 0 ? page.oversizedImages.count : '', index === 0 ? kib(page.oversizedImages.bytes) : '',
      `${image.naturalWidth}x${image.naturalHeight}`, `${image.renderedWidth}x${image.renderedHeight}`, kib(image.bytes), image.locator,
    ]));
  pushTable(lines, 'Oversized images', ['Page', 'Oversized', 'Total', 'Natural', 'Rendered', 'Size', 'Locator (class names)'], oversized);
  const unmeasured = pages.filter(page => page.unmeasuredImageTransfers > 0);
  if (unmeasured.length) {
    const transfers = unmeasured.reduce((total, page) => total + page.unmeasuredImageTransfers, 0);
    lines.push('', `${transfers} large image transfers (over ${kib(OVERSIZED_IMAGE.bytes)}) on ${unmeasured.length} pages had no measured image element (CSS backgrounds or script-created images); see --json.`);
  }

  const overflow = pages.filter(page => page.overflowPx > 0)
    .sort((a, b) => b.overflowPx - a.overflowPx || a.path.localeCompare(b.path))
    .map(page => [page.path, `${page.overflowPx} px`]);
  pushTable(lines, 'Sideways overflow', ['Page', 'Overflow'], overflow);

  const incomplete = pages.filter(page => page.status !== 'ok')
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(page => [page.path, page.status]);
  pushTable(lines, 'Unsettled or failed visits', ['Page', 'Status'], incomplete);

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
    `Read ${report.endpoints.length} of ${report.planned} endpoints ${report.runs ?? ENDPOINT_RUNS} times each.`
    + (report.interrupted ? ' Interrupted: finished endpoints are kept.' : '')];
  if (report.unreached.length) lines.push('', `Never read (${report.unreached.length}): see --json`);
  const fieldList = row => (row.fields || []).map(({ name, bytes }) => `${name} ${kib(bytes)}`).join(', ') || '-';
  pushTable(lines, `Large responses (over ${kib(LARGE_RESPONSE_BYTES)})`, ['Endpoint', 'Size', 'Largest fields'],
    report.endpoints.filter(row => row.status === 'ok' && row.bytes > LARGE_RESPONSE_BYTES)
      .sort((a, b) => b.bytes - a.bytes || a.endpoint.localeCompare(b.endpoint))
      .map(row => [row.endpoint, kib(row.bytes), fieldList(row)]));
  lines.push('', '## Timing', '', '| Endpoint | Times (ms) | Size | Largest fields |', '| --- | --- | --- | --- |');
  for (const row of report.endpoints) {
    const fields = fieldList(row);
    const times = row.status === 'ok' ? row.timesMs.join(' / ') : `HTTP ${row.status}`;
    lines.push(`| ${[row.endpoint, times, row.status === 'ok' ? kib(row.bytes) : '-', fields].map(cell).join(' | ')} |`);
  }
  return lines.join('\n');
}

const COMMON_OPTIONS = {
  width: { type: 'string', default: '1280' }, only: { type: 'string' }, area: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  runs: { type: 'string', default: String(ENDPOINT_RUNS) }, 'with-endpoints': { type: 'boolean' },
};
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
  if (values.area !== undefined && !getFeatureArea(values.area)) throw new Error('--area must be a feature area id from server/lib/featureAreas.js');
  if (!/^\d+$/.test(values.runs) || Number(values.runs) < 1 || Number(values.runs) > MAX_ENDPOINT_RUNS) throw new Error(`--runs must be an integer from 1 to ${MAX_ENDPOINT_RUNS}`);
  for (const target of rest) if (!API_READ.test(target)) throw new Error('Endpoint arguments must be /api paths such as /api/system/health');
  return { width, only, area: values.area, json: Boolean(values.json), help: Boolean(values.help), endpoints: rest, runs: Number(values.runs), withEndpoints: Boolean(values['with-endpoints']) };
}
