import { tempDataDir, mediaJobQueue, imageGenEvents, stubs, waitFor, catalogDispatch } from '../services/mediaJobQueue/index.test.fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../lib/testHelper.js';
import { hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), setAvatar: vi.fn() }));
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => tempDataDir }));
vi.mock('../lib/fetchWithTimeout.js', async original => ({ ...await original(), fetchWithTimeout: mocks.fetch }));
// The external adapter asks for its picture over the transport without a header limit.
vi.mock('../lib/aiToolkit/internal/streamTransport.js', () => ({ requestProviderStream: mocks.fetch }));
vi.mock('../services/imageGen/index.js', async original => ({
  ...await original(), local: await import('../services/imageGen/localGallery.js'),
}));
vi.mock('../services/character.js', () => ({ setAvatar: mocks.setAvatar }));
vi.mock('../services/userActions.js', () => ({ recordUserAction: vi.fn() }));
vi.mock('../services/instanceIdentity.js', async original => ({ ...await original(), getInstanceId: async () => 'example-origin' }));

const base = '/api/image-gen';
const status = id => mediaJobQueue.getJob(id)?.status;
const response = data => ({ ok: true, json: async () => data });

describe('Image Gen queue lifecycle', () => {
  let api;
  beforeEach(async () => {
    mocks.fetch.mockReset();
    mocks.setAvatar.mockReset();
    const settings = await import('../services/settings.js');
    vi.spyOn(settings, 'getSettings').mockResolvedValue({ imageGen: {
      mode: 'local', local: { modelId: 'flux2-example' }, external: { sdapiUrl: 'https://example.test' },
    } });
    const { default: router } = await import('./imageGen.js');
    api = request(await hostControlApp('127.0.0.1', [[base, router]]));
  });

  it('waits for a busy GPU before generating and saving the avatar', async () => {
    const first = await mediaJobQueue.enqueueJob({ kind: 'image', params: { prompt: 'first' } });
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    const result = await api.post(`${base}/avatar`).send({ persistToCharacter: true });
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    const { jobId } = result.body;
    expect(status(jobId)).toBe('queued');
    expect(stubs.generateImage).toHaveBeenCalledOnce();
    imageGenEvents.emit('completed', { generationId: first.jobId, filename: 'first.png' });
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    expect(stubs.generateImage.mock.calls[1][0]).toMatchObject({ jobId, width: 512, height: 512 });
    expect(mocks.setAvatar).not.toHaveBeenCalled();
    imageGenEvents.emit('completed', { generationId: jobId, filename: 'avatar.png', path: '/data/images/avatar.png' });
    await waitFor(() => status(jobId) === 'completed' && mocks.setAvatar.mock.calls.length === 1);
    expect(mocks.setAvatar).toHaveBeenCalledWith('/data/images/avatar.png');
  });

  it('completes a Codex still whose CLI hit resource_exhausted once, as one job that never failed (#24580)', async () => {
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex: { enabled: true } } });
    mediaJobQueue.setTransientRetryDelaysForTests([30, 30, 30, 30]);
    // The adapter reports what the CLI runner emits when the child exits.
    const outcomes = ['Codex generation failed: Exit code 1\nERROR: stream error: resource_exhausted'];
    stubs.generateImageCodex.mockImplementation(async ({ jobId }) => {
      const error = outcomes.shift();
      setTimeout(() => (error
        ? imageGenEvents.emit('failed', { generationId: jobId, mode: 'codex', error })
        : imageGenEvents.emit('completed', { generationId: jobId, mode: 'codex', filename: `${jobId}.png`, path: `/data/images/${jobId}.png` })), 0);
      return { jobId };
    });
    const failed = [];
    const onFailed = job => failed.push(job.id);
    mediaJobQueue.mediaJobEvents.on('failed', onFailed);
    try {
      const result = await api.post(`${base}/generate`).send({ prompt: 'A synthetic lighthouse', mode: 'codex' });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const { jobId } = result.body;
      await waitFor(() => status(jobId) === 'completed');
      expect(mediaJobQueue.listJobs({ kind: 'image' }).map(job => job.id)).toEqual([jobId]);
      expect(mediaJobQueue.getJob(jobId)).toMatchObject({ transientAttempts: 1, result: { path: `/data/images/${jobId}.png` } });
      expect(stubs.generateImageCodex).toHaveBeenCalledTimes(2);
      expect(failed).toEqual([]);
    } finally {
      mediaJobQueue.mediaJobEvents.off('failed', onFailed);
    }
  });

  it('refuses external enqueue when the catalog changes after preparation', async () => {
    const project = { mediaMode: 'code-images-video', scenes: [{ sceneId: 's1' }], castAndSets: { source: 'catalog',
      catalogCheckin: { approved: true, problems: [], basis: 'original' } } };
    const { getProject } = await import('../services/musicVideo/projects/projects.js');
    getProject.mockResolvedValueOnce(project).mockResolvedValueOnce(project);
    catalogDispatch.hydrate.mockResolvedValueOnce(project).mockResolvedValueOnce({ ...project,
      castAndSets: { source: 'catalog', catalogCheckin: { approved: false, problems: [], basis: 'changed' } } });
    const result = await api.post(`${base}/generate`).send({ mode: 'external', prompt: 'A synthetic scene',
      musicVideo: { projectId: 'mv-example', sceneId: 's1' } });
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body.code).toBe('CAST_SETS_CATALOG_REFERENCE_CHANGED');
    expect(mediaJobQueue.listJobs({ kind: 'image' })).toEqual([]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('renders an unpinned tagged request on the install default, not the first hosted backend (#23018)', async () => {
    const { getProject } = await import('../services/musicVideo/projects/projects.js');
    getProject.mockResolvedValue({ mediaMode: 'code-images-video', scenes: [{ sceneId: 's1' }] });
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValue({ imageGen: {
      local: { pythonPath: '/opt/example/bin/python3', modelId: 'flux2-example' }, codex: { enabled: true },
    } });
    const result = await api.post(`${base}/generate`).send({ prompt: 'A synthetic scene', musicVideo: { projectId: 'mv-example', sceneId: 's1' } });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.mode).toBe('local');
  });

  it('refuses an unpinned tagged request at once on an unconfigured install and queues nothing (#23018)', async () => {
    const { getProject } = await import('../services/musicVideo/projects/projects.js');
    getProject.mockResolvedValue({ mediaMode: 'code-images-video', scenes: [{ sceneId: 's1' }] });
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValue({ imageGen: {} });
    const before = mediaJobQueue.listJobs({ kind: 'image' }).length;
    const result = await api.post(`${base}/generate`).send({ prompt: 'A synthetic scene', musicVideo: { projectId: 'mv-example', sceneId: 's1' } });
    expect(result.status, JSON.stringify(result.body)).toBe(400);
    expect(result.body.code).toBe('IMAGE_GEN_NOT_CONFIGURED');
    expect(mediaJobQueue.listJobs({ kind: 'image' })).toHaveLength(before);
  });

  it('binds the saved Music Video External pin and refuses unsupported LoRAs before dispatch', async () => {
    const { getProject } = await import('../services/musicVideo/projects/projects.js');
    const project = { imageMode: 'external', mediaMode: 'code-images-video', scenes: [{ sceneId: 's1' }] };
    getProject.mockResolvedValueOnce(project);
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } });
    const missing = await api.post(`${base}/generate`).send({ prompt: 'A synthetic scene', musicVideo: { projectId: 'mv-example', sceneId: 's1' } });
    expect(missing.body.code).toBe('IMAGE_GEN_NOT_CONFIGURED');
    const unsupported = await api.post(`${base}/generate`).send({
      prompt: 'A synthetic scene', mode: 'external', loraFilenames: ['example.safetensors'],
    });
    expect(unsupported.body.code).toBe('EXTERNAL_IMAGE_INPUT_UNSUPPORTED');
    expect(mediaJobQueue.listJobs({ kind: 'image' })).toEqual([]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('serializes external requests off the GPU, isolates previews and aborts only the running request', async () => {
    const requests = [];
    const previews = [];
    const onFrame = frame => previews.push([frame.generationId, frame.currentImage]);
    imageGenEvents.on('progress', onFrame);
    mocks.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/options')) return response({ sd_model_checkpoint: 'example' });
      if (url.endsWith('/internal/progress')) {
        const id = JSON.parse(options.body).id_task;
        const preview = Buffer.from(id).toString('base64');
        return response({ active: true, id_task: id, progress: 0.5, live_preview: `data:image/png;base64,${preview}` });
      }
      const { promise, resolve, reject } = Promise.withResolvers();
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      requests.push({ id: JSON.parse(options.body).force_task_id, signal: options.signal, resolve });
      return promise;
    });
    const submit = async prompt => {
      const result = await api.post(`${base}/generate`).send({ prompt, mode: 'external' });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body.jobId;
    };
    try {
      const first = await submit('first');
      const second = await submit('second');
      const third = await submit('third');
      await waitFor(() => mediaJobQueue.getJob(first)?.progress === 0.5);
      expect(requests.map(r => r.id)).toEqual([first]);
      expect(mediaJobQueue.getQueueCapacity().lanes.cloud).toMatchObject({ running: 1, queued: 2 });
      expect((await api.post(`${base}/cancel`).send({ jobId: third })).status).toBe(200);
      expect(status(third)).toBe('canceled');
      expect(requests[0].signal.aborted).toBe(false);
      expect((await api.post(`${base}/cancel`).send({ jobId: first })).status).toBe(200);
      await waitFor(() => status(first) === 'canceled' && mediaJobQueue.getJob(second)?.progress === 0.5);
      expect(requests[0].signal.aborted).toBe(true);
      expect(requests.map(r => r.id)).toEqual([first, second]);
      expect(previews).toEqual([first, second].map(id => [id, Buffer.from(id).toString('base64')]));
      requests[1].resolve(response({ images: ['aGVsbG8='] }));
      await waitFor(() => status(second) === 'completed');
      expect(mediaJobQueue.getJob(second).result.path).toBe(`/data/images/${second}.png`);
    } finally {
      imageGenEvents.off('progress', onFrame);
      for (const job of requests) job.resolve(response({ images: [] }));
    }
  });
});
