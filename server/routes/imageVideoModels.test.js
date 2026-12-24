import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';

// Stub the registry + install service — this suite verifies routing +
// validation + status-code mapping for the #2124 add/manage endpoints, not the
// live HuggingFace fetch or on-disk registry write.
const VIDEO_LIST = [
  { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Q4', repo: 'notapalindrome/ltx23-mlx-av-q4', runtime: 'mlx_video', steps: 25, guidance: 3 },
  { id: 'minimax_h3_8bit', name: 'MiniMax H3', repo: 'pipenetwork/MiniMax-H3-MLX-8bit', runtime: 'minimax_h3', steps: 9, guidance: 0 },
  { id: 'hf-mine', name: 'Mine', repo: 'me/mine', runtime: 'ltx2', steps: 8, guidance: 3, source: 'user' },
];
const IMAGE_LIST = [
  { id: 'dev', name: 'Flux 1 Dev', runner: 'mflux', steps: 20, guidance: 3.5 },
];
vi.mock('../lib/mediaModels.js', () => ({
  loadMediaModels: vi.fn(() => ({ video: { macos: VIDEO_LIST, windows: [] }, image: IMAGE_LIST })),
  setMediaModelEnabled: vi.fn(async (id, enabled) => ({ id, enabled })),
  getVideoModels: vi.fn(() => VIDEO_LIST),
  getImageModels: vi.fn(() => IMAGE_LIST),
  isUserModelEntry: (e) => e?.source === 'user',
  patchUserModelEntry: vi.fn(async (id, patch) => ({ id, ...patch, source: 'user' })),
  removeUserModelEntry: vi.fn(async (id) => ({ ok: true, id })),
}));

vi.mock('../lib/huggingfaceModel.js', () => ({
  ADDABLE_VIDEO_RUNTIMES: ['mlx_video', 'ltx2'],
  ADDABLE_IMAGE_RUNNERS: ['flux2', 'z-image', 'ernie', 'hidream', 'qwen'],
}));

vi.mock('../services/cos/cosTaskStore.js', () => ({ addTask: vi.fn(async () => ({ id: 'task-support', status: 'pending' })) }));

vi.mock('../services/mediaModelInstall.js', () => ({
  addModelFromHuggingface: vi.fn(async (input) => ({
    entry: { id: 'hf-new', name: 'New', repo: 'org/new', runtime: 'mlx_video', source: 'user' },
    kind: 'video',
  })),
}));

const H3_TEXT_ENCODERS = [
  { id: 'stock', label: 'Stock — MiniMax H3 Qwen3-VL-32B', builtIn: true },
  {
    id: 'heretic-bf16', label: 'Ultra-Heretic', repo: 'example/ultra-heretic',
    description: 'Alternative prompt conditioner', sizeBytes: 51_000_000_000,
  },
];
vi.mock('../lib/video/videoTextEncoders.js', () => ({
  videoTextEncoderOptions: (model) => model?.runtime === 'minimax_h3' ? H3_TEXT_ENCODERS : [],
  publicTextEncoderOption: (entry) => ({
    id: entry.id,
    label: entry.label,
    description: entry.description,
    builtIn: !!entry.builtIn,
    ...(entry.repo ? { repo: entry.repo } : {}),
    ...(entry.sizeBytes ? { sizeBytes: entry.sizeBytes } : {}),
  }),
}));

vi.mock('../services/modelManifest.js', () => ({ recordModelUninstall: vi.fn(async () => {}) }));

// Avoid touching the real HF cache dir in GET / (not under test here).
vi.mock('../lib/fileUtils.js', async (orig) => {
  const actual = await orig();
  return { ...actual };
});

const { default: routes } = await import('./imageVideoModels.js');
const { addModelFromHuggingface } = await import('../services/mediaModelInstall.js');
const { patchUserModelEntry, removeUserModelEntry } = await import('../lib/mediaModels.js');

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/image-video/models', routes);
  app.use(errorMiddleware);
  return app;
};

beforeEach(() => { vi.clearAllMocks(); });

describe('GET /registry', () => {
  it('flattens video + image entries with a builtIn flag', async () => {
    const res = await request(makeApp()).get('/api/image-video/models/registry');
    expect(res.status).toBe(200);
    expect(res.body.video).toHaveLength(3);
    expect(res.body.image).toHaveLength(1);
    const builtIn = res.body.video.find((m) => m.id === 'ltx23_distilled_q4');
    const user = res.body.video.find((m) => m.id === 'hf-mine');
    expect(builtIn.builtIn).toBe(true);
    expect(user.builtIn).toBe(false);
  });

  it('includes the current platform\'s MiniMax H3 text-encoder choices once each', async () => {
    const res = await request(makeApp()).get('/api/image-video/models/registry');
    expect(res.status).toBe(200);
    expect(res.body.textEncoders).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'stock', builtIn: true, modelIds: ['minimax_h3_8bit'] }),
      expect.objectContaining({
        id: 'heretic-bf16', repo: 'example/ultra-heretic', sizeBytes: 51_000_000_000,
        modelIds: ['minimax_h3_8bit'],
      }),
    ]));
  });
});

describe('POST /install/huggingface', () => {
  it('adds a model and returns 201 with the entry', async () => {
    const res = await request(makeApp())
      .post('/api/image-video/models/install/huggingface')
      .send({ url: 'org/new' });
    expect(res.status).toBe(201);
    expect(res.body.entry.id).toBe('hf-new');
    expect(addModelFromHuggingface).toHaveBeenCalledWith(expect.objectContaining({ url: 'org/new' }));
  });

  it('rejects a missing url with 400', async () => {
    const res = await request(makeApp())
      .post('/api/image-video/models/install/huggingface')
      .send({});
    expect(res.status).toBe(400);
  });

  it('rejects an out-of-enum runner override', async () => {
    const res = await request(makeApp())
      .post('/api/image-video/models/install/huggingface')
      .send({ url: 'org/x', runner: 'not-a-runner' });
    expect(res.status).toBe(400);
  });

  it('surfaces a typed classifier refusal (e.g. GGUF-only) with its status', async () => {
    addModelFromHuggingface.mockRejectedValueOnce(
      new ServerError('ships only GGUF', { status: 422, code: 'HF_UNSUPPORTED_FORMAT' }),
    );
    const res = await request(makeApp())
      .post('/api/image-video/models/install/huggingface')
      .send({ url: 'unsloth/LTX-2.3-GGUF' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('HF_UNSUPPORTED_FORMAT');
  });
});

describe('PATCH /custom/:id', () => {
  it('patches a user model', async () => {
    const res = await request(makeApp())
      .patch('/api/image-video/models/custom/hf-mine')
      .send({ name: 'Renamed', steps: 10 });
    expect(res.status).toBe(200);
    expect(patchUserModelEntry).toHaveBeenCalledWith('hf-mine', expect.objectContaining({ name: 'Renamed', steps: 10 }));
  });
});

describe('DELETE /custom/:id', () => {
  it('removes a user model', async () => {
    const res = await request(makeApp()).delete('/api/image-video/models/custom/hf-mine');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, id: 'hf-mine' });
    expect(removeUserModelEntry).toHaveBeenCalledWith('hf-mine');
  });
});

describe('catalog availability and support requests', () => {
  it('validates availability and queues explicit implementation work', async () => {
    const { addTask } = await import('../services/cos/cosTaskStore.js');
    const invalid = await request(makeApp()).patch('/api/image-video/models/registry/dev/availability').send({ enabled: 'false' });
    expect(invalid.status).toBe(400);
    const saved = await request(makeApp()).patch('/api/image-video/models/registry/dev/availability').send({ enabled: false });
    expect(saved.body).toEqual({ id: 'dev', enabled: false });
    const queued = await request(makeApp()).post('/api/image-video/models/support-request').send({ kind: 'video', request: 'Example model https://example.com/model' });
    expect(queued.status).toBe(201);
    expect(queued.body.id).toBe('task-support');
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({ useWorktree: true, openPR: true, prompt: expect.stringContaining('Example model https://example.com/model') }), 'user');
    addTask.mockClear();
    expect((await request(makeApp()).post('/api/image-video/models/support-request').send({ kind: 'audio', request: 'Example' })).status).toBe(400);
    expect(addTask).not.toHaveBeenCalled();
  });
});

describe('the Hugging Face cache', () => {
  let hub;
  let prevCache;
  beforeEach(() => {
    prevCache = process.env.HF_HUB_CACHE;
    hub = mkdtempSync(join(tmpdir(), 'hf-delete-'));
    process.env.HF_HUB_CACHE = hub;
  });
  afterEach(() => {
    if (prevCache === undefined) delete process.env.HF_HUB_CACHE; else process.env.HF_HUB_CACHE = prevCache;
    rmSync(hub, { recursive: true, force: true });
  });

  it('reports a cache on a missing drive as not measured instead of empty', async () => {
    const empty = await request(makeApp()).get('/api/image-video/models');
    expect(empty.body.diskUsage.models).toBe(0);

    symlinkSync(join(hub, 'unplugged'), join(hub, 'drive'), 'junction');
    process.env.HF_HUB_CACHE = join(hub, 'drive', 'hub');
    const away = await request(makeApp()).get('/api/image-video/models');
    expect(away.status).toBe(200);
    expect(away.body.models).toEqual([]);
    expect(away.body.diskUsage.models).toBeNull();
  });

  it('gives the path of the cache to an operator only', async () => {
    const { default: router } = await import('./imageVideoModels.js');
    const { device } = await expectHostDetailsHidden(['/api/image-video/models', router], '', /hf-delete-/);
    expect(device).toMatchObject({ models: [], diskUsage: { models: 0 } });
  });

  // Regression: a model whose weights live in the shared blob store is only
  // symlinks, so removing its directory freed no disk space.
  it('frees shared-store blobs the deleted model alone used, keeping a sibling\'s', async () => {
    const blob = (hash, bytes) => {
      mkdirSync(join(hub, 'blobs', hash.slice(0, 2)), { recursive: true });
      const path = join(hub, 'blobs', hash.slice(0, 2), hash);
      writeFileSync(path, Buffer.alloc(bytes, 1));
      return path;
    };
    const model = (dirName, files) => {
      const snap = join(hub, dirName, 'snapshots', 'b'.repeat(40));
      mkdirSync(snap, { recursive: true });
      for (const [file, target] of Object.entries(files)) symlinkSync(target, join(snap, file));
    };
    const mine = blob('aa11', 64);
    const common = blob('bb22', 32);
    model('models--org--gone', { 'a.safetensors': mine, 'b.safetensors': common });
    model('models--org--stays', { 'b.safetensors': common });

    const res = await request(makeApp()).delete('/api/image-video/models/hf/models--org--gone');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, freedSharedBytes: 64 });
    expect(existsSync(join(hub, 'models--org--gone'))).toBe(false);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(common)).toBe(true);
  });
});
