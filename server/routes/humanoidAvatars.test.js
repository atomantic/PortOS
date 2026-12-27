import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { JSON_BODY_LIMIT, MAX_BASE64_UPLOAD_BYTES } from '../lib/uploadLimits.js';

const mockService = {
  listHumanoidAvatars: vi.fn(),
  getHumanoidAvatar: vi.fn(),
  createHumanoidAvatar: vi.fn(),
  importMetaHumanAvatar: vi.fn(),
  updateHumanoidAvatar: vi.fn(),
  deleteHumanoidAvatar: vi.fn(),
  attachHumanoidAvatarToCast: vi.fn(),
  getHumanoidAvatarGlbPath: vi.fn(),
};

vi.mock('../services/humanoidAvatars/humanoidAvatarService.js', () => mockService);

const mockMpfb2 = vi.hoisted(() => ({
  probeMpfb2Readiness: vi.fn(),
  installMpfb2Runtime: vi.fn(),
}));

vi.mock('../services/humanoidAvatars/mpfb2Runtime.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    probeMpfb2Readiness: mockMpfb2.probeMpfb2Readiness,
    installMpfb2Runtime: mockMpfb2.installMpfb2Runtime,
  };
});

const { default: humanoidAvatarsRouter, sanitizeMpfb2Status } = await import('./humanoidAvatars.js');
const { hostControlRouteGate } = await import('../services/authGate.js');

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use('/api/humanoid-avatars', humanoidAvatarsRouter);
  app.use(errorMiddleware);
  return app;
};

describe('/api/humanoid-avatars routes', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
  });

  it('serves presets, options, and MetaHuman license notice', async () => {
    const res = await request(app).get('/api/humanoid-avatars/presets');
    expect(res.status).toBe(200);
    expect(res.body.presets.length).toBeGreaterThanOrEqual(4);
    expect(res.body.options.styles).toEqual(['realistic', 'stylized']);
    expect(res.body.options.backends).toContain('metahuman');
    expect(res.body.metahumanLicenseNotice).toContain('Created with MetaHuman (Epic)');
    expect(res.body.limits.maxBase64UploadBytes).toBe(MAX_BASE64_UPLOAD_BYTES);
  });

  it('creates and lists humanoid avatars', async () => {
    mockService.createHumanoidAvatar.mockResolvedValue({
      avatar: { id: 'avatar-abc12345', spec: { name: 'Elena', style: 'stylized' } },
      instructionResult: { summary: 'Applied 3 customizations.', matchedTerms: ['style: stylized'] },
      media: null,
    });
    const created = await request(app)
      .post('/api/humanoid-avatars')
      .send({ instructions: 'stylized woman with silver hair', castIngredientId: 'cast-1' });
    expect(created.status).toBe(201);
    expect(created.body.avatar.id).toBe('avatar-abc12345');
    expect(mockService.createHumanoidAvatar).toHaveBeenCalledWith(expect.objectContaining({
      instructions: 'stylized woman with silver hair',
      castIngredientId: 'cast-1',
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));

    mockService.listHumanoidAvatars.mockResolvedValue([created.body.avatar]);
    const list = await request(app).get('/api/humanoid-avatars?castIngredientId=cast-1');
    expect(list.status).toBe(200);
    expect(list.body.avatars).toHaveLength(1);
    expect(mockService.listHumanoidAvatars).toHaveBeenCalledWith({ castIngredientId: 'cast-1' });
  });

  it('privately revalidates the same GLB between editor and call and serves a changed model', async () => {
    const dir = await mkdtemp(join(tmpdir(), '.avatar-model-'));
    const model = join(dir, 'avatar.glb');
    const url = '/api/humanoid-avatars/avatar-demo/model.glb?v=2026-01-01T00%3A00%3A00.000Z';
    try {
      mockService.getHumanoidAvatarGlbPath.mockResolvedValue(model);
      await writeFile(model, 'glTF');
      const first = await request(app).get(url);
      expect(first.status).toBe(200);
      expect(first.headers['content-type']).toBe('model/gltf-binary');
      expect(first.headers['cache-control']).toBe('private, no-cache');
      expect(first.headers.etag).toBeTruthy();
      const revalidate = () => request(app).get(url).set('If-None-Match', first.headers.etag).set('Cache-Control', 'max-age=0');
      expect((await revalidate()).status).toBe(304);
      await writeFile(model, 'glTF-new');
      expect((await revalidate()).status).toBe(200);
      expect((await request(app).get(url + '&v=duplicate')).status).toBe(400);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('imports a MetaHuman avatar and validates required source fields', async () => {
    const bad = await request(app).post('/api/humanoid-avatars/import-metahuman').send({});
    expect(bad.status).toBe(400);

    mockService.importMetaHumanAvatar.mockResolvedValue({
      avatar: {
        id: 'avatar-mh123456',
        spec: { name: 'Nova', style: 'realistic' },
        build: { backend: 'metahuman', skeleton: 'metahuman', morphCount: 19 },
      },
      importReport: { sourceFormat: 'glb', skeleton: 'metahuman', voiceLipSyncReady: true },
      media: null,
    });
    const imported = await request(app)
      .post('/api/humanoid-avatars/import-metahuman')
      .send({ filename: 'nova.glb', dataBase64: 'Z2xURg==', name: 'Nova' });
    expect(imported.status).toBe(201);
    expect(imported.body.avatar.build.backend).toBe('metahuman');
    expect(mockService.importMetaHumanAvatar).toHaveBeenCalledWith(expect.objectContaining({
      filename: 'nova.glb',
      dataBase64: 'Z2xURg==',
      name: 'Nova',
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('rejects oversized base64 uploads at the production JSON_BODY_LIMIT boundary with 413', async () => {
    // JSON_BODY_LIMIT is 55 MiB; a payload exceeding it fails cleanly with 413 before service execution
    const oversized = 'A'.repeat(56 * 1024 * 1024);
    const res = await request(app)
      .post('/api/humanoid-avatars/import-metahuman')
      .send({ filename: 'huge.glb', dataBase64: oversized });
    expect(res.status).toBe(413);
    expect(mockService.importMetaHumanAvatar).not.toHaveBeenCalled();
  });

  it('requests a procedural rebuild explicitly and separately from edits', async () => {
    const url = '/api/humanoid-avatars/avatar-abc12345';
    mockService.updateHumanoidAvatar.mockResolvedValue({ avatar: { id: 'avatar-abc12345' } });
    expect((await request(app).patch(url).send({ rebuild: 'yes' })).status).toBe(400);
    expect((await request(app).patch(url).send({ rebuild: true, backend: 'auto' })).status).toBe(400);
    expect(mockService.updateHumanoidAvatar).not.toHaveBeenCalled();
    expect((await request(app).patch(url).send({ rebuild: true })).status).toBe(200);
    expect(mockService.updateHumanoidAvatar).toHaveBeenCalledWith(
      'avatar-abc12345',
      { rebuild: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('forwards natural-language instruct and attach-cast actions', async () => {
    mockService.updateHumanoidAvatar.mockResolvedValue({ avatar: { id: 'avatar-abc12345' } });
    const inst = await request(app)
      .post('/api/humanoid-avatars/avatar-abc12345/instruct')
      .send({ instructions: 'add a leather jacket' });
    expect(inst.status).toBe(200);
    expect(mockService.updateHumanoidAvatar).toHaveBeenCalledWith(
      'avatar-abc12345',
      expect.objectContaining({
        instructions: 'add a leather jacket',
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    mockService.attachHumanoidAvatarToCast.mockResolvedValue({ avatar: { id: 'avatar-abc12345' }, media: { mediaKey: 'm.glb' } });
    const att = await request(app)
      .post('/api/humanoid-avatars/avatar-abc12345/attach-cast')
      .send({ castIngredientId: 'cast-1' });
    expect(att.status).toBe(200);
    expect(att.body.media.mediaKey).toBe('m.glb');
  });

  it('reports MPFB2 readiness status and triggers on-demand install', async () => {
    mockMpfb2.probeMpfb2Readiness.mockResolvedValue({
      ready: false,
      reason: 'mpfb2-not-installed',
      detail: 'MPFB2 addon not installed',
    });
    const st = await request(app).get('/api/humanoid-avatars/mpfb2/status');
    expect(st.status).toBe(200);
    expect(st.body.reason).toBe('mpfb2-not-installed');

    mockMpfb2.installMpfb2Runtime.mockResolvedValue({
      installed: true,
      status: { ready: true, reason: null, detail: 'MPFB2 ready' },
    });
    const inst = await request(app)
      .post('/api/humanoid-avatars/mpfb2/install')
      .send({ includeStarterPacks: true });
    expect(inst.status).toBe(200);
    expect(mockMpfb2.installMpfb2Runtime).toHaveBeenCalledWith(expect.objectContaining({
      includeStarterPacks: true,
      signal: expect.any(AbortSignal),
    }));
    expect(inst.body.installed).toBe(true);
  });

  it('refuses remote unauthenticated requests to GET /api/humanoid-avatars/mpfb2/status with 403 before probing', async () => {
    const gatedApp = express();
    gatedApp.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
      req.portosAuthContext = { enabled: false, authenticated: false, method: null };
      next();
    });
    gatedApp.use(hostControlRouteGate);
    gatedApp.use(express.json({ limit: JSON_BODY_LIMIT }));
    gatedApp.use('/api/humanoid-avatars', humanoidAvatarsRouter);
    gatedApp.use(errorMiddleware);

    const res = await request(gatedApp).get('/api/humanoid-avatars/mpfb2/status');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(mockMpfb2.probeMpfb2Readiness).not.toHaveBeenCalled();
  });

  it('scrubs host filesystem paths from detail and blender.detail when sanitizeMpfb2Status omits paths', () => {
    const hostPython = '/Users/example/.portos/envs/rigging/bin/python';
    const hostAddonDir = '/Users/example/PortOS/data/humanoid-avatars/mpfb2/addon';
    const hostAssetsDir = '/Users/example/PortOS/data/humanoid-avatars/mpfb2/user_data/data';
    const rawUnavailable = {
      ready: false,
      reason: 'rigging-runtime-unavailable',
      detail: `${hostPython} could not be run, so the state of bpy in the "rigging" environment is unknown.`,
      blender: {
        ready: false,
        reason: 'runtime-probe-failed',
        version: null,
        python: hostPython,
        detail: `${hostPython} could not be run, so the state of bpy in the "rigging" environment is unknown.`,
      },
      addon: { installed: true, version: '2.0.18', commitSha: 'abc123', path: hostAddonDir },
      assets: { installed: true, packs: ['makehuman_system_assets'], availablePacks: [], path: hostAssetsDir },
    };

    const scrubbed = sanitizeMpfb2Status(rawUnavailable, false);
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain(hostPython);
    expect(serialized).not.toContain(hostAddonDir);
    expect(serialized).not.toContain(hostAssetsDir);
    expect(scrubbed.blender.python).toBeUndefined();
    expect(scrubbed.blender.detail).toBeUndefined();
    expect(scrubbed.addon.path).toBeUndefined();
    expect(scrubbed.assets.path).toBeUndefined();
    expect(scrubbed.detail).toBe('Headless Blender rigging runtime (bpy) is unavailable.');

    const importFailed = sanitizeMpfb2Status({
      ...rawUnavailable,
      reason: 'mpfb2-import-failed',
      detail: `Blender imported bpy, but MPFB2 failed to load: FileNotFoundError: ${hostAddonDir}/mpfb`,
    }, false);
    expect(JSON.stringify(importFailed)).not.toContain(hostAddonDir);
    expect(importFailed.detail).toBe('MPFB2 addon failed to load in Blender.');

    const ready = sanitizeMpfb2Status({ ...rawUnavailable, ready: true, reason: null }, false);
    expect(ready.detail).toBe('MPFB2 runtime is ready.');

    // Operator callers keep full details and paths.
    expect(sanitizeMpfb2Status(rawUnavailable, true)).toBe(rawUnavailable);
  });

  it('aborts the server-side operation signal when the client disconnects mid-request', async () => {
    let importSignal = null;
    let importStarted;
    const startedPromise = new Promise((resolve) => { importStarted = resolve; });
    let importAborted;
    const abortedPromise = new Promise((resolve) => { importAborted = resolve; });

    mockService.importMetaHumanAvatar.mockImplementation((_body, { signal }) => {
      importSignal = signal;
      importStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          importAborted();
          reject(signal.reason);
        }, { once: true });
      });
    });

    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const client = new AbortController();

    try {
      const fetchPromise = fetch(`http://127.0.0.1:${port}/api/humanoid-avatars/import-metahuman`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'nova.glb', dataBase64: 'Z2xURg==', name: 'Nova' }),
        signal: client.signal,
      }).catch((err) => err);

      await startedPromise;
      expect(importSignal).toBeInstanceOf(AbortSignal);
      expect(importSignal.aborted).toBe(false);

      client.abort();
      await abortedPromise;
      expect(importSignal.aborted).toBe(true);

      const clientResult = await fetchPromise;
      expect(clientResult?.name).toBe('AbortError');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
