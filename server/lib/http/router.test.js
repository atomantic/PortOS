import { describe, expect, it, vi } from 'vitest';
import { createApp, Router } from './index.js';

function dispatch(router, { method = 'GET', url = '/' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    let body = '';
    const req = { method, url, headers: {} };
    const res = {
      statusCode: 200,
      setHeader(name, value) { headers[name.toLowerCase()] = value; },
      getHeader(name) { return headers[name.toLowerCase()]; },
      end(chunk = '') {
        body += chunk;
        resolve({ status: res.statusCode, headers, body, handled: true, error: null });
      },
    };
    router.handle(req, res, (err) => {
      if (err) return resolve({ status: err.status || 500, headers, body, handled: false, error: err });
      resolve({ status: 404, headers, body, handled: false, error: null });
    });
  });
}

describe('zero-RegExp literal fast path', () => {
  it('matches literal mounts and routes without calling RegExp.exec', async () => {
    const router = Router();
    router.use('/api/system', (req, res) => {
      res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url, params: req.params }));
    });
    router.use('/api/v1.0', (req, res) => {
      res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url }));
    });
    router.get('/api/health', (req, res) => {
      res.end(JSON.stringify({ path: req.url, params: req.params }));
    });
    router.use('/api/trailing/', (req, res) => {
      res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url }));
    });

    // Warm the dispatch index before spying so index construction is isolated.
    await dispatch(router, { url: '/api/health' });

    const execSpy = vi.spyOn(RegExp.prototype, 'exec');
    try {
      const r1 = await dispatch(router, { url: '/api/system' });
      expect(r1.handled).toBe(true);
      expect(JSON.parse(r1.body)).toEqual({ baseUrl: '/api/system', url: '/', params: {} });

      const r2 = await dispatch(router, { url: '/api/system/' });
      expect(JSON.parse(r2.body)).toEqual({ baseUrl: '/api/system', url: '/', params: {} });

      const r3 = await dispatch(router, { url: '/api/system/health?full=1' });
      expect(JSON.parse(r3.body)).toEqual({ baseUrl: '/api/system', url: '/health?full=1', params: {} });

      const r4 = await dispatch(router, { url: '/API/System/Sub' });
      expect(JSON.parse(r4.body)).toEqual({ baseUrl: '/API/System', url: '/Sub', params: {} });

      // Regex metacharacter '.' is matched literally, not as wildcard.
      expect((await dispatch(router, { url: '/api/v1.0/check' })).handled).toBe(true);
      expect((await dispatch(router, { url: '/api/v1X0/check' })).handled).toBe(false);

      // Prefix boundary check: /api/system-resources must not match /api/system.
      expect((await dispatch(router, { url: '/api/system-resources' })).handled).toBe(false);

      const r5 = await dispatch(router, { url: '/api/health/' });
      expect(r5.handled).toBe(true);

      const r6 = await dispatch(router, { url: '/api/trailing/item' });
      expect(JSON.parse(r6.body)).toEqual({ baseUrl: '/api/trailing', url: '/item' });

      expect((await dispatch(router, { url: '/api/unknown/path' })).handled).toBe(false);
      expect(execSpy).not.toHaveBeenCalled();
    } finally {
      execSpy.mockRestore();
    }
  });

  it('keeps shared empty params frozen so requests cannot pollute each other', async () => {
    const router = Router();
    const seen = [];
    router.get('/api/a', (req, res) => {
      seen.push(req.params);
      expect(Object.isFrozen(req.params)).toBe(true);
      expect(() => { req.params.leaked = 'yes'; }).toThrow(TypeError);
      res.end('a');
    });
    router.get('/api/b', (req, res) => {
      seen.push(req.params);
      expect(req.params.leaked).toBeUndefined();
      res.end('b');
    });

    await dispatch(router, { url: '/api/a' });
    await dispatch(router, { url: '/api/b' });
    expect(seen[0]).toBe(seen[1]);
  });

  it('still rejects invalid path-to-regexp syntax at registration time', () => {
    const router = Router();
    expect(() => router.use('/api/bad/*', () => {})).toThrow(/Missing parameter name/);
    expect(() => router.get('/api/bad/(group)', () => {})).toThrow(/Unexpected \(/);
    expect(() => router.get('/api/bad/a?', () => {})).toThrow(/Unexpected \?/);
    expect(() => router.get('/api/bad/a!', () => {})).toThrow(/Unexpected !/);
    expect(() => router.get('/api/bad/a\\', () => {})).toThrow(/Unexpected end after \\/);
  });

  it('matches literal matcher edge cases identically across trailing slashes and strict mode', async () => {
    const loose = Router();
    loose.use('/api/items', (req, res) => res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url })));
    loose.get('/api/exact', (req, res) => res.end(`exact:${req.url}`));

    expect(JSON.parse((await dispatch(loose, { url: '/api/items' })).body)).toEqual({ baseUrl: '/api/items', url: '/' });
    expect(JSON.parse((await dispatch(loose, { url: '/api/items/' })).body)).toEqual({ baseUrl: '/api/items', url: '/' });
    expect(JSON.parse((await dispatch(loose, { url: '/api/items//' })).body)).toEqual({ baseUrl: '/api/items', url: '//' });
    expect(JSON.parse((await dispatch(loose, { url: '/api/items/?a=1' })).body)).toEqual({ baseUrl: '/api/items', url: '/?a=1' });
    expect((await dispatch(loose, { url: '/api/exact' })).body).toBe('exact:/api/exact');
    expect((await dispatch(loose, { url: '/api/exact/' })).body).toBe('exact:/api/exact/');
    expect((await dispatch(loose, { url: '/api/exact//' })).handled).toBe(false);

    const strict = Router({ strict: true });
    strict.get('/api/items', (req, res) => res.end('no-slash'));
    strict.get('/api/items/', (req, res) => res.end('with-slash'));

    expect((await dispatch(strict, { url: '/api/items' })).body).toBe('no-slash');
    expect((await dispatch(strict, { url: '/api/items/' })).body).toBe('with-slash');
    expect((await dispatch(strict, { url: '/api/items//' })).handled).toBe(false);
  });
});

describe('contiguous static-mount segment dispatch index', () => {
  it('jumps non-matching /api/* mounts in O(1) while preserving order for overlapping and duplicate mounts', async () => {
    const router = Router();
    const order = [];

    for (let i = 0; i < 40; i++) {
      router.use(`/api/early-${i}`, (req, res) => res.end(`early-${i}`));
    }

    // Mirror PortOS server/index.js overlapping/duplicate mount patterns.
    router.use('/api/system', (req, res, next) => {
      order.push('system-1');
      if (req.url === '/activity') return res.end('activity');
      next();
    });
    router.use('/api/system', (req, res, next) => {
      order.push('system-2');
      if (req.url === '/health') return res.end('health');
      next();
    });
    router.use('/api/shell', (req, res, next) => {
      order.push('shell-1');
      if (req.url === '/bootstrap') return res.end('shell-bootstrap');
      next();
    });
    router.use('/api/system', (req, res, next) => {
      order.push('system-3');
      if (req.url === '/maintenance') return res.end('maintenance');
      next();
    });
    router.use('/api/system/capabilities', (req, res) => {
      order.push('system-capabilities');
      res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url }));
    });

    for (let i = 0; i < 40; i++) {
      router.use(`/api/mid-${i}`, (req, res) => res.end(`mid-${i}`));
    }

    router.use('/api/shell', (req, res) => {
      order.push('shell-2');
      res.end(`shell-main:${req.url}`);
    });
    router.use('/api/catalog', (req, res, next) => {
      order.push('catalog-1');
      if (req.url === '/list') return res.end('catalog-list');
      next();
    });
    router.use('/api/catalog', (req, res) => {
      order.push('catalog-2');
      res.end(`catalog-sheet:${req.url}`);
    });
    router.use('/api/apps', (req, res, next) => {
      order.push('apps-1');
      if (req.url === '/list') return res.end('apps-list');
      next();
    });
    router.use('/api/apps/:appId/reference-repos', (req, res) => {
      order.push('apps-ref-repos');
      res.end(JSON.stringify({ appId: req.params.appId, url: req.url }));
    });
    router.use('/api/music-video/character-styles', (req, res) => {
      order.push('mv-styles');
      res.end(`mv-styles:${req.url}`);
    });
    router.use('/api/music-video', (req, res, next) => {
      order.push('mv-cameo');
      if (req.url === '/cameo') return res.end('mv-cameo');
      next();
    });
    router.use('/api/music-video', (req, res) => {
      order.push('mv-main');
      res.end(`mv-main:${req.url}`);
    });

    for (let i = 0; i < 40; i++) {
      router.use(`/api/late-${i}`, (req, res) => res.end(`late-${i}`));
    }
    router.use('/api/ask', (req, res) => res.end(`ask:${req.url}`));

    // Fallback routes after the contiguous /api/* block.
    router.use('/assets', (req, res) => res.end(`asset:${req.url}`));
    router.get('/{*splat}', (req, res) => res.end(`spa:${req.url}`));

    // Spy on every layer's match() to prove non-matching mounts are jumped, not scanned.
    const matchSpies = router.stack.map((layer) => vi.spyOn(layer, 'match'));
    const totalMatchCalls = () => matchSpies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    const resetSpies = () => {
      order.length = 0;
      for (const spy of matchSpies) spy.mockClear();
    };

    // Late-mounted API: jumps straight to /api/ask in 1 layer.match() call.
    resetSpies();
    const askRes = await dispatch(router, { url: '/api/ask/query' });
    expect(askRes.body).toBe('ask:/query');
    expect(totalMatchCalls()).toBe(1);

    // SPA fallback: skips the entire 133-mount /api/* block in 0 calls; checks only /assets and /{*splat}.
    resetSpies();
    const spaRes = await dispatch(router, { url: '/dashboard/settings' });
    expect(spaRes.body).toBe('spa:/dashboard/settings');
    expect(totalMatchCalls()).toBe(2);

    // Single-segment path skips the entire 2-segment /api/* block.
    resetSpies();
    const rootSpa = await dispatch(router, { url: '/dashboard' });
    expect(rootSpa.body).toBe('spa:/dashboard');
    expect(totalMatchCalls()).toBe(2);

    // Overlapping /api/system (3x) + /api/system/capabilities preserve exact registration order and skip /api/shell in between.
    resetSpies();
    const capRes = await dispatch(router, { url: '/api/system/capabilities/gpu' });
    expect(order).toEqual(['system-1', 'system-2', 'system-3', 'system-capabilities']);
    expect(JSON.parse(capRes.body)).toEqual({ baseUrl: '/api/system/capabilities', url: '/gpu' });
    expect(totalMatchCalls()).toBe(4);

    // Separated duplicate /api/shell mounts run in order and skip 40+ layers between them.
    resetSpies();
    const shellRes = await dispatch(router, { url: '/api/shell/exec' });
    expect(order).toEqual(['shell-1', 'shell-2']);
    expect(shellRes.body).toBe('shell-main:/exec');
    expect(totalMatchCalls()).toBe(2);

    // Duplicate /api/catalog mounts preserve exact order.
    resetSpies();
    const catRes = await dispatch(router, { url: '/api/catalog/sheet' });
    expect(order).toEqual(['catalog-1', 'catalog-2']);
    expect(catRes.body).toBe('catalog-sheet:/sheet');
    expect(totalMatchCalls()).toBe(2);

    // Parametric 3rd-segment mount (/api/apps/:appId/reference-repos) stays indexed under /api/apps.
    resetSpies();
    const refRes = await dispatch(router, { url: '/api/apps/my-app/reference-repos/list' });
    expect(order).toEqual(['apps-1', 'apps-ref-repos']);
    expect(JSON.parse(refRes.body)).toEqual({ appId: 'my-app', url: '/list' });
    expect(totalMatchCalls()).toBe(2);

    // 3-segment /api/music-video/character-styles runs before /api/music-video (2x).
    resetSpies();
    expect((await dispatch(router, { url: '/api/music-video/character-styles/anime' })).body).toBe('mv-styles:/anime');
    expect(order).toEqual(['mv-styles']);
    expect(totalMatchCalls()).toBe(1);

    resetSpies();
    expect((await dispatch(router, { url: '/api/music-video/proj-1' })).body).toBe('mv-main:/proj-1');
    expect(order).toEqual(['mv-cameo', 'mv-main']);
    // Checks character-styles (non-match), cameo (match -> next), main (match -> end).
    expect(totalMatchCalls()).toBe(3);
  });

  it('respects intervening catch-all middleware between indexed blocks', async () => {
    const router = Router();
    const trace = [];

    router.use('/api/a', (req, res, next) => { trace.push('a'); next(); });
    router.use('/api/b', (req, res, next) => { trace.push('b'); next(); });
    router.use((req, res, next) => { trace.push('catch-all'); next(); });
    router.use('/api/a', (req, res) => { trace.push('a-after'); res.end(trace.join(',')); });
    router.use('/api/c', (req, res) => { trace.push('c'); res.end(trace.join(',')); });

    const resA = await dispatch(router, { url: '/api/a/1' });
    expect(resA.body).toBe('a,catch-all,a-after');

    trace.length = 0;
    const resC = await dispatch(router, { url: '/api/c/1' });
    expect(resC.body).toBe('catch-all,c');
  });

  it('handles case-sensitive and case-insensitive routing options accurately', async () => {
    const insensitive = Router({ caseSensitive: false });
    insensitive.use('/api/System', (req, res) => res.end(JSON.stringify({ baseUrl: req.baseUrl, url: req.url })));
    insensitive.use('/api/Other', (req, res) => res.end('other'));
    // Non-ASCII literal falls back to RegExp /i for Unicode case folding.
    insensitive.use('/api/caf\u00E9', (req, res) => res.end(`cafe:${req.baseUrl}:${req.url}`));

    expect(JSON.parse((await dispatch(insensitive, { url: '/API/SYSTEM/info' })).body)).toEqual({
      baseUrl: '/API/SYSTEM',
      url: '/info',
    });
    expect((await dispatch(insensitive, { url: '/api/CAF\u00C9/menu' })).body).toBe('cafe:/api/CAF\u00C9:/menu');

    const sensitive = Router({ caseSensitive: true });
    sensitive.use('/api/System', (req, res) => res.end('upper'));
    sensitive.use('/api/system', (req, res) => res.end('lower'));
    sensitive.use('/api/caf\u00E9', (req, res) => res.end('cafe-lower'));

    expect((await dispatch(sensitive, { url: '/api/System/x' })).body).toBe('upper');
    expect((await dispatch(sensitive, { url: '/api/system/x' })).body).toBe('lower');
    expect((await dispatch(sensitive, { url: '/API/system/x' })).handled).toBe(false);
    expect((await dispatch(sensitive, { url: '/api/caf\u00E9/x' })).body).toBe('cafe-lower');
    expect((await dispatch(sensitive, { url: '/api/CAF\u00C9/x' })).handled).toBe(false);
  });

  it('handles encoded segments and malformed percent escapes with Express parity', async () => {
    const router = Router();
    router.use('/api/foo%20bar', (req, res) => res.end(`encoded:${req.baseUrl}:${req.url}`));
    router.use('/api/foo', (req, res) => res.end(`plain:${req.baseUrl}:${req.url}`));
    router.get('/api/apps/:id', (req, res) => res.end(`app:${req.params.id}`));
    router.use((err, req, res, next) => {
      res.statusCode = err.status || 500;
      res.end(`err:${err.status}:${err.message}`);
    });

    // Exact encoded literal segment matches case-insensitively on hex digits.
    expect((await dispatch(router, { url: '/api/foo%20bar/item' })).body).toBe('encoded:/api/foo%20bar:/item');
    expect((await dispatch(router, { url: '/api/foo/a%20b' })).body).toBe('plain:/api/foo:/a%20b');

    // Encoded slash (%2F) is NOT a segment separator; encoded ASCII (%66) does NOT decode for literal matching.
    expect((await dispatch(router, { url: '/api/foo%2Fbar' })).handled).toBe(false);
    expect((await dispatch(router, { url: '/api/%66oo/bar' })).handled).toBe(false);

    // Malformed percent escape in a parametric route inside an indexed block still produces a 400 URIError.
    const badEscape = await dispatch(router, { url: '/api/apps/%E0%A4%A' });
    expect(badEscape.status).toBe(400);
    expect(badEscape.body).toContain('Failed to decode param');
  });

  it('dispatches scoped and global error middleware properly across indexed blocks', async () => {
    const router = Router();
    const seen = [];

    router.use('/api/system', (req, res, next) => {
      seen.push('system-throw');
      next(new Error('boom'));
    });
    router.use('/api/other', (err, req, res, next) => {
      seen.push('other-err-should-not-run');
      next(err);
    });
    router.get('/api/system/item', (req, res) => {
      seen.push('route-should-not-run-on-error');
      res.end('ok');
    });
    router.use('/api/system', (err, req, res, next) => {
      seen.push(`system-err:${err.message}:${req.baseUrl}:${req.url}`);
      if (req.url === '/handled') return res.end('recovered');
      next(err);
    });
    router.use('/api/late', (req, res) => res.end('late'));
    router.use((err, req, res, next) => {
      seen.push(`global-err:${err.message}`);
      res.statusCode = 500;
      res.end('global');
    });

    const handled = await dispatch(router, { url: '/api/system/handled' });
    expect(handled.body).toBe('recovered');
    expect(seen).toEqual(['system-throw', 'system-err:boom:/api/system:/handled']);

    seen.length = 0;
    const escalated = await dispatch(router, { url: '/api/system/unhandled' });
    expect(escalated.status).toBe(500);
    expect(escalated.body).toBe('global');
    expect(seen).toEqual(['system-throw', 'system-err:boom:/api/system:/unhandled', 'global-err:boom']);
  });

  it('preserves next("router"), next("route"), OPTIONS, HEAD, absolute-form URLs and mergeParams', async () => {
    const router = Router();

    const sub = Router();
    sub.use((req, res, next) => next('router'));
    sub.get('/x', (req, res) => res.end('unreachable'));
    router.use('/api/bail', sub);
    router.use('/api/other', (req, res) => res.end('other'));
    router.use('/api/bail', (req, res) => res.end(`after-bail:${req.baseUrl}:${req.url}`));

    router.get('/api/items', (req, res, next) => next('route'), (req, res) => res.end('skipped'));
    router.get('/api/items', (req, res) => res.end('second-get'));
    router.post('/api/items', (req, res) => res.end('post-items'));

    const merged = Router({ mergeParams: true });
    merged.get('/details', (req, res) => res.end(JSON.stringify({ params: req.params, baseUrl: req.baseUrl, url: req.url })));
    router.use('/api/apps/:appId', merged);

    // next('router') exits sub-router and continues to the second /api/bail mount.
    expect((await dispatch(router, { url: '/api/bail/x' })).body).toBe('after-bail:/api/bail:/x');

    // next('route') inside indexed block skips remaining handlers on route 1 and runs route 2.
    expect((await dispatch(router, { url: '/api/items' })).body).toBe('second-get');

    // Automatic OPTIONS collects methods across all matching layers in the bucket.
    const opts = await dispatch(router, { method: 'OPTIONS', url: '/api/items' });
    expect(opts.headers.allow).toBe('GET, HEAD, POST');

    // HEAD falls back to GET inside indexed block.
    const head = await dispatch(router, { method: 'HEAD', url: '/api/items' });
    expect(head.handled).toBe(true);

    // Absolute-form URL strips prefix after protohost cleanly.
    const abs = await dispatch(router, { url: 'http://example.com/api/bail/x' });
    expect(abs.body).toBe('after-bail:/api/bail:http://example.com/x');

    // mergeParams with a parametric mount inside the indexed block.
    const mp = await dispatch(router, { url: '/api/apps/p1/details' });
    expect(JSON.parse(mp.body)).toEqual({ params: { appId: 'p1' }, baseUrl: '/api/apps/p1', url: '/details' });
  });

  it('invalidates the dispatch index when routes are added dynamically after handling requests', async () => {
    const app = createApp();
    app.use('/api/first', (req, res) => res.end('first'));
    app.use('/api/second', (req, res) => res.end('second'));

    expect((await dispatch(app.router, { url: '/api/third' })).handled).toBe(false);

    app.use('/api/third', (req, res) => res.end('third'));
    expect((await dispatch(app.router, { url: '/api/third/ok' })).body).toBe('third');
  });

  it('handles malformed or edge pathnames (empty segments, double slashes, asterisk)', async () => {
    const router = Router();
    router.use('/api/one', (req, res) => res.end('one'));
    router.use('/api/two', (req, res) => res.end('two'));

    expect((await dispatch(router, { url: '/' })).handled).toBe(false);
    expect((await dispatch(router, { url: '/api' })).handled).toBe(false);
    expect((await dispatch(router, { url: '/api/' })).handled).toBe(false);
    expect((await dispatch(router, { url: '//api/one' })).handled).toBe(false);
    expect((await dispatch(router, { url: '/api//one' })).handled).toBe(false);
    expect((await dispatch(router, { method: 'OPTIONS', url: '*' })).handled).toBe(false);
  });
});
