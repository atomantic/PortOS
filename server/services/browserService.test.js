import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Shape captured from Chrome 150 when a second top-level navigation supersedes
// an in-flight one: no `responseReceived` ever arrives for the canceled id.
// Shared by both SSRF-pin suites below so the CDP shape is written once.
const loadingFailed = (requestId, errorText) => ({
  method: 'Network.loadingFailed',
  params: { requestId, type: 'Document', errorText, canceled: errorText === 'net::ERR_ABORTED' },
});

describe('browserService config persistence', () => {
  let tempRoot;
  let execPm2;

  beforeEach(() => {
    vi.resetModules();
    tempRoot = createTempDataRoot('portos-browser-service-');
    // The real module controls the PortOS browser of the machine that runs the tests.
    execPm2 = vi.fn();
    vi.doMock('./pm2.js', () => ({ execPm2, listProcessesStrict: vi.fn().mockResolvedValue([]) }));
  });

  afterEach(async () => {
    vi.doUnmock('./pm2.js');
    vi.doUnmock('../lib/fileUtils.js');
    await rm(tempRoot, { recursive: true, force: true });
  });

  async function importService() {
    vi.doMock('../lib/fileUtils.js', async (importOriginal) => {
      const actual = await importOriginal();
      return makePathsProxy(actual, {
        dataRoot: tempRoot,
        // browserDownloads is ~/Downloads, NOT under data/ — the automatic
        // re-rooting can't reach it, so it still needs an explicit override.
        extraOverrides: (root) => ({ browserDownloads: join(root, 'downloads') }),
      });
    });
    return import('./browserService.js');
  }

  it('serves regular downloads and refuses file symlinks under the download root', async () => {
    await importService();
    const router = (await import('../routes/browser.js')).default;
    const app = express();
    app.use('/api/browser', router);
    app.use(errorMiddleware);

    const downloads = join(tempRoot, 'downloads');
    await mkdir(downloads);
    await writeFile(join(downloads, 'example.txt'), 'download fixture');
    await symlink(join(downloads, 'example.txt'), join(downloads, 'linked.txt'), 'file');

    const file = await request(app).get('/api/browser/downloads/example.txt');
    expect(file.status).toBe(200);
    expect(file.text).toBe('download fixture');
    const linked = await request(app).get('/api/browser/downloads/linked.txt');
    expect(linked.status).toBe(404);
  });

  it('atomically saves normalized config with a derived macOS app bundle', async () => {
    const service = await importService();
    const saved = await service.saveConfig({
      chromePath: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    });

    expect(saved.macAppBundle).toBe('/Applications/Google Chrome Canary.app');
    const onDisk = JSON.parse(await readFile(join(tempRoot, 'browser-config.json'), 'utf-8'));
    expect(onDisk.macAppBundle).toBe('/Applications/Google Chrome Canary.app');
  });

  it('clears custom browser paths through the config API and preserves omitted paths', async () => {
    const service = await importService();
    const router = (await import('../routes/browser.js')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/browser', router);
    app.use(errorMiddleware);
    const customPaths = {
      chromePath: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      macAppBundle: '/Applications/Google Chrome Canary.app',
    };
    await service.saveConfig(customPaths);

    const unchanged = await request(app).put('/api/browser/config').send({ headless: true });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toMatchObject(customPaths);

    // Clearing the binary input also clears its derived bundle to null.
    const cleared = await request(app).put('/api/browser/config').send({
      chromePath: '', macAppBundle: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty('chromePath');
    expect(cleared.body).not.toHaveProperty('macAppBundle');
    const onDisk = JSON.parse(await readFile(join(tempRoot, 'browser-config.json'), 'utf-8'));
    expect(onDisk).not.toHaveProperty('chromePath');
    expect(onDisk).not.toHaveProperty('macAppBundle');
    expect(onDisk.headless).toBe(true);

    const invalid = await request(app).put('/api/browser/config').send({ macAppBundle: 42 });
    expect(invalid.status).toBe(400);
  });

  it('reloads config after the setup script writes browser-config.json directly', async () => {
    const service = await importService();
    await service.saveConfig({ cdpPort: 5556 });
    await mkdir(tempRoot, { recursive: true });
    const configPath = join(tempRoot, 'browser-config.json');
    await writeFile(configPath, JSON.stringify({ cdpPort: 6000, headless: false }));
    const later = new Date(Date.now() + 1000);
    await utimes(configPath, later, later);

    const reloaded = await service.getConfig();
    expect(reloaded.cdpPort).toBe(6000);
    expect(reloaded.headless).toBe(false);
  });

  it('keeps cached config unchanged when atomicWrite fails', async () => {
    let failWrite = false;
    vi.doMock('../lib/fileUtils.js', async (importOriginal) => {
      const actual = await importOriginal();
      const proxied = makePathsProxy(actual, {
        dataRoot: tempRoot,
        extraOverrides: (root) => ({ browserDownloads: join(root, 'downloads') }),
      });
      return {
        ...proxied,
        atomicWrite: vi.fn(async (...args) => {
          if (failWrite) throw new Error('ENOSPC: no space left on device');
          return actual.atomicWrite(...args);
        }),
      };
    });
    const service = await import('./browserService.js');
    await service.saveConfig({ cdpPort: 5556, headless: false });

    failWrite = true;
    await expect(service.updateConfig({ cdpPort: 6111, headless: true }))
      .rejects.toThrow('ENOSPC: no space left on device');

    const loaded = await service.getConfig();
    expect(loaded.cdpPort).toBe(5556);
    expect(loaded.headless).toBe(false);
  });

  it('refuses lifecycle and config changes while a restart review is in progress', async () => {
    const service = await importService();
    let finish;
    const pending = service.restartBrowser({ beforeRestart: () => new Promise((_, reject) => { finish = () => reject(new Error('cancel test')); }) });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    for (const operation of [() => service.stopBrowser(), () => service.launchBrowser(),
      () => service.saveConfig({}), () => service.updateConfig({ headless: true }), () => service.restartBrowser()]) {
      await expect(operation()).rejects.toMatchObject({ status: 409, code: 'BROWSER_OPERATION_BUSY' });
    }
    finish();
    await expect(pending).rejects.toThrow('cancel test');
    expect(execPm2).not.toHaveBeenCalled();
    await expect(service.updateConfig({ headless: true })).resolves.toMatchObject({ headless: true });
  });
});

// Issue #8164: the strict, mapped-shape reader (`listProcessesStrict`)
// replaces a private `execPm2(['jlist'])` parse here — `null` (a FAILED read)
// must not collapse into the same `exists: false` a genuinely absent process
// reports.
describe('getProcessStatus (PM2 read — absent-vs-empty contract)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('./pm2.js');
  });

  async function importServiceWithPm2(listProcessesStrictImpl) {
    vi.doMock('./pm2.js', () => ({
      execPm2: vi.fn(),
      listProcessesStrict: vi.fn(listProcessesStrictImpl)
    }));
    return import('./browserService.js');
  }

  it('reports the matched process from the mapped shape', async () => {
    const service = await importServiceWithPm2(async () => [
      { name: 'portos-browser', status: 'online', pm_id: 1, pid: 456, memory: 1024, cpu: 2, uptime: 9999, restarts: 0, unstableRestarts: 0 }
    ]);

    const status = await service.getProcessStatus();

    expect(status).toEqual({
      exists: true,
      status: 'online',
      pm2_id: 1,
      pid: 456,
      memory: 1024,
      cpu: 2,
      uptime: 9999,
      restarts: 0,
      unstableRestarts: 0
    });
  });

  it('reports not_found for a successful read with no matching process', async () => {
    const service = await importServiceWithPm2(async () => []);

    const status = await service.getProcessStatus();

    expect(status).toEqual({ exists: false, status: 'not_found', pm2_id: null });
  });

  it('reports unavailable, never exists:false, when the PM2 read fails', async () => {
    const service = await importServiceWithPm2(async () => null);

    const status = await service.getProcessStatus();

    expect(status).toEqual({ exists: null, status: 'unavailable', pm2_id: null });
  });
});

describe('pickMainFrameHops (SSRF pin — main-frame connection IPs)', () => {
  // Pure helper: no data-root proxy needed, import the real module directly.
  let pickMainFrameHops;
  beforeEach(async () => {
    vi.resetModules();
    ({ pickMainFrameHops } = await import('./browserService.js'));
  });

  // A main-document navigation: requestId === loaderId marks the top frame.
  const docRequest = (requestId, url, remoteIPAddress, redirectResponse) => ({
    method: 'Network.requestWillBeSent',
    params: { requestId, loaderId: requestId, type: 'Document', request: { url }, ...(redirectResponse ? { redirectResponse } : {}) },
  });
  const docResponse = (requestId, url, remoteIPAddress) => ({
    method: 'Network.responseReceived',
    params: { requestId, type: 'Document', response: { url, remoteIPAddress, status: 200 } },
  });

  it('captures the single-hop main document response IP', () => {
    const { hops, finalUrl, mainRequestIds } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
    ]);
    expect(mainRequestIds).toEqual(['R1']);
    expect(finalUrl).toBe('https://ex.com/a');
    expect(hops).toEqual([{
      requestId: 'R1',
      url: 'https://ex.com/a',
      remoteIPAddress: '93.184.216.34',
      status: 200,
      fromServiceWorker: false,
      fromDiskCache: false,
      fromPrefetchCache: false,
      serviceWorkerResponseSource: null,
    }]);
  });

  it('threads the delivery flags of every hop through (redirect AND final response)', () => {
    // The gate needs to tell "no peer IP, no explanation" from "Chrome reported it
    // made no connection", so the raw CDP delivery fields ride on each hop.
    const { hops } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      {
        method: 'Network.requestWillBeSent',
        params: {
          requestId: 'R1',
          loaderId: 'R1',
          type: 'Document',
          request: { url: 'https://ex.com/b' },
          redirectResponse: { url: 'https://ex.com/a', remoteIPAddress: '93.184.216.34', status: 302, fromPrefetchCache: true },
        },
      },
      {
        method: 'Network.responseReceived',
        params: {
          requestId: 'R1',
          type: 'Document',
          response: { url: 'https://ex.com/b', remoteIPAddress: '', status: 200, fromServiceWorker: true, serviceWorkerResponseSource: 'cache-storage' },
        },
      },
    ]);
    expect(hops[0]).toMatchObject({ fromPrefetchCache: true, fromServiceWorker: false, serviceWorkerResponseSource: null });
    expect(hops[1]).toMatchObject({ fromServiceWorker: true, fromDiskCache: false, serviceWorkerResponseSource: 'cache-storage' });
  });

  it('captures EVERY redirect hop IP plus the final response (per-hop pin)', () => {
    const { hops } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      // redirect: the response that caused the redirect rides on the NEXT request
      docRequest('R1', 'http://127.0.0.1:5555/secret', '', { url: 'https://ex.com/a', remoteIPAddress: '93.184.216.34', status: 302 }),
      docResponse('R1', 'http://127.0.0.1:5555/secret', '127.0.0.1'),
    ]);
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34', '127.0.0.1']);
  });

  it('captures a SECOND top-level navigation (client-side nav during settle)', () => {
    // A page that loads clean (R1 → public), then location.replace()s to a new
    // top-level document (R2, a fresh requestId===loaderId) Chrome dials at
    // metadata during the settle window. Both main-frame loads must be captured.
    const { hops, finalUrl, mainRequestIds } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://evil.example/x', ''),
      docResponse('R2', 'https://evil.example/x', '169.254.169.254'),
    ]);
    expect(mainRequestIds).toEqual(['R1', 'R2']);
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34', '169.254.169.254']);
    expect(finalUrl).toBe('https://evil.example/x');
  });

  it('ignores sub-resource requests (requestId !== loaderId)', () => {
    const { hops, mainRequestIds } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      // A sub-resource: different requestId/loaderId, type Image — must be excluded.
      { method: 'Network.requestWillBeSent', params: { requestId: 'R2', loaderId: 'R1', type: 'Image', request: { url: 'http://169.254.169.254/latest' } } },
      { method: 'Network.responseReceived', params: { requestId: 'R2', type: 'Image', response: { url: 'http://169.254.169.254/latest', remoteIPAddress: '169.254.169.254', status: 200 } } },
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
    ]);
    expect(mainRequestIds).toEqual(['R1']);
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34']);
  });

  it('flags a top-level navigation that started but has no response yet (in-flight → pending)', () => {
    // R1 completed clean; R2 (a client-side nav) STARTED during settle but the
    // socket closed before its responseReceived — its final IP is unverified, so
    // the caller must fail closed rather than read a possibly-private page.
    const { hops, mainRequestIds, pendingMainRequestIds } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://evil.example/x', ''),
    ]);
    expect(mainRequestIds).toEqual(['R1', 'R2']);
    expect(pendingMainRequestIds).toEqual(['R2']);
    // R2 contributed no hop (no response captured), so its IP was never checked.
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34']);
  });

  it('drops a canceled top-level navigation from pending (loadingFailed, no response)', () => {
    const { mainRequestIds, pendingMainRequestIds } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://ex.com/b', ''),
      loadingFailed('R2', 'net::ERR_ABORTED'),
    ]);
    expect(mainRequestIds).toEqual(['R1', 'R2']);
    expect(pendingMainRequestIds).toEqual([]);
  });

  it('names each pending navigation by its latest requested URL (redirects included)', () => {
    const { pendingMainRequestIds, pendingMainRequestUrls } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://ex.com/b', ''),
      // Preserve redirect identity in the capture, independently of diagnostics.
      {
        method: 'Network.requestWillBeSent',
        params: {
          requestId: 'R2', loaderId: 'R2', type: 'Document', request: { url: 'https://ex.com/c' },
          redirectResponse: { url: 'https://ex.com/b', remoteIPAddress: '93.184.216.34', status: 302 },
        },
      },
    ]);
    expect(pendingMainRequestIds).toEqual(['R2']);
    expect(pendingMainRequestUrls).toEqual(['https://ex.com/c']);
  });

  it('returns no hops when no main-frame document load is present', () => {
    const { hops, mainRequestIds, finalUrl } = pickMainFrameHops([
      { method: 'Network.requestWillBeSent', params: { requestId: 'R2', loaderId: 'R1', type: 'Image', request: { url: 'https://cdn/x.png' } } },
    ]);
    expect(mainRequestIds).toEqual([]);
    expect(hops).toEqual([]);
    expect(finalUrl).toBeNull();
  });

  it('with topFrameId, ignores a sub-frame (iframe) document that also has requestId===loaderId', () => {
    // CDP marks the main resource of EVERY frame with requestId===loaderId, so an
    // iframe document (F2, its own frameId) looks like a top-level nav. Passing the
    // top frame's frameId restricts main-frame classification to F1 only — the
    // slow/cached iframe (F2, no response yet) must NOT gate the pending check.
    const msgs = [
      { method: 'Network.requestWillBeSent', params: { requestId: 'R1', loaderId: 'R1', frameId: 'F1', type: 'Document', request: { url: 'https://ex.com/a' } } },
      { method: 'Network.responseReceived', params: { requestId: 'R1', frameId: 'F1', type: 'Document', response: { url: 'https://ex.com/a', remoteIPAddress: '93.184.216.34', status: 200 } } },
      // Sub-frame document: distinct frameId, still requestId===loaderId, no response.
      { method: 'Network.requestWillBeSent', params: { requestId: 'R2', loaderId: 'R2', frameId: 'F2', type: 'Document', request: { url: 'https://widget.example/iframe' } } },
    ];
    const { mainRequestIds, pendingMainRequestIds, hops } = pickMainFrameHops(msgs, 'F1');
    expect(mainRequestIds).toEqual(['R1']);
    expect(pendingMainRequestIds).toEqual([]);
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34']);
    // Without the frameId hint, the old classifier over-refuses (F2 is pending).
    const legacy = pickMainFrameHops(msgs);
    expect(legacy.pendingMainRequestIds).toEqual(['R2']);
  });

  it('falls back to requestId===loaderId when no request matches topFrameId', () => {
    // A frameId-format surprise (topFrameId matches nothing in the stream) must not
    // regress to refuse-all — retain the legacy classification.
    const { mainRequestIds, hops } = pickMainFrameHops([
      docRequest('R1', 'https://ex.com/a', ''),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
    ], 'FRAME-THAT-DOES-NOT-EXIST');
    expect(mainRequestIds).toEqual(['R1']);
    expect(hops.map((h) => h.remoteIPAddress)).toEqual(['93.184.216.34']);
  });
});

describe('hopMadeNoConnection (no-network delivery classifier)', () => {
  let hopMadeNoConnection;
  beforeEach(async () => {
    vi.resetModules();
    ({ hopMadeNoConnection } = await import('./browserService.js'));
  });

  it('classifies only explicitly no-network deliveries', () => {
    expect(hopMadeNoConnection({ fromDiskCache: true })).toBe(true);
    expect(hopMadeNoConnection({ fromPrefetchCache: true })).toBe(true);
    expect(hopMadeNoConnection({ serviceWorkerResponseSource: 'cache-storage' })).toBe(true);
    expect(hopMadeNoConnection({ serviceWorkerResponseSource: 'http-cache' })).toBe(true);
    expect(hopMadeNoConnection({ serviceWorkerResponseSource: 'fallback-code' })).toBe(true);
    // A service worker that passed the request THROUGH to the network did make a
    // connection — it just isn't annotated with the peer IP. Not exempt.
    expect(hopMadeNoConnection({ fromServiceWorker: true, serviceWorkerResponseSource: 'network' })).toBe(false);
    expect(hopMadeNoConnection({ fromServiceWorker: true })).toBe(false);
    expect(hopMadeNoConnection({})).toBe(false);
    expect(hopMadeNoConnection(null)).toBe(false);
  });
});

describe('navigationWasCanceled (abandoned vs failed-against-a-peer)', () => {
  let navigationWasCanceled;
  beforeEach(async () => {
    vi.resetModules();
    ({ navigationWasCanceled } = await import('./browserService.js'));
  });

  it('accepts either cancel signal alone, and nothing else', () => {
    // Chrome 150 sends both on a superseded navigation, but taking either alone
    // keeps the classification working if a build reports only one.
    expect(navigationWasCanceled({ canceled: true, errorText: 'net::ERR_ABORTED' })).toBe(true);
    expect(navigationWasCanceled({ canceled: true, errorText: 'net::ERR_FAILED' })).toBe(true);
    expect(navigationWasCanceled({ canceled: false, errorText: 'net::ERR_ABORTED' })).toBe(true);
    // A real connection outcome we could not pin — never treated as abandoned.
    expect(navigationWasCanceled({ canceled: false, errorText: 'net::ERR_CONNECTION_RESET' })).toBe(false);
    expect(navigationWasCanceled({ errorText: 'net::ERR_CONNECTION_REFUSED' })).toBe(false);
    expect(navigationWasCanceled({})).toBe(false);
    expect(navigationWasCanceled(null)).toBe(false);
  });
});

describe('ssrfPinRefusalReason (SSRF pin gate)', () => {
  let ssrfPinRefusalReason;
  beforeEach(async () => {
    vi.resetModules();
    ({ ssrfPinRefusalReason } = await import('./browserService.js'));
  });

  const allow = (ip) => !ip.startsWith('127.') && !ip.startsWith('169.254.');
  const docRequest = (requestId, url, redirectResponse) => ({
    method: 'Network.requestWillBeSent',
    params: { requestId, loaderId: requestId, type: 'Document', request: { url }, ...(redirectResponse ? { redirectResponse } : {}) },
  });
  const docResponse = (requestId, url, remoteIPAddress, delivery = {}) => ({
    method: 'Network.responseReceived',
    params: { requestId, type: 'Document', response: { url, remoteIPAddress, status: 200, ...delivery } },
  });

  it('passes (null) when every main-frame hop dialed an allowed IP', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
    ], allow, 'https://ex.com/a');
    expect(reason).toBeNull();
  });

  it('refuses a hop that dialed a disallowed IP', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'http://127.0.0.1/x'),
      docResponse('R1', 'http://127.0.0.1/x', '127.0.0.1'),
    ], allow, 'http://127.0.0.1/x');
    expect(reason).toBe('Chrome connected to a disallowed address');
  });

  it('refuses an in-flight top-level navigation without exposing its URL', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://example.org/private-record?token=example-secret#private-fragment'),
    ], allow, 'https://ex.com/a');
    expect(reason).toMatch(/still in flight/);
    expect(reason).toContain('1 pending');
    expect(reason).not.toMatch(/example\.org|private-record|example-secret|private-fragment/);
  });

  // The Stacker News regression: a single-page app supersedes its own in-flight
  // navigation routinely, and the gate counted that dead load as "still in
  // flight" forever, refusing a perfectly clean read at random.
  it('does NOT refuse a top-level navigation Chrome canceled, but DOES refuse one still open', () => {
    const canceled = [
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://ex.com/b'),
      loadingFailed('R2', 'net::ERR_ABORTED'),
    ];
    expect(ssrfPinRefusalReason(canceled, allow, 'https://ex.com/a')).toBeNull();

    const reason = ssrfPinRefusalReason([...canceled, docRequest('R3', 'https://ex.com/c')], allow, 'https://ex.com/a');
    expect(reason).toMatch(/still in flight/);
    expect(reason).toContain('1 pending');
    expect(reason).not.toContain('https://ex.com/b');
  });

  // A failure that lands AFTER the response (a truncated body) must not undo the
  // pin: that hop was already verified and its IP still has to pass.
  it('keeps verifying a hop whose body failed after the response was received', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'http://127.0.0.1/x'),
      docResponse('R1', 'http://127.0.0.1/x', '127.0.0.1'),
      loadingFailed('R1', 'net::ERR_CONNECTION_RESET'),
    ], allow, 'http://127.0.0.1/x');
    expect(reason).toBe('Chrome connected to a disallowed address');
  });

  // The relaxation is scoped to CANCELED loads. A connection-level failure means
  // Chrome DID reach a peer and got an answer back, and loadingFailed carries no
  // remoteIPAddress — so a private endpoint that accepts and resets must not be
  // able to retire itself from the gate by failing.
  it('still refuses a navigation that failed against a peer rather than being canceled', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'https://rebind.example/x'),
      loadingFailed('R2', 'net::ERR_CONNECTION_RESET'),
    ], allow, 'https://ex.com/a');
    expect(reason).toMatch(/still in flight/);
    expect(reason).toContain('1 pending');
    expect(reason).not.toContain('https://rebind.example/x');
  });

  it('refuses when no main-frame document response was observed', () => {
    expect(ssrfPinRefusalReason([], allow, 'https://ex.com/a')).toMatch(/no main-frame document response/);
  });

  it('refuses a main document with a missing/empty remote IP (unverifiable)', () => {
    const url = 'https://example.com/private-record?token=example-secret#private-fragment';
    const reason = ssrfPinRefusalReason([
      docRequest('R1', url),
      docResponse('R1', url, ''),
    ], allow, url);
    expect(reason).toMatch(/unverifiable address/);
    expect(reason).not.toMatch(/example\.com|private-record|example-secret|private-fragment/);
    // The refusal names the cause so the next occurrence is diagnosable.
    expect(reason).toMatch(/no remoteIPAddress; fromServiceWorker=false, fromDiskCache=false, fromPrefetchCache=false, serviceWorkerResponseSource=none/);
  });

  it('refuses a service-worker main document that passed the fetch to the NETWORK (empty IP, no no-network flag)', () => {
    // The exact shape that broke Stacker News: the SW mediated the document, so
    // Chrome reports no peer IP even though a real h2 fetch happened. That is NOT
    // a no-network delivery, so the fail-closed gate must still refuse — the fix
    // is the `Network.setBypassServiceWorker` in navigateToUrlPinned, not a
    // relaxation here.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://pwa.example/'),
      docResponse('R1', 'https://pwa.example/', '', { fromServiceWorker: true, serviceWorkerResponseSource: 'network' }),
    ], allow, 'https://pwa.example/');
    expect(reason).toMatch(/unverifiable address/);
    expect(reason).toMatch(/fromServiceWorker=true/);
    expect(reason).toMatch(/serviceWorkerResponseSource=network/);
  });

  it('allows a cache-served hop when an EARLIER hop of the SAME navigation verified a real IP', () => {
    // R1 redirected through a network hop that pinned a real address; the final
    // hop of that same chain was answered from the disk cache — no connection was
    // made, so there is nothing to pin and refusing would be a false positive.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docRequest('R1', 'https://ex.com/b', { url: 'https://ex.com/a', remoteIPAddress: '93.184.216.34', status: 302 }),
      docResponse('R1', 'https://ex.com/b', '', { fromDiskCache: true }),
    ], allow, 'https://ex.com/a');
    expect(reason).toBeNull();
  });

  it('allows a service-worker hop served from cache-storage on a chain that verified a real IP', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://pwa.example/'),
      docRequest('R1', 'https://pwa.example/offline', { url: 'https://pwa.example/', remoteIPAddress: '93.184.216.34', status: 302 }),
      docResponse('R1', 'https://pwa.example/offline', '', { fromServiceWorker: true, serviceWorkerResponseSource: 'cache-storage' }),
    ], allow, 'https://pwa.example/');
    expect(reason).toBeNull();
  });

  it('refuses a cache-served navigation that a DIFFERENT navigation verified (cross-nav borrow)', () => {
    // R1 loaded clean from public, then the page client-side-navigated to a
    // cached document. R1's verified IP says nothing about R2's origin — a
    // previously cached loopback/private document would otherwise be admitted
    // unpinned, so the exemption must not cross navigations.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      docRequest('R2', 'http://127.0.0.1/secret'),
      docResponse('R2', 'http://127.0.0.1/secret', '', { fromDiskCache: true }),
    ], allow, 'https://ex.com/a');
    expect(reason).toMatch(/unverifiable address/);
    expect(reason).toMatch(/no verified network address for this navigation/);
  });

  it('refuses a cache-served hop whose URL host is blocked, even on a verified chain', () => {
    // A connectionless hop carries one address signal — its own URL. A redirect
    // from a verified public hop into a cached loopback document must still fail.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docRequest('R1', 'http://127.0.0.1/secret', { url: 'https://ex.com/a', remoteIPAddress: '93.184.216.34', status: 302 }),
      docResponse('R1', 'http://127.0.0.1/secret', '', { fromDiskCache: true }),
    ], allow, 'https://ex.com/a');
    expect(reason).toMatch(/unverifiable address/);
  });

  it('refuses a cache-served main document when NO hop of that navigation verified an IP', () => {
    // A fully cache-served navigation pinned nothing at all — a cache flag can
    // never stand in for a network check, so this still fails closed.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://pwa.example/'),
      docResponse('R1', 'https://pwa.example/', '', { fromServiceWorker: true, serviceWorkerResponseSource: 'cache-storage' }),
    ], allow, 'https://pwa.example/');
    expect(reason).toMatch(/unverifiable address/);
    expect(reason).toMatch(/no verified network address for this navigation/);
  });

  it('still refuses a disallowed sub-resource on a page whose main doc was cache-served', () => {
    // The no-connection exception covers ONLY the main-frame empty-IP check;
    // every real connection the page made is still verified by collectConnectedIps.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://pwa.example/'),
      docRequest('R1', 'https://pwa.example/app', { url: 'https://pwa.example/', remoteIPAddress: '93.184.216.34', status: 302 }),
      docResponse('R1', 'https://pwa.example/app', '', { fromDiskCache: true }),
      { method: 'Network.responseReceived', params: { requestId: 'R3', type: 'XHR', response: { url: 'https://pwa.example/latest/meta-data', remoteIPAddress: '169.254.169.254', status: 200 } } },
    ], allow, 'https://pwa.example/');
    expect(reason).toBe('Chrome connected to a disallowed address');
  });

  it('refuses a SUB-RESOURCE / fetch that dialed a blocked IP (rebind after page load)', () => {
    // Main doc loads clean from public, then the page fetch()es its now-private-
    // resolving hostname (a subresource, type XHR). Its real IP must be checked.
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      { method: 'Network.responseReceived', params: { requestId: 'R2', type: 'XHR', response: { url: 'https://ex.com/latest/meta-data', remoteIPAddress: '169.254.169.254', status: 200 } } },
    ], allow, 'https://ex.com/a');
    expect(reason).toBe('Chrome connected to a disallowed address');
  });

  it('ignores sub-resources with an empty remote IP (data:/blob:/cache — no connection)', () => {
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      { method: 'Network.responseReceived', params: { requestId: 'R2', type: 'Image', response: { url: 'data:image/png;base64,AAAA', remoteIPAddress: '', status: 200 } } },
    ], allow, 'https://ex.com/a');
    expect(reason).toBeNull();
  });

  it('allows an RFC1918 LAN sub-resource (only loopback/link-local/metadata are blocked)', () => {
    // isBlockedIngestHost does NOT block 192.168/10/172.16 — LAN pages stay ingestible.
    const lanAllow = (ip) => !ip.startsWith('127.') && !ip.startsWith('169.254.');
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://wiki.lan/a'),
      docResponse('R1', 'https://wiki.lan/a', '192.168.1.10'),
      { method: 'Network.responseReceived', params: { requestId: 'R2', type: 'Script', response: { url: 'https://wiki.lan/app.js', remoteIPAddress: '192.168.1.10', status: 200 } } },
    ], lanAllow, 'https://wiki.lan/a');
    expect(reason).toBeNull();
  });

  it('refuses a WebSocket opened to a blocked host literal (ws:// to loopback/localhost)', () => {
    // CDP gives WS no remoteIPAddress, so we gate on the WS host — this catches a
    // direct ws://localhost / ws://127.0.0.1 (host-level, not IP-level, check).
    const hostAllow = (h) => h !== 'localhost' && !h.startsWith('127.') && h !== '::1';
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      { method: 'Network.webSocketCreated', params: { requestId: 'W1', url: 'ws://localhost:9222/devtools' } },
    ], hostAllow, 'https://ex.com/a');
    expect(reason).toBe('page opened a WebSocket to a disallowed host');
  });

  it('allows a WebSocket to a normal public host', () => {
    const hostAllow = (h) => h !== 'localhost' && !h.startsWith('127.');
    const reason = ssrfPinRefusalReason([
      docRequest('R1', 'https://ex.com/a'),
      docResponse('R1', 'https://ex.com/a', '93.184.216.34'),
      { method: 'Network.webSocketCreated', params: { requestId: 'W1', url: 'wss://realtime.example.com/socket' } },
    ], hostAllow, 'https://ex.com/a');
    expect(reason).toBeNull();
  });

  it('passes a public page that embeds a slow iframe when the top frameId is pinned', () => {
    // Top document loads clean from public; an embedded iframe (its own frameId,
    // requestId===loaderId) is still in flight at settle-end. Without the frameId
    // pin this over-refuses ("still in flight"); with it, only F1 gates the check.
    const msgs = [
      { method: 'Network.requestWillBeSent', params: { requestId: 'R1', loaderId: 'R1', frameId: 'F1', type: 'Document', request: { url: 'https://ex.com/article' } } },
      { method: 'Network.responseReceived', params: { requestId: 'R1', frameId: 'F1', type: 'Document', response: { url: 'https://ex.com/article', remoteIPAddress: '93.184.216.34', status: 200 } } },
      { method: 'Network.requestWillBeSent', params: { requestId: 'R2', loaderId: 'R2', frameId: 'F2', type: 'Document', request: { url: 'https://widget.example/embed' } } },
    ];
    expect(ssrfPinRefusalReason(msgs, allow, 'https://ex.com/article', 'F1')).toBeNull();
    // Sanity: the legacy classifier (no frameId) over-refuses the same stream.
    expect(ssrfPinRefusalReason(msgs, allow, 'https://ex.com/article')).toMatch(/still in flight/);
  });
});

// ---------------------------------------------------------------------------
// Tab ownership (#3365). `navigateToUrlPinned` opens the tab, so it — not each
// caller — decides when the tab dies. These drive the real function against a
// FAKE CDP endpoint (a local HTTP + WebSocket server speaking just enough of the
// protocol) because the behaviour under test is which `/json/close/<id>` calls
// the function itself makes. NOTE: this is a protocol-level fake, not a live
// Chrome; it asserts the close request is issued, not that Chrome honored it.
// ---------------------------------------------------------------------------
describe('navigateToUrlPinned tab ownership (closeAfterRead)', () => {
  const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  let fake;
  let tempRoot;

  // Minimal CDP: PUT /json/new hands out a blank tab, /json/close/<id> is
  // recorded, and the socket answers Page.navigate with a frameId + a pinned
  // main-frame Document response, then Runtime.evaluate with `evalValue`.
  async function startFakeCdp({ evalValue = null, remoteIPAddress = '93.184.216.34', navigateError = null, status = 200, createTargetError = false, children = [], sharedWorkers = [], rejectAutoAttach = null, dropBrowserSession = false, topFrameId = 'F1', navigateResult = {}, earlierEvents = [] } = {}) {
    const contextCommands = [];
    const childCommands = {};
    const pageCommands = [];
    const browserSockets = [];
    const opened = [];
    const closed = [];
    const navigations = [];
    let port = 0;
    const server = createServer((req, res) => {
      const path = req.url || '';
      if (path === '/json/version' || path === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(path === '/json/version'
          ? { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/example` }
          : [{ id: 'private-tab', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/private-tab` }]));
        return;
      }
      if (req.method === 'PUT' && path.startsWith('/json/new')) {
        const id = `tab-${opened.length + 1}`;
        opened.push(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` }));
        return;
      }
      if (path.startsWith('/json/close/')) {
        closed.push(decodeURIComponent(path.slice('/json/close/'.length)));
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('Target is closing');
        return;
      }
      res.writeHead(404);
      res.end('');
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => {
      const isBrowser = req.url.startsWith('/devtools/browser/');
      if (isBrowser) browserSockets.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const attach = ({ sessionId, type, url }) => ws.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: { sessionId, targetInfo: { targetId: `${sessionId}-target`, type, url }, waitingForDebugger: true },
        }));
        // A child runs, and so makes its requests, only once it is resumed. Its
        // earlier commands are rejected to prove that a rejection never strands it.
        if (msg.sessionId) {
          (childCommands[msg.sessionId] ??= []).push(msg.method);
          const child = [...children, ...sharedWorkers].find(({ sessionId }) => sessionId === msg.sessionId);
          const resumed = msg.method === 'Runtime.runIfWaitingForDebugger';
          ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, ...(resumed ? { result: {} } : { error: { message: 'unsupported' } }) }));
          if (resumed) for (const event of child.events) ws.send(JSON.stringify({ sessionId: msg.sessionId, ...event }));
          return;
        }
        if (msg.method === 'Target.setAutoAttach' && rejectAutoAttach === (isBrowser ? 'browser' : 'page')) {
          ws.send(JSON.stringify({ id: msg.id, error: { message: 'unavailable' } }));
          return;
        }
        if (isBrowser) {
          contextCommands.push([msg.method, msg.params]);
          if (msg.method === 'Target.setAutoAttach') sharedWorkers.forEach(attach);
          if (msg.method === 'Target.createTarget' && createTargetError) {
            ws.send(JSON.stringify({ id: msg.id, error: { message: 'target unavailable' } }));
            return;
          }
          const result = {
            'Target.createBrowserContext': { browserContextId: 'private-context' },
            'Target.createTarget': { targetId: 'private-tab' },
            'Target.disposeBrowserContext': {},
          }[msg.method];
          ws.send(JSON.stringify({ id: msg.id, result }));
          return;
        }
        pageCommands.push([msg.method, msg.params]);
        if (msg.method === 'Page.navigate') {
          navigations.push(msg.params.url);
          if (dropBrowserSession) browserSockets.forEach((socket) => socket.close());
          if (navigateError) {
            ws.send(JSON.stringify({ id: msg.id, error: { message: navigateError } }));
            return;
          }
          const url = msg.params.url;
          for (const event of earlierEvents) ws.send(JSON.stringify(event));
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: topFrameId, loaderId: 'R1', ...navigateResult } }));
          if (navigateResult.errorText) return;
          ws.send(JSON.stringify({
            method: 'Network.requestWillBeSent',
            params: { requestId: 'R1', loaderId: 'R1', frameId: topFrameId, type: 'Document', request: { url } },
          }));
          ws.send(JSON.stringify({
            method: 'Network.responseReceived',
            params: { requestId: 'R1', loaderId: 'R1', frameId: topFrameId, type: 'Document', response: { url, remoteIPAddress, status } },
          }));
          children.forEach(attach);
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: evalValue } } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    return {
      port,
      opened,
      closed,
      navigations,
      contextCommands,
      childCommands,
      pageCommands,
      stop: () => new Promise((resolve) => { wss.close(() => server.close(resolve)); }),
    };
  }

  async function importServicePointedAtFake() {
    vi.doMock('../lib/fileUtils.js', async (importOriginal) => {
      const actual = await importOriginal();
      return makePathsProxy(actual, { dataRoot: tempRoot });
    });
    const service = await import('./browserService.js');
    await service.saveConfig({ cdpHost: '127.0.0.1', cdpPort: fake.port });
    return service;
  }

  beforeEach(async () => {
    vi.resetModules();
    // The fake CDP listens on an ephemeral saved port, which only an isolated server honours.
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    tempRoot = createTempDataRoot('portos-browser-pin-');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.doUnmock('../lib/fileUtils.js');
    await fake?.stop();
    fake = null;
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('keeps private destinations out of unpinned navigation logs', async () => {
    fake = await startFakeCdp();
    const service = await importServicePointedAtFake();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const page = await service.navigateToUrl('https://example.com/private-record?token=example-secret');
      expect(page.id).toBe('tab-1');
      expect(log.mock.calls.flat().join('\n')).not.toMatch(/example\.com|private-record|example-secret/);
    } finally {
      log.mockRestore();
    }
  });

  it.each(['success', 'pin refusal', 'target setup failure'])('disposes the off-the-record context after %s', async (outcome) => {
    fake = await startFakeCdp({ evalValue: 'read-body', createTargetError: outcome === 'target setup failure' });
    const service = await importServicePointedAtFake();
    const url = 'https://example.com/search?name=Sample+Person&city=Example';
    const navigation = service.navigateToUrlPinned(url, {
      disposableContext: true,
      verifyRemoteIp: () => outcome !== 'pin refusal',
      evaluateExpression: 'document.body.innerText',
    });
    if (outcome === 'success') await expect(navigation).resolves.toMatchObject({ id: 'private-tab', evalResult: 'read-body' });
    else await expect(navigation).rejects.toThrow(outcome === 'pin refusal' ? 'refusing to ingest' : 'CDP Target.createTarget failed');

    expect(fake.opened).toEqual([]);
    expect(fake.closed).toEqual([]);
    expect(fake.navigations).toEqual(outcome === 'target setup failure' ? [] : [url]);
    expect(fake.contextCommands).toEqual([
      ['Target.setAutoAttach', { ...AUTO_ATTACH, filter: [{ type: 'shared_worker' }] }],
      ['Target.createBrowserContext', { disposeOnDetach: true }],
      ['Target.createTarget', { url: 'about:blank', browserContextId: 'private-context', hidden: true, background: true }],
      ['Target.disposeBrowserContext', { browserContextId: 'private-context' }],
    ]);
  });

  it('does not promote CDP error payloads into thrown errors and closes the failed tab', async () => {
    const url = 'https://example.com/private-record?token=example-secret#private-fragment';
    fake = await startFakeCdp({ navigateError: `Cannot navigate to ${url}` });
    const service = await importServicePointedAtFake();
    await expect(service.navigateToUrlPinned(url, { verifyRemoteIp: () => true }))
      .rejects.toThrow('refusing to ingest: CDP rejected navigation');
    expect(fake.closed).toEqual(['tab-1']);
  });

  it('closes the blank tab without handing off its URL when dispatch is refused', async () => {
    fake = await startFakeCdp();
    const service = await importServicePointedAtFake();
    const refused = new Error('dispatch refused');
    await expect(service.navigateToUrlPinned('https://example.com/search', {
      verifyRemoteIp: () => true,
      dispatchRequest: async () => { throw refused; },
    })).rejects.toBe(refused);
    expect(fake.navigations).toEqual([]);
    expect(fake.closed).toEqual(['tab-1']);
  });

  it('tears down the tab it read from when evaluateExpression was supplied', async () => {
    fake = await startFakeCdp({ evalValue: 'read-body', status: 503 });
    const service = await importServicePointedAtFake();
    const page = await service.navigateToUrlPinned('https://ex.com/a', {
      verifyRemoteIp: () => true,
      evaluateExpression: 'document.body.innerText',
    });
    expect(page.evalResult).toBe('read-body');
    expect(page.responseStatus).toBe(503);
    expect(fake.closed).toEqual(fake.opened);
  });

  it('leaves the tab open when no evaluateExpression is given — that tab IS the deliverable', async () => {
    fake = await startFakeCdp();
    const service = await importServicePointedAtFake();
    const page = await service.navigateToUrlPinned('https://ex.com/a', { verifyRemoteIp: () => true });
    expect(page.id).toBe(fake.opened[0]);
    expect(fake.closed).toEqual([]);
  });

  // The escape hatch: a future caller that wants to read AND keep the tab.
  it('honors closeAfterRead:false to read the DOM and still hand back a live tab', async () => {
    fake = await startFakeCdp({ evalValue: 'read-body' });
    const service = await importServicePointedAtFake();
    const page = await service.navigateToUrlPinned('https://ex.com/a', {
      verifyRemoteIp: () => true,
      evaluateExpression: 'document.body.innerText',
      closeAfterRead: false,
    });
    expect(page.evalResult).toBe('read-body');
    expect(fake.closed).toEqual([]);
  });

  // The refusal path already tore the tab down; `closeAfterRead` must not turn
  // that into a second close (it returns before the success-path teardown).
  it('tears the tab down exactly once when the pin refuses', async () => {
    fake = await startFakeCdp({ evalValue: 'read-body', remoteIPAddress: '127.0.0.1' });
    const service = await importServicePointedAtFake();
    await expect(service.navigateToUrlPinned('https://ex.com/a', {
      verifyRemoteIp: (ip) => ip !== '127.0.0.1',
      evaluateExpression: 'document.body.innerText',
    })).rejects.toThrow(/refusing to ingest/);
    expect(fake.closed).toEqual(fake.opened);
  });

  describe('child targets (#27761)', () => {
    const PAGE_URL = 'https://example.com/article';
    const responded = (url, remoteIPAddress, type = 'Fetch') => ({
      method: 'Network.responseReceived', params: { requestId: 'C1', type, response: { url, remoteIPAddress, status: 200 } },
    });
    const documentRequested = (url) => ({
      method: 'Network.requestWillBeSent', params: { requestId: 'D1', loaderId: 'D1', frameId: 'child', type: 'Document', request: { url } },
    });
    const iframe = (...events) => ({ sessionId: 'frame-session', type: 'iframe', url: 'https://frame.example/', events });
    const sharedWorker = (origin, ...events) => ({ sessionId: 'shared-session', type: 'shared_worker', url: `${origin}/w.js`, events });
    const read = async (options) => {
      fake = await startFakeCdp({ evalValue: 'read-body', ...options });
      const service = await importServicePointedAtFake();
      return service.navigateToUrlPinned(PAGE_URL, {
        verifyRemoteIp: (host) => !['127.0.0.1', '169.254.169.254'].includes(host),
        settleMs: 100,
        evaluateExpression: 'document.body.innerText',
      });
    };

    it('observes and resumes children before they run, and accepts public ones', async () => {
      const page = await read({
        children: [iframe(responded('https://frame.example/api', '93.184.216.35'), documentRequested('https://nested.example/slow'))],
        sharedWorkers: [sharedWorker('https://example.com', responded('https://example.com/api', '93.184.216.34'))],
      });
      expect(page).toMatchObject({ evalResult: 'read-body', url: PAGE_URL });

      const methods = fake.pageCommands.map(([method]) => method);
      expect(fake.pageCommands).toContainEqual(['Target.setAutoAttach', AUTO_ATTACH]);
      expect(methods.indexOf('Target.setAutoAttach')).toBeLessThan(methods.indexOf('Page.navigate'));
      const setup = ['Network.enable', 'Network.setBypassServiceWorker', 'Network.setCacheDisabled'];
      expect(fake.childCommands).toEqual({
        'frame-session': [...setup, 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'],
        'shared-session': [...setup, 'Runtime.runIfWaitingForDebugger'],
      });
    });

    it.each([
      ['an iframe connection', { children: [iframe(responded('https://frame.example/probe', '169.254.169.254'))] }],
      ['an iframe WebSocket', { children: [iframe({ method: 'Network.webSocketCreated', params: { url: 'ws://127.0.0.1/x' } })] }],
      ['a shared worker connection', { sharedWorkers: [sharedWorker('https://example.com', responded('https://example.com/probe', '169.254.169.254'))] }],
    ])('refuses and tears down the tab after %s to a disallowed host', async (_label, options) => {
      await expect(read(options)).rejects.toThrow(/refusing to ingest/);
      expect(fake.closed).toEqual(['tab-1']);
    });

    it("ignores another tab's shared worker", async () => {
      const other = sharedWorker('https://other-tab.example', responded('https://other-tab.example/lan', '127.0.0.1'));
      await expect(read({ sharedWorkers: [other] })).resolves.toMatchObject({ evalResult: 'read-body' });
    });

    it('refuses once shared workers can no longer be observed', async () => {
      await expect(read({ dropBrowserSession: true })).rejects.toThrow(/browser session closed/);
      expect(fake.closed).toEqual(['tab-1']);
    });

    it.each(['page', 'browser'])('refuses when Chrome rejects auto-attach on the %s session', async (rejectAutoAttach) => {
      await expect(read({ rejectAutoAttach })).rejects.toThrow(/auto-attach|Target\.setAutoAttach/);
      expect(fake.closed).toEqual(fake.opened);
    });
  });

  describe('navigateOpenTabPinned', () => {
    const URL_A = 'https://example.com/a';
    // In the list of the fake, and as in Chrome also the id of its top frame.
    const TAB = 'private-tab';
    const open = async (options, tab = TAB) => {
      fake = await startFakeCdp({ topFrameId: TAB, ...options });
      await importServicePointedAtFake();
      const { navigateOpenTabPinned } = await import('./browser/pinnedNavigation.js');
      return navigateOpenTabPinned(tab, URL_A, { verifyRemoteIp: (ip) => ip !== '127.0.0.1' });
    };

    it('keeps the tab and does not judge what the page being left still loads', async () => {
      const old = (method, params, extra) => ({ method, params: { requestId: 'OLD', loaderId: 'L0', ...params }, ...extra });
      await open({ earlierEvents: [
        old('Network.requestWillBeSent', { type: 'Fetch', frameId: TAB, request: { url: 'http://127.0.0.1/poll' } }),
        old('Network.responseReceived', { type: 'Fetch', response: { url: 'http://127.0.0.1/poll', remoteIPAddress: '127.0.0.1', status: 200 } }),
        old('Network.responseReceived', { type: 'Document', frameId: 'old-child', response: { url: 'http://127.0.0.1/frame', remoteIPAddress: '127.0.0.1', status: 200 } }),
      ] });
      expect([fake.navigations, fake.opened, fake.closed]).toEqual([[URL_A], [], []]);
    });

    it.each([
      ['a refused connection', { remoteIPAddress: '127.0.0.1' }, /refusing to ingest/, [URL_A, 'about:blank']],
      ['an address that does not answer', { navigateResult: { errorText: 'net::ERR_CONNECTION_REFUSED' } }, /did not answer/, [URL_A]],
    ])('keeps the tab after %s', async (_label, options, message, navigations) => {
      await expect(open(options)).rejects.toThrow(message);
      expect([fake.navigations, fake.closed]).toEqual([navigations, []]);
    });

    it('refuses a tab that is gone', async () => {
      await expect(open({}, 'gone')).rejects.toThrow('no longer open');
      expect(fake.navigations).toEqual([]);
    });
  });

  it('fails closed promptly when the CDP websocket closes mid-navigation or evaluation', async () => {
    let port = 0;
    const closedTabs = [];
    const server = createServer((req, res) => {
      const path = req.url || '';
      if (path === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/example` }));
        return;
      }
      if (req.method === 'PUT' && path.startsWith('/json/new')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'tab-close', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-close` }));
        return;
      }
      if (path.startsWith('/json/close/')) {
        closedTabs.push(decodeURIComponent(path.slice('/json/close/'.length)));
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }
      res.writeHead(404);
      res.end('');
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => {
      ws.on('message', (raw) => {
        if (req.url.startsWith('/devtools/browser/')) ws.send(JSON.stringify({ id: JSON.parse(raw.toString()).id, result: {} }));
        else ws.close();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    fake = { port, stop: () => new Promise((resolve) => { wss.close(() => server.close(resolve)); }) };

    const service = await importServicePointedAtFake();
    const start = Date.now();
    await expect(service.navigateToUrlPinned('https://ex.com/a', {
      verifyRemoteIp: () => true,
      navigateTimeoutMs: 5000,
    })).rejects.toThrow(/CDP websocket closed during navigation/);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(closedTabs).toEqual(['tab-close']);

    const evalStart = Date.now();
    const result = await service.evaluateOnPage(
      { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-close` },
      'document.title',
      { timeout: 5000 },
    );
    expect(result).toBeNull();
    expect(Date.now() - evalStart).toBeLessThan(2000);

    const session = await service.openCdpSession(`ws://127.0.0.1:${port}/devtools/page/tab-close`, { commandTimeoutMs: 5000 });
    const sendStart = Date.now();
    await expect(session.send('Runtime.evaluate', { expression: '1' })).rejects.toThrow(/CDP session closed/);
    expect(Date.now() - sendStart).toBeLessThan(2000);
    session.close();
  });
});

describe('read-only browser observation', () => {
  let tempRoot;
  let probe;
  let pm2;
  let pageBody;
  beforeEach(() => {
    vi.resetModules();
    tempRoot = createTempDataRoot('portos-browser-observe-');
    pageBody = [{ id: 'example-page', title: 'Example', url: 'https://example.com', type: 'page' }];
    pm2 = { execPm2: vi.fn(), listProcessesStrict: vi.fn().mockResolvedValue([{ name: 'portos-browser', status: 'online' }]) };
    probe = vi.fn(async url => new Response(JSON.stringify(
      url.endsWith('/health') ? { status: 'healthy', cdpHost: '127.0.0.1', cdpPort: 5556, headless: false }
        : url.endsWith('/json/list') ? pageBody : { Browser: 'Example browser' }
    )));
    vi.doMock('./pm2.js', () => pm2);
    vi.doMock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: probe }));
    vi.doMock('../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), {
      dataRoot: tempRoot,
      extraOverrides: root => ({ browserDownloads: join(root, 'downloads') }),
    }));
  });
  afterEach(async () => {
    vi.doUnmock('./pm2.js');
    vi.doUnmock('../lib/fetchWithTimeout.js');
    vi.doUnmock('../lib/fileUtils.js');
    await rm(tempRoot, { recursive: true, force: true });
  });
  it('reads pages and downloads without launch/navigation, rejects unreadable snapshots, and accepts confirmed stop', async () => {
    const service = await import('./browserService.js');
    await mkdir(join(tempRoot, 'downloads'), { recursive: true });
    await writeFile(join(tempRoot, 'downloads', 'example.txt'), 'example');
    const changed = vi.fn();
    service.browserEvents.on('downloads:changed', changed);
    expect(await service.getFullStatus({ strict: true })).toMatchObject({
      connected: true, pageCount: 1,
      pages: [{ title: 'Example' }], downloads: { files: [{ name: 'example.txt' }] },
    });
    expect(await service.deleteDownload('example.txt')).toBe(true);
    expect(changed).toHaveBeenCalledOnce();
    pageBody = { malformed: true };
    await expect(service.getFullStatus({ strict: true })).rejects.toThrow('pages unavailable');
    pm2.listProcessesStrict.mockResolvedValue(null);
    await expect(service.getFullStatus({ strict: true })).rejects.toThrow('process status unavailable');
    pm2.listProcessesStrict.mockResolvedValue([{ name: 'portos-browser', status: 'stopped' }]);
    probe.mockRejectedValue(new Error('offline'));
    expect(await service.getFullStatus({ strict: true })).toMatchObject({
      connected: false, process: { status: 'stopped' }, pages: [], downloads: { files: [] },
    });
    expect(pm2.execPm2).not.toHaveBeenCalled();
    expect(probe.mock.calls.every(([url]) => /\/(health|json\/list|json\/version)$/.test(url))).toBe(true);
  });

  it('reports an unreadable downloads folder as its own error and keeps status and pages', async () => {
    const downloads = join(tempRoot, 'downloads');
    vi.doMock('node:fs/promises', async importOriginal => {
      const actual = await importOriginal();
      return { ...actual, readdir: async (path, ...rest) => {
        if (path !== downloads) return actual.readdir(path, ...rest);
        throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${path}'`), { code: 'EPERM' });
      } };
    });
    const service = await import('./browserService.js');
    for (const strict of [true, false]) {
      const status = await service.getFullStatus({ strict });
      expect(status).toMatchObject({ connected: true, pageCount: 1 });
      expect(status.downloads).toEqual({
        downloadDir: downloads, files: [], total: null,
        error: 'Cannot read the downloads folder (EPERM)',
      });
    }
    vi.doUnmock('fs/promises');
  });

  it('sends only the newest 100 downloads plus the total', async () => {
    const downloads = join(tempRoot, 'downloads');
    await mkdir(downloads, { recursive: true });
    await Promise.all(Array.from({ length: 101 }, async (_, i) => {
      const file = join(downloads, `file-${i}.txt`);
      await writeFile(file, 'x');
      await utimes(file, 1_700_000_000 + i, 1_700_000_000 + i);
    }));
    const service = await import('./browserService.js');
    const { downloads: sent } = await service.getFullStatus({ strict: true });
    expect(sent.total).toBe(101);
    expect(sent.files).toHaveLength(100);
    expect(sent.files[0].name).toBe('file-100.txt');
    expect(sent.files.map(f => f.name)).not.toContain('file-0.txt');
  });

  it('passes a relaunching health body through as the reason Chrome is down', async () => {
    probe.mockImplementation(async (url) => new Response(JSON.stringify(
      url.endsWith('/health')
        ? {
          status: 'relaunching',
          attempt: 3,
          lastError: 'download directory unavailable',
          cdpPort: 5556,
          cdpHost: '127.0.0.1',
          headless: true,
        }
        : url.endsWith('/json/list') ? [] : { Browser: 'Example browser' }
    ), {
      status: url.endsWith('/health') ? 503 : 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const service = await import('./browserService.js');
    const status = await service.getFullStatus({ strict: true });
    expect(status).toMatchObject({
      connected: false,
      status: 'relaunching',
      attempt: 3,
      error: 'download directory unavailable',
      process: { status: 'online' },
      pages: [],
    });
  });

  it('ignores saved CDP and health ports on a shared-sidecar install but honours them when isolated', async () => {
    const previous = process.env.PORTOS_SHARED_SIDECARS;
    try {
      const service = await import('./browserService.js');
      await service.saveConfig({ cdpPort: 6100, healthPort: 6101 });
      process.env.PORTOS_SHARED_SIDECARS = '1';
      const shared = await service.getHealthStatus();
      expect(probe.mock.calls.find(([url]) => url.endsWith('/health'))[0]).toBe('http://127.0.0.1:5557/health');
      expect(shared).toMatchObject({ healthPort: 5557, cdpPort: 5556 });
      probe.mockClear();
      await service.getOpenPages();
      expect(probe.mock.calls.map(([url]) => url)).toEqual(['http://127.0.0.1:5556/json/list']);
      process.env.PORTOS_SHARED_SIDECARS = '0';
      probe.mockClear();
      await service.getHealthStatus();
      expect(probe.mock.calls.find(([url]) => url.endsWith('/health'))[0]).toBe('http://127.0.0.1:6101/health');
    } finally {
      if (previous === undefined) delete process.env.PORTOS_SHARED_SIDECARS;
      else process.env.PORTOS_SHARED_SIDECARS = previous;
    }
  });

  it('reports why logs are unavailable instead of returning an empty log', async () => {
    const previous = process.env.PORTOS_SHARED_SIDECARS;
    try {
      const service = await import('./browserService.js');
      process.env.PORTOS_SHARED_SIDECARS = '1';
      pm2.execPm2.mockRejectedValueOnce(new Error('pm2 not responding'));
      expect(await service.getRecentLogs(10)).toMatchObject({ stdout: '', stderr: '', reason: expect.stringContaining('pm2 not responding') });
      pm2.execPm2.mockResolvedValueOnce({ stdout: 'line', stderr: '' });
      expect(await service.getRecentLogs(10)).toEqual({ stdout: 'line', stderr: '' });
      process.env.PORTOS_SHARED_SIDECARS = '0';
      expect((await service.getRecentLogs(10)).reason).toBeTruthy();
    } finally {
      if (previous === undefined) delete process.env.PORTOS_SHARED_SIDECARS;
      else process.env.PORTOS_SHARED_SIDECARS = previous;
    }
  });

  it('still loads a stored config that carries the retired autoConnect key', async () => {
    await writeFile(join(tempRoot, 'browser-config.json'), JSON.stringify({ autoConnect: false, headless: true }));
    const service = await import('./browserService.js');
    expect(await service.getConfig()).toMatchObject({ headless: true });
  });

  it('uses the IPv4 health listener for IPv6 CDP and rejects incomplete health data', async () => {
    const service = await import('./browserService.js');
    await service.saveConfig({ cdpHost: '::1', healthPort: 5557 });
    const health = await service.getHealthStatus({ strict: true });
    expect(health).toMatchObject({ connected: true, cdpHost: '127.0.0.1' });
    expect(probe.mock.calls.find(([url]) => url.endsWith('/health'))[0]).toBe('http://127.0.0.1:5557/health');
    probe.mockResolvedValue(new Response(JSON.stringify({ status: 'healthy' })));
    await expect(service.getHealthStatus({ strict: true })).rejects.toThrow('Browser health unavailable');
    probe.mockResolvedValue(new Response(JSON.stringify({ status: 'healthy', cdpHost: '', cdpPort: 0, headless: false })));
    await expect(service.getHealthStatus({ strict: true })).rejects.toThrow('Browser health unavailable');
  });

  it('findOrOpenPage matches exact HTTPS origins and refuses lookalike or downgraded tabs', async () => {
    const service = await import('./browserService.js');
    const spoofedPages = [
      { id: 'spoof-1', url: 'https://outlook.office.com.attacker.test/mail/' },
      { id: 'spoof-2', url: 'https://attacker.test/?q=outlook.office.com' },
      { id: 'spoof-3', url: 'http://outlook.office.com/mail/' },
      { id: 'spoof-4', url: 'javascript://outlook.office.com/%0aalert(1)' },
    ];
    const openedPage = { id: 'opened', url: 'https://outlook.office.com/mail/' };
    probe.mockImplementation(async (url) => {
      if (url.endsWith('/json/list')) return new Response(JSON.stringify(spoofedPages));
      if (url.includes('/json/new?')) return new Response(JSON.stringify(openedPage));
      return new Response(JSON.stringify({}));
    });

    const created = await service.findOrOpenPage('https://outlook.office.com/mail/');
    expect(created).toEqual(openedPage);
    expect(probe.mock.calls.some(([url]) => url.includes('/json/new?'))).toBe(true);

    probe.mockClear();
    const legitPage = { id: 'legit', url: 'https://outlook.office.com/mail/inbox' };
    probe.mockImplementation(async (url) => {
      if (url.endsWith('/json/list')) return new Response(JSON.stringify([...spoofedPages, legitPage]));
      return new Response(JSON.stringify({}));
    });

    const reused = await service.findOrOpenPage('https://outlook.office.com/mail/');
    expect(reused).toEqual(legitPage);
    expect(probe.mock.calls.some(([url]) => url.includes('/json/new?'))).toBe(false);
  });

  it('findOrOpenPage opens a tab when the site is only an iframe or service worker', async () => {
    const service = await import('./browserService.js');
    const openedPage = { id: 'opened', type: 'page', url: 'https://outlook.office.com/mail/' };
    const listed = [
      { id: 'frame', type: 'iframe', url: 'https://outlook.office.com/mail/' },
      { id: 'sw', type: 'service_worker', url: 'https://outlook.office.com/sw.js' },
    ];
    probe.mockImplementation(async (url) => {
      if (url.endsWith('/json/list')) return new Response(JSON.stringify(listed));
      if (url.includes('/json/new?')) return new Response(JSON.stringify(openedPage));
      return new Response(JSON.stringify({}));
    });
    expect(await service.findOrOpenPage('https://outlook.office.com/mail/')).toEqual(openedPage);
    expect(probe.mock.calls.some(([url]) => url.includes('/json/new?'))).toBe(true);
  });

  it('findOrOpenPage returns the real tab when an iframe for the same site is listed first', async () => {
    const service = await import('./browserService.js');
    const tab = { id: 'tab', type: 'page', url: 'https://outlook.office.com/mail/inbox' };
    probe.mockImplementation(async (url) => {
      if (url.endsWith('/json/list')) return new Response(JSON.stringify([
        { id: 'frame', type: 'iframe', url: 'https://outlook.office.com/mail/' },
        tab,
      ]));
      return new Response(JSON.stringify({}));
    });
    expect(await service.findOrOpenPage('https://outlook.office.com/mail/')).toEqual(tab);
    expect(probe.mock.calls.some(([url]) => url.includes('/json/new?'))).toBe(false);
  });

  it('getOpenPages lists tabs only, treating a missing type as a tab', async () => {
    const service = await import('./browserService.js');
    pageBody = [
      { id: 'tab', type: 'page', title: 'Inbox', url: 'https://outlook.office.com/mail/' },
      { id: 'untyped', title: '', url: 'https://example.com' },
      { id: 'frame', type: 'iframe', url: 'https://youtube.com/embed/x' },
      { id: 'sw', type: 'service_worker', url: 'https://youtube.com/sw.js' },
      { id: 'hidden', type: 'other', url: 'chrome://hidden' },
    ];
    expect((await service.getOpenPages()).map(p => p.id)).toEqual(['tab', 'untyped']);
    expect((await service.getOpenPages()).find(p => p.id === 'untyped').title).toBe('(untitled)');
    expect((await service.getFullStatus({ strict: true })).pageCount).toBe(2);
  });
});
