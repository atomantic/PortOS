import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findFfmpeg, probeVideoDuration, probeVideoGeometry, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { PATHS } from '../../lib/fileUtils.js';
import { stripImageMetadataPreservingOrientation } from '../../lib/image/imageClean.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { VIVIX_AVATAR_MODEL, VIVIX_FRAME_ROLE_LINE, vivixAvatarClipQuote } from '../../lib/video/vivixVideoModels.js';
import { videoGenEvents } from './events.js';
import { frameDataUriAtAspect } from './falFrameAspect.js';
import { VIVIX_API_BASE, VIVIX_POLL_INTERVAL_MS } from './vivixApi.js';

vi.mock('../../lib/fetchWithTimeout.js', async (load) => ({ ...await load(), fetchWithTimeout: vi.fn() }));
vi.mock('../../lib/image/imageClean.js', async (load) => {
  const mod = await load();
  return { ...mod, stripImageMetadataPreservingOrientation: vi.fn(mod.stripImageMetadataPreservingOrientation) };
});
vi.mock('./falFrameAspect.js', async (load) => {
  const mod = await load();
  return { ...mod, frameDataUriAtAspect: vi.fn(mod.frameDataUriAtAspect) };
});
vi.mock('../../lib/ffmpeg.js', async (load) => ({
  ...await load(),
  findFfmpeg: vi.fn(),
  generateThumbnail: vi.fn(async () => null),
  optimizeForStreaming: vi.fn(async () => {}),
  probeVideoDuration: vi.fn(),
  probeVideoGeometry: vi.fn(),
  runFfmpegProcess: vi.fn(),
  stripMediaContainerMetadata: async (from, to) => copyFile(from, to),
}));
vi.mock('./vivixModelCatalog.js', async (load) => ({ ...await load(), assertVivixCatalogModel: vi.fn() }));

const apiKey = 'example-key';
const prompt = 'A dancer turns';
const mp4 = Buffer.from('example MP4 payload');
const wav = Buffer.from('RIFF0000WAVEexample audio');
const outputUrl = 'https://cdn.example.com/takes/1/take.mp4';
const geometry = { width: 1280, height: 720, fps: 24, durationSec: 4 };
const AUDIO_SEC = 6.25;
const envelope = (data) => Response.json({ code: 0, message: 'ok', data });

// The two paid models and the requests that start and read each one.
const w12 = { submit: 'POST /v1/videos/jobs', poll: 'GET /v1/videos/jobs/job-1', status: (fields) => envelope(fields) };
const a1 = { submit: 'POST /v1/videos/generations', poll: 'GET /v1/videos/generations/video-1', status: (fields) => envelope({ items: [fields] }) };

const terminalEvents = new Map();
const onStarted = ({ generationId }) => terminalEvents.set(generationId, null);
// Emits the ID of each job that ended and the name of each request the adapter made.
const seen = new EventEmitter();
const onTerminal = (type) => (event) => {
  terminalEvents.set(event.generationId, { type, ...event });
  seen.emit(event.generationId);
};
const onCompleted = onTerminal('completed');
const onFailed = onTerminal('failed');
const waitForTerminal = async (jobId) => {
  if (!terminalEvents.get(jobId)) await once(seen, jobId);
  return terminalEvents.get(jobId);
};

let root;
let originalPaths;
let vivix;
let loadHistory;
let framePath;
let endPath;
let audioPath;
let replies;
let requests;
let uploads;
let unsettled;

const avatar = (extra = {}) => ({
  apiKey, prompt, modelId: VIVIX_AVATAR_MODEL.id, sourceImagePath: framePath, audioFilePath: audioPath,
  uploadedTempPath: framePath, uploadedTempPaths: [audioPath], ...extra,
});
const clip = (extra = {}) => ({ apiKey, prompt, sourceImagePath: framePath, uploadedTempPath: framePath, ...extra });

beforeAll(async () => {
  root = createTempDataRoot('portos-vivix-video-');
  originalPaths = { ...PATHS };
  // Rebase the real shared paths before modules capture their history/identity filenames.
  Object.assign(PATHS, makePathsProxy({ PATHS }, { dataRoot: root }).PATHS);
  vivix = await import('./vivix.js');
  ({ loadHistory } = await import('./history.js'));
  videoGenEvents.on('started', onStarted);
  videoGenEvents.on('completed', onCompleted);
  videoGenEvents.on('failed', onFailed);
});

beforeEach(async () => {
  terminalEvents.clear();
  await mkdir(PATHS.uploads, { recursive: true });
  [framePath, endPath, audioPath] = ['start.png', 'end.png', 'song.wav'].map((name) => join(PATHS.uploads, name));
  await sharp({ create: { width: 48, height: 24, channels: 3, background: '#336699' } }).png().toFile(framePath);
  await sharp({ create: { width: 24, height: 48, channels: 3, background: '#996633' } }).png().toFile(endPath);
  await writeFile(audioPath, wav);
  vi.stubEnv('VIVIX_API_KEY', '');
  requests = [];
  uploads = [];
  const upload = (kind) => async ({ body }) => {
    uploads.push(Buffer.from(await body.get('file').arrayBuffer()));
    return envelope({ url: `https://files.example.com/${kind}-${uploads.length}` });
  };
  replies = {
    'POST /v1/files/images': upload('image'),
    'POST /v1/files/audios': upload('audio'),
    [w12.submit]: () => envelope({ results: [{ job_id: 'job-1' }] }),
    [w12.poll]: () => w12.status({ status: 'succeeded', video_url: outputUrl }),
    [a1.submit]: () => envelope({ video_id: 'video-1', error_code: 0 }),
    [a1.poll]: () => a1.status({ status: 'succeeded', playback_url: outputUrl }),
    [`GET ${outputUrl}`]: () => new Response(mp4),
  };
  fetchWithTimeout.mockReset().mockImplementation(async (url, init = {}) => {
    const request = `${init.method ?? 'GET'} ${url.replace(VIVIX_API_BASE, '')}`;
    requests.push(request);
    seen.emit(request);
    if (!replies[request]) throw new Error(`Unexpected request: ${request}`);
    return replies[request](init);
  });
  findFfmpeg.mockReset().mockResolvedValue('/example/ffmpeg');
  probeVideoDuration.mockReset().mockResolvedValue(AUDIO_SEC);
  probeVideoGeometry.mockReset().mockResolvedValue(geometry);
  runFfmpegProcess.mockReset();
  frameDataUriAtAspect.mockClear();
  stripImageMetadataPreservingOrientation.mockClear();
  unsettled = vi.spyOn(maintenance, 'markCurrentUnsettled');
});

afterEach(async () => {
  try {
    // Real finalization can outlive generateVideo().
    await Promise.all([...terminalEvents.keys()].map(waitForTerminal));
    await setImmediate();
    await rm(root, { recursive: true, force: true });
  } finally {
    vi.useRealTimers();
    unsettled.mockRestore();
    vi.unstubAllEnvs();
  }
});

afterAll(() => {
  videoGenEvents.off('started', onStarted);
  videoGenEvents.off('completed', onCompleted);
  videoGenEvents.off('failed', onFailed);
  if (originalPaths) Object.assign(PATHS, originalPaths);
});

const cancel = (jobId) => {
  expect(vivix.cancel(jobId)).toBe(true);
};
const submittedBody = (submit) => JSON.parse(fetchWithTimeout.mock.calls[requests.indexOf(submit)][1].body);

it.each([
  ['without a key', () => clip({ apiKey: undefined, settings: {} }), 'VIVIX_NOT_CONFIGURED', /No Vivix API key/],
  ['for an unknown model', () => clip({ modelId: 'vivix-unknown' }), 'VALIDATION_ERROR', /is not a Vivix video model/],
  ['with an end frame beside song audio', () => clip({ lastImagePath: endPath, audioFilePath: audioPath }), 'VALIDATION_ERROR', /cannot combine an end frame/],
  ['for an avatar with an end frame', () => avatar({ lastImagePath: endPath }), 'VALIDATION_ERROR', /takes no end frame/],
  ['for an avatar with reference images', () => avatar({ referenceImagePaths: [endPath] }), 'VALIDATION_ERROR', /takes no reference images/],
  ['for avatar audio over the limit of one take', () => {
    probeVideoDuration.mockResolvedValue(VIVIX_AVATAR_MODEL.maxAudioSec + 1);
    return avatar();
  }, 'VALIDATION_ERROR', /split the shot/],
])('refuses a render %s before any request', async (_case, params, code, message) => {
  await expect(vivix.generateVideo(params())).rejects.toMatchObject({ status: 400, code, message: expect.stringMatching(message) });
  expect(requests).toEqual([]);
  expect(terminalEvents.size).toBe(0);
});

describe('a W1.2 clip', () => {
  it('sends the start frame and song as references and publishes the take', async () => {
    const job = await vivix.generateVideo(clip({ audioFilePath: audioPath, uploadedTempPaths: [audioPath] }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed', filename: job.filename });
    expect(requests).toEqual(['POST /v1/files/images', 'POST /v1/files/audios', w12.submit, w12.poll, `GET ${outputUrl}`]);
    expect(uploads[1]).toEqual(wav);
    const body = submittedBody(w12.submit);
    expect(body.jobs).toEqual([expect.objectContaining({
      prompt: `${prompt}\n${VIVIX_FRAME_ROLE_LINE}`,
      ref_images: [expect.objectContaining({ url: 'https://files.example.com/image-1' })],
      ref_audios: [{ url: 'https://files.example.com/audio-2' }],
    })]);
    expect(await loadHistory()).toEqual([expect.objectContaining({
      id: job.jobId, ...geometry, vivixJobId: 'job-1', vivixRoute: 'reference', startFrameAsReference: true,
      sentRequest: { endpoint: '/v1/videos/jobs', body },
    })]);
    expect(await readFile(join(PATHS.videos, job.filename))).toEqual(mp4);
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  // Uniquely catches a reference picture that is never uploaded or never reaches the paid request.
  it('uploads each reference picture directly without frameDataUriAtAspect or double stripping', async () => {
    const job = await vivix.generateVideo(clip({ referenceImagePaths: [endPath] }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(requests.filter((request) => request === 'POST /v1/files/images')).toHaveLength(2);
    expect(frameDataUriAtAspect).not.toHaveBeenCalled();
    expect(stripImageMetadataPreservingOrientation).toHaveBeenCalledTimes(2);
    expect(uploads[1]).toEqual(await readFile(endPath));
    expect(submittedBody(w12.submit).jobs).toEqual([expect.objectContaining({
      ref_images: [
        expect.objectContaining({ url: 'https://files.example.com/image-1' }),
        expect.objectContaining({ url: 'https://files.example.com/image-2' }),
      ],
    })]);
  });

  it('crops the start frame to the requested aspect while uploading reference pictures directly uncropped', async () => {
    const job = await vivix.generateVideo(clip({ referenceImagePaths: [endPath], frameAspect: '1:1' }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(frameDataUriAtAspect).toHaveBeenCalledExactlyOnceWith(framePath, '1:1');
    expect(await sharp(uploads[0]).metadata()).toMatchObject({ width: 24, height: 24 });
    expect(await sharp(uploads[1]).metadata()).toMatchObject({ width: 24, height: 48 });
    expect((await loadHistory())[0]).toMatchObject({
      frameConformed: { aspect: '1:1', start: { from: '48x24', to: '24x24' } },
    });
  });

  it('crops both keyframes to the project aspect before uploading them', async () => {
    const job = await vivix.generateVideo(clip({ lastImagePath: endPath, frameAspect: '1:1' }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(uploads).toHaveLength(2);
    for (const bytes of uploads) expect(await sharp(bytes).metadata()).toMatchObject({ width: 24, height: 24 });
    expect((await loadHistory())[0]).toMatchObject({
      vivixRoute: 'frame',
      frameConformed: { aspect: '1:1', start: { from: '48x24', to: '24x24' }, end: { from: '24x48', to: '24x24' } },
    });
  });

  it('fails with a clear reason when Vivix finishes without a video URL', async () => {
    replies[w12.poll] = () => w12.status({ status: 'succeeded', video_url: 'http://cdn.example.com/take.mp4' });
    const job = await vivix.generateVideo(clip());
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', error: 'Vivix finished but returned no video URL', remoteSubmittedAt: expect.any(String) });
    expect(await loadHistory()).toEqual([]);
  });
});

describe.each([
  ['W1.2', w12, clip, 'POST /v1/files/images', { status: 'failed', error: { code: 'moderation', message: 'Content rejected' } }, 'Vivix render moderation: Content rejected'],
  ['A1', a1, avatar, 'POST /v1/files/audios', { status: 'timeout', watch_error: 'No worker was free' }, 'Vivix avatar render timeout: No worker was free'],
])('%s money boundaries', (_model, api, params, lastUpload, providerFailure, reason) => {
  it('submits nothing when canceled during the last upload', async () => {
    const uploaded = Promise.withResolvers();
    replies[lastUpload] = () => uploaded.promise;
    const uploading = once(seen, lastUpload);
    const job = await vivix.generateVideo(params());
    try {
      await uploading;
      cancel(job.jobId);
    } finally {
      // The upload may finish as its cancellation arrives; the adapter must still stop before paying.
      uploaded.resolve(envelope({ url: 'https://files.example.com/late' }));
    }
    const failed = await waitForTerminal(job.jobId);
    expect(failed).toMatchObject({ type: 'failed', error: 'Canceled' });
    expect(failed).not.toHaveProperty('remoteSubmittedAt');
    expect(requests).not.toContain(api.submit);
    expect(unsettled).not.toHaveBeenCalled();
    expect(existsSync(framePath)).toBe(false);
  });

  it('stops before audio upload and paid submit when canceled during the image upload', async () => {
    const uploaded = Promise.withResolvers();
    replies['POST /v1/files/images'] = () => uploaded.promise;
    const uploading = once(seen, 'POST /v1/files/images');
    const job = await vivix.generateVideo(params({ audioFilePath: audioPath, uploadedTempPaths: [audioPath] }));
    try {
      await uploading;
      cancel(job.jobId);
    } finally {
      uploaded.resolve(envelope({ url: 'https://files.example.com/late' }));
    }
    const failed = await waitForTerminal(job.jobId);
    expect(failed).toMatchObject({ type: 'failed', error: 'Canceled' });
    expect(failed).not.toHaveProperty('remoteSubmittedAt');
    expect(requests).not.toContain('POST /v1/files/audios');
    expect(requests).not.toContain(api.submit);
    expect(unsettled).not.toHaveBeenCalled();
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('submits nothing when canceled during the audio upload', async () => {
    const uploaded = Promise.withResolvers();
    replies['POST /v1/files/audios'] = () => uploaded.promise;
    const uploading = once(seen, 'POST /v1/files/audios');
    const job = await vivix.generateVideo(params({ audioFilePath: audioPath, uploadedTempPaths: [audioPath] }));
    try {
      await uploading;
      cancel(job.jobId);
    } finally {
      uploaded.resolve(envelope({ url: 'https://files.example.com/late-audio' }));
    }
    const failed = await waitForTerminal(job.jobId);
    expect(failed).toMatchObject({ type: 'failed', error: 'Canceled' });
    expect(failed).not.toHaveProperty('remoteSubmittedAt');
    expect(requests).not.toContain(api.submit);
    expect(unsettled).not.toHaveBeenCalled();
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('records the paid submit when Vivix fails the render', async () => {
    replies[api.poll] = () => api.status(providerFailure);
    const job = await vivix.generateVideo(params());
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', error: reason, remoteSubmittedAt: expect.any(String) });
    expect(unsettled).not.toHaveBeenCalled();
    expect(existsSync(framePath)).toBe(false);
  });

  it('names the paid request when the finished video cannot be saved', async () => {
    // The request ID is the last path segment of the poll URL: job-1 for W1.2, video-1 for A1.
    const requestId = api.poll.split('/').at(-1);
    replies[`GET ${outputUrl}`] = () => new Response('gone', { status: 404 });
    const job = await vivix.generateVideo(params());
    const failed = await waitForTerminal(job.jobId);
    expect(failed).toMatchObject({ type: 'failed', remoteSubmittedAt: expect.any(String) });
    expect(failed.error).toContain(requestId);
    expect(failed.error).toContain('may be billed');
  });

  it('records the paid submit when canceled while rendering, which Vivix cannot stop', async () => {
    replies[api.poll] = () => api.status({ status: 'processing' });
    const polling = once(seen, api.poll);
    const job = await vivix.generateVideo(params());
    await polling;
    cancel(job.jobId);
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', error: 'Canceled', remoteSubmittedAt: expect.any(String) });
    expect(unsettled).toHaveBeenCalled();
  });

  it('records the paid submit when canceled during the download', async () => {
    replies[`GET ${outputUrl}`] = ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const downloading = once(seen, `GET ${outputUrl}`);
    const job = await vivix.generateVideo(params());
    await downloading;
    cancel(job.jobId);
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', error: 'Canceled', remoteSubmittedAt: expect.any(String) });
    expect(await loadHistory()).toEqual([]);
  });
});

// The song slice is staged under data/uploads and passed only as audioFilePath (not uploadedTempPaths);
// its cleanup must still run on every terminal path, while a song outside data/uploads is never deleted.
describe('an A1 avatar staged song outside uploadedTempPaths', () => {
  const stagedOnly = (extra = {}) => avatar({ uploadedTempPaths: undefined, ...extra });

  it('deletes the staged song when the take completes', async () => {
    const job = await vivix.generateVideo(stagedOnly({ lipSync: true }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('deletes the staged song when Vivix refuses the submit', async () => {
    replies[a1.submit] = () => Response.json({ code: 10010, message: 'model not enabled' }, { status: 400 });
    const job = await vivix.generateVideo(stagedOnly());
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed' });
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('deletes the staged song when canceled during the audio upload', async () => {
    const uploaded = Promise.withResolvers();
    replies['POST /v1/files/audios'] = () => uploaded.promise;
    const uploading = once(seen, 'POST /v1/files/audios');
    const job = await vivix.generateVideo(stagedOnly());
    try {
      await uploading;
      cancel(job.jobId);
    } finally {
      uploaded.resolve(envelope({ url: 'https://files.example.com/late-audio' }));
    }
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', error: 'Canceled' });
    expect(requests).not.toContain(a1.submit);
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('leaves a song that lives outside data/uploads untouched', async () => {
    const libraryAudio = join(root, 'library-song.wav');
    await writeFile(libraryAudio, wav);
    const job = await vivix.generateVideo(stagedOnly({ audioFilePath: libraryAudio }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(existsSync(libraryAudio)).toBe(true);
  });
});

// Abandoning a run marks the maintenance operation unsettled only once Vivix has accepted a job.
describe.each([['W1.2', w12, clip], ['A1', a1, avatar]])('a %s render that Vivix never accepted', (_model, api, params) => {
  const withAudio = () => ({ audioFilePath: audioPath, uploadedTempPaths: [audioPath] });
  const refused = (status, payload) => () => Response.json(payload, { status });

  it.each([
    ['an image upload is refused', 'POST /v1/files/images', refused(400, { code: 40001, message: 'file too large' })],
    ['an audio upload is refused', 'POST /v1/files/audios', refused(415, { code: 40002, message: 'unsupported format' })],
    [`the submit refused with HTTP 400`, api.submit, refused(400, { code: 10010, message: 'model not enabled' })],
    [`the submit refused with HTTP 429`, api.submit, refused(429, { code: 10008, message: 'rate limited' })],
  ])('fails without marking the run unsettled after %s', async (_case, request, reply) => {
    replies[request] = reply;
    const job = await vivix.generateVideo(params(withAudio()));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed' });
    expect(await waitForTerminal(job.jobId)).not.toHaveProperty('remoteSubmittedAt');
    expect(unsettled).not.toHaveBeenCalled();
  });

  it.each([
    ['a lost answer', () => { throw new TypeError('fetch failed'); }],
    ['an HTTP 503', refused(503, { code: 30008, message: 'capacity exhausted' })],
  ])('marks the run unsettled when the submit gives %s', async (_case, reply) => {
    replies[api.submit] = reply;
    const job = await vivix.generateVideo(params(withAudio()));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed' });
    expect(unsettled).toHaveBeenCalled();
  });

  it('marks the run unsettled when the render deadline passes after Vivix accepted it', async () => {
    replies[api.poll] = () => api.status({ status: 'processing' });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const polled = once(seen, api.poll);
    const job = await vivix.generateVideo(params());
    await polled;
    // Step the clock past the render deadline, yielding so real I/O between polls can finish.
    while (!terminalEvents.get(job.jobId)) {
      await vi.advanceTimersByTimeAsync(60_000);
      await setImmediate();
    }
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'failed', remoteSubmittedAt: expect.any(String) });
    expect(unsettled).toHaveBeenCalled();
  });
});

describe('an A1 avatar take', () => {
  it('waits for the task to appear, then publishes an MP4 with its lip-sync and credit record', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    replies[a1.poll] = () => {
      replies[a1.poll] = () => a1.status({ status: 'succeeded', playback_url: outputUrl });
      return envelope({ items: [] });
    };
    const job = await vivix.generateVideo(avatar());
    const polls = () => requests.filter((request) => request === a1.poll).length;
    while (polls() < 2) await vi.advanceTimersByTimeAsync(VIVIX_POLL_INTERVAL_MS);
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(polls()).toBe(2);
    expect(frameDataUriAtAspect).not.toHaveBeenCalled();
    expect(stripImageMetadataPreservingOrientation).toHaveBeenCalledTimes(1);
    expect(uploads[1]).toEqual(wav);
    expect(submittedBody(a1.submit)).toMatchObject({
      prompt, first_frame_image: 'https://files.example.com/image-1', audio: 'https://files.example.com/audio-2',
    });
    const quote = vivixAvatarClipQuote(AUDIO_SEC);
    expect(await loadHistory()).toEqual([expect.objectContaining({
      id: job.jobId, vivixJobId: 'video-1', vivixRoute: 'avatar', lipSync: true, duration: AUDIO_SEC,
      estimatedCredits: quote.credits, estimatedCostUsd: quote.costUsd,
    })]);
    expect(await readFile(join(PATHS.videos, job.filename))).toEqual(mp4);
    expect([framePath, audioPath].filter(existsSync)).toEqual([]);
  });

  it('crops the avatar start frame only when frameAspect is requested', async () => {
    const job = await vivix.generateVideo(avatar({ frameAspect: '1:1' }));
    expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
    expect(frameDataUriAtAspect).toHaveBeenCalledExactlyOnceWith(framePath, '1:1');
    expect(await sharp(uploads[0]).metadata()).toMatchObject({ width: 24, height: 24 });
    expect((await loadHistory())[0]).toMatchObject({
      vivixRoute: 'avatar',
      frameConformed: { aspect: '1:1', start: { from: '48x24', to: '24x24' } },
    });
  });

  describe('delivered as an HLS playlist', () => {
    const playlistUrl = 'https://cdn.example.com/takes/1/take.m3u8';
    beforeEach(() => {
      replies[a1.poll] = () => a1.status({ status: 'succeeded', playback_url: playlistUrl });
      replies[`GET ${playlistUrl}`] = () => new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n');
      replies['GET https://cdn.example.com/takes/1/segment.ts'] = () => new Response('segment bytes');
    });

    it('is saved through ffmpeg from local copies, without network protocols', async () => {
      let segment;
      runFfmpegProcess.mockImplementationOnce(async ({ args }) => {
        const playlist = args[args.indexOf('-i') + 1];
        const name = readFileSync(playlist, 'utf8').split('\n').find((line) => line && !line.startsWith('#'));
        segment = readFileSync(join(dirname(playlist), name), 'utf8');
        await writeFile(args.at(-1), mp4);
        return { ok: true };
      });
      const job = await vivix.generateVideo(avatar());
      expect(await waitForTerminal(job.jobId)).toMatchObject({ type: 'completed' });
      const [{ args }] = runFfmpegProcess.mock.calls[0];
      expect(args[args.indexOf('-protocol_whitelist') + 1].split(',')).toEqual(['file', 'crypto']);
      expect(segment).toBe('segment bytes');
      expect(await readFile(join(PATHS.videos, job.filename))).toEqual(mp4);
    });

    it('reports why ffmpeg could not save it, and that it was paid for', async () => {
      runFfmpegProcess.mockResolvedValueOnce({ ok: false, reason: 'Invalid data found' });
      const job = await vivix.generateVideo(avatar());
      expect(await waitForTerminal(job.jobId)).toMatchObject({
        type: 'failed', error: expect.stringContaining('Could not save the Vivix avatar take: Invalid data found'), remoteSubmittedAt: expect.any(String),
      });
      expect(await loadHistory()).toEqual([]);
    });
  });
});
