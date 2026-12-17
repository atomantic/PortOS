import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import runwayCreative from '../../routes/runwayCreative.js';
import { getRunwayCreativeTask, importRunwayCreativeTask, inspectRunwayCreative, submitRunwayCreative } from './media.js';

const mocks = vi.hoisted(() => ({
  listTools: vi.fn(), call: vi.fn(), close: vi.fn(), download: vi.fn(), saveVideo: vi.fn(), saveImage: vi.fn(),
}));
vi.mock('./auth.js', () => ({ getRunwayCreativeAccessToken: async () => 'test-creative-token' }));
vi.mock('./client.js', async (original) => ({ ...await original(), openCreativeMcp: async () => mocks }));
vi.mock('../../lib/safeUrlFetch.js', () => ({ fetchPublicBinary: mocks.download }));
vi.mock('../videoUpload.js', () => ({ saveUploadedGalleryVideoBuffer: mocks.saveVideo }));
vi.mock('../imageGen/localGallery.js', () => ({ saveUploadedGalleryImage: mocks.saveImage }));

const tool = (name, properties) => ({ name, inputSchema: { type: 'object', properties: Object.fromEntries(properties.map((key) => [key, {}])) } });
const video = { kind: 'video', model: 'gen-4.5', prompt: 'An empty station' };
const task = { kind: 'video', id: 'test-video-task' };

function creativeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/video-gen/runway-creative', runwayCreative);
  app.use(errorMiddleware);
  return app;
}

function taskClient() {
  const app = creativeApp();
  return (action, fields) => request(app).post(`/api/video-gen/runway-creative/${action}`).send({ ...task, ...fields });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.close.mockResolvedValue();
  mocks.listTools.mockResolvedValue([
    tool('generate_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution']),
    tool('generate_image', ['promptText', 'model', 'rationale', 'count']),
    tool('get_task', ['id']),
  ]);
});

describe('Runway Creative Media Gen', () => {
  it('discovers compatible tools without submitting a generation', async () => {
    expect((await inspectRunwayCreative()).models.video).toContainEqual({ id: 'gen-4.5', label: 'Gen-4.5' });
    expect(mocks.call).not.toHaveBeenCalled();
  });

  describe('image models', () => {
    const imageTool = (model, required) => ({ name: 'generate_image', inputSchema: {
      type: 'object', required, properties: { promptText: {}, model, rationale: {}, count: {} },
    } });
    const advertise = (models, required) => mocks.listTools.mockResolvedValue([
      imageTool(models ? { enum: models } : {}, required), tool('get_task', ['id']),
    ]);
    const generate = (model) => request(creativeApp()).post('/api/video-gen/runway-creative/generate').send({ kind: 'image', model, prompt: 'Morning sun' });

    it('lists only the Seedream variants the connected catalog advertises', async () => {
      advertise(['gen-4', 'seedream-5', 'seedream-5-pro', 'other-model']);
      expect((await inspectRunwayCreative()).models.image).toEqual([
        { id: 'gen-4', label: 'Gen-4 Image' }, { id: 'seedream-5', label: 'Seedream 5.0' }, { id: 'seedream-5-pro', label: 'Seedream 5.0 Pro' },
      ]);
      expect(mocks.call).not.toHaveBeenCalled();
    });

    it('never offers Seedream from a schema without a model list', async () => {
      advertise(null);
      expect((await inspectRunwayCreative()).models.image).toEqual([{ id: 'gen-4', label: 'Gen-4 Image' }]);
    });

    it('omits every image model when the tool requires inputs PortOS does not send', async () => {
      advertise(['gen-4', 'seedream-5'], ['promptText', 'referenceImages']);
      expect((await inspectRunwayCreative()).models.image).toEqual([]);
    });

    it('submits one advertised Seedream image through the Creative route', async () => {
      advertise(['gen-4', 'seedream-5-flash']);
      mocks.call.mockResolvedValue({ structuredContent: { taskId: 'test-image-task' } });
      expect(await generate('seedream-5-flash')).toMatchObject({ status: 202, body: { id: 'test-image-task', kind: 'image' } });
      expect(mocks.call).toHaveBeenCalledExactlyOnceWith('generate_image', {
        promptText: 'Morning sun', model: 'seedream-5-flash', rationale: expect.any(String), count: 1,
      });
    });

    it('keeps the existing Gen-4 Image submission', async () => {
      advertise(null);
      mocks.call.mockResolvedValue({ structuredContent: { taskId: 'test-image-task' } });
      expect((await generate('gen-4')).status).toBe(202);
      expect(mocks.call).toHaveBeenCalledExactlyOnceWith('generate_image', expect.objectContaining({ model: 'gen-4', count: 1 }));
    });

    it.each([
      ['an absent variant', ['gen-4', 'seedream-5'], 'seedream-5-pro', 502],
      ['an unlisted schema', null, 'seedream-5', 502],
      ['an unknown provider string', ['seedream-9'], 'seedream-9', 400],
    ])('refuses %s without spending credits', async (_name, models, model, status) => {
      advertise(models);
      expect((await generate(model)).status).toBe(status);
      expect(mocks.call).not.toHaveBeenCalled();
    });
  });

  it('submits exactly one generation with a fixed five-second cut', async () => {
    mocks.call.mockResolvedValue({ structuredContent: { taskId: task.id } });
    expect(await submitRunwayCreative(video)).toEqual(task);
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith('generate_video', expect.objectContaining({
      model: 'gen-4.5', promptText: video.prompt, duration: 5, ratio: '16:9',
    }));
  });

  it('does not charge if the advertised tool schema lost generation fields', async () => {
    mocks.listTools.mockResolvedValue([tool('generate_video', ['promptText']), tool('get_task', ['id'])]);
    await expect(submitRunwayCreative(video)).rejects.toThrow('No generation was submitted');
    expect(mocks.call).not.toHaveBeenCalled();
  });

  it('never retries an ambiguous paid request or runs other tools', async () => {
    mocks.call.mockResolvedValue({ content: [{ type: 'text', text: 'Try another model' }] });
    await expect(submitRunwayCreative(video)).rejects.toThrow('Check your Runway task history');
    expect(mocks.call).toHaveBeenCalledTimes(1);
  });

  it('imports a finished task using guarded download and shared video history', async () => {
    const url = 'https://media.runwayml.com/video.mp4?signature=fake';
    mocks.call.mockResolvedValue({ structuredContent: { status: 'SUCCEEDED', kind: 'video', assetUrl: url } });
    expect(await getRunwayCreativeTask(task)).toEqual({ status: 'ready' });
    const buffer = Buffer.from('synthetic');
    mocks.download.mockResolvedValue({ buffer });
    mocks.saveVideo.mockResolvedValue({ id: 'upload-123', filename: 'upload-123.mp4' });
    expect(await importRunwayCreativeTask(task)).toEqual({ key: 'video:upload-123' });
    expect(mocks.download).toHaveBeenCalledWith(url, expect.objectContaining({ blockPrivate: true }));
    expect(mocks.download.mock.calls[0][1].headers).toBeUndefined();
    expect(mocks.saveVideo).toHaveBeenCalledWith(buffer, 'Runway Creative', undefined);
  });

  it('checks and imports a completed Creative video without a separate status field', async () => {
    const post = taskClient();
    const url = 'https://media.cloudfront.net/video.mp4';
    mocks.call.mockResolvedValue({ structuredContent: {
      kind: 'video', taskId: task.id, url, prompt: video.prompt, previewUrl: 'https://media.cloudfront.net/thumbnail.jpg',
    } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveVideo.mockResolvedValue({ id: 'saved-video' });
    expect(await post('task')).toMatchObject({ status: 200, body: { status: 'ready' } });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(await post('import')).toMatchObject({ status: 200, body: { key: 'video:saved-video' } });
    expect(mocks.saveVideo).toHaveBeenCalledExactlyOnceWith(Buffer.from('synthetic'), 'Runway Creative', video.prompt);
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ blockPrivate: true }));
    expect(mocks.call.mock.calls).toEqual([['get_task', { id: task.id }], ['get_task', { id: task.id }]]);
  });

  it('falls back to the submitted prompt only when the provider omits valid text', async () => {
    const send = taskClient();
    const post = fields => send('import', fields);
    expect((await post({ prompt: 'x'.repeat(1001) })).status).toBe(400);
    expect((await post({ url: 'https://media.runwayml.com/unrelated.mp4' })).status).toBe(400);
    expect(mocks.call).not.toHaveBeenCalled();
    const buffer = Buffer.from('synthetic');
    const finished = { status: 'SUCCEEDED', kind: task.kind, taskId: task.id, url: 'https://media.runwayml.com/file.mp4' };
    mocks.download.mockResolvedValue({ buffer });
    mocks.saveVideo.mockResolvedValue({ id: 'saved-video' });
    mocks.call.mockResolvedValueOnce({ structuredContent: { task: { ...finished, prompt: { url: finished.url } } } });
    expect((await post({ prompt: video.prompt })).status).toBe(200);
    expect(mocks.saveVideo).toHaveBeenLastCalledWith(buffer, 'Runway Creative', video.prompt);
    mocks.call.mockResolvedValueOnce({ structuredContent: { task: { ...finished, promptText: 'Original\nshot' } } });
    expect((await post({ prompt: 'Next draft' })).status).toBe(200);
    expect(mocks.saveVideo).toHaveBeenLastCalledWith(buffer, 'Runway Creative', 'Original\nshot');
    expect(mocks.call.mock.calls).toEqual([['get_task', { id: task.id }], ['get_task', { id: task.id }]]);
  });

  it('imports a matching Creative image without a separate status field', async () => {
    const image = { id: 'test-image-task', kind: 'image' };
    mocks.call.mockResolvedValue({ structuredContent: { kind: image.kind, taskId: image.id, prompt: 'Morning sun', url: 'https://media.runwayml.com/image.png' } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveImage.mockResolvedValue({ filename: 'saved.png' });
    expect(await importRunwayCreativeTask(image)).toEqual({ key: 'image:saved.png' });
    expect(mocks.saveImage).toHaveBeenCalledExactlyOnceWith(Buffer.from('synthetic').toString('base64'), null, 'Morning sun');
  });

  it.each([
    { taskId: 'other-task' }, { taskId: 'other-task', status: 'SUCCEEDED' }, { taskId: undefined }, { kind: 'image' },
    { url: undefined, previewUrl: 'https://media.runwayml.com/thumbnail.jpg' },
    { url: 'https://media.runwayml.com.example.test/movie.mp4' }, { status: 'UNKNOWN' }, { status: null },
  ])('rejects incomplete or contradictory media results %j before downloading', async (change) => {
    mocks.call.mockResolvedValue({ structuredContent: {
      taskId: task.id, kind: task.kind, url: 'https://media.runwayml.com/movie.mp4', ...change,
    } });
    await expect(importRunwayCreativeTask(task)).rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_ERROR' });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it.each([['RUNNING', 'running'], ['FAILED', 'failed']])('honors explicit %s even with a media URL', async (status, expected) => {
    mocks.call.mockResolvedValue({ structuredContent: {
      taskId: task.id, kind: task.kind, url: 'https://media.runwayml.com/movie.mp4', status,
    } });
    expect(await getRunwayCreativeTask(task)).toEqual({ status: expected });
  });

  it('refuses a hostile or non-media result before fetching it', async () => {
    mocks.call.mockResolvedValue({ structuredContent: { status: 'SUCCEEDED', kind: 'video', assetUrl: 'http://127.0.0.1/test' } });
    await expect(importRunwayCreativeTask(task)).rejects.toThrow('supported file');
    expect(mocks.download).not.toHaveBeenCalled();
  });
});
