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
    expect(mocks.saveVideo).toHaveBeenCalledWith(buffer, 'Runway Creative');
  });

  it('checks and imports a completed Creative video without a separate status field', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/video-gen/runway-creative', runwayCreative);
    app.use(errorMiddleware);
    const post = (action) => request(app).post(`/api/video-gen/runway-creative/${action}`).send(task);
    const url = 'https://media.cloudfront.net/video.mp4';
    mocks.call.mockResolvedValue({ structuredContent: {
      kind: 'video', taskId: task.id, url, previewUrl: 'https://media.cloudfront.net/thumbnail.jpg',
    } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveVideo.mockResolvedValue({ id: 'saved-video' });
    expect(await post('task')).toMatchObject({ status: 200, body: { status: 'ready' } });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(await post('import')).toMatchObject({ status: 200, body: { key: 'video:saved-video' } });
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ blockPrivate: true }));
    expect(mocks.call.mock.calls).toEqual([['get_task', { id: task.id }], ['get_task', { id: task.id }]]);
  });

  it('imports a matching Creative image without a separate status field', async () => {
    const image = { id: 'test-image-task', kind: 'image' };
    mocks.call.mockResolvedValue({ structuredContent: { kind: image.kind, taskId: image.id, url: 'https://media.runwayml.com/image.png' } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveImage.mockResolvedValue({ filename: 'saved.png' });
    expect(await importRunwayCreativeTask(image)).toEqual({ key: 'image:saved.png' });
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
