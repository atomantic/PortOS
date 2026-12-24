// A restart loses the adapter's memory of an accepted render. Each adapter must collect it from what it saved.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PATHS } from '../../lib/paths.js';
import { VIVIX_AVATAR_MODEL } from '../../lib/video/vivixVideoModels.js';
import { cleanupTempDataRoots, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { videoGenEvents } from './events.js';
import * as fal from './fal.js';
import { prepareFalExtensionOutput } from './falExtensionOutput.js';
import { sourceIdentity } from './falSourceClip.js';
import * as google from './google.js';
import * as higgsfield from './higgsfield.js';
import { loadHistory, saveHistory } from './history.js';
import * as runway from './runway.js';
import * as vivix from './vivix.js';

vi.mock('../../lib/paths.js', async (load) => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await load(), { dataRoot: () => lazyTempDataRoot('portos-hosted-video-continue-') });
});
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoGeometry: async () => ({ durationSec: 10, width: 1280, height: 720, fps: 24, numFrames: 240 }),
  probeVideoDuration: async () => 10,
  probeVideoStreamInfo: async () => ({ width: 1280, height: 720, fps: 24 }),
  stripMediaContainerMetadata: async (from, to) => copyFile(from, to),
  optimizeForStreaming: async () => {},
  generateThumbnail: async (_path, id) => `${id}.jpg`,
}));
vi.mock('./falExtensionOutput.js', async (importOriginal) => ({ prepareFalExtensionOutput: vi.fn((await importOriginal()).prepareFalExtensionOutput) }));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../peer/peerSyncEventBus.js', () => ({ announceLocalVideoRows: () => {} }));
vi.mock('../hostedRenderRemoteDelete.js', () => ({ autoDeleteHostedCopy: async () => false }));
vi.mock('../runwayModelCatalog.js', () => ({ assertRunwayCatalogModel: async () => {} }));
vi.mock('./vivixModelCatalog.js', () => ({ assertVivixCatalogModel: async () => {} }));

const CLIP = 'https://cdn.example.com/clip.mp4';
const operation = 'projects/example/locations/us-central1/operations/op-1';
const writeInput = async (path, bytes) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return path;
};
// Each provider's answers to the paid submit and to a status or result read.
const PROVIDERS = {
  fal: {
    adapter: fal, submit: /^https:\/\/queue\.fal\.run\/[^?]*text-to-video$/, id: 'req-1', idField: 'falRequestId',
    submitted: { request_id: 'req-1' }, read: { status: 'COMPLETED', video: { url: CLIP } },
  },
  runway: {
    adapter: runway, params: () => ({ modelId: 'gen4.5' }), submit: /\/v1\/text_to_video$/, id: 'task-1', idField: 'runwayTaskId',
    submitted: { id: 'task-1' }, read: { status: 'SUCCEEDED', output: [CLIP] },
  },
  higgsfield: {
    adapter: higgsfield, submit: /higgsfield\.ai\/(?!requests)/, id: 'hf-1', idField: 'higgsfieldRequestId',
    submitted: { request_id: 'hf-1' }, read: { status: 'completed', video: { url: CLIP } },
  },
  google: {
    adapter: google, submit: /:predictLongRunning$/, id: operation, idField: 'googleOperationName',
    submitted: { name: operation }, read: { done: true, response: { videos: [{ bytesBase64Encoded: 'YQ==' }] } },
  },
  vivix: {
    adapter: vivix, submit: /\/v1\/videos\/jobs$/, id: 'vx-1', idField: 'vivixJobId',
    submitted: { code: 0, data: { results: [{ job_id: 'vx-1' }] } }, read: { code: 0, data: { status: 'succeeded', video_url: CLIP } },
  },
  // A1 has its own address for the status of a take.
  'vivix-avatar': {
    adapter: vivix, submit: /\/v1\/videos\/generations$/, id: 'generations/vx-a1', idField: 'vivixJobId', savedId: 'vx-a1',
    params: async () => ({
      modelId: VIVIX_AVATAR_MODEL.id,
      sourceImagePath: await writeInput(join(PATHS.images, 'start.png'), await sharp({ create: { width: 48, height: 24, channels: 3, background: '#336699' } }).png().toBuffer()),
      audioFilePath: await writeInput(join(PATHS.images, 'voice.wav'), 'RIFF0000WAVEexample audio'),
    }),
    upload: /\/v1\/files\//, uploaded: { code: 0, data: { url: 'https://files.example.com/input' } },
    submitted: { code: 0, data: { video_id: 'vx-a1' } }, read: { code: 0, data: { items: [{ status: 'succeeded', playback_url: CLIP }] } },
  },
  // The delivered file still holds the source clip.
  'fal-extension': {
    adapter: fal, submit: /^https:\/\/queue\.fal\.run\/bytedance\/seedance-2\.5\/reference-to-video$/, id: 'req-ext', idField: 'falRequestId',
    params: async () => {
      const sourceVideoPath = await writeInput(join(PATHS.videos, 'source.mp4'), 'source');
      prepareFalExtensionOutput.mockResolvedValueOnce().mockResolvedValueOnce();
      return {
        modelId: 'bytedance/seedance-2.5/reference-to-video', duration: 5, sourceVideoPath,
        extension: { direction: 'before', sourceFilename: 'source.mp4', sourceIdentity: sourceIdentity(await stat(sourceVideoPath)) },
      };
    },
    upload: /^https:\/\/(rest\.fal\.ai\/storage|files\.example\.com)\//, uploaded: { upload_url: 'https://files.example.com/put', file_url: 'https://files.example.com/source.mp4' },
    submitted: { request_id: 'req-ext' }, read: { status: 'COMPLETED', video: { url: CLIP } },
    verify: () => {
      const [first, continued] = prepareFalExtensionOutput.mock.calls;
      expect(first[1]).toMatchObject({ source: { durationSec: 10, width: 1280, height: 720 }, seconds: 5, direction: 'before' });
      expect(continued).toEqual([expect.any(String), first[1]]);
    },
  },
};
const settings = { videoGen: {
  google: { apiKey: 'example-key', projectId: 'example-project' },
  ...Object.fromEntries(['fal', 'runway', 'higgsfield', 'vivix'].map((id) => [id, { apiKey: 'example-key' }])),
} };

let events;
const listen = (type) => (event) => events.push({ type, ...event });
const listeners = ['submitted', 'completed', 'failed'].map((type) => [type, listen(type)]);
beforeEach(() => {
  prepareFalExtensionOutput.mockClear();
  events = [];
  for (const [type, listener] of listeners) videoGenEvents.on(type, listener);
});
afterEach(() => {
  for (const [type, listener] of listeners) videoGenEvents.off(type, listener);
  vi.unstubAllGlobals();
});
afterAll(cleanupTempDataRoots);

it.each(Object.entries(PROVIDERS))('%s collects an accepted render from its saved request without a new submit', async (name, provider) => {
  const jobId = `continue-${name}`;
  const params = { jobId, settings, prompt: 'A dancer turns', ...await provider.params?.() };
  const submits = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === CLIP) return new Response('clip');
    if (provider.upload?.test(url)) return Response.json(provider.uploaded);
    if (provider.submit.test(url)) { submits(); return Response.json(provider.submitted); }
    expect(url.includes(provider.id) || url.endsWith(':fetchPredictOperation')).toBe(true);
    return Response.json(provider.read);
  }));
  const settled = () => vi.waitFor(() => {
    const last = events.at(-1);
    expect(['completed', 'failed']).toContain(last?.type);
    return last;
  });

  await provider.adapter.generateVideo(params);
  expect(await settled()).toMatchObject({ type: 'completed', generationId: jobId });
  const { remoteRequest } = events.find(({ type }) => type === 'submitted');
  const [first] = await loadHistory();
  expect(first[provider.idField]).toBe(provider.savedId ?? provider.id);

  // The queue saves the request as JSON; everything else about the first run is gone.
  await saveHistory([]);
  events = [];
  await provider.adapter.generateVideo({ ...params, remoteRequest: JSON.parse(JSON.stringify(remoteRequest)) });
  expect(await settled()).toMatchObject({ type: 'completed', generationId: jobId });
  expect(submits).toHaveBeenCalledOnce();
  const { renderMs: _ms, renderStartedAt: _start, renderCompletedAt: _end, ...expected } = first;
  expect(await loadHistory()).toEqual([expected]);
  provider.verify?.();
});

// An accepted extension of a 10 s source by 5 s, as the queue saved it.
const extensionRequest = (id) => ({
  request: { requestId: 'req-1', statusUrl: 'https://queue.fal.run/req-1/status', responseUrl: 'https://queue.fal.run/req-1', cancelUrl: null },
  meta: { id, filename: `${id}.mp4`, duration: 5 },
  finish: { extension: { source: { durationSec: 10, width: 1280, height: 720 }, direction: 'after' } },
});
const stubFalResult = () => vi.stubGlobal('fetch', vi.fn(async (url) => (url === CLIP ? new Response('clip') : Response.json(PROVIDERS.fal.read))));

it('fal settles an extension whose file cannot be split, since the file does not change', async () => {
  stubFalResult();
  await fal.generateVideo({ jobId: 'unsplit', settings, remoteRequest: extensionRequest('unsplit') });
  const failed = await vi.waitFor(() => {
    expect(events.at(-1)).toMatchObject({ type: 'failed', error: expect.stringContaining('Could not identify the generated interval') });
    return events.at(-1);
  });
  expect(failed.error).not.toContain('does not pay for a new one');
  expect(failed).not.toHaveProperty('remoteRequestOpen');
});
