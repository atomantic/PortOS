// A restart loses the adapter's memory of an accepted render. Each adapter must collect it from what it saved.
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { videoGenEvents } from './events.js';
import * as fal from './fal.js';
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
  optimizeForStreaming: async () => {},
  generateThumbnail: async (_path, id) => `${id}.jpg`,
}));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../peer/peerSyncEventBus.js', () => ({ announceLocalVideoRows: () => {} }));
vi.mock('../hostedRenderRemoteDelete.js', () => ({ autoDeleteHostedCopy: async () => false }));
vi.mock('../runwayModelCatalog.js', () => ({ assertRunwayCatalogModel: async () => {} }));
vi.mock('./vivixModelCatalog.js', () => ({ assertVivixCatalogModel: async () => {} }));

const CLIP = 'https://cdn.example.com/clip.mp4';
const operation = 'projects/example/locations/us-central1/operations/op-1';
// Each provider's answers to the paid submit and to a status or result read.
const PROVIDERS = {
  fal: {
    adapter: fal, submit: /^https:\/\/queue\.fal\.run\/[^?]*text-to-video$/, id: 'req-1', idField: 'falRequestId',
    submitted: { request_id: 'req-1' }, read: { status: 'COMPLETED', video: { url: CLIP } },
  },
  runway: {
    adapter: runway, params: { modelId: 'gen4.5' }, submit: /\/v1\/text_to_video$/, id: 'task-1', idField: 'runwayTaskId',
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
};
const settings = { videoGen: {
  google: { apiKey: 'example-key', projectId: 'example-project' },
  ...Object.fromEntries(['fal', 'runway', 'higgsfield', 'vivix'].map((id) => [id, { apiKey: 'example-key' }])),
} };

let events;
const listen = (type) => (event) => events.push({ type, ...event });
const listeners = ['submitted', 'completed', 'failed'].map((type) => [type, listen(type)]);
beforeEach(() => {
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
  const params = { jobId, settings, prompt: 'A dancer turns', ...provider.params };
  const submits = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === CLIP) return new Response('clip');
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
  expect(first[provider.idField]).toBe(provider.id);

  // The queue saves the request as JSON; everything else about the first run is gone.
  await saveHistory([]);
  events = [];
  await provider.adapter.generateVideo({ ...params, remoteRequest: JSON.parse(JSON.stringify(remoteRequest)) });
  expect(await settled()).toMatchObject({ type: 'completed', generationId: jobId });
  expect(submits).toHaveBeenCalledOnce();
  const { renderMs: _ms, renderStartedAt: _start, renderCompletedAt: _end, ...expected } = first;
  expect(await loadHistory()).toEqual([expected]);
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
