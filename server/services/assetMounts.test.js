/**
 * The server-owned namespaces have a hole that only shows up on an
 * EXTENSIONLESS path.
 *
 * The SPA fallback in `server/index.js` skips a request when its path carries a
 * file extension (`/\.\w+$/`), which worked only because every asset happened to
 * carry one. `/data/image-to-3d/<id>/model` — no extension, no matching mount —
 * fell through to the stamped index.html with a 200, so a binary loader parsed
 * HTML and died on a JSON syntax error naming a `<` token, nowhere near the
 * cause. A mistyped `/api/…` had the same hole, handing an API client HTML with
 * a success status. The terminators close both, and this pins every half: they
 * fire, the client's own `/data` page still reaches the SPA fallback, and real
 * assets are still served.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { hasAmbiguousSegment } from '../lib/apiAccessPolicy.js';
import { remoteRequestHandler } from '../lib/requestOrigin.js';

// Re-roots every `PATHS` member under a temp tree, so the mounts resolve there
// instead of at the running install's `data/` — including `wrWorksDir()`, which
// derives from `PATHS.data`. This is why every `dir` in the table is a thunk:
// it has to read `PATHS` after this mock applies, not at import.
const tempRoot = createTempDataRoot('portos-asset-mounts-');
vi.mock('../lib/fileUtils.js', async (importOriginal) => (
  makePathsProxy(await importOriginal(), { dataRoot: tempRoot })
));
afterAll(() => {
  sharp.cache({ files: 0 });
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// Dynamic, not a static import: the `vi.mock` factory above closes over
// `tempRoot`, and a static import would be hoisted above that binding.
// The REAL peer predicates run against this registry (as in peerPullAuthorization.test.js).
const peers = [];
vi.mock('./instances.js', async () => ({
  ...(await vi.importActual('./instances.js')),
  getPeers: async () => peers,
}));

const { __ASSET_DIR_ROUTESForTests, ASSET_MOUNTS, isClientPage, mountAssetRoutes, mountClientDist } = await import('./assetMounts.js');

// Stand-in for the SPA fallback `server/index.js` installs after the asset
// mounts — same extension guard, so the test exercises the real interaction
// between the terminators and the fallback rather than a terminator alone.
const spaFallback = (req, res, next) => {
  if (!isClientPage(req.path)) return next();
  res.type('html').send('<!DOCTYPE html><html><body>PortOS</body></html>');
};

let app;

beforeAll(async () => {
  // Real files under real mounts, so "the asset mounts still work" is proved by
  // bytes coming back rather than by the absence of a 404.
  mkdirSync(join(tempRoot, 'images'), { recursive: true });
  writeFileSync(join(tempRoot, 'images', 'probe.png'), 'PNGBYTES');
  writeFileSync(join(tempRoot, 'images', 'tile.png'), await sharp({
    create: { width: 1024, height: 1024, channels: 3, background: '#123456' },
  }).png().toBuffer());
  mkdirSync(join(tempRoot, 'video-thumbnails'), { recursive: true });
  writeFileSync(join(tempRoot, 'video-thumbnails', 'poster.jpg'), await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: '#123456' },
  }).jpeg().toBuffer());
  const drafts = join(tempRoot, 'writers-room', 'works', 'wr-work-1');
  mkdirSync(join(drafts, 'drafts'), { recursive: true });
  writeFileSync(join(drafts, 'drafts', 'd1.md'), '# body');
  writeFileSync(join(drafts, 'manifest.json'), '{"private":true}');
  for (const kind of ['characters', 'places', 'objects']) writeFileSync(join(drafts, `${kind}.json`), JSON.stringify({ [kind]: [] }));
  mkdirSync(join(drafts, 'analysis'), { recursive: true });
  writeFileSync(join(drafts, 'analysis', 'evaluate.json'), '{"private":true}');

  app = express();
  mountAssetRoutes(app);
  app.use(errorMiddleware);
  app.use(spaFallback);
});

describe('production page fallback', () => {
  it.each(['sample.png', 'image.v2.JPG', 'my%20photo.jpeg', 'cover.webp', 'loop.gif'])('opens Explorer links to %s', async (file) => {
    const response = await request(app).get(`/explorer/${file}?kind=character`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });

  it.each(['/media/annotate/image%3Aexample.png', '/media/annotate/image:example.png'])('opens Media Annotate links to %s', async (path) => {
    const response = await request(app).get(path);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });

  it.each(['/assets/missing.js', '/explorer/missing.js', '/explorer/sub/image.png', '/media/annotate/a/b.png', '/data/images/missing.png'])('keeps missing assets at 404 for %s', async (path) => {
    expect((await request(app).get(path)).status).toBe(404);
  });
});

describe('the server-owned namespace terminators', () => {
  it('serves explicit video downloads as attachments while previews retain inline and range behavior', async () => {
    mkdirSync(join(tempRoot, 'videos'), { recursive: true });
    writeFileSync(join(tempRoot, 'videos', 'example.mp4'), 'VIDEOBYTES');
    const preview = await request(app).get('/data/videos/example.mp4');
    expect(preview.status).toBe(200);
    expect(preview.headers['content-disposition']).toBeUndefined();
    expect(preview.headers['content-type']).toContain('video/mp4');
    expect(preview.headers['content-security-policy']).toBeUndefined(); // WebKit won't play sandboxed media
    expect(preview.headers['x-content-type-options']).toBe('nosniff');
    const download = await request(app).get('/data/videos/example.mp4?download=1');
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toBe('attachment; filename=example.mp4');
    expect(download.headers['content-type']).toContain('video/mp4');
    expect(download.headers['content-security-policy']).toBeUndefined(); // WebKit won't play sandboxed media
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    const range = await request(app).get('/data/videos/example.mp4?download=1').set('Range', 'bytes=0-3');
    expect(range.status).toBe(206);
    expect(range.headers['content-range']).toBe('bytes 0-3/10');
    expect(range.headers['content-disposition']).toContain('attachment;');
    writeFileSync(join(tempRoot, 'videos', 'page.html'), '<script>1</script>');
    const html = await request(app).get('/data/videos/page.html');
    expect(html.headers['content-security-policy']).toContain('sandbox');
    const missing = await request(app).get('/data/videos/missing.mp4?download=1');
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(missing.headers['content-disposition']).toBeUndefined();
  });

  it.each([
    ['unsatisfiable range', request => request.set('Range', 'bytes=999999999-'), 416, 'RANGE_NOT_SATISFIABLE'],
    ['failed precondition', request => request.set('If-Match', '"nope"'), 412, 'PRECONDITION_FAILED'],
  ])('returns JSON for a static mount %s through errorMiddleware', async (_name, configure, status, code) => {
    mkdirSync(join(tempRoot, 'videos'), { recursive: true });
    writeFileSync(join(tempRoot, 'videos', 'conditional.mp4'), 'VIDEO');
    const req = configure(request(app).get('/data/videos/conditional.mp4'));
    const res = await req;
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.code).toBe(code);
  });

  it('never serves the private API key store even when the file exists', async () => {
    mkdirSync(join(tempRoot, 'private'), { recursive: true });
    writeFileSync(join(tempRoot, 'private/api-keys.json'), '{"schemaVersion":1,"keys":{"example":"example-secret"}}');
    const res = await request(app).get('/data/private/api-keys.json');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('example-secret');
  });

  it('never serves Topaz staging beneath the video mount', async () => {
    const directory = join(tempRoot, 'videos', '.topaz-staging');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'prepared.mp4'), 'private-staged-video');
    const res = await request(app).get('/data/videos/.topaz-staging/prepared.mp4');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('private-staged-video');
  });

  it('404s an extensionless /data path instead of answering with the SPA index', async () => {
    const res = await request(app).get('/data/image-to-3d/abc123/model');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'Not found', code: 'NOT_FOUND' });
    expect(res.text).not.toContain('<!DOCTYPE');
  });

  it('404s an extensioned /data path that no mount serves', async () => {
    const res = await request(app).get('/data/image-to-3d/abc123/model.glb');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  // Same hole, worse symptom: a client asking for JSON got HTML and a 200.
  it('returns a JSON 404 for mistyped and retired APIs instead of answering with the SPA index', async () => {
    const responses = await Promise.all([
      request(app).get('/api/does-not-exist'),
      request(app).get('/SDAPI/v1/sd-models'),
      request(app).post('/sdapi/v1/txt2img'),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('still hands the client its own /data page', async () => {
    for (const path of ['/data', '/data/']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.text).toContain('PortOS');
    }
  });

  it('leaves a sibling route whose name merely starts with "data" alone', async () => {
    // `app.use('/data', …)` matches on segment boundaries. `/datadog` is the
    // probe that observes that — `/devtools/datadog` never reaches the
    // terminator under any implementation, so it would prove nothing.
    const res = await request(app).get('/datadog');
    expect(res.status).toBe(200);
    expect(res.text).toContain('PortOS');
  });

  // `spaPaths` entries are route PATTERNS, not literals — the drift guard tells
  // people to add a client route there when it fails, and the router convention
  // produces parameterized ones. A literal compare would 404 every concrete
  // path while the declaration sat in the list looking correct.
  it('lets a parameterized spaPaths entry through to the SPA', async () => {
    const patterned = express();
    mountAssetRoutes(patterned, [{ prefix: '/data', spaPaths: ['/data', '/data/:category'] }]);
    patterned.use(spaFallback);

    const page = await request(patterned).get('/data/images');
    expect(page.status).toBe(200);
    expect(page.text).toContain('PortOS');

    // ...and only one segment deep, exactly as the pattern says.
    const tooDeep = await request(patterned).get('/data/images/nested/thing');
    expect(tooDeep.status).toBe(404);
  });

  it('still serves an asset from a mount', async () => {
    const res = await request(app).get('/data/images/probe.png');
    expect(res.status).toBe(200);
    expect(res.text).toBe('PNGBYTES');
  });

  it('generates a cached thumbnail only for a flat image source', async () => {
    const res = await request(app).get('/data/image-thumbnails/tile.webp');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/webp');
    expect(res.headers['cache-control']).toContain('max-age=86400');
    expect(res.headers.etag).toBeTruthy();
    expect(await sharp(join(tempRoot, 'image-thumbnails/tile.webp')).metadata())
      .toMatchObject({ format: 'webp', width: 512, height: 512 });
    for (const path of ['missing.webp', 'tile.png', 'nested/tile.webp', '..%2Ftile.webp']) {
      expect((await request(app).get(`/data/image-thumbnails/${path}`)).status).toBe(404);
    }
  });

  it('serves a cached cover no larger than 1920 px, keeps a small source at its size, and 404s a bad name', async () => {
    const big = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#345678' } }).png().toBuffer();
    writeFileSync(join(tempRoot, 'images/cover-big.png'), big);
    const res = await request(app).get('/data/image-covers/cover-big.webp');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/webp');
    expect(res.headers['cache-control']).toContain('max-age=86400');
    expect(await sharp(join(tempRoot, 'image-covers/cover-big.webp')).metadata())
      .toMatchObject({ format: 'webp', width: 1920, height: 960 });
    expect((await request(app).get('/data/image-covers/tile.webp')).status).toBe(200);
    expect(await sharp(join(tempRoot, 'image-covers/tile.webp')).metadata())
      .toMatchObject({ width: 1024, height: 1024 });
    for (const path of ['missing.webp', 'tile.png', 'nested/tile.webp', '..%2Ftile.webp']) {
      expect((await request(app).get(`/data/image-covers/${path}`)).status).toBe(404);
    }
  });

  it('serves a small WebP of a video poster, regenerates it when the poster is replaced, and 404s without a source', async () => {
    const target = join(tempRoot, 'video-poster-thumbnails/poster.webp');
    const res = await request(app).get('/data/video-poster-thumbnails/poster.webp');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/webp');
    // A re-picked frame keeps the poster's name, so tiles revalidate instead of caching for a day.
    expect(res.headers['cache-control']).not.toContain('86400');
    expect(await sharp(target).metadata()).toMatchObject({ format: 'webp', width: 910, height: 512 });

    const firstBytes = statSync(target).mtimeMs;
    expect((await request(app).get('/data/video-poster-thumbnails/poster.webp')).status).toBe(200);
    expect(statSync(target).mtimeMs).toBe(firstBytes);

    const poster = join(tempRoot, 'video-thumbnails/poster.jpg');
    writeFileSync(poster, await sharp({ create: { width: 800, height: 800, channels: 3, background: '#abcdef' } }).jpeg().toBuffer());
    const newer = new Date(firstBytes + 5000);
    utimesSync(poster, newer, newer);
    expect((await request(app).get('/data/video-poster-thumbnails/poster.webp')).status).toBe(200);
    sharp.cache({ files: 0 });
    expect(await sharp(target).metadata()).toMatchObject({ width: 512, height: 512 });

    for (const path of ['missing.webp', 'poster.jpg', 'nested/poster.webp', '..%2Fposter.webp',
      'poster.at-invalid.webp', 'poster.at-1.5.webp', 'nested/poster.at-10.webp', '..%2Fposter.at-10.webp']) {
      expect((await request(app).get(`/data/video-poster-thumbnails/${path}`)).status).toBe(404);
    }
  });

  it('serves a bounded WebP of a publish-kit PNG frame or wide contact sheet from video-thumbnails (bounded to 512 px tall)', async () => {
    const dir = join(tempRoot, 'video-thumbnails');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kit-frame.png'), await sharp({ create: { width: 2180, height: 626, channels: 3, background: '#336699' } }).png().toBuffer());
    const res = await request(app).get('/data/video-poster-thumbnails/kit-frame.webp');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/webp');
    expect(await sharp(join(tempRoot, 'video-poster-thumbnails/kit-frame.webp')).metadata())
      .toMatchObject({ format: 'webp', width: 1783, height: 512 });
  });

  it('sandboxes directly opened peer asset files on every media mount', async () => {
    for (const dir of ['images', 'image-refs', 'videos', 'music', 'audio']) {
      mkdirSync(join(tempRoot, dir), { recursive: true });
      writeFileSync(join(tempRoot, dir, 'peer.html'), '<script>window.exploited = true</script>');
      const res = await request(app).get(`/data/${dir}/peer.html`);
      expect(res.status, dir).toBe(200);
      expect(res.headers['x-content-type-options'], dir).toBe('nosniff');
      expect(res.headers['content-security-policy'], dir).toContain('sandbox');
      expect(res.headers['content-security-policy'], dir).toContain("default-src 'none'");
    }
  });
});

describe('the voice-profile asset gate', () => {
  const base = '/data/voice-profiles/voice-profile-1';
  const job = 'fine-tune/00000000-0000-4000-8000-000000000001';
  const benchmark = 'benchmarks/v1/01-identity.wav';
  const audition = job + '/checkpoint-step-20/audition.wav';
  const source = 'source/reference.wav';
  const privateFiles = [
    job + '/dataset.json',
    job + '/job.json',
    job + '/checkpoint-step-20/model.safetensors',
    job + '/checkpoint-step-20/config.json',
    'source/nested/reference.wav',
    'fine-tune/invalid-id/checkpoint-step-20/audition.wav',
  ];
  let local;
  let remote;
  let delegated;

  beforeAll(() => {
    for (const file of [benchmark, audition, source, ...privateFiles]) {
      const path = join(tempRoot, 'voice-profiles', 'voice-profile-1', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'FIXTURE');
    }

    // Stand in for the auth context set by the global authGate. Mark remote
    // connections through the same listener wrapper production uses.
    const serve = (context) => (req, res) => {
      req.portosAuthContext = context;
      app(req, res);
    };
    const passwordFree = serve({ enabled: false, authenticated: false, method: null });
    local = request(passwordFree);
    remote = request(remoteRequestHandler(passwordFree));
    delegated = request(remoteRequestHandler(serve({
      enabled: true, authenticated: true, method: 'session', sessionLabel: 'agent',
    })));
  });

  it('requires host authority for benchmark and checkpoint audition WAVs', async () => {
    for (const file of [benchmark, audition]) {
      const denied = await remote.get(base + '/' + file);
      expect(denied.status, file).toBe(403);
      expect(denied.body.code, file).toBe('HOST_CONTROL_FORBIDDEN');
      for (const operator of [local, delegated]) {
        const res = await operator.get(base + '/' + file);
        expect(res.status, file).toBe(200);
        expect(res.text, file).toBe('FIXTURE');
        expect(res.headers['cache-control'], file).toBe('private, no-store');
      }
    }
  });

  it('requires host authority to preview source audio', async () => {
    const path = base + '/' + source;
    const denied = await remote.get(path);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('HOST_CONTROL_FORBIDDEN');

    for (const operator of [local, delegated]) {
      const res = await operator.get(path);
      expect(res.status).toBe(200);
      expect(res.text).toBe('FIXTURE');
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('refuses training artifacts, other file shapes, and ambiguous paths for every caller', async () => {
    const deniedPaths = [...privateFiles, '/' + benchmark, 'benchmarks%2fv1/01-identity.wav'];
    for (const caller of [remote, local, delegated]) {
      for (const file of deniedPaths) {
        const res = await caller.get(base + '/' + file);
        expect(res.status, file).toBe(404);
      }
    }
  });
});

describe('the ChatGPT import asset gate', () => {
  const base = '/data/brain-imports';
  const asset = base + '/example%20attachment.wav';
  let gated;

  beforeAll(async () => {
    const dir = join(tempRoot, 'brain', 'imports', 'assets');
    mkdirSync(dir, { recursive: true });
    for (const name of ['example attachment.wav', '.hidden', 'example.part', 'second.PART']) {
      writeFileSync(join(dir, name), 'FIXTURE');
    }
    const { authGate } = await import('./authGate.js');
    gated = express();
    gated.use(authGate);
    mountAssetRoutes(gated);
    gated.use(errorMiddleware);
  });

  it('refuses remote and managed-app reads and serves completed files without caching on loopback', async () => {
    const remote = request(remoteRequestHandler(gated));
    const local = request(gated);
    expect((await remote.get(asset)).body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    expect((await remote.head(asset)).status).toBe(403);
    for (const credential of ['mu1_example', 'mv1_example']) {
      const denied = await local.get(asset).set('Authorization', `Bearer ${credential}`);
      expect(denied.status, credential).toBe(403);
      expect(denied.body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    }
    const range = await local.get(asset).set('Range', 'bytes=0-2');
    expect(range.status).toBe(206);
    expect(range.text).toBe('FIX');
    expect(range.headers['cache-control']).toBe('private, no-store');

    for (const name of ['.hidden', 'example.part', 'second.PART', 'example.%70art', '/example%20attachment.wav']) {
      expect((await local.get(`${base}/${name}`)).status, name).toBe(404);
    }
  });

  it('serves completed attachments to verified operator and delegated sessions', async () => {
    const { setPassword, createSession } = await import('./auth.js');
    const operator = await setPassword({ newPassword: 'fixture-password' });
    const agent = await createSession({ label: 'agent' });
    const remote = request(remoteRequestHandler(gated));
    for (const [header, value] of [['Cookie', `portos_auth=${operator.token}`], ['Authorization', `Bearer ${agent.token}`]]) {
      const res = await remote.get(asset).set(header, value);
      expect(res.status).toBe(200);
      expect(res.text).toBe('FIXTURE');
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });
});

describe('the LoRA dataset asset gate', () => {
  const base = '/data/lora-datasets/dataset-1';
  const source = `${base}/images/source.png`;
  let local;
  let remote;
  let delegated;

  beforeAll(() => {
    mkdirSync(join(tempRoot, 'lora-datasets', 'dataset-1', 'images'), { recursive: true });
    writeFileSync(join(tempRoot, 'lora-datasets', 'dataset-1', 'index.json'), '{"fixture":true}');
    writeFileSync(join(tempRoot, 'lora-datasets', 'dataset-1', 'images', 'source.png'), 'FIXTURE');

    // Same stand-in for the global authGate as the voice-profile block above.
    const serve = (context) => (req, res) => {
      req.portosAuthContext = context;
      app(req, res);
    };
    const passwordFree = serve({ enabled: false, authenticated: false, method: null });
    local = request(passwordFree);
    remote = request(remoteRequestHandler(passwordFree));
    delegated = request(remoteRequestHandler(serve({
      enabled: true, authenticated: true, method: 'session', sessionLabel: 'agent',
    })));
  });

  it('refuses remote and managed-app reads of retired training sources and captions', async () => {
    expect((await remote.get(source)).body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    expect((await remote.get(`${base}/index.json`)).body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    for (const credential of ['mu1_example', 'mv1_example']) {
      const denied = await local.get(source).set('Authorization', `Bearer ${credential}`);
      expect(denied.status, credential).toBe(403);
      expect(denied.body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    }
  });

  it('refuses ambiguous paths before the host-control check', async () => {
    expect((await local.get(`${base}/.hidden/index.json`)).status).toBe(404);
  });

  it('serves files without caching to host-authorized local and delegated sessions', async () => {
    const res = await local.get(source);
    expect(res.status).toBe(200);
    expect(res.text).toBe('FIXTURE');
    expect(res.headers['cache-control']).toBe('private, no-store');
    const viaSession = await delegated.get(source);
    expect(viaSession.status).toBe(200);
    expect(viaSession.headers['cache-control']).toBe('private, no-store');
  });
});

describe('the gallery sidecar gate', () => {
  it("serves a sidecar without this machine's own fields, and an ordinary one byte for byte", async () => {
    const images = join(tempRoot, 'images');
    writeFileSync(join(images, 'own.metadata.json'), JSON.stringify({
      prompt: 'a fox', originInstanceId: 'inst-a', hidden: true,
      pendingDelete: { peerId: 'p', queuedAt: '2026-01-01T00:00:00.000Z' }, suppliedByInstanceId: 'inst-b',
    }));
    const plain = JSON.stringify({ prompt: 'a cat' }, null, 2);
    writeFileSync(join(images, 'plain.metadata.json'), plain);

    const own = await request(app).get('/data/images/own.metadata.json');
    expect(own.status).toBe(200);
    expect(JSON.parse(own.text)).toEqual({ prompt: 'a fox', originInstanceId: 'inst-a' });
    expect(Number(own.headers['content-length'])).toBe(Buffer.byteLength(own.text));
    expect(own.headers['x-content-type-options']).toBe('nosniff');
    const ordinary = await request(app).get('/data/images/plain.metadata.json');
    expect(ordinary.text).toBe(plain);
  });

  // Uniquely catches a gate that only knows [A-Za-z0-9._-] names (#14064):
  // other legal gallery names were served raw, machine-local fields included.
  it('strips machine-local fields for every legal gallery name', async () => {
    const images = join(tempRoot, 'images');
    const local = { prompt: 'a fox', hidden: true, suppliedByInstanceId: 'inst-b' };
    for (const name of ['my fox+1.metadata.json', 'renard-é.metadata.json', '@frame (2).metadata.json']) {
      writeFileSync(join(images, name), JSON.stringify(local));
      const res = await request(app).get(`/data/images/${encodeURIComponent(name)}`);
      expect(res.status, name).toBe(200);
      expect(JSON.parse(res.text), name).toEqual({ prompt: 'a fox' });
    }
  });

  it('leaves traversal and encoded-slash names to the static mount', async () => {
    writeFileSync(join(tempRoot, 'outside.metadata.json'), JSON.stringify({ prompt: 'outside', hidden: true }));
    for (const path of ['/data/images/..%2Foutside.metadata.json', '/data/images/%2E%2E%2Foutside.metadata.json', '/data/images/bad%E0.metadata.json']) {
      const res = await request(app).get(path);
      expect(res.status, path).not.toBe(200);
      expect(res.text, path).not.toContain('outside');
    }
  });

  it('refuses ambiguous paths before the gallery sidecar gate normalizes them', async () => {
    writeFileSync(join(tempRoot, 'images', 'x.png.metadata.json'), JSON.stringify({ prompt: 'fake', hidden: true }));
    for (const path of ['/data/images//x.png.metadata.json', '/data/images/..%2fx.png.metadata.json', '/data/images/sub/..%2fx.png.metadata.json']) {
      expect((await request(app).get(path)).status, path).toBe(404);
    }
    expect(['/data/images/./x.png', '/data/images/sub/../x.png'].every(hasAmbiguousSegment)).toBe(true);
    expect((await request(app).get('/data/images/x.png.metadata.json')).status).toBe(200);
  });
});

describe('the writers-room draft-body gate', () => {
  it('serves a draft body but not the metadata beside it', async () => {
    const body = await request(app).get('/data/writers-room/works/wr-work-1/drafts/d1.md');
    expect(body.status).toBe(200);
    expect(body.text).toBe('# body');

    // The gate is what keeps the static root from also serving adjacent
    // work-metadata JSON to any client that knows a work id.
    const manifest = await request(app).get('/data/writers-room/works/wr-work-1/manifest.json');
    expect(manifest.status).toBe(404);
    expect(manifest.text).not.toContain('private');
    for (const kind of ['characters', 'places', 'objects']) {
      const bible = await request(app).get(`/data/writers-room/works/wr-work-1/${kind}.json`);
      expect(bible.status).toBe(200);
      expect(bible.body).toEqual({ [kind]: [] });
    }
    const analysis = await request(app).get('/data/writers-room/works/wr-work-1/analysis/evaluate.json');
    expect(analysis.status).toBe(404);
    expect(analysis.text).not.toContain('private');
    for (const path of [
      '/data/writers-room/works/wr-work-1/drafts/..%2fanalysis.md',
      '/data/writers-room/works/wr-work-1/drafts/../analysis/evaluate.json',
    ]) expect((await request(app).get(path)).status, path).toBe(404);
  });
});

describe('the paired-peer pull gate on /data/* mounts', () => {
  const PEER_MOUNTS = ['images', 'image-thumbnails', 'image-covers', 'image-refs', 'videos', 'video-thumbnails',
    'video-poster-thumbnails', 'music', 'audio', 'models', 'writers-room/works'];
  const asPeer = (peerId) => request(remoteRequestHandler((req, res) => {
    req.portosAuthContext = { enabled: true, authenticated: true, method: 'peer', peerId };
    app(req, res);
  }));
  const asSession = request(remoteRequestHandler((req, res) => {
    req.portosAuthContext = { enabled: true, authenticated: true, method: 'session' };
    app(req, res);
  }));
  const paths = {
    images: 'probe.png', 'image-thumbnails': 'missing.webp', 'image-covers': 'missing.webp', 'image-refs': 'r.png', videos: 'v.mp4',
    'video-thumbnails': 'poster.jpg', 'video-poster-thumbnails': 'p.webp', music: 'm.mp3', audio: 'a.mp3',
    models: 'm.glb', 'writers-room/works': 'wr-work-1/drafts/d1.md',
  };

  beforeAll(() => {
    for (const [dir, file] of Object.entries(paths)) {
      if (dir === 'writers-room/works' || dir === 'images' || dir === 'video-thumbnails') continue;
      mkdirSync(join(tempRoot, dir), { recursive: true });
      writeFileSync(join(tempRoot, dir, file), 'BYTES');
    }
    peers.push(
      { id: 'p-ok', instanceId: 'inst-ok', enabled: true, syncEnabled: true, directions: ['outbound'], syncCategories: { writersRoomWorks: true } },
      { id: 'p-nowr', instanceId: 'inst-nowr', enabled: true, syncEnabled: true, directions: ['outbound'], syncCategories: {} },
      { id: 'p-off', instanceId: 'inst-off', enabled: true, syncEnabled: false, directions: ['outbound'], syncCategories: { writersRoomWorks: true } },
    );
  });

  it.each(PEER_MOUNTS)('refuses an outbound-disabled peer on /data/%s', async (dir) => {
    const res = await asPeer('p-off').get(`/data/${dir}/${paths[dir]}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PEER_PULL_FORBIDDEN');
  });

  it('refuses a peer whose id is not in the registry', async () => {
    expect((await asPeer('gone').get('/data/images/probe.png')).status).toBe(403);
  });

  it('refuses drafts to a peer without the writersRoomWorks category', async () => {
    const res = await asPeer('p-nowr').get('/data/writers-room/works/wr-work-1/drafts/d1.md');
    expect(res.status).toBe(403);
  });

  it('keeps local-only Film draft and bible files inaccessible to permitted peers, even with encoded IDs', async () => {
    const id = 'wr-work-f11e-' + 'd'.repeat(64);
    const dir = join(tempRoot, 'writers-room', 'works', id);
    mkdirSync(join(dir, 'drafts'), { recursive: true });
    writeFileSync(join(dir, 'drafts', 'd1.md'), 'local edit draft');
    writeFileSync(join(dir, 'characters.json'), '{"characters":[]}');
    // Explicitly seed the alias too, so the refusal is exercised on case-sensitive
    // hosts instead of accidentally passing because a file was absent.
    const aliasDir = join(tempRoot, 'writers-room', 'works', id.toUpperCase());
    mkdirSync(join(aliasDir, 'drafts'), { recursive: true });
    writeFileSync(join(aliasDir, 'drafts', 'd1.md'), 'local edit draft');
    writeFileSync(join(aliasDir, 'characters.json'), '{"characters":[]}');
    for (const resource of ['drafts/d1.md', 'characters.json']) {
      const base = '/data/writers-room/works/';
      expect((await asPeer('p-ok').get(`${base}${id}/${resource}`)).status).toBe(404);
      expect((await asPeer('p-ok').get(`${base}%77${id.slice(1)}/${resource}`)).status).toBe(404);
      expect((await asPeer('p-ok').get(`${base}${id.toUpperCase()}/${resource}`)).status).toBe(404);
      expect((await asPeer('p-ok').get(`${base}%57${id.toUpperCase().slice(1)}/${resource}`)).status).toBe(404);
      expect((await asSession.get(`${base}${id}/${resource}`)).status).toBe(200);
      expect((await asSession.get(`${base}${id.toUpperCase()}/${resource}`)).status).toBe(200);
    }
  });

  it('serves permitted peers, operators and the unauthenticated local path', async () => {
    const ok = asPeer('p-ok');
    expect((await ok.get('/data/images/probe.png')).text).toBe('PNGBYTES');
    expect((await ok.get('/data/writers-room/works/wr-work-1/drafts/d1.md')).text).toBe('# body');
    // Outbound-allowed peer without a category still pulls media assets.
    expect((await asPeer('p-nowr').get('/data/images/probe.png')).status).toBe(200);
    expect((await asSession.get('/data/writers-room/works/wr-work-1/drafts/d1.md')).status).toBe(200);
    expect((await request(app).get('/data/images/probe.png')).status).toBe(200);
  });
});

describe('ASSET_MOUNTS', () => {
  it('anchors every route under a namespace the terminators close', () => {
    // A mount added outside `/data/` would keep the pre-#4688 behaviour: an
    // extensionless path under it answered with the SPA index and a 200.
    expect(ASSET_MOUNTS.length).toBeGreaterThan(5);
    expect(ASSET_MOUNTS.filter(({ route }) => !route.startsWith('/data/'))).toEqual([]);
  });

  it('mounts every route it knows a directory for', () => {
    // The mount list is built by walking `ASSET_ROUTE_PREFIXES`, so a directory
    // added to `ASSET_DIRS` alone is never mounted and nothing else notices —
    // the asset just 404s. (The reverse fails loudly: a prefix with no dir
    // throws at boot.)
    expect([...__ASSET_DIR_ROUTESForTests].sort()).toEqual([...ASSET_MOUNTS.map((m) => m.route)].sort());
    expect(ASSET_MOUNTS.every(({ dir }) => typeof dir === 'function')).toBe(true);
  });
});

// The built client is served in two cache tiers. Vite content-hashes everything
// under `dist/assets/`, so a URL there can never change bytes and is safe to
// mark immutable — serve-static's default `max-age=0` had the browser re-send
// every one of the dashboard's 186 chunks as a conditional GET on each warm
// load (no service worker registers over plain HTTP, the default posture).
// Everything else in `dist/` is `client/public/` copied under a STABLE name and
// must keep revalidating, `sw.js` above all: a worker script pinned for a year
// would keep a stale caching strategy in every browser that had it.
describe('the built client mount', () => {
  const dist = join(tempRoot, 'client-dist');
  let clientApp;

  beforeAll(() => {
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets', 'index-B5J1S4I5.js'), 'CHUNKBYTES');
    writeFileSync(join(dist, 'sw.js'), 'WORKERBYTES');
    writeFileSync(join(dist, 'manifest.json'), '{"name":"PortOS"}');
    writeFileSync(join(dist, 'index.html'), '<!DOCTYPE html><html><body>RAW</body></html>');
    clientApp = express();
    mountClientDist(clientApp, dist);
    clientApp.use(spaFallback);
  });

  it('serves a hashed chunk as immutable for a year', async () => {
    const res = await request(clientApp).get('/assets/index-B5J1S4I5.js');
    expect(res.status).toBe(200);
    expect(res.text).toBe('CHUNKBYTES');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('keeps the service worker and the other stable-named files revalidating per load', async () => {
    for (const path of ['/sw.js', '/manifest.json']) {
      const res = await request(clientApp).get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers['cache-control'], path).toBe('public, max-age=0');
      expect(res.headers.etag, path).toBeTruthy();
    }
  });

  it('lets / through to the SPA fallback instead of the raw index.html', async () => {
    const res = await request(clientApp).get('/');
    expect(res.text).toContain('PortOS');
    expect(res.text).not.toContain('RAW');
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('404s a chunk the current build no longer ships instead of answering with the SPA index', async () => {
    const res = await request(clientApp).get('/assets/index-STALEHASH.js');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('PortOS');
  });
});
