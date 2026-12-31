import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Peak in-flight calls of each mocked I/O, to observe the scanners' bounds.
const io = vi.hoisted(() => ({
  active: { size: 0, manifest: 0 }, peak: { size: 0, manifest: 0 }, onSize: null, lstatGate: null, modelsDir: '',
}));
const tracked = vi.hoisted(() => async (kind, run) => {
  io.peak[kind] = Math.max(io.peak[kind], ++io.active[kind]);
  await new Promise((done) => setTimeout(done, 5));
  return Promise.resolve().then(run).finally(() => { io.active[kind] -= 1; });
});

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    dirSize: (path) => { io.onSize?.(path); return tracked('size', () => 1); },
    readJSONFile: (...args) => tracked('manifest', () => actual.readJSONFile(...args)),
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, lstat: async (path) => { await io.lstatGate?.(path); return actual.lstat(path); } };
});
vi.mock('./ollamaManager.js', () => ({ getModelsDir: () => io.modelsDir }));

const { listStoredModels: listLmStudio } = await import('./lmStudio/diskModels.js');
const { listStoredModels: listOllama } = await import('./ollamaDiskImport.js');
const { listModelStore } = await import('./modelStoreStorage.js');

const ENV = ['LM_STUDIO_MODELS_DIR', 'MTPLX_HOME', 'HY3DGEN_MODELS', 'PORTOS_MODELS_HOME'];
const names = Array.from({ length: 24 }, (_, i) => `m${String(i).padStart(2, '0')}`);
let root;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inventory-bounds-'));
  Object.assign(io, { peak: { size: 0, manifest: 0 }, onSize: null, lstatGate: null });
});
afterEach(async () => {
  for (const key of ENV) delete process.env[key];
  await rm(root, { recursive: true, force: true });
});

const makeDirs = (parent) => Promise.all(names.map((name) => mkdir(join(parent, name), { recursive: true })));

describe('model inventory concurrency', () => {
  it('bounds LM Studio repo sizing across publishers', async () => {
    process.env.LM_STUDIO_MODELS_DIR = root;
    await makeDirs(join(root, 'pub-a'));
    await makeDirs(join(root, 'pub-b'));

    expect(await listLmStudio()).toHaveLength(48);
    expect(io.peak.size).toBe(4);
  });

  it.each([
    ['mtplx', 'MTPLX_HOME', 'models'],
    ['hy3dgen', 'HY3DGEN_MODELS', ''],
    ['portos-models', 'PORTOS_MODELS_HOME', ''],
  ])('bounds %s entry sizing', async (backend, envKey, sub) => {
    process.env[envKey] = root;
    await makeDirs(join(root, sub));

    expect((await listModelStore(backend)).items.map((entry) => entry.key).sort()).toEqual(names);
    expect(io.peak.size).toBe(4);
  });

  it('sizes an unmanaged directory while its weights are still being walked', async () => {
    process.env.PORTOS_MODELS_HOME = root;
    const weights = join(root, 'hand', 'w.gguf');
    await mkdir(join(root, 'hand'));
    await writeFile(weights, '');
    await truncate(weights, 1024 ** 3);
    // The walk cannot finish until sizing has started: sequential code hangs here.
    const sizing = new Promise((started) => { io.onSize = started; });
    io.lstatGate = (path) => (path === weights ? sizing : undefined);

    const { items } = await listModelStore('portos-models');

    expect(items).toMatchObject([{ key: 'hand', unmanaged: true }]);
  });

  const writeManifests = async (body) => {
    io.modelsDir = root;
    const dir = join(root, 'manifests', 'registry.ollama.ai', 'library', 'example');
    await mkdir(dir, { recursive: true });
    await Promise.all(names.map((name) => writeFile(join(dir, name), body(name))));
  };

  it('bounds Ollama manifest reads', async () => {
    await writeManifests(() => JSON.stringify({ layers: [{ digest: 'sha256:aa', size: 7 }] }));

    const rows = await listOllama();

    expect(rows.map((row) => row.id).sort()).toEqual(names.map((name) => `example:${name}`));
    expect(io.peak.manifest).toBe(16);
  });

  it('rejects the whole Ollama scan on one corrupt manifest', async () => {
    await writeManifests((name) => (name === 'm03' ? '{' : '{"layers":[]}'));

    await expect(listOllama()).rejects.toThrow();
  });
});
