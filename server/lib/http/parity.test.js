import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import fixture from './fixtures/expressParity.json' with { type: 'json' };

// The HTTP framework parity table (#20743). Every scenario below runs over a
// real loopback socket with raw `node:http` requests so exact status lines,
// headers and bytes are visible. `fixtures/expressParity.json` holds what
// express 5.3.0 answered, recorded while it was still installed:
//
//   PORTOS_TEST_MEMO=off PORTOS_HTTP_PARITY_TARGET=express PORTOS_HTTP_PARITY_RECORD=1 \
//     npx vitest run lib/http/parity.test.js          (from server/)
//
// By default the suite runs against the owned framework (`./index.js`).
// PORTOS_HTTP_PARITY_TARGET picks another: `express` (while it is installed),
// or an absolute path to any module whose default export has express's shape
// (how the suite is shown to fail against a stub).
//
// The owned framework differs on purpose in the ways DELIBERATE lists; those
// requests assert both sides explicitly instead of comparing to the fixture.

const TARGET = process.env.PORTOS_HTTP_PARITY_TARGET || 'owned';
const RECORD = process.env.PORTOS_HTTP_PARITY_RECORD === '1';
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/expressParity.json', import.meta.url));
const FIXED_MTIME = new Date('2020-01-02T03:04:05.000Z');

async function loadFramework() {
  if (TARGET === 'owned') return (await import('./index.js')).default;
  if (TARGET === 'express') return (await import('express')).default;
  return (await import(pathToFileURL(TARGET).href)).default;
}

// ---------------------------------------------------------------------------
// Fixture files: deterministic bytes and mtimes so ETag/Last-Modified match on
// every platform.

const FILES = {
  'hello.txt': 'hello world\n',
  'page.html': '<!doctype html><p>page</p>\n',
  'data.json': '{"a":1}\n',
  'style.css': 'p{color:red}\n',
  'app.js': 'export const a = 1;\n',
  'image.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  'clip.mp4': Buffer.alloc(64, 7),
  'blob.bin': Buffer.from([0, 1, 2, 3]),
  'noext': 'no extension\n',
  'UPPER.TXT': 'upper\n',
  'with space.txt': 'space\n',
  'caf\u00E9.txt': 'cafe\n',
  'pct%41.txt': 'percent\n',
  'bytes.bin': Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  '.env': 'SECRET=1\n',
  '.hidden/secret.txt': 'secret\n',
  'dir/index.html': '<p>dir index</p>\n',
  'dir/nested.txt': 'nested\n',
  'empty/.keep': '',
};

function createFixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'portos-http-parity-'));
  // Rootless sendFile applies the dotfiles rule to the whole absolute path, so a
  // dot segment in the temp root would change every answer below.
  if (root.split(sep).some((part) => part.length > 1 && part[0] === '.')) {
    throw new Error('parity fixture root must not sit under a dot directory');
  }
  const dirs = new Set([root]);
  for (const [name, content] of Object.entries(FILES)) {
    const path = join(root, ...name.split('/'));
    const dir = join(path, '..');
    mkdirSync(dir, { recursive: true });
    dirs.add(dir);
    writeFileSync(path, content);
    utimesSync(path, FIXED_MTIME, FIXED_MTIME);
  }
  for (const dir of dirs) utimesSync(dir, FIXED_MTIME, FIXED_MTIME);
  return root;
}

// ---------------------------------------------------------------------------
// What a response or error looks like, with machine-specific parts removed.

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function scrubPath(value, root) {
  if (typeof value !== 'string') return value;
  return value.split(root).join('<root>').replace(/<root>[^'"\s]*/g, (match) => match.replace(/\\/g, '/'));
}

function jsonable(value, root, key) {
  if (key === 'errno') return typeof value;
  if (value === undefined) return '<undefined>';
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubPath(value, root);
  if (typeof value === 'function') return '<function>';
  if (Buffer.isBuffer(value)) return { buffer: sha(value).slice(0, 16), length: value.length };
  if (Array.isArray(value)) return value.map((entry) => jsonable(entry, root));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, jsonable(value[k], root, k)]));
  }
  return String(value);
}

function describeError(err, root) {
  if (!(err instanceof Error)) return { thrown: typeof err, value: String(err) };
  const fields = {};
  for (const key of Object.keys(err).sort()) {
    if (key === 'stack') continue;
    // Bytes counted before a limit tripped depend on TCP and zlib chunking.
    if (key === 'received' && err.type === 'entity.too.large') { fields[key] = typeof err[key]; continue; }
    fields[key] = jsonable(err[key], root, key);
  }
  return {
    constructor: err.constructor?.name,
    name: err.name,
    message: scrubPath(err.message, root),
    status: jsonable(err.status, root),
    statusCode: jsonable(err.statusCode, root),
    expose: jsonable(err.expose, root),
    fields,
  };
}

// Written with node:http primitives only, so the report does not depend on the
// framework's own response helpers.
function reportError(root) {
  return function errorReporter(err, req, res, next) {
    const payload = JSON.stringify({ caught: describeError(err, root) });
    res.statusCode = 599;
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-length', Buffer.byteLength(payload));
    res.end(payload);
  };
}

function describeBody(buf) {
  if (buf.length === 0) return '';
  const text = buf.toString('utf8');
  const printable = Buffer.from(text, 'utf8').equals(buf) && !/[\u0000-\u0008\u000e-\u001f\u007f]/.test(text);
  if (printable && buf.length <= 4000) return text;
  return { sha256: sha(buf), length: buf.length };
}

function describeResponse(res) {
  const headers = {};
  for (const key of Object.keys(res.headers).sort()) {
    if (key === 'date') continue;
    const value = res.headers[key];
    headers[key] = Array.isArray(value) ? value.join('\n') : value;
  }
  return { status: res.status, statusMessage: res.statusMessage, headers, body: describeBody(res.body) };
}

function fire(port, { method = 'GET', path, headers = {}, body, chunked = false }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, statusMessage: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body === undefined) return req.end();
    if (!chunked) return req.end(body);
    const buf = Buffer.from(body);
    req.write(buf.subarray(0, Math.ceil(buf.length / 2)));
    req.end(buf.subarray(Math.ceil(buf.length / 2)));
  });
}

// Server-side callbacks (sendFile/download) settle after the response; a
// scenario reads them back through `/__callbacks`.
function callbackLog() {
  const entries = [];
  let waiter = null;
  return {
    record(entry) {
      entries.push(entry);
      waiter?.();
    },
    async drain() {
      const deadline = Date.now() + 2000;
      while (entries.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => {
          waiter = resolve;
          setTimeout(resolve, 50);
        });
      }
      waiter = null;
      return entries.splice(0);
    },
  };
}

// A callback that records what sendFile/download reported and, when the
// framework left the response unanswered after an error, answers it.
const settleWith = (ctx, res) => (err) => {
  ctx.callbacks.record({ err: err ? describeError(err, ctx.root) : null, headersSent: res.headersSent });
  if (err && !res.headersSent) reportError(ctx.root)(err, null, res, null);
};

const snapshot = (req) => ({
  params: req.params,
  route: req.route ? String(req.route.path) : null,
  url: req.url,
  path: req.path,
  baseUrl: req.baseUrl,
  originalUrl: req.originalUrl,
});

// ---------------------------------------------------------------------------
// Scenario table. Each scenario builds one app; its requests run in order and
// may read earlier responses (for validators such as ETag).

const ROUTING = {
  name: 'routing',
  build(fw, ctx) {
    const app = fw();
    app.get('/users/:id', (req, res) => res.json(snapshot(req)));
    app.post('/users/:id', (req, res) => res.json({ posted: req.params.id }));
    app.get('/files/*rest', (req, res) => res.json(snapshot(req)));
    app.get('/models/:engine/*id', (req, res) => res.json(snapshot(req)));
    app.get('/opt{/:format}', (req, res) => res.json(snapshot(req)));
    app.get('/spa/{*splat}', (req, res) => res.json(snapshot(req)));
    app.get('/esc\\:colon', (req, res) => res.json(snapshot(req)));
    app.get('/pair/:from-:to', (req, res) => res.json(snapshot(req)));
    app.get(/^\/re\/(\d+)$/, (req, res) => res.json(snapshot(req)));
    app.get(/^\/named\/(?<slug>[a-z]+)$/, (req, res) => res.json(snapshot(req)));
    app.get(['/multi-a', '/multi-b/:x'], (req, res) => res.json(snapshot(req)));

    const merged = fw.Router({ mergeParams: true });
    merged.get('/items/:itemId', (req, res) => res.json(snapshot(req)));
    app.use('/apps/:appId', merged);
    const plain = fw.Router();
    plain.get('/items/:itemId', (req, res) => res.json(snapshot(req)));
    app.use('/plain/:appId', plain);

    const deep = fw.Router();
    const deeper = fw.Router({ mergeParams: true });
    deeper.get('/leaf', (req, res) => res.json(snapshot(req)));
    deep.use('/mid', deeper);
    app.use('/deep', deep);

    const params = fw.Router();
    params.param('id', (req, res, next, id) => {
      req.paramCalls = (req.paramCalls || 0) + 1;
      req.loaded = `item-${id}`;
      next();
    });
    params.param('bad', (req, res, next) => next(Object.assign(new Error('param refused'), { status: 418 })));
    params.param('skip', (req, res, next) => next('route'));
    params.get('/:id', (req, res, next) => next());
    params.get('/:id', (req, res) => res.json({ calls: req.paramCalls, loaded: req.loaded, params: req.params }));
    params.get('/bad/:bad', (req, res) => res.json({ unreachable: true }));
    params.get('/skip/:skip', (req, res) => res.json({ unreachable: true }));
    params.get('/skip/:skip', (req, res) => res.json({ second: true }));
    app.use('/param', params);

    app.get('/next-route', (req, res, next) => next('route'), (req, res) => res.send('unreached'));
    app.get('/next-route', (req, res) => res.send('second route'));
    const bail = fw.Router();
    bail.use((req, res, next) => next('router'));
    bail.get('/x', (req, res) => res.send('unreached'));
    app.use('/bail', bail);
    app.get('/bail/x', (req, res) => res.send('after router'));

    app.head('/head', (req, res) => res.set('X-Handler', 'head').end());
    app.get('/head', (req, res) => res.set('X-Handler', 'get').send('get body'));
    app.get('/head-fallback', (req, res) => res.set('X-Method', req.method).send('fallback body'));
    app.all('/all', (req, res) => res.json({ method: req.method }));

    app.get('/async', async () => { throw Object.assign(new Error('async boom'), { status: 503 }); });
    app.get('/sync', () => { throw new Error('sync boom'); });
    app.get('/reject-undefined', () => Promise.reject());
    app.get('/next-error', (req, res, next) => next(new TypeError('handed to next')));

    const chain = Array.from({ length: 150 }, () => (req, res, next) => next());
    app.get('/long-chain', chain, (req, res) => res.send('after 150'));

    app.use('/mw', (req, res) => res.json(snapshot(req)));
    app.use(['/mw-list-a', '/mw-list-b'], [[(req, res, next) => { req.tag = 'nested'; next(); }]], (req, res) => res.json({ tag: req.tag, ...snapshot(req) }));

    const sub = fw();
    sub.get('/x', (req, res) => res.json({ ...snapshot(req), appIsSub: req.app === sub, mountpath: sub.mountpath }));
    app.use('/sub', sub);
    app.get('/after-sub', (req, res) => res.json({ appIsMain: req.app === app }));

    app.get('/query', (req, res) => res.json({ query: req.query, proto: Object.getPrototypeOf(req.query) === null }));
    app.get('/req', (req, res) => res.json({
      ip: req.ip,
      secure: req.secure,
      protocol: req.protocol,
      hostname: req.hostname,
      referer: req.get('Referrer') ?? null,
      custom: req.get('x-custom') ?? null,
      header: req.header('X-Custom') ?? null,
      path: req.path,
    }));
    app.get('/range', (req, res) => res.json({ range: req.range(1000, { combine: req.query.combine === '1' }) ?? null }));
    app.get('/fresh', (req, res) => {
      res.set('ETag', '"v1"').set('Last-Modified', FIXED_MTIME.toUTCString());
      res.json({ fresh: req.fresh, stale: req.stale });
    });
    app.use((err, req, res, next) => {
      if (req.path === '/to-final') return next(err);
      return reportError(ctx.root)(err, req, res, next);
    });
    return app;
  },
  requests: [
    { label: 'param decode', path: '/users/a%20b' },
    { label: 'param encoded slash', path: '/users/a%2Fb' },
    { label: 'param unicode', path: '/users/caf%C3%A9' },
    { label: 'param malformed escape', path: '/users/%E0%A4%A' },
    { label: 'mixed case', path: '/USERS/7' },
    { label: 'trailing slash', path: '/users/7/' },
    { label: 'double trailing slash', path: '/users/7//' },
    { label: 'extra segment', path: '/users/7/extra' },
    { label: 'query string', path: '/users/7?x=1' },
    { label: 'splat', path: '/files/a/b%20c/d.txt' },
    { label: 'splat empty', path: '/files/' },
    { label: 'param then splat', path: '/models/flux/org/model-v1' },
    { label: 'optional group absent', path: '/opt' },
    { label: 'optional group present', path: '/opt/json' },
    { label: 'optional splat root', path: '/spa' },
    { label: 'optional splat deep', path: '/spa/a/b' },
    { label: 'escaped colon', path: '/esc:colon' },
    { label: 'two params in a segment', path: '/pair/a-b' },
    { label: 'regexp route', path: '/re/42' },
    { label: 'regexp named group', path: '/named/abc' },
    { label: 'array path first', path: '/multi-a' },
    { label: 'array path second', path: '/multi-b/9' },
    { label: 'mergeParams', path: '/apps/app1/items/i2' },
    { label: 'no mergeParams', path: '/plain/app1/items/i2' },
    { label: 'nested routers', path: '/deep/mid/leaf?q=1' },
    { label: 'router.param once', path: '/param/42' },
    { label: 'router.param error', path: '/param/bad/x' },
    { label: 'router.param next route', path: '/param/skip/x' },
    { label: 'next route', path: '/next-route' },
    { label: 'next router', path: '/bail/x' },
    { label: 'explicit head', method: 'HEAD', path: '/head' },
    { label: 'head falls back to get', method: 'HEAD', path: '/head-fallback' },
    { label: 'all get', path: '/all' },
    { label: 'all delete', method: 'DELETE', path: '/all' },
    { label: 'automatic options', method: 'OPTIONS', path: '/users/1' },
    { label: 'automatic options head route', method: 'OPTIONS', path: '/head' },
    { label: 'options unknown path', method: 'OPTIONS', path: '/nowhere' },
    { label: 'method mismatch', method: 'PUT', path: '/users/1' },
    { label: 'async rejection', path: '/async' },
    { label: 'sync throw', path: '/sync' },
    { label: 'rejected undefined', path: '/reject-undefined' },
    { label: 'next(err)', path: '/next-error' },
    { label: 'long middleware chain', path: '/long-chain' },
    { label: 'default 404', path: '/nope' },
    { label: 'default 404 escaping', path: '/nope/%3Cb%3E?x=<y>' },
    { label: 'default 404 head', method: 'HEAD', path: '/nope' },
    { label: 'use exact', path: '/mw' },
    { label: 'use trailing slash', path: '/mw/' },
    { label: 'use subpath', path: '/mw/x/y?q=1' },
    { label: 'use mixed case', path: '/MW/x' },
    { label: 'use prefix is not a segment', path: '/mwx' },
    { label: 'use path list second', path: '/mw-list-b/z' },
    { label: 'mounted app', path: '/sub/x' },
    { label: 'after mounted app', path: '/after-sub' },
    { label: 'absolute-form url', path: 'http://example.com/users/5?x=1' },
    { label: 'absolute-form url mounted', path: 'http://example.com/apps/a/items/b' },
    { label: 'absolute-form use', path: 'http://example.com/mw/x' },
    { label: 'fragment in target', path: '/users/7#frag' },
    { label: 'query parsing', path: '/query?a=1&a=2&b=&c=%20x&d=%E0%A4%A&e[f]=g&__proto__=p&plus=a+b' },
    { label: 'query absent', path: '/query' },
    { label: 'request helpers', path: '/req', headers: { referer: 'http://example.com/from', 'x-custom': 'yes', host: 'example.com:8080' } },
    { label: 'range absent', path: '/range' },
    { label: 'range single', path: '/range', headers: { range: 'bytes=0-99' } },
    { label: 'range suffix', path: '/range', headers: { range: 'bytes=-100' } },
    { label: 'range combine', path: '/range?combine=1', headers: { range: 'bytes=0-10,5-20,50-60' } },
    { label: 'range uncombined', path: '/range', headers: { range: 'bytes=0-10,5-20' } },
    { label: 'range unsatisfiable', path: '/range', headers: { range: 'bytes=2000-3000' } },
    { label: 'range malformed', path: '/range', headers: { range: 'bytes' } },
    { label: 'range other unit', path: '/range', headers: { range: 'items=0-5' } },
    { label: 'fresh none', path: '/fresh' },
    { label: 'fresh etag', path: '/fresh', headers: { 'if-none-match': '"v1"' } },
    { label: 'fresh weak etag', path: '/fresh', headers: { 'if-none-match': 'W/"v1", "other"' } },
    { label: 'fresh etag no-cache', path: '/fresh', headers: { 'if-none-match': '"v1"', 'cache-control': 'no-cache' } },
    { label: 'fresh modified since', path: '/fresh', headers: { 'if-modified-since': 'Fri, 03 Jan 2020 00:00:00 GMT' } },
    { label: 'stale modified since', path: '/fresh', headers: { 'if-modified-since': 'Wed, 01 Jan 2020 00:00:00 GMT' } },
  ],
};

const FINAL_HANDLER = {
  name: 'final handler',
  build(fw) {
    const app = fw();
    app.get('/status-error', (req, res, next) => next(Object.assign(new Error('teapot'), { status: 418, stack: 'Error: teapot\n    at fixture (fake.js:1:1)' })));
    app.get('/statuscode-error', (req, res, next) => next(Object.assign(new Error('gone'), { statusCode: 410, stack: 'custom <stack> & "quotes"' })));
    app.get('/headers-error', (req, res, next) => next(Object.assign(new Error('limited'), { status: 429, headers: { 'Retry-After': '30' }, stack: 'limited' })));
    app.get('/plain-error', (req, res, next) => next(Object.assign(new Error('plain'), { stack: 'Error: plain' })));
    app.get('/res-status-error', (req, res, next) => { res.status(502); next(Object.assign(new Error('bad gateway'), { stack: 'bad gateway' })); });
    app.get('/out-of-range-status', (req, res, next) => next(Object.assign(new Error('weird'), { status: 302, stack: 'weird' })));
    app.get('/string-thrown', (req, res, next) => next('a string'));
    app.get('/after-headers', (req, res, next) => { res.write('partial'); next(Object.assign(new Error('late'), { stack: 'late' })); });
    return app;
  },
  requests: [
    { label: 'err.status', path: '/status-error' },
    { label: 'err.statusCode', path: '/statuscode-error' },
    { label: 'err.headers', path: '/headers-error' },
    { label: 'no status', path: '/plain-error' },
    { label: 'res.statusCode kept', path: '/res-status-error' },
    { label: 'non-error status ignored', path: '/out-of-range-status' },
    { label: 'string error', path: '/string-thrown' },
  ],
};

const ATTACHMENT_NAMES = [
  ['ascii', 'report.pdf'],
  ['quotes', 'say "hi".txt'],
  ['backslash', 'back\\slash.txt', { posixOnly: true }],
  ['latin-1', 'caf\u00E9.txt'],
  ['emoji', '\u{1F600} smile.png'],
  ['path segments', 'dir/sub/name.csv'],
  ['percent escape', '%41.txt'],
  ['control char', 'tab\there.txt'],
  ['no extension', 'README'],
  ['spaces', 'my file.tar.gz'],
];

const RESPONSES = {
  name: 'responses',
  build(fw, ctx) {
    const app = fw();
    app.get('/json', (req, res) => res.json({ a: 1, u: '\u00FC', nested: { list: [1, 'two', null] } }));
    app.get('/json-status', (req, res) => res.status(201).json({ created: true }));
    app.get('/json-undefined', (req, res) => res.json(undefined));
    app.get('/json-string', (req, res) => res.json('just a string'));
    app.get('/json-preset-type', (req, res) => res.type('application/vnd.example+json').json({ a: 1 }));
    app.get('/send-html', (req, res) => res.send('<p>hi</p>'));
    app.get('/send-text', (req, res) => res.type('txt').send('plain'));
    app.get('/send-preset-charset', (req, res) => res.set('Content-Type', 'text/plain; charset=latin1').send('caf\u00E9'));
    app.get('/send-buffer', (req, res) => res.send(Buffer.from([0, 1, 2, 255])));
    app.get('/send-buffer-typed', (req, res) => res.type('png').send(Buffer.from([137, 80, 78, 71])));
    app.get('/send-uint8', (req, res) => res.send(new Uint8Array([1, 2, 3])));
    app.get('/send-object', (req, res) => res.send({ x: 1 }));
    app.get('/send-array', (req, res) => res.send([1, 2]));
    app.get('/send-null', (req, res) => res.send(null));
    app.get('/send-number', (req, res) => res.send(42));
    app.get('/send-boolean', (req, res) => res.send(true));
    app.get('/send-nothing', (req, res) => res.send());
    app.get('/send-large', (req, res) => res.send('x'.repeat(5000)));
    app.get('/send-empty-string', (req, res) => res.send(''));
    app.get('/send-204', (req, res) => res.status(204).send('ignored'));
    app.get('/send-205', (req, res) => res.status(205).send('ignored'));
    app.get('/send-304', (req, res) => res.status(304).send('ignored'));
    app.get('/preset-etag', (req, res) => res.set('ETag', '"custom"').send('body'));
    app.get('/send-chunked', (req, res) => res.set('Transfer-Encoding', 'chunked').send('chunked body'));
    app.get('/status/:code', (req, res) => res.sendStatus(Number(req.params.code)));
    app.get('/bad-status', (req, res) => res.status(Number(req.query.code)).end());
    app.get('/redirect', (req, res) => res.redirect('/target?x=1&y=<b>'));
    app.get('/redirect-301', (req, res) => res.redirect(301, 'http://example.com/\u00FC path?q=%zz'));
    app.get('/redirect-relative', (req, res) => res.redirect('../up'));
    app.get('/type/:kind', (req, res) => res.type(req.params.kind).send('typed'));
    app.get('/set-type', (req, res) => res.set('Content-Type', req.query.t).send(Buffer.from('raw')));
    app.get('/set-object', (req, res) => res.set({ 'X-A': 1, 'X-B': ['a', 'b'], 'Content-Type': 'text/html' }).send('obj'));
    app.get('/append', (req, res) => res.append('X-C', '1').append('X-C', ['2', '3']).append('X-D', 'x').send('appended'));
    app.get('/get-header', (req, res) => { res.set('X-Get', 'value'); res.json({ got: res.get('x-get') }); });
    app.get('/locals', (req, res, next) => { res.locals.x = 1; next(); }, (req, res) => res.json({ locals: res.locals, proto: Object.getPrototypeOf(res.locals) === null }));
    app.get('/attachment', (req, res) => res.attachment(req.query.name).send('attached'));
    app.get('/attachment-none', (req, res) => res.attachment().send('attached'));
    app.get('/download/:file', (req, res) => {
      const name = req.query.as;
      const done = settleWith(ctx, res);
      if (name === undefined) res.download(join(ctx.root, req.params.file), done);
      else res.download(join(ctx.root, req.params.file), name, done);
    });
    app.get('/download-options', (req, res) => res.download(join(ctx.root, 'hello.txt'), 'renamed.txt', {
      headers: { 'Content-Disposition': 'inline', 'X-Extra': 'yes' },
    }));
    app.get('/download-options-only', (req, res) => res.download(join(ctx.root, 'hello.txt'), { headers: { 'X-Only': '1' } }));
    app.get('/__callbacks', async (req, res) => res.json(await ctx.callbacks.drain()));
    app.use(reportError(ctx.root));
    return app;
  },
  requests: [
    { label: 'json', path: '/json' },
    { label: 'json head', method: 'HEAD', path: '/json' },
    { label: 'json status', path: '/json-status' },
    { label: 'json undefined', path: '/json-undefined' },
    { label: 'json string', path: '/json-string' },
    { label: 'json preset type', path: '/json-preset-type' },
    { label: 'json if-none-match', path: '/json', headers: (prior) => ({ 'if-none-match': prior[0].headers.etag }) },
    { label: 'json if-none-match list', path: '/json', headers: (prior) => ({ 'if-none-match': `"nope", ${prior[0].headers.etag}` }) },
    { label: 'json if-none-match star', path: '/json', headers: { 'if-none-match': '*' } },
    { label: 'json stale etag', path: '/json', headers: { 'if-none-match': '"nope"' } },
    { label: 'post is never fresh', method: 'POST', path: '/json', headers: (prior) => ({ 'if-none-match': prior[0].headers.etag }) },
    { label: 'send html', path: '/send-html' },
    { label: 'send text', path: '/send-text' },
    { label: 'send preset charset', path: '/send-preset-charset' },
    { label: 'send buffer', path: '/send-buffer' },
    { label: 'send buffer typed', path: '/send-buffer-typed' },
    { label: 'send uint8array', path: '/send-uint8' },
    { label: 'send object', path: '/send-object' },
    { label: 'send array', path: '/send-array' },
    { label: 'send null', path: '/send-null' },
    { label: 'send number', path: '/send-number' },
    { label: 'send boolean', path: '/send-boolean' },
    { label: 'send nothing', path: '/send-nothing' },
    { label: 'send large', path: '/send-large' },
    { label: 'send empty string', path: '/send-empty-string' },
    { label: 'send 204', path: '/send-204' },
    { label: 'send 205', path: '/send-205' },
    { label: 'send 304', path: '/send-304' },
    { label: 'preset etag', path: '/preset-etag' },
    { label: 'preset etag fresh', path: '/preset-etag', headers: { 'if-none-match': '"custom"' } },
    { label: 'send with transfer-encoding', path: '/send-chunked' },
    { label: 'sendStatus known', path: '/status/418' },
    { label: 'sendStatus 200', path: '/status/200' },
    { label: 'sendStatus unknown', path: '/status/299' },
    { label: 'status not integer', path: '/bad-status?code=1.5' },
    { label: 'status out of range', path: '/bad-status?code=99' },
    { label: 'redirect html', path: '/redirect', headers: { accept: 'text/html' } },
    { label: 'redirect text', path: '/redirect', headers: { accept: 'text/plain' } },
    { label: 'redirect json accept', path: '/redirect', headers: { accept: 'application/json' } },
    { label: 'redirect no accept', path: '/redirect' },
    { label: 'redirect wildcard accept', path: '/redirect', headers: { accept: '*/*' } },
    { label: 'redirect browser accept', path: '/redirect', headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } },
    { label: 'redirect q ordering', path: '/redirect', headers: { accept: 'text/html;q=0.5, text/plain;q=0.9' } },
    { label: 'redirect head', method: 'HEAD', path: '/redirect', headers: { accept: 'text/html' } },
    { label: 'redirect 301 encoded', path: '/redirect-301', headers: { accept: 'text/html' } },
    { label: 'redirect relative', path: '/redirect-relative', headers: { accept: 'text/plain' } },
    ...['json', 'html', 'txt', '.html', 'png', 'unknownext', 'application/x-custom', 'text/x-custom', 'image/svg+xml', 'js', 'css', 'mp4', 'wasm', 'md'].map((kind) => ({
      label: `type ${kind}`,
      path: `/type/${encodeURIComponent(kind)}`,
    })),
    ...['text/html', 'application/json', 'application/vnd.api+json', 'text/plain; charset=iso-8859-1', 'json', 'image/png', 'foo'].map((t) => ({
      label: `set content-type ${t}`,
      path: `/set-type?t=${encodeURIComponent(t)}`,
    })),
    { label: 'set object', path: '/set-object' },
    { label: 'append', path: '/append' },
    { label: 'get header', path: '/get-header' },
    { label: 'locals', path: '/locals' },
    ...ATTACHMENT_NAMES.map(([label, name, opts]) => ({ label: `attachment ${label}`, path: `/attachment?name=${encodeURIComponent(name)}`, ...opts })),
    { label: 'attachment without name', path: '/attachment-none' },
    { label: 'download default name', path: '/download/hello.txt', expectCallback: true },
    ...ATTACHMENT_NAMES.map(([label, name, opts]) => ({
      label: `download ${label}`,
      path: `/download/hello.txt?as=${encodeURIComponent(name)}`,
      expectCallback: true,
      ...opts,
    })),
    { label: 'download missing file', path: '/download/missing.txt?as=x.txt', expectCallback: true },
    { label: 'download head', method: 'HEAD', path: '/download/hello.txt', expectCallback: true },
    { label: 'download options headers', path: '/download-options' },
    { label: 'download options only', path: '/download-options-only' },
  ],
};

const JSON_DOC = JSON.stringify({ greeting: 'hi', n: 1, list: [true, null], u: '\u00FC\u{1F600}' });
const utf16be = (text, bom) => {
  const le = Buffer.from(`${bom ? '\uFEFF' : ''}${text}`, 'utf16le');
  for (let i = 0; i < le.length; i += 2) [le[i], le[i + 1]] = [le[i + 1], le[i]];
  return le;
};
const utf32le = (text) => {
  const points = [...text].map((ch) => ch.codePointAt(0));
  const buf = Buffer.alloc(points.length * 4);
  points.forEach((point, i) => buf.writeUInt32LE(point, i * 4));
  return buf;
};

const BODIES = {
  name: 'body parsers',
  build(fw, ctx) {
    const app = fw();
    const echo = (req, res) => res.json({ body: req.body ?? '<undefined>', hasBodyKey: 'body' in req, type: typeof req.body });
    const rawEcho = (req, res) => res.json({
      isBuffer: Buffer.isBuffer(req.body),
      length: req.body?.length ?? null,
      digest: Buffer.isBuffer(req.body) ? sha(req.body).slice(0, 16) : null,
      type: typeof req.body,
    });
    app.post('/json', fw.json(), echo);
    app.post('/json-limit', fw.json({ limit: '10b' }), echo);
    app.post('/json-numeric-limit', fw.json({ limit: 20 }), echo);
    app.post('/json-loose', fw.json({ strict: false }), echo);
    app.post('/json-big-limit', fw.json({ limit: '55mb', strict: false }), echo);
    app.post('/json-twice', fw.json(), fw.json({ limit: '1b' }), echo);
    app.get('/json-on-get', fw.json(), echo);
    app.post('/raw', fw.raw({ type: 'application/octet-stream', limit: '1kb' }), rawEcho);
    app.post('/raw-default', fw.raw(), rawEcho);
    app.post('/raw-wildcard', fw.raw({ type: 'image/*', limit: '64kb' }), rawEcho);
    app.post('/raw-noinflate', fw.raw({ type: 'audio/wav', inflate: false, limit: '1kb' }), rawEcho);
    app.post('/raw-fn', fw.raw({ type: (req) => req.headers['x-raw'] === '1' }), rawEcho);
    app.post('/raw-list', fw.raw({ type: ['application/zip', 'application/x-tar'] }), rawEcho);
    app.post('/raw-suffix', fw.raw({ type: '+json' }), rawEcho);
    app.use(reportError(ctx.root));
    return app;
  },
  requests: [
    { label: 'valid', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: JSON_DOC },
    { label: 'valid charset utf-8', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON_DOC },
    { label: 'valid quoted charset', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset="utf-8"' }, body: JSON_DOC },
    { label: 'utf-8 bom', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON_DOC)]) },
    { label: 'invalid utf-8 bytes', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]) },
    { label: 'utf-16le', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16le' }, body: Buffer.from(JSON_DOC, 'utf16le') },
    { label: 'utf-16be', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16be' }, body: utf16be(JSON_DOC, false) },
    { label: 'utf-16 bom be', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16' }, body: utf16be(JSON_DOC, true) },
    { label: 'utf-16 bom le', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16' }, body: Buffer.from(`\uFEFF${JSON_DOC}`, 'utf16le') },
    { label: 'utf-16 no bom be heuristic', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16' }, body: utf16be(JSON_DOC, false) },
    { label: 'utf-16 no bom le heuristic', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-16' }, body: Buffer.from(JSON_DOC, 'utf16le') },
    { label: 'utf-32', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-32' }, body: Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), utf32le(JSON_DOC)]), deliberate: 'utf32' },
    { label: 'utf-7', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-7' }, body: '{"a":"b"}', deliberate: 'utf7' },
    { label: 'unknown utf charset', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=utf-99' }, body: '{"a":1}' },
    { label: 'latin1 charset', method: 'POST', path: '/json', headers: { 'content-type': 'application/json; charset=latin1' }, body: '{"a":1}' },
    { label: 'invalid json', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: '{"a":' },
    { label: 'invalid json token', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: '{"a": nope}' },
    { label: 'strict string', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: '"string"' },
    { label: 'strict leading space primitive', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: ' \n true' },
    { label: 'strict leading space object', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: ' \t{"ok":1}' },
    { label: 'strict whitespace only', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' }, body: '   ' },
    { label: 'loose primitive', method: 'POST', path: '/json-loose', headers: { 'content-type': 'application/json' }, body: '"string"' },
    { label: 'loose number', method: 'POST', path: '/json-big-limit', headers: { 'content-type': 'application/json' }, body: '42' },
    { label: 'loose invalid', method: 'POST', path: '/json-loose', headers: { 'content-type': 'application/json' }, body: 'nope' },
    { label: 'empty body', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-length': '0' }, body: '' },
    { label: 'no body', method: 'POST', path: '/json', headers: { 'content-type': 'application/json' } },
    { label: 'no content type', method: 'POST', path: '/json', body: JSON_DOC },
    { label: 'wrong content type', method: 'POST', path: '/json', headers: { 'content-type': 'text/plain' }, body: JSON_DOC },
    { label: 'json suffix type not default', method: 'POST', path: '/json', headers: { 'content-type': 'application/vnd.api+json' }, body: JSON_DOC },
    { label: 'malformed content type', method: 'POST', path: '/json', headers: { 'content-type': 'application/' }, body: JSON_DOC },
    { label: 'uppercase content type', method: 'POST', path: '/json', headers: { 'content-type': 'APPLICATION/JSON' }, body: JSON_DOC },
    { label: 'get with body', method: 'GET', path: '/json-on-get', headers: { 'content-type': 'application/json' }, body: '{"g":1}' },
    { label: 'get without body', method: 'GET', path: '/json-on-get' },
    { label: 'limit by content-length', method: 'POST', path: '/json-limit', headers: { 'content-type': 'application/json' }, body: '{"aaaaaaaa":1}' },
    { label: 'limit chunked', method: 'POST', path: '/json-limit', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, body: '{"aaaaaaaaaaaaaaaa":1}', chunked: true },
    { label: 'numeric limit', method: 'POST', path: '/json-numeric-limit', headers: { 'content-type': 'application/json' }, body: '{"aaaaaaaaaaaaaaaaaaaaa":1}' },
    { label: 'chunked within limit', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, body: JSON_DOC, chunked: true },
    { label: 'already parsed', method: 'POST', path: '/json-twice', headers: { 'content-type': 'application/json' }, body: JSON_DOC },
    { label: 'gzip', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: zlib.gzipSync(JSON_DOC) },
    { label: 'deflate', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'deflate' }, body: zlib.deflateSync(JSON_DOC) },
    { label: 'brotli', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'br' }, body: zlib.brotliCompressSync(JSON_DOC) },
    { label: 'gzip uppercase', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'GZIP' }, body: zlib.gzipSync(JSON_DOC) },
    { label: 'identity', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'identity' }, body: JSON_DOC },
    { label: 'unsupported encoding', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'compress' }, body: JSON_DOC },
    { label: 'corrupt gzip', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: 'not gzip at all' },
    { label: 'inflated over limit', method: 'POST', path: '/json', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: zlib.gzipSync(`{"a":"${'x'.repeat(200000)}"}`) },
    { label: 'raw', method: 'POST', path: '/raw', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from([0, 1, 2, 250]) },
    { label: 'raw over limit', method: 'POST', path: '/raw', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(2048, 1) },
    { label: 'raw gzip inflated', method: 'POST', path: '/raw', headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.alloc(100, 3)) },
    { label: 'raw default type', method: 'POST', path: '/raw-default', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from([9, 9]) },
    { label: 'raw default other type', method: 'POST', path: '/raw-default', headers: { 'content-type': 'image/png' }, body: Buffer.from([9, 9]) },
    { label: 'raw wildcard', method: 'POST', path: '/raw-wildcard', headers: { 'content-type': 'image/png' }, body: Buffer.from([1, 2, 3]) },
    { label: 'raw wildcard miss', method: 'POST', path: '/raw-wildcard', headers: { 'content-type': 'audio/wav' }, body: Buffer.from([1, 2, 3]) },
    { label: 'raw no inflate identity', method: 'POST', path: '/raw-noinflate', headers: { 'content-type': 'audio/wav' }, body: Buffer.from([4, 5]) },
    { label: 'raw no inflate gzip', method: 'POST', path: '/raw-noinflate', headers: { 'content-type': 'audio/wav', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.from([4, 5])) },
    { label: 'raw type function yes', method: 'POST', path: '/raw-fn', headers: { 'content-type': 'text/plain', 'x-raw': '1' }, body: 'abc' },
    { label: 'raw type function no', method: 'POST', path: '/raw-fn', headers: { 'content-type': 'text/plain' }, body: 'abc' },
    { label: 'raw type list', method: 'POST', path: '/raw-list', headers: { 'content-type': 'application/x-tar' }, body: Buffer.from([7]) },
    { label: 'raw suffix type', method: 'POST', path: '/raw-suffix', headers: { 'content-type': 'application/ld+json; charset=utf-8' }, body: '{}' },
    { label: 'raw empty body', method: 'POST', path: '/raw', headers: { 'content-type': 'application/octet-stream', 'content-length': '0' }, body: '' },
  ],
};

const STATIC = {
  name: 'static files',
  build(fw, ctx) {
    const { root } = ctx;
    const app = fw();
    app.use('/static', fw.static(root));
    app.use('/static-deny', fw.static(root, { dotfiles: 'deny' }));
    app.use('/static-allow', fw.static(root, { dotfiles: 'allow' }));
    app.use('/static-noindex', fw.static(root, { index: false }));
    app.use('/static-cache', fw.static(root, { maxAge: '1y', immutable: true }));
    app.use('/static-ms', fw.static(root, { maxAge: 24 * 60 * 60 * 1000 }));
    app.use('/static-string-ms', fw.static(root, { maxAge: '2h' }));
    app.use('/static-headers', fw.static(root, {
      acceptRanges: true,
      setHeaders: (res, filePath, stat) => {
        res.attachment(filePath);
        res.setHeader('X-File', basename(filePath));
        res.setHeader('X-Size', String(stat.size));
        res.setHeader('Cache-Control', 'private');
      },
    }));
    app.use('/static-strict', fw.static(root, { fallthrough: false }));
    app.use('/static-noranges', fw.static(root, { acceptRanges: false }));
    app.use('/static-noredirect', fw.static(root, { redirect: false }));
    app.use('/static-no-etag', fw.static(root, { etag: false, lastModified: false, cacheControl: false }));
    app.use('/static-ext', fw.static(root, { extensions: ['html', 'txt'] }));
    app.use(fw.static(join(root, 'dir'), { index: false }));
    app.get('/sendfile/:name', (req, res) => res.sendFile(join(root, req.params.name), settleWith(ctx, res)));
    app.get('/sendfile-plain/:name', (req, res) => res.sendFile(join(root, req.params.name)));
    app.get('/sendfile-dot', (req, res) => res.sendFile(join(root, '.hidden', 'secret.txt'), req.query.mode ? { dotfiles: req.query.mode } : {}, settleWith(ctx, res)));
    app.get('/sendfile-dot-plain', (req, res) => res.sendFile(join(root, '.env'), { dotfiles: 'deny' }));
    app.get('/sendfile-up', (req, res) => res.sendFile(`${root}${sep}dir${sep}..${sep}hello.txt`, settleWith(ctx, res)));
    app.get('/sendfile-root', (req, res) => res.sendFile(req.query.p, { root }, settleWith(ctx, res)));
    app.get('/sendfile-headers', (req, res) => res.sendFile(join(root, 'hello.txt'), { headers: { 'Cache-Control': 'private, max-age=60', 'X-Extra': '1' } }));
    app.get('/sendfile-dir', (req, res) => res.sendFile(join(root, 'dir')));
    app.get('/sendfile-dir-cb', (req, res) => res.sendFile(join(root, 'dir'), settleWith(ctx, res)));
    app.get('/sendfile-relative', (req, res) => res.sendFile('hello.txt'));
    app.get('/sendfile-empty', (req, res) => res.sendFile(''));
    app.get('/sendfile-maxage', (req, res) => res.sendFile(join(root, 'hello.txt'), { maxAge: '1d', immutable: true }));
    app.get('/sendfile-preset-type', (req, res) => { res.type('text/markdown'); res.sendFile(join(root, 'hello.txt')); });
    app.get('/sendfile-trailing', (req, res) => res.sendFile(`${join(root, 'hello.txt')}/`, settleWith(ctx, res)));
    app.get('/__callbacks', async (req, res) => res.json(await ctx.callbacks.drain()));
    app.use(reportError(root));
    return app;
  },
  requests: (() => {
    const etagOf = (prior) => prior[0].headers.etag;
    return [
      { label: 'text file', path: '/static/hello.txt' },
      { label: 'text file head', method: 'HEAD', path: '/static/hello.txt' },
      { label: 'if-none-match', path: '/static/hello.txt', headers: (prior) => ({ 'if-none-match': etagOf(prior) }) },
      { label: 'if-none-match strong form', path: '/static/hello.txt', headers: (prior) => ({ 'if-none-match': etagOf(prior).slice(2) }) },
      { label: 'if-none-match no-cache', path: '/static/hello.txt', headers: (prior) => ({ 'if-none-match': etagOf(prior), 'cache-control': 'max-age=0, no-cache' }) },
      { label: 'if-modified-since later', path: '/static/hello.txt', headers: { 'if-modified-since': 'Fri, 03 Jan 2020 00:00:00 GMT' } },
      { label: 'if-modified-since earlier', path: '/static/hello.txt', headers: { 'if-modified-since': 'Wed, 01 Jan 2020 00:00:00 GMT' } },
      { label: 'if-modified-since invalid', path: '/static/hello.txt', headers: { 'if-modified-since': 'not a date' } },
      { label: 'if-match mismatch', path: '/static/hello.txt', headers: { 'if-match': '"nope"' } },
      { label: 'if-match match', path: '/static/hello.txt', headers: (prior) => ({ 'if-match': etagOf(prior) }) },
      { label: 'if-match star', path: '/static/hello.txt', headers: { 'if-match': '*' } },
      { label: 'if-unmodified-since earlier', path: '/static/hello.txt', headers: { 'if-unmodified-since': 'Wed, 01 Jan 2020 00:00:00 GMT' } },
      { label: 'if-unmodified-since later', path: '/static/hello.txt', headers: { 'if-unmodified-since': 'Fri, 03 Jan 2020 00:00:00 GMT' } },
      { label: 'range single', path: '/static/bytes.bin', headers: { range: 'bytes=0-4' } },
      { label: 'range open end', path: '/static/bytes.bin', headers: { range: 'bytes=250-' } },
      { label: 'range suffix', path: '/static/bytes.bin', headers: { range: 'bytes=-5' } },
      { label: 'range past end clamps', path: '/static/bytes.bin', headers: { range: 'bytes=250-999' } },
      { label: 'range several', path: '/static/bytes.bin', headers: { range: 'bytes=0-1,10-11' } },
      { label: 'range adjacent combine', path: '/static/bytes.bin', headers: { range: 'bytes=0-1,2-3' } },
      { label: 'range unsatisfiable', path: '/static/bytes.bin', headers: { range: 'bytes=999-' } },
      { label: 'range garbage', path: '/static/bytes.bin', headers: { range: 'bytes=abc' } },
      { label: 'range spaced unit', path: '/static/bytes.bin', headers: { range: '  bytes=3-4' } },
      { label: 'range other unit', path: '/static/bytes.bin', headers: { range: 'items=0-1' } },
      { label: 'range no equals', path: '/static/bytes.bin', headers: { range: 'bytes' } },
      { label: 'range if-range etag match', path: '/static/bytes.bin', headers: (prior) => ({ range: 'bytes=0-1', 'if-range': prior.at(-1).headers.etag }) },
      { label: 'range if-range etag mismatch', path: '/static/bytes.bin', headers: { range: 'bytes=0-1', 'if-range': '"other"' } },
      { label: 'range if-range date match', path: '/static/bytes.bin', headers: { range: 'bytes=0-1', 'if-range': FIXED_MTIME.toUTCString() } },
      { label: 'range if-range date older', path: '/static/bytes.bin', headers: { range: 'bytes=0-1', 'if-range': 'Wed, 01 Jan 2020 00:00:00 GMT' } },
      { label: 'range head', method: 'HEAD', path: '/static/bytes.bin', headers: { range: 'bytes=0-4' } },
      { label: 'range disabled', path: '/static-noranges/bytes.bin', headers: { range: 'bytes=0-4' } },
      ...['page.html', 'data.json', 'style.css', 'app.js', 'image.svg', 'clip.mp4', 'blob.bin', 'noext', 'UPPER.TXT'].map((name) => ({ label: `mime ${name}`, path: `/static/${name}` })),
      { label: 'encoded space', path: '/static/with%20space.txt' },
      { label: 'encoded unicode', path: '/static/caf%C3%A9.txt' },
      { label: 'encoded percent', path: '/static/pct%2541.txt' },
      { label: 'dot dot', path: '/static/../hello.txt' },
      { label: 'encoded dot dot', path: '/static/%2e%2e/hello.txt' },
      { label: 'encoded dot dot inside', path: '/static/dir/%2e%2e/%2e%2e/hello.txt' },
      { label: 'dot dot that stays inside', path: '/static/dir/../hello.txt' },
      { label: 'backslash dot dot', path: '/static/..%5chello.txt' },
      { label: 'null byte', path: '/static/hello.txt%00.png' },
      { label: 'bad escape', path: '/static/%E0%A4%A' },
      { label: 'dotfile ignore', path: '/static/.env' },
      { label: 'dot directory ignore', path: '/static/.hidden/secret.txt' },
      { label: 'dotfile deny', path: '/static-deny/.env' },
      { label: 'dotfile deny strict', path: '/static-strict/.env' },
      { label: 'dotfile allow', path: '/static-allow/.env' },
      { label: 'dot directory allow', path: '/static-allow/.hidden/secret.txt' },
      { label: 'directory redirect', path: '/static/dir' },
      { label: 'directory redirect query', path: '/static/dir?x=1&y=2' },
      { label: 'directory redirect encoded', path: '/static/dir?next=%3Cb%3E' },
      { label: 'directory index', path: '/static/dir/' },
      { label: 'mount root no slash', path: '/static' },
      { label: 'mount root slash', path: '/static/' },
      { label: 'leading double slash', path: '//static/dir' },
      { label: 'index disabled', path: '/static-noindex/dir/' },
      { label: 'redirect disabled', path: '/static-noredirect/dir' },
      { label: 'empty directory', path: '/static/empty/' },
      { label: 'file with trailing slash', path: '/static/hello.txt/' },
      { label: 'missing fallthrough', path: '/static/missing.txt' },
      { label: 'missing strict', path: '/static-strict/missing.txt' },
      { label: 'missing strict no extension', path: '/static-strict/missing' },
      { label: 'post fallthrough', method: 'POST', path: '/static/hello.txt' },
      { label: 'post strict', method: 'POST', path: '/static-strict/hello.txt' },
      { label: 'max age string immutable', path: '/static-cache/hello.txt' },
      { label: 'max age ms', path: '/static-ms/hello.txt' },
      { label: 'max age short string', path: '/static-string-ms/hello.txt' },
      { label: 'set headers', path: '/static-headers/hello.txt' },
      { label: 'set headers head', method: 'HEAD', path: '/static-headers/page.html' },
      { label: 'validators disabled', path: '/static-no-etag/hello.txt' },
      { label: 'extensions fallback', path: '/static-ext/page' },
      { label: 'extensions fallback txt', path: '/static-ext/hello' },
      { label: 'root mount', path: '/nested.txt' },
      { label: 'sendFile', path: '/sendfile/hello.txt', expectCallback: true },
      { label: 'sendFile head', method: 'HEAD', path: '/sendfile/hello.txt', expectCallback: true },
      { label: 'sendFile 304', path: '/sendfile/hello.txt', headers: (prior) => ({ 'if-none-match': etagOf(prior) }), expectCallback: true },
      { label: 'sendFile range', path: '/sendfile/bytes.bin', headers: { range: 'bytes=1-3' }, expectCallback: true },
      { label: 'sendFile range unsatisfiable', path: '/sendfile/bytes.bin', headers: { range: 'bytes=500-' }, expectCallback: true },
      { label: 'sendFile precondition failed', path: '/sendfile/hello.txt', headers: { 'if-match': '"x"' }, expectCallback: true },
      { label: 'sendFile missing', path: '/sendfile/missing.txt', expectCallback: true },
      { label: 'sendFile missing no extension', path: '/sendfile/missing', expectCallback: true },
      { label: 'sendFile missing default callback', path: '/sendfile-plain/missing.txt' },
      { label: 'sendFile dotfile default', path: '/sendfile-dot', expectCallback: true },
      { label: 'sendFile dotfile deny', path: '/sendfile-dot?mode=deny', expectCallback: true },
      { label: 'sendFile dotfile allow', path: '/sendfile-dot?mode=allow', expectCallback: true },
      { label: 'sendFile dotfile deny default callback', path: '/sendfile-dot-plain' },
      { label: 'sendFile dot dot', path: '/sendfile-up', expectCallback: true },
      { label: 'sendFile root option', path: '/sendfile-root?p=hello.txt', expectCallback: true },
      { label: 'sendFile root option nested', path: '/sendfile-root?p=dir/nested.txt', expectCallback: true },
      { label: 'sendFile root option escape', path: '/sendfile-root?p=../hello.txt', expectCallback: true },
      { label: 'sendFile root option dotfile', path: '/sendfile-root?p=.env', expectCallback: true },
      { label: 'sendFile root option percent', path: '/sendfile-root?p=pct%2541.txt', expectCallback: true },
      { label: 'sendFile headers option', path: '/sendfile-headers' },
      { label: 'sendFile directory default callback', path: '/sendfile-dir' },
      { label: 'sendFile directory callback', path: '/sendfile-dir-cb', expectCallback: true },
      { label: 'sendFile relative path', path: '/sendfile-relative' },
      { label: 'sendFile empty path', path: '/sendfile-empty' },
      { label: 'sendFile max age', path: '/sendfile-maxage' },
      { label: 'sendFile preset type', path: '/sendfile-preset-type' },
      { label: 'sendFile trailing slash', path: '/sendfile-trailing', expectCallback: true },
    ];
  })(),
};

const SETTINGS = {
  name: 'settings',
  build(fw) {
    const app = fw();
    app.set('json spaces', 2);
    app.set('io', { marker: 'io' });
    app.set('etag', 'strong');
    app.get('/json', (req, res) => res.json({ spaced: true, io: req.app.get('io').marker, enabled: req.app.enabled('etag'), disabled: req.app.disabled('nothing') }));
    app.get('/send', (req, res) => res.send('strong etag body'));
    const noEtag = fw();
    noEtag.set('etag', false);
    noEtag.get('/send', (req, res) => res.send('no etag'));
    app.use('/no-etag', noEtag);
    const noQuery = fw();
    noQuery.set('query parser', false);
    noQuery.get('/q', (req, res) => res.json({ query: req.query }));
    app.use('/no-query', noQuery);
    return app;
  },
  requests: [
    { label: 'json spaces and app settings', path: '/json' },
    { label: 'strong etag', path: '/send' },
    { label: 'etag disabled', path: '/no-etag/send' },
    { label: 'query parser disabled', path: '/no-query/q?a=1' },
  ],
};

const SCENARIOS = [ROUTING, FINAL_HANDLER, RESPONSES, BODIES, STATIC, SETTINGS];

// Route and middleware registration errors are part of the contract too: an
// unsupported pattern must fail at boot, not silently match something else.
const COMPILE_CASES = [
  ['bare star', (fw) => fw().get('/*', () => {})],
  ['question modifier', (fw) => fw().get('/a/:b?', () => {})],
  ['plus modifier', (fw) => fw().get('/a/:b+', () => {})],
  ['missing name', (fw) => fw().get('/a/:', () => {})],
  ['regexp group syntax', (fw) => fw().get('/a/(b)', () => {})],
  ['unterminated group', (fw) => fw().get('/a{/b', () => {})],
  ['trailing escape', (fw) => fw().get('/a\\', () => {})],
  ['unterminated quote', (fw) => fw().get('/:"name', () => {})],
  ['adjacent params', (fw) => fw().get('/:a:b', () => {})],
  ['use without handler', (fw) => fw().use()],
  ['use with non-function', (fw) => fw().use('/x', 'nope')],
  ['router use with non-function', (fw) => fw.Router().use('/x', {})],
  ['route without handler', (fw) => fw.Router().get('/x')],
  ['route with non-function', (fw) => fw.Router().get('/x', 42)],
  ['param without name', (fw) => fw.Router().param('', () => {})],
  ['param without fn', (fw) => fw.Router().param('id')],
  ['static without root', (fw) => fw.static()],
  ['static non-string root', (fw) => fw.static(42)],
  ['static bad setHeaders', (fw) => fw.static('.', { setHeaders: 'nope' })],
  ['static bad dotfiles', (fw) => fw.static('.', { dotfiles: 'maybe' })(
    { method: 'GET', url: '/x', headers: {} },
    { setHeader() {}, getHeader() {} },
    () => {},
  )],
  ['json bad limit', (fw) => fw.json({ limit: 'lots' })],
  ['raw bad limit', (fw) => fw.raw({ limit: {} })],
  ['json bad verify', (fw) => fw.json({ verify: 'nope' })],
  ['unknown etag setting', (fw) => fw().set('etag', 'medium')],
  ['quoted param name', (fw) => {
    const app = fw();
    app.get('/:"quoted name"', () => {});
    return 'ok';
  }],
  ['unicode param name', (fw) => {
    fw().get('/:caf\u00E9', () => {});
    return 'ok';
  }],
];

const describeCompile = (fn, fw) => {
  try {
    const value = fn(fw);
    return { ok: typeof value === 'string' ? value : typeof value };
  } catch (err) {
    return { threw: { constructor: err.constructor?.name, name: err.name, message: err.message } };
  }
};

// ---------------------------------------------------------------------------
// MIME map: every mime-db extension and every mime-db type, through the same
// lookups `res.type`, `res.set('Content-Type')` and static serving use.

// The owned side cannot list mime-db's types, so the type lines cover every
// type an extension maps to plus every type with an explicit charset; any other
// type answers by rule (text/* gets UTF-8), which the samples pin.
async function mimeApi() {
  if (TARGET !== 'express') {
    const owned = await import('./mimeTypes.js');
    return { types: owned.EXTENSION_TYPES, charsetTypes: Object.keys(owned.TYPE_CHARSETS), lookup: owned.lookup, contentType: owned.contentType, charset: owned.charset };
  }
  const require = createRequire(fileURLToPath(new URL('../../package.json', import.meta.url)));
  const mime = require('mime-types');
  const db = require('mime-db');
  return {
    types: mime.types,
    charsetTypes: Object.keys(db).filter((type) => db[type].charset),
    lookup: mime.lookup,
    contentType: mime.contentType,
    charset: mime.charset,
  };
}

function mimeDigest(api) {
  const extensions = Object.keys(api.types).sort();
  const types = [...new Set([...Object.values(api.types), ...api.charsetTypes])].sort();
  const extLines = extensions.map((ext) => `${ext}\t${api.lookup(ext)}\t${api.contentType(ext)}\t${api.contentType(`.${ext}`)}`);
  const typeLines = types.map((type) => `${type}\t${api.contentType(type)}\t${api.charset(type)}`);
  return {
    extensionCount: extensions.length,
    extensions: sha(extLines.join('\n')),
    typeCount: types.length,
    types: sha(typeLines.join('\n')),
    samples: MIME_SAMPLES.map((sample) => [sample, api.lookup(sample), api.contentType(sample), api.charset(sample)]),
  };
}

const MIME_SAMPLES = ['html', '.html', 'HTML', 'file.JSON', 'a/b/c.css', 'foo', '', 'text/x-unknown', 'TEXT/HTML', 'application/json',
  'application/json; charset=latin1', 'image/svg+xml', 'application/javascript', 'application/xml', 'image/png', 'wasm', 'mjs', 'mp4',
  'webm', 'm4a', 'glb', 'gltf', 'usdz', 'blend', 'md', 'txt', 'csv', 'ico', 'woff2', 'otf', 'srt', 'vtt', 'wav', 'flac', 'heic', 'avif'];

// ---------------------------------------------------------------------------

const results = {};
let fw;
let root;

beforeAll(async () => {
  fw = await loadFramework();
  root = createFixtureRoot();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (RECORD) {
    writeFileSync(FIXTURE_PATH, `${JSON.stringify(results, null, 2)}\n`);
  }
});

// Express answers a UTF-32 or UTF-7 JSON body by decoding it with iconv-lite;
// the owned parser decodes with TextDecoder, which has neither, and refuses.
const caughtOf = (described) => JSON.parse(described.body).caught;
const DELIBERATE = {
  utf32: (recorded, actual) => {
    expect(recorded.status).toBe(200);
    expect(JSON.parse(recorded.body).body.greeting).toBe('hi');
    expect(actual.status).toBe(599);
    expect(caughtOf(actual)).toMatchObject({ constructor: 'UnsupportedMediaTypeError', status: 415, message: 'unsupported charset "UTF-32"', fields: { charset: 'utf-32', type: 'charset.unsupported' } });
  },
  utf7: (recorded, actual) => {
    expect(recorded.status).toBe(200);
    expect(actual.status).toBe(599);
    expect(caughtOf(actual)).toMatchObject({ status: 415, message: 'unsupported charset "UTF-7"', fields: { charset: 'utf-7', type: 'charset.unsupported' } });
  },
};

// The owned framework never sends `X-Powered-By: Express`.
function withoutPoweredBy(recorded, actual) {
  if (!recorded?.headers) return recorded;
  expect(recorded.headers['x-powered-by']).toBe('Express');
  expect(actual.headers['x-powered-by']).toBeUndefined();
  const headers = { ...recorded.headers };
  delete headers['x-powered-by'];
  return { ...recorded, headers };
}

function expectRecorded(key, actual, deliberate) {
  if (RECORD) {
    results[key] = actual;
    return;
  }
  expect(fixture[key], `fixture has no entry for "${key}"; re-record with express installed`).toBeDefined();
  if (TARGET === 'express') {
    expect(actual).toEqual(fixture[key]);
    return;
  }
  const recorded = withoutPoweredBy(fixture[key], actual);
  if (deliberate) {
    DELIBERATE[deliberate](recorded, actual);
    return;
  }
  expect(actual).toEqual(recorded);
}

for (const scenario of SCENARIOS) {
  describe(scenario.name, () => {
    let server;
    let port;
    const prior = [];
    const ctx = { callbacks: callbackLog() };

    beforeAll(async () => {
      ctx.root = root;
      const app = scenario.build(fw, ctx);
      server = await new Promise((resolve, reject) => {
        const s = (app.listen ? app.listen(0, '127.0.0.1') : null);
        s.once('listening', () => resolve(s));
        s.once('error', reject);
      });
      port = server.address().port;
    });

    afterAll(() => new Promise((resolve) => server.close(resolve)));

    for (const spec of scenario.requests) {
      const skip = spec.posixOnly && process.platform === 'win32';
      it.skipIf(skip)(spec.label, async () => {
        const headers = typeof spec.headers === 'function' ? spec.headers(prior) : spec.headers;
        const res = await fire(port, { ...spec, headers: headers ?? {} });
        prior.push(res);
        const actual = describeResponse(res);
        if (spec.expectCallback) {
          const callbacks = await fire(port, { path: '/__callbacks' });
          actual.callbacks = JSON.parse(callbacks.body.toString('utf8'));
        }
        expectRecorded(`${scenario.name} \u203A ${spec.label}`, actual, spec.deliberate);
      });
    }
  });
}

describe('registration errors', () => {
  for (const [label, fn] of COMPILE_CASES) {
    it(label, () => {
      expectRecorded(`registration \u203A ${label}`, describeCompile(fn, fw));
    });
  }
});

describe('mime map', () => {
  it('matches mime-types for every mime-db extension and type', async () => {
    expectRecorded('mime \u203A digest', mimeDigest(await mimeApi()));
  });
});
