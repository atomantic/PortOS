import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTrafficAccumulator } from '../perf/collectionTraffic.js';
import { createEndpointRedactor } from '../perf/liveTraffic.js';
import { readSoloTimes, runEndpointsAudit, runPagesAudit } from './liveAudits.js';
import { imageFacts, walkPages } from '../perf/livePageVisit.js';
import {
  LARGE_RESPONSE_BYTES, RELATIVE_MIN_PAGES, REPORT_ROW_CAP, THRESHOLDS, buildPagesReport, classifyRequestKind, countUnnamedControls, createTimingTracker, flagsFor, isConnectionRefused, largestFields,
  applySoloReads, overflowPx, parseAuditCliArgs, planPages, rankEndpoints, rankPages, renderEndpointsReport, renderPagesReport, safeFieldName,
  slowWalkReads, summarizeOversizedImages, summarizePage,
} from './pageAuditCore.js';

const ORIGIN = 'http://127.0.0.1:5553';
const catalog = { routes: [{ method: 'GET', path: '/api/stats' }, { method: 'GET', path: '/api/items/:id' }], mounts: ['/api'] };
const redact = createEndpointRedactor({ origin: ORIGIN, pages: ['/reports'], catalog });

const dom = (extra = {}) => ({ elements: 100, headings: 2, scrollWidth: 1280, clientWidth: 1280, scrolledX: 0, unnamedControls: 0, ...extra });
const page = (path, extra = {}) => summarizePage({ path, status: 'ok', settleMs: 500, rows: {}, timings: [], dom: dom(), consoleErrors: 0, ...extra });

describe('planPages', () => {
  const commands = ['/', '/reports', '/reports', '/apps/:id', '/files/*', '/shell', '/shell/iterm', '/browser', '/post/wordplay/drill', '/catalog?settings=1', '/post/morse']
    .map(path => ({ path }));

  it('keeps static pages once and lists host-session pages instead of visiting them', () => {
    const { pages, skipped } = planPages(commands);
    expect(pages).toEqual(['/', '/reports', '/catalog?settings=1', '/post/morse']);
    expect(skipped.map(({ path }) => path)).toEqual(['/shell', '/shell/iterm', '/browser', '/post/wordplay/drill']);
    expect(skipped.every(({ reason }) => reason)).toBe(true);
  });

  it('limits pages to the nav paths a feature area owns with --area', () => {
    const film = [{ path: '/film' }, { path: '/film/new' }, { path: '/music-video' }, { path: '/reports' }];
    expect(planPages(film, { area: 'film' }).pages).toEqual(['/film', '/film/new']);
    expect(planPages(film, { area: 'film', only: /new/ }).pages).toEqual(['/film/new']);
  });

  it('narrows both lists with --only', () => {
    const { pages, skipped } = planPages(commands, { only: /^\/(reports|shell)/ });
    expect(pages).toEqual(['/reports']);
    expect(skipped.map(({ path }) => path)).toEqual(['/shell', '/shell/iterm']);
  });
});

describe('accessibility-tree controls', () => {
  it('counts only controls with no accessible name', () => {
    const snapshot = [
      '- button "Save"', '- button', '- link "Home":', '  - /url: /', '- textbox [disabled]', '- checkbox "Opt in" [checked]',
      '- link:', '- heading "Title" [level=1]', '- paragraph: button',
    ].join('\n');
    expect(countUnnamedControls(snapshot)).toBe(3);
  });
});

describe('overflowPx', () => {
  it('is zero unless the page really scrolled sideways', () => {
    expect(overflowPx({ scrollWidth: 2000, clientWidth: 1280, scrolledX: 0 })).toBe(0);
    expect(overflowPx({ scrollWidth: 2000, clientWidth: 1280, scrolledX: 1 })).toBe(720);
  });
});

describe('duplicate requests keep their query strings', () => {
  const run = urls => {
    const traffic = createTrafficAccumulator({ label: redact });
    urls.forEach((url, index) => {
      traffic.event('requestWillBeSent', { requestId: String(index), request: { url: ORIGIN + url, method: 'GET' } });
      traffic.event('loadingFinished', { requestId: String(index), encodedDataLength: 10 });
    });
    return traffic.snapshot().cold['/api/stats'];
  };

  it('does not pair different queries on one endpoint', () => {
    expect(run(['/api/stats?days=30', '/api/stats?days=7']).duplicates).toBe(0);
  });

  it('counts the same URL repeated', () => {
    expect(run(['/api/stats?days=30', '/api/stats?days=30']).duplicates).toBe(1);
  });
});

describe('createTimingTracker', () => {
  it('keeps the slowest and largest read per endpoint and remembers exact read URLs', () => {
    const tracker = createTimingTracker({ label: redact });
    const read = (id, url, start, end, bytes, status = 200, method = 'GET') => {
      tracker.event('requestWillBeSent', { requestId: id, timestamp: start, request: { url: ORIGIN + url, method } });
      tracker.event('responseReceived', { requestId: id, response: { status } });
      tracker.event('loadingFinished', { requestId: id, timestamp: end, encodedDataLength: bytes });
    };
    read('1', '/api/items/abc?x=1', 10, 10.25, 900);
    read('2', '/api/items/def', 11, 11.75, 300);
    read('3', '/api/items/bad', 12, 12.1, 50, 500);
    read('4', '/api/items/post', 13, 13.1, 50, 200, 'POST');
    read('5', '/assets/app.js', 14, 15, 5000);
    expect(tracker.endpoints()).toEqual([{ endpoint: '/api/items/:id', ms: 750, bytes: 900 }]);
    expect(tracker.readUrls()).toEqual(['/api/items/abc?x=1', '/api/items/def']);
  });
});

describe('thresholds and ranking', () => {
  it('flags only breaches and orders worst first', () => {
    const quiet = page('/quiet');
    const slow = page('/slow', { settleMs: THRESHOLDS.settleMs + 1 });
    const bad = page('/bad', {
      settleMs: THRESHOLDS.settleMs * 4, consoleErrors: 2, dom: dom({ unnamedControls: 5, elements: THRESHOLDS.elements * 2 }),
      rows: { '/api/stats': { requests: 2, duplicates: 1, httpErrors: 1, encodedBytes: 10, failed: 0, canceled: 0 } },
    });
    expect(flagsFor(quiet)).toEqual([]);
    const ranked = rankPages([quiet, slow, bad]);
    expect(ranked.map(({ path }) => path)).toEqual(['/bad', '/slow']);
    expect(ranked[0].flags.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['settle-ms', 'elements', 'duplicate-requests', 'http-errors', 'console-errors', 'unnamed-controls']));
  });

  it('ranks by overshoot among equal breach counts and breaks ties by path', () => {
    const a = page('/b', { settleMs: THRESHOLDS.settleMs * 2 });
    const b = page('/a', { settleMs: THRESHOLDS.settleMs * 3 });
    const c = page('/c', { settleMs: THRESHOLDS.settleMs * 3 });
    expect(rankPages([a, c, b]).map(({ path }) => path)).toEqual(['/a', '/c', '/b']);
  });

  it('summarizes traffic rows, skipping socket.io', () => {
    const summary = page('/p', {
      rows: {
        '/socket.io/': { requests: 9, encodedBytes: 999, duplicates: 0, httpErrors: 0, failed: 0, canceled: 0 },
        '/api/stats': { requests: 3, encodedBytes: 2048, duplicates: 2, httpErrors: 0, failed: 1, canceled: 1 },
      },
      timings: [{ endpoint: '/api/stats', ms: 40, bytes: 2000 }, { endpoint: '/api/items/:id', ms: 90, bytes: 100 }],
    });
    expect(summary).toMatchObject({ requests: 3, bytes: 2048, failedRequests: 0, duplicates: [{ endpoint: '/api/stats', count: 2 }] });
    expect(summary.slowest[0]).toEqual({ endpoint: '/api/items/:id', ms: 90 });
    expect(summary.largest[0]).toEqual({ endpoint: '/api/stats', bytes: 2000 });
  });
});

describe('buildPagesReport', () => {
  it('keeps finished pages and lists unvisited pages apart from passed ones', () => {
    const visited = [page('/a'), page('/b', { settleMs: 99999 })];
    const report = buildPagesReport({ width: 1280, planned: ['/a', '/b', '/c', '/d'], skipped: [{ path: '/shell', reason: 'host-shell-session' }],
      visited, blocked: new Map([['mutation\0/api/stats', 2]]), interrupted: true });
    expect(report).toMatchObject({ interrupted: true, visitedCount: 2, unreached: ['/c', '/d'], thresholdMode: 'absolute',
      blocked: [{ reason: 'mutation', endpoint: '/api/stats', count: 2 }] });
    expect(report.flagged.map(({ path }) => path)).toEqual(['/b']);
    const text = renderPagesReport(report);
    expect(text).toContain('Thresholds (absolute, fewer than 20 pages measured)');
    expect(text).toContain('Median requests by kind:');
    expect(text).toContain('Never reached (2): /c, /d');
    expect(text).toContain('/shell (host-shell-session)');
    expect(text).toContain('| /b |');
    expect(text).not.toContain('| /a |');
  });

  it('excludes blocked writes from failed-requests, keeps genuine GET failures flagged, and lists writes separately', () => {
    const blockedOnly = page('/blocked', {
      rows: { '/api/items/:id': { requests: 1, encodedBytes: 0, duplicates: 0, httpErrors: 0, failed: 1, canceled: 0 } },
      blocked: new Map([['/api/items/:id', 1]]),
      blockedWrites: new Map([['/api/items/:id', 1]]),
    });
    const genuineFail = page('/broken', {
      rows: { '/api/stats': { requests: 1, encodedBytes: 0, duplicates: 0, httpErrors: 0, failed: 1, canceled: 0 } },
    });
    expect(blockedOnly).toMatchObject({ failedRequests: 0, blockedWrites: 1, blockedWriteEndpoints: [{ endpoint: '/api/items/:id', count: 1 }] });
    expect(flagsFor(blockedOnly)).toEqual([]);
    expect(genuineFail.failedRequests).toBe(1);
    expect(flagsFor(genuineFail).map(({ kind }) => kind)).toContain('failed-requests');
    const report = buildPagesReport({ width: 1280, planned: ['/blocked', '/broken'], skipped: [], visited: [blockedOnly, genuineFail],
      blocked: new Map([['mutation\0/api/items/:id', 1]]) });
    expect(report.flagged.map(({ path }) => path)).toEqual(['/broken']);
    const text = renderPagesReport(report);
    expect(text).toContain('## Pages that write on load');
    expect(text).toContain('| /blocked | 1 | /api/items/:id |');
    expect(text).toContain('## Console and HTTP errors');
    expect(text).toContain('| /broken | 0 | 0 | 1 |');
  });

  it('uses 1.5x median thresholds once at least 20 pages are measured and prints kind medians', () => {
    const makeKind = (scriptCount, scriptBytes) => ({
      script: { count: scriptCount, bytes: scriptBytes }, stylesheet: { count: 1, bytes: 100 }, font: { count: 2, bytes: 200 },
      image: { count: 0, bytes: 0 }, media: { count: 0, bytes: 0 }, api: { count: 4, bytes: 400 }, other: { count: 1, bytes: 50 },
    });
    const visited = Array.from({ length: RELATIVE_MIN_PAGES }, (_, index) => page(`/p${index}`, {
      rows: { '/api/stats': { requests: index === 0 ? 300 : 180, encodedBytes: index === 0 ? 300000 : 100000, duplicates: 0, httpErrors: 0, failed: 0, canceled: 0 } },
      byKind: makeKind(index === 0 ? 200 : 140, 2000),
    }));
    const report = buildPagesReport({ width: 1280, planned: visited.map(p => p.path), skipped: [], visited, blocked: new Map() });
    expect(report.thresholdMode).toBe('relative');
    expect(report.medians.requests).toBe(180);
    expect(report.thresholds.requests).toBe(270);
    expect(report.medians.bytes).toBe(100000);
    expect(report.thresholds.pageBytes).toBe(150000);
    expect(report.medians.byKind.script).toEqual({ count: 140, bytes: 2000 });
    expect(report.flagged.map(({ path }) => path)).toEqual(['/p0']);
    const text = renderPagesReport(report);
    expect(text).toContain('Thresholds (relative, 1.5x run median): requests > 270 (median 180)');
    expect(text).toContain('script 140 (2 KiB)');
  });

  it('groups text tables by finding kind, aggregates duplicate GETs by endpoint, and caps rows at 20', () => {
    const visited = Array.from({ length: REPORT_ROW_CAP + 3 }, (_, index) => page(`/page-${index}`, {
      dom: dom({ elements: THRESHOLDS.elements + index + 1, unnamedControls: 1 }),
      consoleErrors: index === 0 ? 2 : 0,
      timings: index === 0 ? [{ endpoint: '/api/stats', ms: 1500, bytes: 100 }] : [],
      rows: index < 2 ? { '/api/stats': { requests: 3, encodedBytes: 10, duplicates: index + 1, httpErrors: 0, failed: 0, canceled: 0 } } : {},
    }));
    const report = buildPagesReport({ width: 1280, planned: visited.map(p => p.path), skipped: [], visited, blocked: new Map() });
    const text = renderPagesReport(report);
    expect(text).toContain('## Slow first reads');
    expect(text).toContain('## Large DOM');
    expect(text).toContain('## Duplicate GETs');
    expect(text).toContain('| /api/stats | 2 | 2 | 3 |');
    expect(text).toContain('## Unnamed controls');
    expect(text).toContain('## Console and HTTP errors');
    expect(text).toContain('… and 3 more (see --json).');
  });
});

describe('classifyRequestKind and byKind tracking', () => {
  it('splits requests by CDP resourceType with /api/ mapped to api and skips socket.io', () => {
    expect(classifyRequestKind('/api/stats', 'Fetch')).toBe('api');
    expect(classifyRequestKind('/assets/:asset', 'Script')).toBe('script');
    expect(classifyRequestKind('/assets/:asset', 'Stylesheet')).toBe('stylesheet');
    expect(classifyRequestKind('/assets/:asset', 'Font')).toBe('font');
    expect(classifyRequestKind('/assets/:asset', 'Image')).toBe('image');
    expect(classifyRequestKind('/assets/:asset', 'Media')).toBe('media');
    expect(classifyRequestKind('/assets/:asset', 'Document')).toBe('other');

    const tracker = createTimingTracker({ label: redact });
    const send = (id, url, type, bytes, responseType = type) => {
      tracker.event('requestWillBeSent', { requestId: id, timestamp: 1, type, request: { url: ORIGIN + url, method: 'GET' } });
      tracker.event('responseReceived', { requestId: id, type: responseType, response: { status: 200 } });
      tracker.event('loadingFinished', { requestId: id, timestamp: 1.1, encodedDataLength: bytes });
    };
    send('1', '/api/stats', 'XHR', 300);
    send('2', '/assets/app.js', 'Script', 5000);
    send('3', '/assets/font.woff2', undefined, 800, 'Font');
    send('4', '/socket.io/?EIO=4', 'XHR', 999);
    const byKind = tracker.byKind();
    expect(byKind.api).toEqual({ count: 1, bytes: 300 });
    expect(byKind.script).toEqual({ count: 1, bytes: 5000 });
    expect(byKind.font).toEqual({ count: 1, bytes: 800 });
    expect(byKind.other).toEqual({ count: 0, bytes: 0 });
  });
});

describe('redaction', () => {
  it('prints sanitized field names with sizes and never values', () => {
    const secret = 'Sample Person 192.0.2.10';
    const fields = largestFields({
      items: [{ title: secret, note: 'x'.repeat(50) }, { title: secret, note: 'y' }],
      '0b1f9c2e-1111-2222-3333-444455556666': { owner: secret },
      small: 1,
    });
    expect(fields.map(({ name }) => name)).toEqual(expect.arrayContaining(['items', 'items[].note', ':key']));
    expect(JSON.stringify(fields)).not.toContain('Sample Person');
    expect(JSON.stringify(fields)).not.toContain('0b1f9c2e');
    expect(fields[0].name).toBe('items');
    expect(safeFieldName('user id')).toBe(':key');
    expect(safeFieldName('createdAt')).toBe('createdAt');
  });

  it('reports array payload fields per element and ranks endpoints slowest first', () => {
    expect(largestFields([{ a: 'zzzz' }, { a: 'z', b: 1 }])[0]).toEqual({ name: '[].a', bytes: 9 });
    const rows = rankEndpoints([{ endpoint: '/api/a', status: 'ok', maxMs: 5, bytes: 1, timesMs: [5] }, { endpoint: '/api/b', status: 500 },
      { endpoint: '/api/c', status: 'ok', maxMs: 50, bytes: 1, timesMs: [50] }]);
    expect(rows.map(({ endpoint }) => endpoint)).toEqual(['/api/c', '/api/a', '/api/b']);
    expect(renderEndpointsReport({ endpoints: rows, planned: 4, unreached: ['/api/d'], interrupted: false })).toContain('HTTP 500');
  });
});

describe('parseAuditCliArgs', () => {
  it('defaults and validates', () => {
    expect(parseAuditCliArgs([])).toMatchObject({ width: 1280, json: false, endpoints: [] });
    expect(parseAuditCliArgs(['--width', '390', '--only', '^/media', '--json']).only.test('/media/x')).toBe(true);
    expect(() => parseAuditCliArgs(['--width', '10'])).toThrow('--width');
    expect(() => parseAuditCliArgs(['--only', '('])).toThrow('--only');
    expect(parseAuditCliArgs(['--area', 'film']).area).toBe('film');
    expect(() => parseAuditCliArgs(['--area', 'no-such-area'])).toThrow('--area');
    expect(() => parseAuditCliArgs(['/api/x'])).toThrow();
    expect(parseAuditCliArgs(['/api/system/health?days=7'], { positionals: true }).endpoints).toEqual(['/api/system/health?days=7']);
    expect(() => parseAuditCliArgs(['https://elsewhere.example/api/x'], { positionals: true })).toThrow('/api');
  });

  it('recognizes refused connections without keeping the message', () => {
    expect(isConnectionRefused(new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5553/x'))).toBe(true);
    expect(isConnectionRefused(new Error('Timeout 30000ms exceeded'))).toBe(false);
  });
});

describe('walkPages', () => {
  const fakeBrowser = ({ failures = {}, onVisit = () => {}, images = [] } = {}) => {
    const attempts = {};
    const newPage = async () => {
      let current = '';
      return {
        on: () => {}, setDefaultTimeout: () => {}, url: () => ORIGIN + current, close: async () => {},
        goto: async url => {
          current = new URL(url).pathname;
          attempts[current] = (attempts[current] ?? 0) + 1;
          onVisit(current);
          if (attempts[current] <= (failures[current] ?? 0)) throw new Error('page.goto: net::ERR_CONNECTION_REFUSED');
        },
        evaluate: async fn => {
          const text = String(fn);
          if (text.includes('getEntriesByType')) return images;
          if (text.includes('requestAnimationFrame')) return undefined;
          if (text.includes('getElementById')) return true;
          return { elements: 12, headings: 1, scrollWidth: 400, clientWidth: 400, scrolledX: 0 };
        },
        locator: () => ({ ariaSnapshot: async () => '- button\n- button "Ok"' }),
      };
    };
    const context = {
      route: async () => {}, routeWebSocket: async () => {}, addCookies: async () => {}, close: async () => {}, newPage,
      newCDPSession: async () => ({ on: () => {}, send: async () => {} }),
    };
    return { browser: { newContext: async () => context }, attempts };
  };
  const healthy = async () => ({ status: 200 });

  it('retries a refused page after the health check and measures it', async () => {
    const { browser, attempts } = fakeBrowser({ failures: { '/b': 1 } });
    const seen = [];
    const walked = await walkPages({ browser, origin: ORIGIN, token: null, pages: ['/a', '/b'], width: 1280, request: healthy, tailMs: 0, onPage: p => seen.push(p.path) });
    expect(walked.visited.map(({ path }) => path)).toEqual(['/a', '/b']);
    expect(attempts['/b']).toBe(2);
    expect(walked.visited[0]).toMatchObject({ status: 'ok', elements: 12, unnamedControls: 1 });
    expect(seen).toEqual(['/a', '/b']);
  });

  it('leaves a page that never answers out of the visited set', async () => {
    const { browser } = fakeBrowser({ failures: { '/b': 9 } });
    const unhealthy = async () => ({ status: 503 });
    const walked = await walkPages({ browser, origin: ORIGIN, token: null, pages: ['/a', '/b'], width: 1280, request: unhealthy, tailMs: 0, signal: AbortSignal.timeout(50) });
    expect(walked.visited.map(({ path }) => path)).toEqual(['/a']);
  });

  it('keeps finished pages when interrupted', async () => {
    const abort = new AbortController();
    const { browser } = fakeBrowser({ onVisit: path => { if (path === '/b') abort.abort(); } });
    const walked = await walkPages({ browser, origin: ORIGIN, token: null, pages: ['/a', '/b', '/c'], width: 1280, request: healthy, tailMs: 0, signal: abort.signal });
    expect(walked.visited.map(({ path }) => path)).toEqual(['/a', '/b']);
    const report = buildPagesReport({ width: 1280, planned: ['/a', '/b', '/c'], skipped: [], visited: walked.visited, blocked: walked.blocked, interrupted: true });
    expect(report.unreached).toEqual(['/c']);
  });
});

describe('commands without a usable origin or key', () => {
  it('stop with the existing next-step message instead of launching a browser', async () => {
    const chromium = { launch: () => { throw new Error('must not launch'); } };
    const env = { PORTOS_URL: 'http://192.0.2.1:5553' };
    const pages = await runPagesAudit({ options: parseAuditCliArgs([]), chromium, env });
    expect(pages).toMatchObject({ unverified: 'non-loopback-origin', nextStep: expect.stringContaining('loopback') });
    const endpoints = await runEndpointsAudit({ options: parseAuditCliArgs([], { positionals: true }), chromium, env });
    expect(endpoints.unverified).toBe('non-loopback-origin');
  });

  it('reports a missing credential when the install requires one', async () => {
    const request = async () => ({ status: 200, text: JSON.stringify({ required: true, authenticated: false }) });
    const env = { PORTOS_URL: ORIGIN, PORTOS_AGENT_KEY_FILE: '/nonexistent/agent-key.json' };
    const result = await runPagesAudit({ options: parseAuditCliArgs([]), chromium: {}, env, request });
    expect(result.unverified).toBe('credential-missing');
  });
});

describe('largest images and media', () => {
  it('lists the five largest image and media requests by redacted label', () => {
    const tracker = createTimingTracker({ label: redact });
    for (let index = 1; index <= 7; index++) {
      const id = String(index);
      tracker.event('requestWillBeSent', { requestId: id, timestamp: 1, request: { url: `${ORIGIN}/data/photo-${index}.png`, method: 'GET' }, type: 'Image' });
      tracker.event('loadingFinished', { requestId: id, timestamp: 2, encodedDataLength: index * 100 });
    }
    const summary = page('/film', { assets: tracker.assets() });
    expect(summary.largestAssets).toHaveLength(5);
    expect(summary.largestAssets[0]).toEqual({ endpoint: '/data/:asset', bytes: 700 });
    expect(summary.largestAssets.map(({ bytes }) => bytes)).toEqual([700, 600, 500, 400, 300]);
  });

  it('prints the asset list for flagged pages', () => {
    const heavy = page('/film', {
      rows: { '/data/:asset': { requests: 1, encodedBytes: 2 * 1024 * 1024, duplicates: 0, httpErrors: 0, failed: 0, canceled: 0 } },
      assets: [{ endpoint: '/data/:asset', bytes: 2 * 1024 * 1024 }],
    });
    const text = renderPagesReport(buildPagesReport({ width: 1280, planned: ['/film'], skipped: [], visited: [heavy], blocked: new Map(), interrupted: false }));
    expect(text).toContain('## Largest images and media on flagged pages');
    expect(text).toContain('| /film | /data/:asset | 2048 KiB |');
  });
});

describe('slow walk reads re-read alone', () => {
  const slowPage = path => page(path, { timings: [{ endpoint: '/api/items/:id', ms: 2500, bytes: 10 }] });

  it('reports a walk read that is fast alone as slow in the walk only, and does not flag it', async () => {
    const visited = [slowPage('/a'), slowPage('/b')];
    expect(slowWalkReads(visited)).toEqual([{ endpoint: '/api/items/:id', walkMs: 2500 }]);
    const request = async () => ({ status: 200, text: '{}', bytes: Buffer.from('{}') });
    const soloMs = await readSoloTimes({ endpoints: ['/api/items/:id'], urlsByLabel: new Map([['/api/items/:id', '/api/items/abc']]), origin: ORIGIN, token: null, request });
    expect(soloMs.get('/api/items/:id')).toBeLessThanOrEqual(THRESHOLDS.endpointMs);
    const report = buildPagesReport({ width: 1280, planned: ['/a', '/b'], skipped: [], visited: applySoloReads(visited, soloMs), blocked: new Map(), interrupted: false });
    expect(report.flagged).toEqual([]);
    expect(renderPagesReport(report)).toMatch(/Slow in walk, fast alone/);
    expect(report.pages[0].slowest[0]).toMatchObject({ endpoint: '/api/items/:id', ms: 2500, walkOnly: true });
  });

  it('keeps flagging a walk read whose solo re-read is also over, or that could not be re-read', () => {
    const still = applySoloReads([slowPage('/a')], new Map([['/api/items/:id', THRESHOLDS.endpointMs + 500]]));
    expect(flagsFor(still[0]).map(({ kind }) => kind)).toContain('endpoint-ms');
    const unread = applySoloReads([slowPage('/a')], new Map());
    expect(flagsFor(unread[0]).map(({ kind }) => kind)).toContain('endpoint-ms');
  });

  it('reads no solo time for an endpoint without a GET URL or when the read fails', async () => {
    const failing = async () => { throw new Error('ECONNRESET'); };
    const soloMs = await readSoloTimes({ endpoints: ['/api/items/:id', '/api/other'], urlsByLabel: new Map([['/api/items/:id', '/api/items/abc']]), origin: ORIGIN, token: null, request: failing });
    expect(soloMs.size).toBe(0);
  });
});


const MIB = 1024 * 1024;
const imageFact = (extra = {}) => ({
  naturalWidth: 2048, naturalHeight: 1152, renderedWidth: 160, renderedHeight: 90, bytes: 2 * MIB, classes: [['thumb', 'rounded-lg'], ['card'], ['grid', 'gap-2']], ...extra,
});

describe('oversized images', () => {
  it('reports a 2048x1152 image drawn at 160x90 with its sizes and a class-only locator, and not a 512 px thumbnail', () => {
    const thumbnail = imageFact({ naturalWidth: 512, naturalHeight: 512, renderedWidth: 160, renderedHeight: 90, bytes: 40 * 1024, classes: [['tiny']] });
    const summary = summarizeOversizedImages([imageFact(), thumbnail]);
    expect(summary).toEqual({
      count: 1, bytes: 2 * MIB,
      top: [{ naturalWidth: 2048, naturalHeight: 1152, renderedWidth: 160, renderedHeight: 90, bytes: 2 * MIB, locator: '.thumb.rounded-lg in .card in .grid.gap-2' }],
    });
  });

  it('applies both the 4x area ratio and the 200 KiB floor', () => {
    expect(summarizeOversizedImages([imageFact({ bytes: 200 * 1024 })]).count).toBe(0);
    expect(summarizeOversizedImages([imageFact({ naturalWidth: 319, naturalHeight: 180 })]).count).toBe(0);
    expect(summarizeOversizedImages([imageFact({ naturalWidth: 320, naturalHeight: 180 })]).count).toBe(1);
    expect(summarizeOversizedImages(undefined)).toEqual({ count: 0, bytes: 0, top: [] });
  });

  it('lists a 2 MB image that was fetched but drawn at zero size, and not a small hidden one', () => {
    const hidden = imageFact({ renderedWidth: 0, renderedHeight: 0 });
    expect(summarizeOversizedImages([hidden]).count).toBe(1);
    expect(summarizeOversizedImages([{ ...hidden, bytes: 20 * 1024 }]).count).toBe(0);
  });

  it('counts large image transfers with no measured element and says so in the report', () => {
    const asset = bytes => ({ endpoint: '/data/:asset', bytes, kind: 'image' });
    const visited = page('/film', { assets: [asset(2 * MIB), asset(2 * MIB), asset(50 * 1024), { endpoint: '/x', bytes: 5 * MIB, kind: 'media' }], images: [imageFact()] });
    expect(visited.unmeasuredImageTransfers).toBe(1);
    expect(visited.largestAssets[0]).toEqual({ endpoint: '/x', bytes: 5 * MIB });
    const text = renderPagesReport(buildPagesReport({ width: 1280, planned: ['/film'], skipped: [], visited: [visited], blocked: new Map(), interrupted: false }));
    expect(text).toContain('1 large image transfers (over 200 KiB) on 1 pages had no measured image element');
  });

  it('keeps the five largest and totals every oversized image', () => {
    const many = Array.from({ length: 7 }, (_, index) => imageFact({ bytes: (index + 1) * MIB }));
    const summary = summarizeOversizedImages(many);
    expect(summary.count).toBe(7);
    expect(summary.bytes).toBe(28 * MIB);
    expect(summary.top.map(({ bytes }) => bytes / MIB)).toEqual([7, 6, 5, 4, 3]);
  });

  it('prints only class-name syntax and never an alt, src, id or data-shaped class', () => {
    const hostile = imageFact({
      src: 'http://127.0.0.1:5553/data/photo-of-sample-person.png', alt: 'Sample Person at 192.0.2.10', id: 'avatar-7',
      text: 'caption', classes: [['hero', 'w-[url(/data/x.png)]', 'bad class', 'p"x', 'photo-0b1f9c2e11', 'id-123456', 'md:w-1/2'], [], ['card<script>']],
    });
    const { top } = summarizeOversizedImages([hostile]);
    expect(top[0].locator).toBe('.hero.md:w-1/2');
    expect(top[0].locator).toMatch(/^[A-Za-z0-9_:/.% -]+$/);
    expect(Object.keys(top[0]).sort()).toEqual(['bytes', 'locator', 'naturalHeight', 'naturalWidth', 'renderedHeight', 'renderedWidth']);

    const visited = page('/film', { images: [hostile] });
    const report = buildPagesReport({ width: 1280, planned: ['/film'], skipped: [], visited: [visited], blocked: new Map(), interrupted: false });
    const output = JSON.stringify(report) + renderPagesReport(report);
    for (const secret of ['Sample Person', 'photo-of-sample-person', '192.0.2.10', 'avatar-7', 'caption', '<script', 'url(']) expect(output).not.toContain(secret);
  });

  it('truncates a long locator to 80 characters', () => {
    const long = imageFact({ classes: [Array.from({ length: 20 }, (_, index) => `class-name-${index}`)] });
    expect(summarizeOversizedImages([long]).top[0].locator).toHaveLength(80);
  });

  it('flags the page and renders the Oversized images section and --json field', () => {
    const visited = page('/film', { images: [imageFact()] });
    expect(visited.oversizedImages.count).toBe(1);
    expect(flagsFor(visited).map(({ kind }) => kind)).toContain('oversized-images');
    const report = buildPagesReport({ width: 1280, planned: ['/film'], skipped: [], visited: [visited], blocked: new Map(), interrupted: false });
    expect(report.pages[0].oversizedImages.top[0].locator).toBe('.thumb.rounded-lg in .card in .grid.gap-2');
    const text = renderPagesReport(report);
    expect(text).toContain('## Oversized images');
    expect(text).toContain('| /film | 1 | 2048 KiB | 2048x1152 | 160x90 | 2048 KiB | .thumb.rounded-lg in .card in .grid.gap-2 |');
    expect(renderPagesReport(buildPagesReport({ width: 1280, planned: ['/a'], skipped: [], visited: [page('/a')], blocked: new Map(), interrupted: false }))).not.toContain('Oversized images');
  });

  it('reaches the report through a page walk', async () => {
    const attempts = {};
    const browser = {
      newContext: async () => ({
        route: async () => {}, routeWebSocket: async () => {}, addCookies: async () => {}, close: async () => {},
        newCDPSession: async () => ({ on: () => {}, send: async () => {} }),
        newPage: async () => {
          let current = '';
          return {
            on: () => {}, setDefaultTimeout: () => {}, url: () => ORIGIN + current, close: async () => {},
            goto: async url => { current = new URL(url).pathname; attempts[current] = true; },
            evaluate: async fn => {
              const text = String(fn);
              if (text.includes('getEntriesByType')) return [imageFact({ src: 'http://example.invalid/secret.png' })];
              if (text.includes('requestAnimationFrame')) return undefined;
              if (text.includes('getElementById')) return true;
              return { elements: 12, headings: 1, scrollWidth: 400, clientWidth: 400, scrolledX: 0 };
            },
            locator: () => ({ ariaSnapshot: async () => '' }),
          };
        },
      }),
    };
    const walked = await walkPages({ browser, origin: ORIGIN, token: null, pages: ['/film'], width: 1280, request: async () => ({ status: 200 }), tailMs: 0 });
    expect(walked.visited[0].oversizedImages).toMatchObject({ count: 1, bytes: 2 * MIB });
    expect(JSON.stringify(walked.visited[0])).not.toContain('secret.png');
  });
});

describe('imageFacts (runs in the page)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const element = (classes, box, parent = null) => ({ classList: classes, parentElement: parent, getBoundingClientRect: () => box });

  it('measures loaded images from resource timing and collects class chains without a src', async () => {
    const outer = element(['grid'], {});
    const classless = element([], {}, outer);
    const card = element(['card'], {}, classless);
    const img = { ...element(['thumb'], { width: 160, height: 90 }, card), complete: true, naturalWidth: 2048, naturalHeight: 1152, currentSrc: 'http://host.invalid/a.png', alt: 'Sample Person' };
    const unloaded = { ...element(['x'], { width: 1, height: 1 }), complete: false, naturalWidth: 0, naturalHeight: 0, currentSrc: 'http://host.invalid/b.png' };
    vi.stubGlobal('document', { images: [img, unloaded], querySelectorAll: () => [] });
    vi.stubGlobal('performance', { getEntriesByType: () => [{ name: 'http://host.invalid/a.png', encodedBodySize: 5, transferSize: 2 * MIB }] });
    const facts = await imageFacts();
    expect(facts).toEqual([{
      naturalWidth: 2048, naturalHeight: 1152, renderedWidth: 160, renderedHeight: 90, bytes: 2 * MIB, classes: [['thumb'], ['card'], ['grid']],
    }]);
    expect(JSON.stringify(facts)).not.toMatch(/Sample Person|a\.png/);
  });

  it('decodes a video poster for its natural size', async () => {
    const video = { ...element(['poster-frame'], { width: 160, height: 90 }), poster: 'http://host.invalid/p.jpg' };
    vi.stubGlobal('document', { images: [], querySelectorAll: () => [video, { ...element([], {}), poster: 'http://host.invalid/none.jpg' }] });
    vi.stubGlobal('performance', { getEntriesByType: () => [{ name: 'http://host.invalid/p.jpg', encodedBodySize: MIB, transferSize: 0 }] });
    vi.stubGlobal('Image', function ProbeImage() {
      Object.defineProperty(this, 'src', { set: () => { this.naturalWidth = 1920; this.naturalHeight = 1080; queueMicrotask(() => this.onload()); } });
    });
    expect(await imageFacts()).toEqual([{
      naturalWidth: 1920, naturalHeight: 1080, renderedWidth: 160, renderedHeight: 90, bytes: MIB, classes: [['poster-frame']],
    }]);
  });
});

describe('large responses', () => {
  const okRow = (endpoint, bytes, fields = []) => ({ endpoint, status: 'ok', timesMs: [5, 6], minMs: 5, maxMs: 6, bytes, fields });

  it('lists endpoints over 512 KiB with their largest fields above the timing table', () => {
    const rows = [okRow('/api/small', 1024), okRow('/api/big', 2 * MIB, [{ name: 'items', bytes: 1.5 * MIB }, { name: 'items[].body', bytes: MIB }]),
      okRow('/api/edge', LARGE_RESPONSE_BYTES), { endpoint: '/api/broken', status: 500 }];
    const text = renderEndpointsReport({ endpoints: rows, planned: 4, unreached: [], interrupted: false });
    expect(text).toContain('## Large responses (over 512 KiB)');
    expect(text).toContain('| /api/big | 2048 KiB | items 1536 KiB, items[].body 1024 KiB |');
    const large = text.slice(text.indexOf('## Large responses'), text.indexOf('## Timing'));
    expect(large).not.toContain('/api/small');
    expect(large).not.toContain('/api/edge');
    expect(large).not.toContain('/api/broken');
    expect(text.indexOf('## Large responses')).toBeLessThan(text.indexOf('| Endpoint | Times (ms)'));
  });

  it('omits the section when nothing is large', () => {
    const text = renderEndpointsReport({ endpoints: [okRow('/api/small', 10)], planned: 1, unreached: [], interrupted: false });
    expect(text).not.toContain('Large responses');
    expect(text).toContain('| /api/small |');
  });
});

describe('endpoint discovery and --with-endpoints', () => {
  const env = { PORTOS_URL: ORIGIN };
  const reads = ['/api/brain/threads/aaa', '/api/brain/threads/bbb', '/api/system/health'];
  const apiCalls = [];
  // Password-free whoami, then JSON bodies for the solo and repeated reads.
  const request = async url => {
    const path = url.slice(ORIGIN.length);
    if (path === '/api/auth/whoami') return { status: 200, text: JSON.stringify({ required: false }) };
    apiCalls.push(path);
    return { status: 200, text: '{"ok":true}', bytes: Buffer.from('{"ok":true}') };
  };
  // A browser whose pages answer every configured read through the CDP events the tracker listens to.
  const recordingBrowser = () => {
    const seen = { cacheDisabled: 0, evaluate: 0, aria: 0 };
    const newPage = async () => {
      let handlers = {};
      return {
        on: () => {}, setDefaultTimeout: () => {}, url: () => ORIGIN + '/p', close: async () => {},
        goto: async () => {
          reads.forEach((read, index) => {
            const base = { requestId: String(index), timestamp: 1 };
            handlers.requestWillBeSent?.({ ...base, request: { url: ORIGIN + read, method: 'GET' }, type: 'Fetch' });
            handlers.responseReceived?.({ ...base, response: { status: 200 }, type: 'Fetch' });
            handlers.loadingFinished?.({ ...base, timestamp: 2, encodedDataLength: 10 });
          });
        },
        evaluate: async fn => {
          if (String(fn).includes('getElementById') || String(fn).includes('requestAnimationFrame')) return true;
          seen.evaluate++;
          return String(fn).includes('getEntriesByType') ? [] : { elements: 1, headings: 1, scrollWidth: 1, clientWidth: 1, scrolledX: 0 };
        },
        locator: () => ({ ariaSnapshot: async () => { seen.aria++; return ''; } }),
        _bind: next => { handlers = next; },
      };
    };
    const context = {
      route: async () => {}, routeWebSocket: async () => {}, addCookies: async () => {}, close: async () => {},
      newPage: async () => { const created = await newPage(); context.last = created; return created; },
      newCDPSession: async target => {
        const handlers = {};
        target._bind(handlers);
        return {
          on: (name, handler) => { handlers[name.replace('Network.', '')] = handler; },
          send: async (method, params) => { if (method === 'Network.setCacheDisabled' && params.cacheDisabled) seen.cacheDisabled++; },
        };
      },
    };
    return { chromium: { launch: async () => ({ newContext: async () => context, close: async () => {} }) }, seen };
  };
  const commands = [{ path: '/p' }];

  it('rejects --runs outside 1..10 and defaults to four', () => {
    expect(parseAuditCliArgs([]).runs).toBe(4);
    expect(parseAuditCliArgs(['--runs', '2'], { positionals: true }).runs).toBe(2);
    expect(() => parseAuditCliArgs(['--runs', '0'])).toThrow('--runs');
    expect(() => parseAuditCliArgs(['--runs', '11'])).toThrow('--runs');
    expect(() => parseAuditCliArgs(['--runs', 'x'])).toThrow('--runs');
    expect(parseAuditCliArgs(['--with-endpoints']).withEndpoints).toBe(true);
    expect(parseAuditCliArgs([]).withEndpoints).toBe(false);
  });

  it('skips DOM probes, keeps the cache and reads each route shape once, --runs times', async () => {
    apiCalls.length = 0;
    const { chromium, seen } = recordingBrowser();
    const report = await runEndpointsAudit({ options: parseAuditCliArgs(['--runs', '2'], { positionals: true }), chromium, env, commands, request });
    expect(seen).toEqual({ cacheDisabled: 0, evaluate: 0, aria: 0 });
    expect(report.runs).toBe(2);
    expect(report.endpoints).toHaveLength(2);
    expect(apiCalls).toHaveLength(4);
    expect(apiCalls.filter(path => path.startsWith('/api/brain/threads/'))).toHaveLength(2);
  });

  it('keeps explicit endpoint arguments undeduplicated', async () => {
    apiCalls.length = 0;
    const explicit = ['/api/brain/threads/aaa', '/api/brain/threads/bbb'];
    const report = await runEndpointsAudit({ options: parseAuditCliArgs(['--runs', '1', ...explicit], { positionals: true }), chromium: {}, env, commands, request });
    expect(report.planned).toBe(2);
    expect(apiCalls).toEqual(explicit);
  });

  it('adds the endpoint audit to the page audit from one walk without concrete ids', async () => {
    apiCalls.length = 0;
    const { chromium, seen } = recordingBrowser();
    const report = await runPagesAudit({ options: parseAuditCliArgs(['--with-endpoints', '--runs', '1']), chromium, env, commands, request });
    expect(seen.cacheDisabled).toBe(1);
    expect(seen.evaluate).toBeGreaterThan(0);
    expect(report.endpointAudit).toMatchObject({ kind: 'live-endpoint-audit', runs: 1, planned: 2 });
    expect(JSON.stringify(report)).not.toMatch(/aaa|bbb/);
    expect(renderEndpointsReport(report.endpointAudit)).toContain('1 times each');
    const without = await runPagesAudit({ options: parseAuditCliArgs([]), chromium: recordingBrowser().chromium, env, commands, request });
    expect(without.endpointAudit).toBeUndefined();
  });
});
