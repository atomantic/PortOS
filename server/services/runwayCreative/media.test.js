import { mkdir, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/paths.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { runwayCreativePreviewResponseSchema } from '../../lib/runwayCreativeValidation.js';
import { CREATIVE_ESTIMATE_TOOLS } from './client.js';
import runwayCreative from '../../routes/runwayCreative.js';
import { getRunwayCreativeTask, importRunwayCreativeTask, inspectRunwayCreative, payload, submitRunwayCreative } from './media.js';

import { inspectMotionReference, previewMotionReference } from './motionReference.js';

const mocks = vi.hoisted(() => ({
  listTools: vi.fn(), call: vi.fn(), close: vi.fn(), download: vi.fn(), saveVideo: vi.fn(), saveImage: vi.fn(), saveAudio: vi.fn(), upload: vi.fn(), uploadImages: vi.fn(),
}));
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-runway-stills-') }));
afterAll(() => cleanupTempDataRoots());
vi.mock('./auth.js', () => ({ getRunwayCreativeAccessToken: async () => 'test-creative-token', runwayCreativeStatus: async () => ({ connected: true }) }));
vi.mock('./client.js', async (original) => ({ ...await original(), openCreativeMcp: async () => mocks }));
vi.mock('../../lib/safeUrlFetch.js', () => ({ fetchPublicBinary: mocks.download }));
vi.mock('../videoUpload.js', () => ({ saveUploadedGalleryVideoBuffer: mocks.saveVideo }));
vi.mock('../imageGen/localGallery.js', () => ({ saveUploadedGalleryImage: mocks.saveImage }));

vi.mock('./referenceUpload.js', () => ({ uploadCreativeReference: mocks.upload, uploadCreativeImages: mocks.uploadImages }));
vi.mock('./audioImport.js', () => ({ saveCreativeAudio: mocks.saveAudio }));

const tool = (name, properties) => ({ name, inputSchema: {
  type: 'object', properties: Object.fromEntries(properties.map(key => [key, key === 'model' ? { type: 'string', description: 'Try prose-only-id' } : {}])),
} });
const fresh = { availabilityFreshness: 'fresh', availabilityKnown: true };
const imageModel = { id: 'seedream-5-pro', name: 'Seedream 5.0 Pro', modality: 'image', tool: 'generate_image', operations: ['generate', 'edit'], inputs: ['text', 'image'], availability: 'available' };
const videoModel = { id: 'gen-4.5', name: 'Gen-4.5', modality: 'video', tool: 'generate_video', operations: ['generate'], inputs: ['text', 'image'], availability: 'available' };
const videoSettings = { duration: { min: 2, max: 10 }, ratio: { values: ['16:9', '9:16'], textToVideo: ['16:9'] } };
const paidCalls = () => mocks.call.mock.calls.filter(([name]) => name.startsWith('generate_'));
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

beforeEach(async () => {
  await rm(join(PATHS.data, 'music-video-render-spend.json'), { force: true });
  vi.resetAllMocks();
  mocks.close.mockResolvedValue();
  mocks.listTools.mockResolvedValue([
    tool('generate_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution']),
    tool('generate_image', ['promptText', 'model', 'rationale', 'count']),
    tool('get_task', ['id']), tool('list_models', ['modality', 'query']), tool('get_model', ['model']),
  ]);
  advertise([imageModel, videoModel]);
});

function advertise(models, { state = fresh, details = {}, generated = { structuredContent: { taskId: task.id } } } = {}) {
  mocks.call.mockImplementation(async (name, args) => {
    if (name === 'list_models') return { structuredContent: { ...state, models } };
    if (name === 'get_model') {
      const model = models.find(row => row.id === args.model);
      const settings = model.modality === 'video' ? videoSettings : { promptText: { maxLength: 1000 } };
      return { structuredContent: { ...state, model: { ...model, settings, ...details[args.model] } } };
    }
    return generated;
  });
}

describe('Runway Creative Media Gen', () => {
  const post = (action, body = {}) => request(creativeApp()).post(`/api/video-gen/runway-creative/${action}`).send(body);
  const generate = (model, fields = {}) => post('generate', { kind: 'image', model, prompt: 'Morning sun', ...fields });

  it('discovers prompt-only Seedream and compatible video, projecting catalog data without charging', async () => {
    const compatible = { ...videoModel, id: 'extra-video', name: 'Additional video' };
    const incompatible = { ...videoModel, id: 'long-only' };
    const portraitOnly = { ...videoModel, id: 'landscape-requires-image' };
    const editOnly = { ...imageModel, id: 'edit-only', operations: ['edit'] };
    const disabled = { ...imageModel, id: 'disabled', availability: 'unavailable' };
    const imageRequired = { ...imageModel, id: 'source-required', inputs: ['image'] };
    const audio = { ...imageModel, id: 'seed-audio-1.5', modality: 'audio', tool: 'generate_speech' };
    advertise([{ ...imageModel, privateUrl: 'https://example.test/private' }, videoModel, compatible, incompatible, portraitOnly, editOnly, imageRequired, disabled, audio], {
      details: {
        'extra-video': { settings: { ...videoSettings, duration: { byResolution: { '720p': { values: [5, 10] } } } } },
        'long-only': { settings: { ...videoSettings, duration: { values: [6, 8] } } },
        'landscape-requires-image': { settings: { ...videoSettings, ratio: { ...videoSettings.ratio, textToVideo: ['9:16'] } } },
      },
    });

    const response = await post('models');
    expect(response.status).toBe(200);
    expect(response.body.models).toEqual({
      image: [{ id: imageModel.id, label: imageModel.name }],
      video: [
        { id: videoModel.id, label: videoModel.name, defaults: { duration: 5, ratio: '16:9' }, ratios: ['16:9'], durations: [2, 3, 4, 5, 6, 7, 8, 9, 10] },
        { id: compatible.id, label: compatible.name, defaults: { duration: 5, ratio: '16:9' }, ratios: ['16:9'], durations: [5, 10] },
      ],
      audio: [],
    });
    expect(response.body.catalog.status).toBe('ready');
    expect(response.body.catalog.entries).toContainEqual({ ...imageModel, canSubmit: true });
    expect(response.body.catalog.entries).toContainEqual({ ...audio, canSubmit: false });
    expect(response.body.catalog.entries).toContainEqual({ ...disabled, canSubmit: false });
    expect(response.text).not.toContain('privateUrl');
    expect(response.text).not.toContain('prose-only-id');
    expect(paidCalls()).toEqual([]);
  });

  it('skips JSON arrays in MCP text while reading the following task record', () => {
    expect(payload({ content: [{ type: 'text', text: '[{"taskId":"ignored-task"}]' }, { type: 'text', text: '{"taskId":"test-video-task"}' }] }))
      .toEqual({ taskId: task.id });
  });

  it('accepts structured JSON in a text block but never treats prose as a catalog', async () => {
    mocks.call.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({ ...fresh, models: [] }) }] });
    expect((await post('models')).body).toMatchObject({ models: { image: [], video: [], audio: [] }, catalog: { status: 'ready' } });
    mocks.call.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Use seedream-5-pro for every generation' }] });
    expect((await post('models')).status).toBe(502);
    expect(paidCalls()).toEqual([]);
  });

  it.each([
    ['stale', { availabilityFreshness: 'recent', availabilityKnown: true }],
    ['unavailable', { availabilityFreshness: 'unknown', availabilityKnown: false }],
  ])('reports %s availability without returning legacy fallbacks or authorizing submission', async (status, state) => {
    advertise([imageModel, videoModel], { state });
    expect((await post('models')).body).toMatchObject({ models: { image: [], video: [], audio: [] }, catalog: { status } });
    expect((await generate(imageModel.id)).status).toBe(502);
    expect(mocks.call.mock.calls.every(([name]) => name === 'list_models')).toBe(true);
  });

  it('surfaces a provider failure without a successful fallback or a generation', async () => {
    mocks.call.mockRejectedValue(Object.assign(new Error('Runway is unavailable'), { status: 502 }));
    expect((await post('models')).status).toBe(502);
    expect((await generate(imageModel.id)).status).toBe(502);
    expect(paidCalls()).toEqual([]);
  });

  it('submits the selected Seedream model after checking the current catalog and model capabilities', async () => {
    expect(await generate(imageModel.id)).toMatchObject({ status: 202, body: { id: task.id, kind: 'image' } });
    expect(mocks.call.mock.calls).toEqual([
      ['list_models', { modality: 'image', query: imageModel.id }],
      ['get_model', { model: imageModel.id }],
      ['generate_image', { promptText: 'Morning sun', model: imageModel.id, rationale: expect.any(String), count: 1 }],
    ]);
  });

  it.each([
    ['a different ID', { id: 'different-model' }, 502],
    ['a different tool', { tool: 'generate_video' }, 400],
    ['a revoked model', { availability: 'unavailable' }, 400],
    ['an edit-only operation', { operations: ['edit'] }, 400],
    ['a stricter prompt limit', { settings: { promptText: { maxLength: 5 } } }, 400],
    ['an incompatible output count', { settings: { count: { values: [2, 3] } } }, 400],
  ])('refuses %s in the selected model detail without spending credits', async (_name, detail, status) => {
    advertise([imageModel], { details: { [imageModel.id]: detail } });
    expect((await generate(imageModel.id)).status).toBe(status);
    expect(paidCalls()).toEqual([]);
  });

  it('rejects unknown models and settings before a paid call', async () => {
    expect((await generate('prose-only-id')).status).toBe(400);
    expect((await generate(imageModel.id, { imageSize: '4K' })).status).toBe(400);
    expect(mocks.call.mock.calls).toEqual([['list_models', { modality: 'image', query: 'prose-only-id' }]]);
  });

  it('submits exactly one generation with a fixed five-second cut', async () => {
    expect(await submitRunwayCreative(video)).toEqual(task);
    expect(paidCalls()).toEqual([['generate_video', expect.objectContaining({
      model: 'gen-4.5', promptText: video.prompt, duration: 5, ratio: '16:9',
    })]]);
  });

  it('does not charge if the tool requires a reference PortOS does not provide', async () => {
    const videoTool = tool('generate_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'startFrame']);
    videoTool.inputSchema.required = ['startFrame'];
    mocks.listTools.mockResolvedValue([videoTool, tool('get_task', ['id']), tool('list_models', ['modality', 'query'])]);
    expect((await inspectRunwayCreative()).models.video).toEqual([]);
    await expect(submitRunwayCreative(video)).rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE' });
    expect(paidCalls()).toEqual([]);
  });

  it('never retries an ambiguous paid request', async () => {
    advertise([videoModel], { generated: { content: [{ type: 'text', text: 'Try another model' }] } });
    await expect(submitRunwayCreative(video)).rejects.toThrow('Check your Runway task history');
    expect(paidCalls()).toHaveLength(1);
  });

  it('returns Runway\'s reason, without URLs or tokens, when a submit has no task ID', async () => {
    advertise([videoModel], { generated: { structuredContent: { error: {
      code: 'SAFETY.INPUT.IMAGE', message: 'Start frame flagged at https://media.runwayml.com/x.png?sig=abc token=fake-secret',
    }, creditsRefunded: true } } });
    const response = await post('generate', video);
    expect(response.status).toBe(502);
    expect(response.body.error).toContain('Check your Runway task history');
    expect(response.body.error).toContain('Moderation refusal: Start frame flagged at [url] [redacted] (input check, SAFETY.INPUT.IMAGE).');
    expect(response.body.error).toContain('Credits refunded. Change the prompt or references');
    expect(response.text).not.toMatch(/runwayml\.com|fake-secret/);
  });

  it.each([
    ['a task_failed payload', { structuredContent: { kind: 'task_failed', taskId: task.id, message: 'Internal error while rendering' } },
      { kind: 'technical', message: 'Technical failure: Internal error while rendering. Retrying may help.' }],
    ['a moderated FAILED task', { structuredContent: { message: 'Here is your task', task: { status: 'FAILED', failure: 'Flagged by moderation', failureCode: 'SAFETY.OUTPUT', refunded: true } } },
      { kind: 'moderation', code: 'SAFETY.OUTPUT', refund: 'Credits refunded.',
        message: 'Moderation refusal: Flagged by moderation (output check, SAFETY.OUTPUT). Credits refunded. Change the prompt or references before retrying.' }],
    ['a plain-language reply', { content: [{ type: 'text', text: `Task ID: ${task.id}\nStatus: FAILED\nThe sound could not be made.` }] },
      { kind: 'unknown', message: 'Runway said: The sound could not be made.' }],
    ['a failure with no reason', { structuredContent: { status: 'FAILED' } }, undefined],
  ])('reports why a task failed from %s', async (_name, reply, failure) => {
    mocks.call.mockResolvedValue(reply);
    expect((await taskClient()('task')).body).toEqual({ status: 'failed', ...(failure ? { failure } : {}) });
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
    mocks.saveImage.mockResolvedValue({ filename: 'saved.png', width: 2048, height: 2048 });
    expect(await importRunwayCreativeTask(image)).toEqual({ key: 'image:saved.png', width: 2048, height: 2048 });
    expect(mocks.saveImage).toHaveBeenCalledExactlyOnceWith(Buffer.from('synthetic').toString('base64'), null, 'Morning sun', {});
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

describe('Runway Creative Seed Audio', () => {
  const post = (action, body = {}) => request(creativeApp()).post(`/api/video-gen/runway-creative/${action}`).send(body);
  const v1 = { id: 'seed-audio-1.0', name: 'Seed Audio 1.0', modality: 'audio', tool: 'generate_speech', operations: ['generate'], inputs: ['text', 'image', 'audio'], availability: 'available' };
  const v15 = { ...v1, id: 'seed-audio-1.5', name: 'Seed Audio 1.5', inputs: [...v1.inputs, 'video'] };
  const referenceTaskId = 'runway-reference-task';
  const audioId = 'runway-audio-task';
  const script = { kind: 'audio', model: v15.id, prompt: 'Rain on a tin roof. No dialogue.' };
  const referenceTool = (assetProperties = {}) => ({
    ...tool('generate_speech', []),
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      model: { type: 'string' }, text: { type: 'string' }, rationale: { type: 'string' },
      seedAudio: { type: 'object', additionalProperties: false, properties: {
        referenceVideo: { type: 'object', additionalProperties: false, properties: {
          taskId: { type: 'string', minLength: 1 }, url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 4, maximum: 360 },
          ...assetProperties,
        } },
      } },
    } },
  });
  beforeEach(async () => {
    const tools = await mocks.listTools();
    mocks.listTools.mockResolvedValue([...tools, referenceTool()]);
    advertise([v1, v15], { details: { [v1.id]: { settings: undefined }, [v15.id]: { settings: { text: true, seedAudio: true } } } });
    const lookup = mocks.call.getMockImplementation();
    mocks.call.mockImplementation(async (name, args) => {
      if (name === 'generate_speech') return { structuredContent: { kind: 'task_pending', taskId: audioId } };
      if (name === 'get_task') return { structuredContent: { kind: 'video', url: 'https://media.runwayml.com/cut.mp4', taskId: args.id, meta: { duration: 18 } } };
      return lookup(name, args);
    });
  });

  it('uses the live model/tool shape and performs no generation during discovery', async () => {
    expect(await post('models')).toMatchObject({ status: 200, body: { models: { audio: [
      { id: v1.id, label: v1.name, promptLimit: 2048 },
      { id: v15.id, label: v15.name, promptLimit: 8000, videoReference: { min: 4, max: 360 } },
    ] } } });
    expect(paidCalls()).toEqual([]);
  });

  it('submits the exact selected script or a soundtrack with the finished video reference', async () => {
    expect(await post('generate', { ...script, model: v1.id })).toMatchObject({ status: 202, body: { id: audioId, kind: 'audio' } });
    expect(await post('generate', { ...script, referenceTaskId })).toMatchObject({ status: 202 });
    expect(paidCalls()).toEqual([
      ['generate_speech', { model: v1.id, text: script.prompt, rationale: expect.any(String) }],
      ['generate_speech', { model: v15.id, text: script.prompt, rationale: expect.any(String), seedAudio: { referenceVideo: { taskId: referenceTaskId } } }],
    ]);
  });

  it('does not spend credits when access, schema or input is incompatible', async () => {
    expect((await post('generate', { ...script, model: v1.id, referenceTaskId })).status).toBe(400);
    expect((await post('generate', { ...script, model: v1.id, prompt: 'x'.repeat(2049) })).status).toBe(400);
    const tools = (await mocks.listTools()).filter(t => t.name !== 'generate_speech');
    mocks.listTools.mockResolvedValue(tools);
    expect((await post('models')).body.models.audio).toEqual([]);
    expect((await post('generate', script)).status).toBe(400);
    expect(paidCalls()).toEqual([]);
  });

  it.each([null, 3, 361])('refuses a reference with missing or unsupported duration %s', async duration => {
    const run = mocks.call.getMockImplementation();
    mocks.call.mockImplementation((name, args) => name === 'get_task'
      ? { structuredContent: { kind: 'video', taskId: args.id, url: 'https://media.runwayml.com/cut.mp4', meta: { duration } } }
      : run(name, args));
    expect(await post('generate', { ...script, referenceTaskId })).toMatchObject({ status: 400, body: { code: 'RUNWAY_CREATIVE_REFERENCE' } });
    expect(paidCalls()).toEqual([]);
  });

  it.each([false, true])('stages an MP4 once and submits its asset ID when declared (%s)', async declaresAssetId => {
    const tools = (await mocks.listTools()).filter(item => item.name !== 'generate_speech');
    tools.push(referenceTool(declaresAssetId ? { assetId: { type: 'string' } } : {}));
    const complete = tool('complete_upload', ['filename', 'mimeType', 'uploadId', 'rationale']);
    complete.inputSchema.properties.parts = { type: 'array', items: { type: 'object', properties: {
      partNumber: { type: 'number' }, etag: { type: 'string' },
    } } };
    mocks.listTools.mockResolvedValue([...tools, complete, tool('init_upload', ['filename', 'mimeType', 'fileSize', 'rationale'])]);
    const reference = { url: 'https://media.runwayml.com/staged.mp4', durationSeconds: 8 };
    const assetId = '123e4567-e89b-42d3-a456-426614174000';
    mocks.upload.mockResolvedValueOnce({ ...reference, assetId });
    const boundary = 'runway-test-boundary';
    const fields = Object.entries({ kind: 'audio', model: v15.id, prompt: script.prompt })
      .map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('');
    const body = Buffer.from(fields + `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="sample.mp4"\r\nContent-Type: video/mp4\r\n\r\nmock upload bytes\r\n--${boundary}--\r\n`);
    const response = await request(creativeApp()).post('/api/video-gen/runway-creative/generate')
      .set('content-type', `multipart/form-data; boundary=${boundary}`).send(body);
    expect(response).toMatchObject({ status: 202, body: { id: audioId, kind: 'audio' } });
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ originalname: 'sample.mp4', size: 17 }), { min: 4, max: 360 }, expect.any(Function));
    expect(paidCalls()).toEqual([['generate_speech', {
      model: v15.id, text: script.prompt, rationale: expect.any(String),
      seedAudio: { referenceVideo: { ...reference, ...(declaresAssetId ? { assetId } : {}) } },
    }]]);
  });

  it('keeps outputs separate, never exposes signed URLs, and hands only the chosen output to audio storage', async () => {
    const task = { id: audioId, kind: 'audio' };
    const url = 'https://media.runwayml.com/dialogue.wav?signature=fake';
    mocks.call.mockResolvedValueOnce({ structuredContent: { kind: 'task_pending', taskId: audioId } });
    expect((await post('task', task)).body).toEqual({ status: 'running' });
    mocks.call.mockResolvedValueOnce({ structuredContent: { kind: 'task_failed', taskId: audioId } });
    expect((await post('task', task)).body).toEqual({ status: 'failed' });
    mocks.call.mockResolvedValue({ structuredContent: { kind: 'audio', taskId: audioId, outputs: [
      { kind: 'audio', name: 'Music and effects', url: 'https://media.runwayml.com/background.wav' },
      { kind: 'audio', name: 'Dialogue', url },
      { kind: 'audio', name: 'Invalid', url: 'http://localhost/invalid.wav' },
    ] } });
    const result = await post('task', task);
    expect(result.body).toEqual({ status: 'ready', outputs: [{ index: 0, label: 'Music and effects' }, { index: 1, label: 'Dialogue' }] });
    expect(result.text).not.toContain('signature');
    expect(mocks.download).not.toHaveBeenCalled();
    const buffer = Buffer.from('audio fixture');
    mocks.download.mockResolvedValue({ buffer });
    mocks.saveAudio.mockResolvedValue({ trackId: 'track-demo', filename: 'dialogue.wav' });
    expect((await post('import', { ...task, model: v15.id, prompt: script.prompt, referenceTaskId, outputIndex: 1 })).body)
      .toEqual({ trackId: 'track-demo', filename: 'dialogue.wav' });
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ blockPrivate: true }));
    expect(mocks.saveAudio).toHaveBeenCalledExactlyOnceWith(buffer, { model: v15.id, prompt: script.prompt, title: 'Runway · Dialogue', referenceTaskId });
  });

  it('rejects an audio result with no playable candidate without downloading', async () => {
    mocks.call.mockResolvedValue({ structuredContent: { taskId: audioId, kind: 'audio', url: 'https://example.com/audio.mp3' } });
    expect((await post('import', { id: audioId, ...script })).status).toBe(502);
    expect(mocks.download).not.toHaveBeenCalled();
  });
});

describe('Runway Creative stills with aspect ratio and gallery references', () => {
  const post = (action, body = {}) => request(creativeApp()).post(`/api/video-gen/runway-creative/${action}`).send(body);
  const textOnly = { ...imageModel, id: 'seedream-text', name: 'Seedream text only', inputs: ['text'] };
  const stillSettings = { promptText: { maxLength: 1000 }, ratio: { values: ['1:1', '16:9', '21:9'] }, referenceImages: { max: 4 } };
  const still = { kind: 'image', model: imageModel.id, prompt: 'Widescreen platform at dawn' };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const GIF = Buffer.from('GIF89a000000');
  const staged = ['https://media.runwayml.com/staged-1.png', 'https://media.runwayml.com/staged-2.jpg'];
  const stillTools = () => {
    const generateImage = tool('generate_image', ['promptText', 'model', 'rationale', 'count']);
    Object.assign(generateImage.inputSchema.properties, {
      ratio: { type: 'string', enum: ['1:1', '16:9', '9:16'] },
      referenceImages: { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: false, properties: { uri: { type: 'string' } } } },
    });
    const complete = tool('complete_upload', ['filename', 'mimeType', 'uploadId', 'rationale']);
    complete.inputSchema.properties.parts = { type: 'array', items: { type: 'object', properties: { partNumber: { type: 'number' }, etag: { type: 'string' } } } };
    return [generateImage, tool('init_upload', ['filename', 'mimeType', 'fileSize', 'rationale']), complete,
      tool('get_task', ['id']), tool('list_models', ['modality', 'query']), tool('get_model', ['model'])];
  };

  beforeEach(async () => {
    mocks.listTools.mockResolvedValue(stillTools());
    advertise([imageModel, textOnly], { details: { [imageModel.id]: { settings: stillSettings } } });
    mocks.uploadImages.mockResolvedValue(staged);
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'previz.png'), PNG);
    await writeFile(join(PATHS.images, 'cast.jpg'), JPEG);
    await writeFile(join(PATHS.images, 'loop.png'), GIF);
  });

  it('exposes only the ratios and reference limits both the tool and model advertise, without charging', async () => {
    const { body } = await post('models');
    expect(body.models.image).toEqual([
      { id: imageModel.id, label: imageModel.name, ratios: ['1:1', '16:9'],
        references: { min: 1, max: 3, mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] } },
      { id: textOnly.id, label: textOnly.name },
    ]);
    expect(paidCalls()).toEqual([]);
    expect(mocks.uploadImages).not.toHaveBeenCalled();
  });

  it('stages the ordered gallery stills and submits one 16:9 generation with only provider handles', async () => {
    const response = await post('generate', { ...still, ratio: '16:9', referenceImages: ['previz.png', 'cast.jpg'] });
    expect(response).toMatchObject({ status: 202, body: { id: task.id, kind: 'image' } });
    expect(mocks.uploadImages).toHaveBeenCalledExactlyOnceWith(mocks, [
      expect.objectContaining({ filename: 'previz.png', mimeType: 'image/png', size: PNG.length }),
      expect.objectContaining({ filename: 'cast.jpg', mimeType: 'image/jpeg', size: JPEG.length }),
    ], expect.any(Function));
    expect(paidCalls()).toEqual([['generate_image', {
      promptText: still.prompt, model: imageModel.id, rationale: expect.any(String), count: 1, ratio: '16:9',
      referenceImages: staged.map(uri => ({ uri })),
    }]]);
    expect(JSON.stringify(paidCalls())).not.toContain(PATHS.images);
  });

  it('keeps the model default when no ratio or references are chosen', async () => {
    expect((await post('generate', still)).status).toBe(202);
    expect(paidCalls()).toEqual([['generate_image', { promptText: still.prompt, model: imageModel.id, rationale: expect.any(String), count: 1 }]]);
    expect(mocks.uploadImages).not.toHaveBeenCalled();
  });

  it.each([
    ['a ratio the tool does not accept', { ratio: '21:9' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['more references than advertised', { referenceImages: ['previz.png', 'cast.jpg', 'a.png', 'b.png'] }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a ratio on a model without ratio settings', { model: textOnly.id, ratio: '16:9' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['references on a text-only model', { model: textOnly.id, referenceImages: ['previz.png'] }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a missing gallery still', { referenceImages: ['removed.png'] }, 'RUNWAY_CREATIVE_REFERENCE'],
    ['a still whose bytes are not PNG, JPEG or WebP', { referenceImages: ['loop.png'] }, 'RUNWAY_CREATIVE_REFERENCE'],
    ['a path instead of a gallery filename', { referenceImages: ['../settings/runway.png'] }, 'VALIDATION_ERROR'],
    ['a repeated still', { referenceImages: ['previz.png', 'previz.png'] }, 'VALIDATION_ERROR'],
    ['a start frame on an image', { startFrame: 'previz.png' }, 'VALIDATION_ERROR'],
  ])('refuses %s before uploading or generating', async (_name, change, code) => {
    for (const name of ['a.png', 'b.png']) await writeFile(join(PATHS.images, name), PNG);
    const response = await post('generate', { ...still, ...change });
    expect(response).toMatchObject({ status: 400, body: { code } });
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('refuses a still type Runway does not advertise for staging before uploading', async () => {
    const tools = stillTools();
    tools.find(item => item.name === 'init_upload').inputSchema.properties.mimeType = { type: 'string', enum: ['image/png'] };
    mocks.listTools.mockResolvedValue(tools);
    expect((await post('models')).body.models.image[0].references.mimeTypes).toEqual(['image/png']);
    expect(await post('generate', { ...still, referenceImages: ['previz.png', 'cast.jpg'] }))
      .toMatchObject({ status: 400, body: { code: 'RUNWAY_CREATIVE_REFERENCE', error: expect.stringContaining('Choose a PNG still') } });
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('refuses an oversized still before opening a Runway session', async () => {
    const path = join(PATHS.images, 'huge.png');
    await writeFile(path, PNG);
    await truncate(path, 16 * 1024 * 1024 + 1);
    expect(await post('generate', { ...still, referenceImages: ['huge.png'] })).toMatchObject({ status: 400, body: { code: 'RUNWAY_CREATIVE_REFERENCE' } });
    expect(mocks.listTools).not.toHaveBeenCalled();
  });

  it('records the selected model, ratio and references on import and returns the saved size', async () => {
    const image = { id: 'test-image-task', kind: 'image' };
    mocks.call.mockResolvedValue({ structuredContent: { kind: 'image', taskId: image.id, url: 'https://media.runwayml.com/image.png' } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveImage.mockResolvedValue({ filename: 'saved.png', width: 2752, height: 1536 });
    const selections = { model: imageModel.id, ratio: '16:9', referenceImages: ['previz.png', 'cast.jpg'] };
    expect(await post('import', { ...image, prompt: still.prompt, ...selections }))
      .toMatchObject({ status: 200, body: { key: 'image:saved.png', width: 2752, height: 1536 } });
    expect(mocks.saveImage).toHaveBeenCalledExactlyOnceWith(Buffer.from('synthetic').toString('base64'), null, still.prompt, {
      model: imageModel.id, modelId: `runway-creative:${imageModel.id}`, aspectRatio: '16:9', referenceImageFilenames: ['previz.png', 'cast.jpg'],
    });
  });
});

describe('Runway Creative video with gallery frames, duration and settings', () => {
  const post = (action, body = {}) => request(creativeApp()).post(`/api/video-gen/runway-creative/${action}`).send(body);
  const twoFrame = { ...videoModel, id: 'wan-3.0-prime', name: 'WAN 3.0 Prime', inputs: ['text', 'image'] };
  const startOnly = { ...videoModel, id: 'gen-4.5', name: 'Gen-4.5' };
  const textOnly = { ...videoModel, id: 'text-clip', name: 'Text clip', inputs: ['text'] };
  const settings = {
    duration: { byResolution: { '720p': { values: [5, 6] }, '1080p': { values: [5] } } },
    ratio: { values: ['16:9', '9:16'], textToVideo: ['16:9'] },
    resolution: { values: ['720p', '1080p'] },
  };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const staged = ['https://media.runwayml.com/start.png', 'https://d1example.cloudfront.net/end.png'];
  const frame = { type: 'object', additionalProperties: false, properties: { uri: { type: 'string' } } };
  const clipTools = () => {
    const generateVideo = tool('generate_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution']);
    Object.assign(generateVideo.inputSchema.properties, { startFrame: frame, endFrame: frame, generateAudio: { type: 'boolean' } });
    const complete = tool('complete_upload', ['filename', 'mimeType', 'uploadId', 'rationale']);
    complete.inputSchema.properties.parts = { type: 'array', items: { type: 'object', properties: { partNumber: { type: 'number' }, etag: { type: 'string' } } } };
    return [generateVideo, tool('init_upload', ['filename', 'mimeType', 'fileSize', 'rationale']), complete,
      tool('get_task', ['id']), tool('list_models', ['modality', 'query']), tool('get_model', ['model'])];
  };
  const clip = { kind: 'video', model: twoFrame.id, prompt: 'Dawn over the platform' };
  const sent = { promptText: clip.prompt, model: twoFrame.id, rationale: expect.any(String) };

  beforeEach(async () => {
    mocks.listTools.mockResolvedValue(clipTools());
    advertise([twoFrame, startOnly, textOnly], { details: {
      [twoFrame.id]: { settings: { ...settings, endFrame: true, generateAudio: true } },
      [startOnly.id]: { settings },
      [textOnly.id]: { settings },
    } });
    mocks.uploadImages.mockResolvedValue(staged);
    await mkdir(PATHS.images, { recursive: true });
    for (const name of ['start.png', 'end.png']) await writeFile(join(PATHS.images, name), PNG);
  });

  it('exposes frames, resolutions, durations and audio only where the tool and model both advertise them, without charging', async () => {
    const { body } = await post('models');
    const mimeTypes = ['image/png', 'image/jpeg', 'image/webp'];
    expect(body.models.video).toEqual([
      { id: twoFrame.id, label: twoFrame.name, defaults: { duration: 5, ratio: '16:9' }, ratios: ['16:9'], durations: [5], audio: true,
        resolutions: [{ value: '720p', durations: [5, 6] }, { value: '1080p', durations: [5] }],
        frames: { end: true, ratios: ['16:9', '9:16'], mimeTypes } },
      { id: startOnly.id, label: startOnly.name, defaults: { duration: 5, ratio: '16:9' }, ratios: ['16:9'], durations: [5],
        resolutions: [{ value: '720p', durations: [5, 6] }, { value: '1080p', durations: [5] }],
        frames: { end: false, ratios: ['16:9', '9:16'], mimeTypes } },
      { id: textOnly.id, label: textOnly.name, defaults: { duration: 5, ratio: '16:9' }, ratios: ['16:9'], durations: [5],
        resolutions: [{ value: '720p', durations: [5, 6] }, { value: '1080p', durations: [5] }] },
    ]);
    expect(paidCalls()).toEqual([]);
  });

  it('stages the ordered start and end frames and sends a six-second 720p take with only provider handles', async () => {
    const body = { ...clip, startFrame: 'start.png', endFrame: 'end.png', duration: 6, resolution: '720p', ratio: '9:16', audio: true };
    expect(await post('generate', body)).toMatchObject({ status: 202, body: { id: task.id, kind: 'video' } });
    expect(mocks.uploadImages).toHaveBeenCalledExactlyOnceWith(mocks, [
      expect.objectContaining({ filename: 'start.png', mimeType: 'image/png' }),
      expect.objectContaining({ filename: 'end.png', mimeType: 'image/png' }),
    ], expect.any(Function));
    expect(paidCalls()).toEqual([['generate_video', {
      ...sent, duration: 6, ratio: '9:16', resolution: '720p', generateAudio: true,
      startFrame: { uri: staged[0] }, endFrame: { uri: staged[1] },
    }]]);
    expect(JSON.stringify(paidCalls())).not.toContain(PATHS.images);
  });

  it('sends a start-only take on a model that advertises a start frame only', async () => {
    const body = { kind: 'video', model: startOnly.id, prompt: clip.prompt, startFrame: 'start.png', duration: 5 };
    mocks.uploadImages.mockResolvedValue([staged[0]]);
    expect((await post('generate', body)).status).toBe(202);
    expect(paidCalls()).toEqual([['generate_video', { ...sent, model: startOnly.id, duration: 5, ratio: '16:9', startFrame: { uri: staged[0] } }]]);
  });

  it('keeps legacy requests unchanged: a five-second 16:9 text take', async () => {
    expect((await post('generate', clip)).status).toBe(202);
    expect(paidCalls()).toEqual([['generate_video', { ...sent, duration: 5, ratio: '16:9' }]]);
    expect(mocks.uploadImages).not.toHaveBeenCalled();
  });

  it('previews the exact prompt and settings without uploading or generating', async () => {
    const body = { ...clip, startFrame: 'start.png', endFrame: 'end.png', duration: 6, resolution: '720p', ratio: '9:16' };
    expect(await post('preview', body)).toMatchObject({ status: 200, body: {
      model: twoFrame.id, prompt: clip.prompt, settings: { duration: 6, ratio: '9:16', resolution: '720p', audio: false },
      frames: [{ role: 'start', filename: 'start.png' }, { role: 'end', filename: 'end.png' }],
    } });
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('shows a credit estimate only from an advertised estimate tool, and never calls a dry-run tool', async () => {
    const body = { ...clip, duration: 6, resolution: '720p' };
    const base = await mocks.listTools();
    mocks.listTools.mockResolvedValue([...base, tool('dry_run_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution'])]);
    expect((await post('preview', body)).body.credits).toBeNull();
    mocks.listTools.mockResolvedValue([...base, tool('estimate_credits', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution'])]);
    const call = mocks.call.getMockImplementation();
    mocks.call.mockImplementation(async (name, args) => name === 'estimate_credits'
      ? { structuredContent: { credits: 42 } } : call(name, args));
    expect((await post('preview', body)).body.credits).toBe(42);
    expect(paidCalls()).toEqual([]);
  });

  it.each([
    ['an invalid duration for the resolution', { duration: 6, resolution: '1080p' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a duration the model does not list', { duration: 9 }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a resolution the model does not list', { resolution: '4k' }, 'VALIDATION_ERROR'],
    ['a resolution the tool does not accept', { resolution: '480p' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a fractional duration', { duration: 5.5 }, 'VALIDATION_ERROR'],
    ['an end frame without a start frame', { endFrame: 'end.png' }, 'VALIDATION_ERROR'],
    ['the same still as both frames', { startFrame: 'start.png', endFrame: 'start.png' }, 'VALIDATION_ERROR'],
    ['an end frame on a start-only model', { model: startOnly.id, startFrame: 'start.png', endFrame: 'end.png' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a start frame on a text-only model', { model: textOnly.id, startFrame: 'start.png' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['generated audio on a model without it', { model: startOnly.id, audio: true }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a text-only ratio with a frame', { startFrame: 'start.png', ratio: '4:3' }, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE'],
    ['a missing gallery frame', { startFrame: 'removed.png' }, 'RUNWAY_CREATIVE_REFERENCE'],
    ['a path instead of a gallery filename', { startFrame: '../settings/runway.png' }, 'VALIDATION_ERROR'],
    ['a URL instead of a gallery filename', { startFrame: 'https://example.test/frame.png' }, 'VALIDATION_ERROR'],
  ])('refuses %s before uploading or generating', async (_name, change, code) => {
    for (const action of ['generate', 'preview']) {
      expect(await post(action, { ...clip, ...change })).toMatchObject({ status: 400, body: { code } });
    }
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('refuses a frame type Runway cannot stage before uploading', async () => {
    const tools = clipTools();
    tools.find(item => item.name === 'init_upload').inputSchema.properties.mimeType = { type: 'string', enum: ['image/jpeg'] };
    mocks.listTools.mockResolvedValue(tools);
    expect(await post('generate', { ...clip, startFrame: 'start.png' }))
      .toMatchObject({ status: 400, body: { code: 'RUNWAY_CREATIVE_REFERENCE' } });
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('accepts a bare-string frame field when the tool declares one', async () => {
    const tools = clipTools();
    Object.assign(tools[0].inputSchema.properties, { startFrame: { type: 'string' } });
    mocks.listTools.mockResolvedValue(tools);
    mocks.uploadImages.mockResolvedValue([staged[0]]);
    expect((await post('generate', { ...clip, startFrame: 'start.png' })).status).toBe(202);
    expect(paidCalls()[0][1].startFrame).toBe(staged[0]);
  });

  it('saves the original prompt, model, settings and frame filenames with the imported clip, retrying by task ID', async () => {
    mocks.call.mockResolvedValue({ structuredContent: { kind: 'video', taskId: task.id, url: 'https://media.runwayml.com/clip.mp4' } });
    mocks.download.mockResolvedValue({ buffer: Buffer.from('synthetic') });
    mocks.saveVideo.mockResolvedValue({ id: 'upload-clip' });
    const selections = { prompt: clip.prompt, model: twoFrame.id, ratio: '9:16', duration: 6, resolution: '720p', audio: true, startFrame: 'start.png', endFrame: 'end.png' };
    expect(await post('import', { ...task, ...selections })).toMatchObject({ status: 200, body: { key: 'video:upload-clip' } });
    expect(mocks.saveVideo).toHaveBeenCalledExactlyOnceWith(Buffer.from('synthetic'), 'Runway Creative', clip.prompt, {
      modelId: `runway-creative:${twoFrame.id}`, aspectRatio: '9:16', duration: 6, resolution: '720p', generatedAudio: true,
      sourceImageFile: 'start.png', lastImageFile: 'end.png',
    });
    expect(mocks.call.mock.calls.every(([name]) => name === 'get_task')).toBe(true);
    expect(mocks.uploadImages).not.toHaveBeenCalled();
  });
});

describe('Runway Creative preview across image, video, and audio', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/video-gen/runway-creative', runwayCreative);
  app.use(errorMiddleware);
  const post = (path, body) => request(app).post(`/api/video-gen/runway-creative/${path}`).send(body);
  const paidCalls = () => mocks.call.mock.calls.filter(([name]) => ['generate_image', 'generate_video', 'generate_speech'].includes(name));
  const stillRow = { id: 'seedream-5-pro', name: 'Seedream 5.0 Pro', modality: 'image', tool: 'generate_image', operations: ['generate'], inputs: ['text', 'image'], availability: 'available' };
  const audioRow = { id: 'seed-audio-1.5', name: 'Seed Audio 1.5', modality: 'audio', tool: 'generate_speech', operations: ['generate'], inputs: ['text', 'video'], availability: 'available' };
  const clipRow = { id: 'veo-3', name: 'Veo 3', modality: 'video', tool: 'generate_video', operations: ['generate'], inputs: ['text'], availability: 'available' };

  const allTools = () => [
    tool('list_models', ['modality', 'query']),
    tool('get_model', ['model']),
    tool('get_task', ['id']),
    tool('init_upload', ['filename', 'fileSize', 'mimeType', 'rationale']),
    { name: 'complete_upload', inputSchema: { type: 'object', required: ['uploadId', 'filename', 'mimeType', 'rationale', 'parts'], properties: {
      uploadId: { type: 'string' }, filename: { type: 'string' }, mimeType: { type: 'string' }, rationale: { type: 'string' },
      parts: { type: 'array', items: { type: 'object', required: ['partNumber', 'etag'], properties: { partNumber: { type: 'integer' }, etag: { type: 'string' } } } },
    } } },
    { name: 'generate_image', inputSchema: { type: 'object', required: ['promptText', 'model', 'count', 'rationale'], properties: {
      promptText: { type: 'string' }, model: { type: 'string' }, count: { type: 'integer' }, rationale: { type: 'string' },
      ratio: { type: 'string', enum: ['16:9', '1:1'] },
      referenceImages: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', required: ['uri'], properties: { uri: { type: 'string' } } } },
    } } },
    { name: 'generate_video', inputSchema: { type: 'object', required: ['promptText', 'model', 'duration', 'ratio', 'rationale'], properties: {
      promptText: { type: 'string' }, model: { type: 'string' }, duration: { type: 'integer' }, ratio: { type: 'string' }, rationale: { type: 'string' },
    } } },
    { name: 'generate_speech', inputSchema: { type: 'object', required: ['text', 'model', 'rationale'], properties: {
      text: { type: 'string' }, model: { type: 'string' }, rationale: { type: 'string' },
      seedAudio: { type: 'object', additionalProperties: false, properties: {
        referenceVideo: { type: 'object', additionalProperties: false, properties: {
          taskId: { type: 'string' }, url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 4, maximum: 360 },
        } },
      } },
    } } },
    { name: CREATIVE_ESTIMATE_TOOLS[0], inputSchema: { type: 'object', required: ['model', 'rationale'], properties: {
      model: { type: 'string' }, rationale: { type: 'string' }, promptText: { type: 'string' }, text: { type: 'string' },
      count: { type: 'integer' }, ratio: { type: 'string' }, duration: { type: 'integer' },
      seedAudio: { type: 'object', additionalProperties: false, properties: {
        referenceVideo: { type: 'object', additionalProperties: false, properties: {
          taskId: { type: 'string' }, url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 4, maximum: 360 },
        } },
      } },
    } } },
  ];

  const detailOf = (model) => {
    if (model === stillRow.id) return { ...stillRow, settings: { count: { values: [1] }, ratio: { values: ['16:9', '1:1'] }, referenceImages: { min: 1, max: 4 } } };
    if (model === audioRow.id) return { ...audioRow, settings: { text: { maxLength: 8000 }, seedAudio: true } };
    return { ...clipRow, settings: { duration: { values: [5, 10] }, ratio: { values: ['16:9'] } } };
  };

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

  beforeEach(async () => {
    mocks.listTools.mockResolvedValue(allTools());
    mocks.call.mockImplementation(async (name, args) => {
      if (name === 'list_models') return { structuredContent: { ...fresh, models: [stillRow, audioRow, clipRow] } };
      if (name === 'get_model') return { structuredContent: { ...fresh, model: detailOf(args.model) } };
      if (name === 'get_task') return { structuredContent: { taskId: args.id, kind: 'video', status: 'SUCCEEDED', url: 'https://media.runwayml.com/ref.mp4', meta: { duration: 10 } } };
      if (name === CREATIVE_ESTIMATE_TOOLS[0]) return { structuredContent: { credits: 15 } };
      if (name === 'generate_speech') return { structuredContent: { kind: 'task_pending', taskId: 'task-audio-0001' } };
      return { structuredContent: { taskId: 'task-media-0001' } };
    });
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'ref.png'), PNG);
  });

  it('previews image and audio requests (including uploaded-video note) matching the response contract', async () => {
    const imgRes = await post('preview', { kind: 'image', model: stillRow.id, prompt: 'A sunlit pier', ratio: '16:9', referenceImages: ['ref.png'] });
    expect(imgRes.status).toBe(200);
    expect(runwayCreativePreviewResponseSchema.safeParse(imgRes.body).success).toBe(true);
    expect(imgRes.body).toEqual({
      kind: 'image', credits: 15, model: stillRow.id, prompt: 'A sunlit pier',
      settings: { count: 1, ratio: '16:9' }, referenceImages: ['ref.png'],
    });

    const voiceRes = await post('preview', { kind: 'audio', model: audioRow.id, prompt: 'Welcome aboard.' });
    expect(voiceRes.status).toBe(200);
    expect(runwayCreativePreviewResponseSchema.safeParse(voiceRes.body).success).toBe(true);
    expect(voiceRes.body).toEqual({
      kind: 'audio', credits: 15, model: audioRow.id, prompt: 'Welcome aboard.',
      settings: { mode: 'voice' },
    });

    const uploadRes = await post('preview', { kind: 'audio', model: audioRow.id, prompt: 'Warm strings', uploadedReference: true });
    expect(uploadRes.status).toBe(200);
    expect(runwayCreativePreviewResponseSchema.safeParse(uploadRes.body).success).toBe(true);
    expect(uploadRes.body).toEqual({
      kind: 'audio', credits: 15, model: audioRow.id, prompt: 'Warm strings',
      settings: { mode: 'soundtrack', uploadedReference: true, note: 'plus the uploaded reference video' },
    });

    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);
  });

  it('quotes Creative and motion requests with the same estimator when it omits rationale', async () => {
    const liveTools = allTools();
    const generation = liveTools.find(item => item.name === 'generate_video').inputSchema;
    const estimator = liveTools.find(item => item.name === CREATIVE_ESTIMATE_TOOLS[0]).inputSchema;
    delete estimator.properties.rationale;
    estimator.required = ['model'];
    const references = liveTools.find(item => item.name === 'generate_image').inputSchema.properties.referenceImages;
    const referenceVideo = { type: 'object', additionalProperties: false, properties: {
      url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 2, maximum: 20 },
    } };
    Object.assign(generation.properties, { referenceVideo, referenceImages: references });
    Object.assign(estimator.properties, { referenceVideo, referenceImages: references });
    const upload = liveTools.find(item => item.name === 'init_upload').inputSchema.properties;
    upload.fileSize.maximum = 8 * 1024 * 1024;
    upload.mimeType.enum = ['video/mp4', 'image/png'];
    mocks.listTools.mockResolvedValue(liveTools);
    const motionRow = { ...clipRow, inputs: ['text', 'video', 'image'] };
    const motionSettings = { ...detailOf(clipRow.id).settings, referenceImages: { min: 2, max: 6 } };
    const call = mocks.call.getMockImplementation();
    mocks.call.mockImplementation((name, args) => {
      if (name === 'list_models') return { structuredContent: { ...fresh, models: [motionRow, stillRow, audioRow] } };
      if (name === 'get_model' && args.model === clipRow.id) return { structuredContent: { ...fresh, model: { ...motionRow, settings: motionSettings } } };
      return call(name, args);
    });

    const { models } = await inspectRunwayCreative();
    expect(models.audio[0].videoReference.maxBytes).toBe(upload.fileSize.maximum);
    expect(models.image[0].references).toEqual({ min: 1, max: 4, mimeTypes: ['image/png'] });
    await expect(inspectMotionReference()).resolves.toMatchObject({ models: [{
      video: { maxBytes: upload.fileSize.maximum }, images: { min: 2, max: 4, mimeTypes: ['image/png'] },
    }] });

    const body = { kind: 'video', model: clipRow.id, prompt: 'Waves at dusk' };
    expect(await post('preview', body)).toMatchObject({ status: 200, body: { credits: 15 } });
    expect(await post('generate', body)).toMatchObject({ status: 202 });
    await expect(previewMotionReference({
      model: clipRow.id, prompts: { tagged: body.prompt, plain: body.prompt }, duration: 5, ratio: '16:9',
      video: { durationSeconds: 5, size: 1000 },
      images: [{ mimeType: 'image/png' }, { mimeType: 'image/png' }],
    })).resolves.toMatchObject({ credits: 15 });

    const quotes = mocks.call.mock.calls.filter(([name]) => name === CREATIVE_ESTIMATE_TOOLS[0]).map(([, args]) => args);
    expect(quotes).toHaveLength(3);
    for (const args of quotes) expect(args).not.toHaveProperty('rationale');
    expect(quotes[2]).toMatchObject({ referenceVideo: { durationSeconds: 5 }, referenceImages: [{ uri: expect.any(String) }, { uri: expect.any(String) }] });
  });

  it('surfaces an estimator reconnect before generation', async () => {
    const call = mocks.call.getMockImplementation();
    mocks.call.mockImplementation((name, args) => {
      if (name === CREATIVE_ESTIMATE_TOOLS[0]) throw Object.assign(new Error('Reconnect Runway'), { code: 'RUNWAY_CREATIVE_RECONNECT', status: 401 });
      return call(name, args);
    });
    expect(await post('generate', { kind: 'video', model: clipRow.id, prompt: 'Waves at dusk' }))
      .toMatchObject({ status: 401, body: { code: 'RUNWAY_CREATIVE_RECONNECT' } });
    expect(paidCalls()).toEqual([]);
  });

  it.each([
    ['image', { kind: 'image', model: stillRow.id, prompt: 'A red boat', ratio: '16:9' }, 'generate_image'],
    ['video', { kind: 'video', model: clipRow.id, prompt: 'Waves at dusk', duration: 10 }, 'generate_video'],
    ['audio', { kind: 'audio', model: audioRow.id, prompt: 'Soft rain', referenceTaskId: 'task-video-0001' }, 'generate_speech'],
  ])('verifies the exact same arguments in Preview as Generate sends for %s', async (_kind, body, generateTool) => {
    expect((await post('preview', body)).status).toBe(200);
    const previewArgs = mocks.call.mock.calls.find(([name]) => name === CREATIVE_ESTIMATE_TOOLS[0])?.[1];
    mocks.call.mockClear();

    expect((await post('generate', body)).status).toBe(202);
    const generateArgs = mocks.call.mock.calls.find(([name]) => name === generateTool)?.[1];
    expect(previewArgs).toEqual(generateArgs);
  });

  const wrappedEstimator = (methods = ['generate_image', 'generate_video'], args = { type: 'object', additionalProperties: true }) => ({
    name: 'estimate_cost', inputSchema: { type: 'object', additionalProperties: false, required: ['tool', 'arguments'], properties: {
      tool: { type: 'string', enum: methods }, arguments: args,
    } },
  });
  // Replaces the flat estimator; `reply` answers `estimate_cost`.
  const wrapped = (estimator = wrappedEstimator(), reply = () => ({ structuredContent: { credits: 15 } })) => {
    mocks.listTools.mockResolvedValue([...allTools().filter(item => !CREATIVE_ESTIMATE_TOOLS.includes(item.name)), ...(estimator ? [estimator] : [])]);
    const call = mocks.call.getMockImplementation();
    mocks.call.mockImplementation(async (name, args) => (name === 'estimate_cost' ? reply() : call(name, args)));
  };
  const quotes = () => mocks.call.mock.calls.filter(([name]) => name === 'estimate_cost').map(([, args]) => args);
  const clip = { kind: 'video', model: clipRow.id, prompt: 'Waves at dusk', duration: 10 };

  it.each([
    ['image', { kind: 'image', model: stillRow.id, prompt: 'A red boat', ratio: '16:9', referenceImages: ['ref.png'] }, 'generate_image',
      { model: stillRow.id, promptText: 'A red boat', count: 1, ratio: '16:9' }],
    ['video', clip, 'generate_video', { model: clipRow.id, promptText: 'Waves at dusk', duration: 10, ratio: '16:9' }],
  ])('wraps the %s request for a nested estimator, pricing preview and submission alike', async (_kind, body, method, priced) => {
    wrapped();
    mocks.uploadImages.mockResolvedValue(['https://media.runwayml.com/staged.png']);

    expect(await post('preview', body)).toMatchObject({ status: 200, body: { credits: 15 } });
    expect(quotes()).toEqual([{ tool: method, arguments: priced }]);
    expect(mocks.uploadImages).not.toHaveBeenCalled();
    expect(paidCalls()).toEqual([]);

    expect((await post('generate', body)).status).toBe(202);
    expect(quotes()[1]).toEqual(quotes()[0]);
    expect((await request(app).get('/api/video-gen/runway-creative/status')).body.credits).toMatchObject({ used: 15, unquoted: 0 });
  });

  it('sends rationale only where the nested schema declares it', async () => {
    const field = { type: 'string' };
    wrapped(wrappedEstimator(undefined, { type: 'object', required: ['model', 'rationale'], properties: {
      model: field, promptText: field, ratio: field, duration: { type: 'integer' }, rationale: field,
    } }));
    expect((await post('preview', clip)).body.credits).toBe(15);
    expect(quotes()[0].arguments).toHaveProperty('rationale');
    expect(quotes()[0]).not.toHaveProperty('rationale');
  });

  it('keeps a quoted zero distinct from an unknown quote', async () => {
    wrapped(undefined, () => ({ structuredContent: { credits: 0 } }));
    const { body } = await post('preview', clip);
    expect(body.credits).toBe(0);
    expect(body).not.toHaveProperty('creditsReason');
  });

  const declined = () => { throw Object.assign(new Error('Runway said: this model cannot be estimated.'), { refused: true }); };
  it.each([
    ['declines the input', undefined, declined, /cannot be estimated/, 1],
    ['fails in transport', undefined, () => { throw new Error('socket closed'); }, /did not complete/, 1],
    ['replies without a quote', undefined, () => ({ structuredContent: { message: 'Model not priced' } }), /without a confirmed.*Model not priced/, 1],
    ['does not advertise the method', wrappedEstimator(['generate_speech']), undefined, /did not advertise/, 0],
    ['requires a field PortOS does not know', { name: 'estimate_cost', inputSchema: { ...wrappedEstimator().inputSchema, required: ['tool', 'arguments', 'account'] } }, undefined, /did not advertise/, 0],
    ['declares arguments that lack a priced field', wrappedEstimator(undefined, { type: 'object', properties: { model: { type: 'string' } } }), undefined, /did not advertise/, 0],
    ['has no estimator', null, undefined, /did not advertise/, 0],
  ])('leaves the quote unknown, with a reason, when the estimator %s', async (_label, estimator, reply, reason, calls) => {
    wrapped(estimator, reply);
    const response = await post('preview', clip);
    expect(response).toMatchObject({ status: 200, body: { credits: null } });
    expect(response.body.creditsReason).toMatch(reason);
    expect(runwayCreativePreviewResponseSchema.safeParse(response.body).success).toBe(true);
    expect(quotes()).toHaveLength(calls);
    expect(paidCalls()).toEqual([]);
  });

  it('surfaces a nested estimator reconnect from preview and submission', async () => {
    wrapped(undefined, () => { throw Object.assign(new Error('Reconnect Runway'), { code: 'RUNWAY_CREATIVE_RECONNECT', status: 409 }); });
    for (const action of ['preview', 'generate']) {
      expect(await post(action, clip)).toMatchObject({ status: 409, body: { code: 'RUNWAY_CREATIVE_RECONNECT' } });
    }
    expect(paidCalls()).toEqual([]);
  });
});

describe('Runway Creative mixed catalog with optional audio and unsupported detail shapes', () => {
  const post = (action, body = {}) => request(creativeApp()).post(`/api/video-gen/runway-creative/${action}`).send(body);
  const seedAudio = { id: 'seed-audio-1.5', name: 'Seed Audio 1.5', modality: 'audio', tool: 'generate_speech', operations: ['generate'], inputs: ['text', 'image', 'audio', 'video'], availability: 'available' };
  const seedance = { ...videoModel, id: 'seedance-2.5', name: 'Seedance 2.5', inputs: ['text'] };
  const unknownAudio = { ...seedance, id: 'seedance-2.5-unknown', name: 'Seedance unknown' };
  const broken = { ...videoModel, id: 'broken-clip', name: 'Broken clip', inputs: ['text'] };
  const speech = {
    name: 'generate_speech', inputSchema: { type: 'object', additionalProperties: false, properties: {
      model: { type: 'string' }, text: { type: 'string' }, rationale: { type: 'string' },
      seedAudio: { type: 'object', additionalProperties: false, properties: { referenceVideo: { type: 'object', additionalProperties: false, properties: {
        taskId: { type: 'string' }, url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 4, maximum: 360 },
      } } } },
    } },
  };
  const complete = tool('complete_upload', ['filename', 'mimeType', 'uploadId', 'rationale']);
  complete.inputSchema.properties.parts = { type: 'array', items: { type: 'object', properties: { partNumber: { type: 'number' }, etag: { type: 'string' } } } };
  const clipSettings = { duration: { min: 2, max: 10 }, ratio: { values: ['16:9'], textToVideo: ['16:9'] }, resolution: { values: ['720p'] } };
  const generateVideo = withAudio => {
    const entry = tool('generate_video', ['promptText', 'model', 'rationale', 'duration', 'ratio', 'resolution']);
    if (withAudio) entry.inputSchema.properties.generateAudio = { type: 'boolean' };
    return entry;
  };
  const arrange = ({ withAudio = true, brokenSettings = { duration: 'banana' } } = {}) => {
    mocks.listTools.mockResolvedValue([generateVideo(withAudio), speech, tool('init_upload', ['filename', 'mimeType', 'fileSize', 'rationale']), complete,
      tool('get_task', ['id']), tool('list_models', ['modality', 'query']), tool('get_model', ['model'])]);
    advertise([seedance, unknownAudio, broken, seedAudio], { details: {
      [seedance.id]: { settings: { ...clipSettings, generateAudio: 'optional' } },
      [unknownAudio.id]: { settings: { ...clipSettings, generateAudio: 'sometimes' } },
      [broken.id]: { settings: brokenSettings },
      [seedAudio.id]: { settings: { text: true, seedAudio: true } },
    } });
  };

  it('keeps Seed Audio and optional-audio Seedance available beside a model with an unsupported detail shape, without charging', async () => {
    arrange();
    const { body } = await post('models');
    expect(body.models.audio).toEqual([expect.objectContaining({ id: seedAudio.id, videoReference: expect.objectContaining({ localUpload: true }) })]);
    expect(body.models.video).toEqual([
      expect.objectContaining({ id: seedance.id, audio: true }),
      expect.not.objectContaining({ audio: true }),
    ]);
    expect(body.models.video.map(item => item.id)).toEqual([seedance.id, unknownAudio.id]);
    const entries = Object.fromEntries(body.catalog.entries.map(entry => [entry.id, entry]));
    expect(entries[broken.id]).toMatchObject({ canSubmit: false, unavailableReason: expect.any(String) });
    expect(entries[seedAudio.id]).toMatchObject({ canSubmit: true });
    expect(entries[seedAudio.id]).not.toHaveProperty('unavailableReason');
    expect(paidCalls()).toEqual([]);
    // Film previews discover through this same inspection and need only the Seed Audio reference upload.
    expect((await inspectRunwayCreative()).models.audio.find(item => item.id === seedAudio.id)).toMatchObject({ videoReference: { localUpload: true } });
  });

  it('exposes the audio toggle for the optional string only when the generate tool accepts the boolean', async () => {
    arrange({ withAudio: false });
    const { body } = await post('models');
    expect(body.models.video.some(item => item.audio)).toBe(false);
    arrange();
    expect((await post('preview', { ...video, model: seedance.id, audio: true })).status).toBe(200);
    expect((await post('preview', { ...video, model: unknownAudio.id, audio: true })).status).toBe(400);
    expect(paidCalls()).toEqual([]);
  });

  it('still fails hard for transport, identity and freshness problems and never logs the raw response', async () => {
    arrange();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const impl = mocks.call.getMockImplementation();
    mocks.call.mockImplementation(async (name, args) => {
      const result = await impl(name, args);
      if (name === 'get_model' && args.model === broken.id) result.structuredContent.model.id = 'someone-else';
      return result;
    });
    expect((await post('models')).status).toBe(502);
    mocks.call.mockImplementation(async (name, args) => {
      if (name === 'get_model' && args.model === broken.id) throw new Error('transport down');
      return impl(name, args);
    });
    expect((await post('models')).status).toBeGreaterThanOrEqual(500);
    mocks.call.mockImplementation(async (name, args) => {
      const result = await impl(name, args);
      if (name === 'get_model' && args.model === broken.id) result.structuredContent.availabilityFreshness = 'unknown';
      return result;
    });
    expect((await post('models')).status).toBe(502);
    expect(JSON.stringify(log.mock.calls)).not.toContain('banana');
    log.mockRestore();
  });

  it('refuses a submission to the model whose detail cannot be represented, before any paid call', async () => {
    arrange();
    expect((await post('generate', { ...video, model: broken.id })).status).toBe(502);
    expect(paidCalls()).toEqual([]);
  });
});

describe('Runway Creative workspace credits', () => {
  const app = () => request(creativeApp());
  const post = (action, body) => app().post(`/api/video-gen/runway-creative/${action}`).send(body);
  const usage = async () => (await app().get('/api/video-gen/runway-creative/status')).body.credits;
  const finished = { structuredContent: { kind: 'video', taskId: task.id, url: 'https://media.runwayml.com/cut.mp4' } };

  // `quote: null` advertises no estimator, as a workspace that cannot price a request does.
  async function workspace({ quote = 40, generate, taskReply = finished } = {}) {
    const tools = await mocks.listTools();
    if (quote !== null) mocks.listTools.mockResolvedValue([...tools, tool('estimate_credits', ['promptText', 'model', 'rationale', 'duration', 'ratio'])]);
    const run = mocks.call.getMockImplementation();
    mocks.call.mockImplementation(async (name, args) => {
      if (name === 'estimate_credits') return { structuredContent: { credits: quote } };
      if (name === 'generate_video' && generate) return generate();
      if (name === 'get_task') return taskReply;
      return run(name, args);
    });
  }

  beforeEach(async () => {
    mocks.download.mockResolvedValue({ buffer: Buffer.from('clip') });
    mocks.saveVideo.mockResolvedValue({ id: 'upload-123', filename: 'upload-123.mp4' });
  });

  it('records the quote at submit and keeps it on the imported Media History clip', async () => {
    await workspace();
    expect((await post('generate', video)).status).toBe(202);
    expect(await usage()).toMatchObject({ used: 40, count: 1, refunded: 0, unquoted: 0, recent: [{ status: 'submitted', credits: 40, model: video.model }] });

    expect((await post('task', task)).body).toEqual({ status: 'ready' });
    expect((await post('import', task)).status).toBe(200);
    expect(mocks.saveVideo.mock.calls[0][3]).toMatchObject({ runwayCredits: 40 });
    expect(await usage()).toMatchObject({ used: 40, count: 1, recent: [{ status: 'succeeded', credits: 40 }] });
  });

  it('shows a task Runway failed as refunded, at zero credits', async () => {
    await workspace({ taskReply: { structuredContent: { taskId: task.id, status: 'FAILED' } } });
    await post('generate', video);
    expect((await post('task', task)).body).toEqual({ status: 'failed' });
    expect(await usage()).toMatchObject({ used: 0, count: 0, refunded: 1, recent: [{ status: 'refunded', credits: 0 }] });
  });

  it.each([
    ['refused', true, { refunded: 1, unconfirmed: 0 }],
    ['of unknown outcome', false, { refunded: 0, unconfirmed: 1 }],
  ])('counts no credits for a submission %s', async (_label, refused, counts) => {
    await workspace({ generate: () => { throw Object.assign(new Error('No task'), { status: 502, refused }); } });
    expect((await post('generate', video)).status).toBe(502);
    expect(await usage()).toMatchObject({ used: 0, count: 0, ...counts });
  });

  it('holds the quote as unconfirmed while the paid call is out, so a lost process still leaves a trace', async () => {
    let during;
    await workspace({ generate: async () => { during = await usage(); return { structuredContent: { taskId: task.id } }; } });
    await post('generate', video);
    expect(during).toMatchObject({ used: 0, unconfirmed: 1 });
    expect(await usage()).toMatchObject({ used: 40, count: 1, unconfirmed: 0 });
  });

  it('still imports a result and reports the connection when the credit ledger cannot be read', async () => {
    await workspace();
    await writeFile(join(PATHS.data, 'music-video-render-spend.json'), 'not json');
    expect((await post('import', task)).status).toBe(200);
    expect(mocks.saveVideo.mock.calls[0][3]).toBeUndefined();
    expect((await app().get('/api/video-gen/runway-creative/status')).body).toEqual({ connected: true, credits: null });
  });

  it('names the task of a page generation so any browser can retrieve it, but not of a film take', async () => {
    await workspace();
    await post('generate', video);
    await submitRunwayCreative(video, { owner: 'film:test-work' });
    const [film, page] = (await usage()).recent;
    expect(page).toMatchObject({ kind: 'video', model: video.model, status: 'submitted', taskId: task.id });
    expect(film).not.toHaveProperty('taskId');
  });

  it('keeps a submission Runway did not quote as unpriced rather than free', async () => {
    await workspace({ quote: null });
    await post('generate', video);
    await post('import', task);
    expect(mocks.saveVideo.mock.calls[0][3]).toMatchObject({ runwayCredits: null });
    expect(await usage()).toMatchObject({ used: 0, count: 1, unquoted: 1, recent: [{ credits: null }] });
  });
});
