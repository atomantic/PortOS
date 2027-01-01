import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../lib/errorHandler.js';
import { OMLX_MODELS } from '../lib/omlxModels.js';

const mocks = vi.hoisted(() => ({ state: '', prepare: vi.fn(), stopped: vi.fn() }));
vi.mock('./hfToken.js', () => ({ getHfToken: async () => null }));
vi.mock('./omlxManagedRuntime.js', () => ({ omlxData: () => mocks.state }));
vi.mock('./omlxMtpHead.js', () => ({ prepareOmlxMtpHead: mocks.prepare }));
vi.mock('./omlxServerManager.js', () => ({ withStoppedOmlx: mocks.stopped }));

const {
  cancelOmlxModelDownload, downloadOmlxModel, installedOmlxModelIds, listOmlxModels, previewOmlxDownload, removeOmlxModel,
  writeOmlxModelSettings, _resetOmlxDownloadsForTests,
} = await import('./omlxModelManager.js');

const [{ id: model, repo, revision }] = OMLX_MODELS;
const FILES = {
  'config.json': '{"model_type":"qwen3_5"}',
  'model.safetensors': 'W'.repeat(4096),
  'mtp.safetensors': 'M'.repeat(512),
  'ajax-adapter/adapter_config.json': '{"rank":32}',
  'ajax-adapter/adapters.safetensors': 'A'.repeat(256),
};
const TOTAL = Object.values(FILES).reduce((sum, body) => sum + body.length, 0);
const path = (...parts) => join(mocks.state, ...parts);
const exists = (target) => stat(target).then(() => true, () => false);

let fetched;
function serve(files = FILES) {
  fetched = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href.startsWith('https://huggingface.co/api/models/')) {
      return Response.json({ siblings: [...Object.entries(files).map(([rfilename, body]) => ({ rfilename, size: body.length })), { rfilename: 'serve_ajax.py', size: 99 }] });
    }
    const name = Object.keys(files).find((file) => href.endsWith(`/${revision}/${file}`));
    return name ? new Response(files[name], { headers: { 'content-length': String(files[name].length) } }) : new Response('', { status: 404 });
  }));
}

beforeEach(async () => {
  mocks.state = await mkdtemp(join(tmpdir(), 'portos-omlx-models-'));
  mocks.prepare.mockReset();
  mocks.stopped.mockReset().mockImplementation((work) => work());
  _resetOmlxDownloadsForTests();
  serve();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(mocks.state, { recursive: true, force: true });
});

describe('oMLX model downloads', () => {
  it('fetches the pinned revision, prepares it, then moves it where oMLX looks', async () => {
    mocks.prepare.mockImplementation(async (dir) => {
      expect(await readFile(join(dir, 'ajax-adapter', 'adapters.safetensors'), 'utf8')).toBe(FILES['ajax-adapter/adapters.safetensors']);
      expect(await exists(path('models', model))).toBe(false);
    });
    const frames = [];
    await expect(downloadOmlxModel({ model, onProgress: (frame) => frames.push(frame) })).resolves.toMatchObject({ success: true, model, sizeBytes: TOTAL });
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(fetched[0]).toBe(`https://huggingface.co/api/models/${repo}/revision/${revision}?blobs=true`);
    expect(fetched.some((url) => url.includes('serve_ajax'))).toBe(false);
    expect(frames.at(-1)).toMatchObject({ event: 'complete', model, received: TOTAL, total: TOTAL });
    expect(await installedOmlxModelIds()).toEqual([model]);
    expect((await listOmlxModels())[0]).toMatchObject({ installed: true, resumable: false, warning: expect.stringContaining('safeguards') });

    fetched = [];
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ alreadyDownloaded: true });
    expect(fetched).toEqual([]);
  });

  it('keeps a failed transfer out of the served models and continues it on retry', async () => {
    const complete = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (
      String(url).endsWith('/model.safetensors') ? new Response('', { status: 500 }) : complete(url, init))));
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ success: false, model });
    expect(await installedOmlxModelIds()).toEqual([]);
    expect((await listOmlxModels())[0]).toMatchObject({ installed: false, resumable: true });
    expect(mocks.prepare).not.toHaveBeenCalled();

    serve();
    const preview = await previewOmlxDownload({ model });
    expect(preview).toMatchObject({ kind: 'omlx', expectedBytes: TOTAL, files: Object.keys(FILES).length, alreadyDownloaded: false });
    expect(preview.requiredBytes - preview.headroomBytes).toBeLessThan(TOTAL);
    fetched = [];
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ success: true });
    expect(fetched.some((url) => url.endsWith('/config.json'))).toBe(false);
  });

  it('refuses a revision that no longer lists the adapter', async () => {
    const { 'ajax-adapter/adapters.safetensors': _gone, ...rest } = FILES;
    serve(rest);
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ success: false, error: expect.stringContaining('adapters.safetensors') });
    expect(await exists(path('models', model))).toBe(false);
  });

  it('cancels only a running download', async () => {
    expect(cancelOmlxModelDownload({ model })).toBe(false);
    expect(() => cancelOmlxModelDownload({ model: 'other' })).toThrow('listed oMLX models');
    mocks.prepare.mockImplementation(async () => { expect(cancelOmlxModelDownload({ model })).toBe(true); });
    const frames = [];
    await expect(downloadOmlxModel({ model, onProgress: (frame) => frames.push(frame) })).resolves.toMatchObject({ success: false, cancelled: true });
    expect(frames.at(-1).event).toBe('canceled');
    expect(await exists(path('models', model))).toBe(false);
  });
});

describe('installed oMLX models', () => {
  const install = async (name, { managed = true } = {}) => {
    await mkdir(path('models', name), { recursive: true });
    await writeFile(path('models', name, 'config.json'), '{}');
    const reviewed = OMLX_MODELS.find(({ id }) => id === name);
    if (!reviewed || !managed) return;
    await mkdir(path('models', name, 'ajax-adapter'));
    for (const file of Object.keys(FILES)) await writeFile(path('models', name, file), FILES[file]);
    await writeFile(path('models', name, '.portos-model.json'), JSON.stringify({ repo: reviewed.repo, revision: reviewed.revision, files: Object.keys(FILES) }));
  };

  it('writes the adapter setting only for reviewed models that are installed', async () => {
    await writeOmlxModelSettings();
    expect(await exists(path('model_settings.json'))).toBe(false);
    await install(model);
    await install('operator-model');
    await writeFile(path('model_settings.json'), JSON.stringify({ version: 3, models: { 'operator-model': { ttl: 60 } } }));
    await writeOmlxModelSettings();
    expect(JSON.parse(await readFile(path('model_settings.json'), 'utf8'))).toEqual({
      version: 3,
      models: { 'operator-model': { ttl: 60 }, [model]: { mtp_enabled: true, lora_adapter: path('models', model, 'ajax-adapter') } },
    });
    expect(await installedOmlxModelIds()).toEqual([model, 'operator-model']);
  });

  it.each(['ajax-adapter/adapters.safetensors', 'model.safetensors'])('replaces its own model when %s has gone missing, only while oMLX is stopped', async (file) => {
    await install(model);
    await rm(path('models', model, file));
    expect(await installedOmlxModelIds()).toEqual([]);
    expect((await listOmlxModels())[0]).toMatchObject({ installed: false, conflict: false });
    await writeOmlxModelSettings();
    expect(await exists(path('model_settings.json'))).toBe(false);
    mocks.stopped.mockRejectedValueOnce(new ServerError('Stop oMLX before changing its model files.', { status: 409 }));
    await expect(downloadOmlxModel({ model })).rejects.toMatchObject({ status: 409 });
    expect(fetched).toEqual([]);
    expect(await exists(path('models', model, 'config.json'))).toBe(true);
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ success: true });
    expect((await listOmlxModels())[0].installed).toBe(true);
  });

  it.each([
    ['an earlier revision', { revision: 'older', files: Object.keys(FILES) }],
    ['a file list without the main weights', { revision, files: [] }],
  ])('does not pass off %s as the reviewed model', async (_label, marker) => {
    await install(model);
    await writeFile(path('models', model, '.portos-model.json'), JSON.stringify({ repo, ...marker }));
    expect((await listOmlxModels())[0]).toMatchObject({ installed: false, conflict: false });
    await expect(downloadOmlxModel({ model })).resolves.toMatchObject({ success: true, sizeBytes: TOTAL });
    expect(JSON.parse(await readFile(path('models', model, '.portos-model.json'), 'utf8')).revision).toBe(revision);
  });

  it('leaves a folder the operator put under a reviewed name alone and says so', async () => {
    await install(model, { managed: false });
    const settings = { version: 3, models: { [model]: { lora_adapter: '/operator/adapter' } } };
    await writeFile(path('model_settings.json'), JSON.stringify(settings));
    await writeOmlxModelSettings();
    expect(JSON.parse(await readFile(path('model_settings.json'), 'utf8'))).toEqual(settings);
    expect((await listOmlxModels())[0]).toMatchObject({ installed: false, conflict: true, resumable: false });
    for (const action of [downloadOmlxModel, previewOmlxDownload, removeOmlxModel]) {
      await expect(action({ model })).rejects.toMatchObject({ status: 409, code: 'OMLX_MODEL_CONFLICT' });
    }
    expect(await readFile(path('models', model, 'config.json'), 'utf8')).toBe('{}');
  });

  it('removes a model and its partial download only while oMLX is stopped', async () => {
    await install(model);
    await mkdir(path('downloads', model), { recursive: true });
    mocks.stopped.mockRejectedValueOnce(new ServerError('Stop oMLX before changing its model files.', { status: 409 }));
    await expect(removeOmlxModel({ model })).rejects.toMatchObject({ status: 409 });
    expect(await exists(path('models', model))).toBe(true);
    await expect(removeOmlxModel({ model })).resolves.toEqual({ success: true, model });
    expect(await exists(path('models', model))).toBe(false);
    expect(await exists(path('downloads', model))).toBe(false);
  });
});
