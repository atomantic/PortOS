import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { videoGenEvents } from './events.js';
import { CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import {
  DEFAULT_HOSTED_VIDEO_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_HOSTED_VIDEO_RENDER_TIMEOUT_MS,
  collectHostedVideoJob,
  parseRenderTimeoutMs,
  requireHostedApiKey,
  runHostedVideoJob,
  uploadConformedFrame,
} from './hostedVideoPipeline.js';

describe('parseRenderTimeoutMs', () => {
  it('returns positive finite numbers from env strings', () => {
    expect(parseRenderTimeoutMs('45000')).toBe(45000);
    expect(parseRenderTimeoutMs(120_000)).toBe(120_000);
  });

  it.each([undefined, null, '', '0', '-100', 'NaN', 'Infinity', 'abc'])('falls back for invalid value %p', (raw) => {
    expect(parseRenderTimeoutMs(raw)).toBe(DEFAULT_HOSTED_VIDEO_RENDER_TIMEOUT_MS);
    expect(parseRenderTimeoutMs(raw, 5000)).toBe(5000);
  });
});

describe('requireHostedApiKey', () => {
  const config = {
    resolve: (settings) => settings?.token || null,
    code: 'TEST_NOT_CONFIGURED',
    message: 'No test credential configured',
  };

  it('prefers an explicit apiKey without calling loadSettings', async () => {
    const loadSettings = vi.fn();
    await expect(requireHostedApiKey({ apiKey: 'direct-key' }, { ...config, loadSettings })).resolves.toBe('direct-key');
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it('resolves from provided settings without calling loadSettings', async () => {
    const loadSettings = vi.fn();
    await expect(requireHostedApiKey({ settings: { token: 'settings-key' } }, { ...config, loadSettings })).resolves.toBe('settings-key');
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it('falls back to loadSettings when settings are omitted', async () => {
    const loadSettings = vi.fn().mockResolvedValue({ token: 'live-key' });
    await expect(requireHostedApiKey({}, { ...config, loadSettings })).resolves.toBe('live-key');
    expect(loadSettings).toHaveBeenCalledOnce();
  });

  it('throws a 400 ServerError with provider code and message when missing or loadSettings rejects', async () => {
    const loadSettings = vi.fn().mockRejectedValue(new Error('disk error'));
    await expect(requireHostedApiKey({}, { ...config, loadSettings })).rejects.toMatchObject({
      status: 400,
      code: 'TEST_NOT_CONFIGURED',
      message: 'No test credential configured',
    });
  });
});

describe('uploadConformedFrame', () => {
  let dir;
  let pngPath;
  let tiffAsPngPath;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-hosted-pipeline-'));
    pngPath = join(dir, 'frame.png');
    tiffAsPngPath = join(dir, 'fake.png');
    await sharp({ create: { width: 48, height: 24, channels: 3, background: '#336699' } }).png().toFile(pngPath);
    await writeFile(tiffAsPngPath, await sharp(pngPath).tiff().toBuffer());
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('uploads an unconformed valid frame and passes its verified contentType', async () => {
    const upload = vi.fn(async () => 'https://example.com/frame.png');
    const result = await uploadConformedFrame({
      path: pngPath, aspect: null, upload,
      invalidCode: 'PROVIDER_INPUT_INVALID', invalidMessage: 'Bad frame',
    });
    expect(result).toEqual({ url: 'https://example.com/frame.png', conformed: null });
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ contentType: 'image/png', bytes: expect.any(Buffer) }));
  });

  it('crops a frame to the requested aspect before uploading', async () => {
    const upload = vi.fn(async () => 'https://example.com/cropped.png');
    const result = await uploadConformedFrame({
      path: pngPath, aspect: '1:1', upload,
      invalidCode: 'PROVIDER_INPUT_INVALID', invalidMessage: 'Bad frame',
    });
    expect(result).toEqual({ url: 'https://example.com/cropped.png', conformed: { from: '48x24', to: '24x24' } });
    const [{ bytes }] = upload.mock.calls[0];
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 24, height: 24 });
  });

  it('rejects unrecognized bytes carrying a fallback PNG label even without aspect cropping', async () => {
    const upload = vi.fn();
    await expect(uploadConformedFrame({
      path: tiffAsPngPath, aspect: null, upload,
      invalidCode: 'PROVIDER_INPUT_INVALID', invalidMessage: 'Unsupported frame format',
    })).rejects.toMatchObject({
      status: 400,
      code: 'PROVIDER_INPUT_INVALID',
      message: 'Unsupported frame format',
    });
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('runHostedVideoJob', () => {
  let dir;
  let audioPath;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-hosted-run-'));
    audioPath = join(dir, 'clip.wav');
    await writeFile(audioPath, Buffer.from('RIFF0000WAVE'));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function makeHarness() {
    const entry = { controller: new AbortController(), aborted: false, apiKey: 'key' };
    const run = {
      entry,
      finishFailure: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      markSubmitted: vi.fn(),
      publish: vi.fn(async () => true),
      stageOutput: vi.fn(),
    };
    const runner = { begin: vi.fn(() => run) };
    const job = { id: 'job-1', clients: [] };
    const meta = { id: 'job-1', filename: 'job-1.mp4' };
    return { entry, run, runner, job, meta };
  }

  it('stops before frame uploads when already aborted', async () => {
    const { entry, run, runner, job, meta } = makeHarness();
    entry.aborted = true;
    const uploadFrame = vi.fn();
    const uploadAudio = vi.fn();
    const submit = vi.fn();

    await runHostedVideoJob(job, {
      runner, entry, meta, sourceImagePath: 'start.png', audioFilePath: audioPath,
      uploadFrame, uploadAudio, buildRequest: vi.fn(), submit, collect: vi.fn(),
    });

    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Canceled');
    expect(uploadFrame).not.toHaveBeenCalled();
    expect(uploadAudio).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('checks entry.aborted before reading or uploading audio', async () => {
    const { entry, run, runner, job, meta } = makeHarness();
    const uploadFrame = vi.fn(async () => {
      entry.aborted = true;
      return { url: 'https://example.com/start.png', conformed: null };
    });
    const uploadAudio = vi.fn();
    const submit = vi.fn();

    await runHostedVideoJob(job, {
      runner, entry, meta, sourceImagePath: 'start.png', audioFilePath: audioPath,
      uploadFrame, uploadAudio, buildRequest: vi.fn(), submit, collect: vi.fn(),
    });

    expect(uploadFrame).toHaveBeenCalledOnce();
    expect(uploadAudio).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Canceled');
  });

  it('checks entry.aborted after audio upload and before paid submission', async () => {
    const { entry, run, runner, job, meta } = makeHarness();
    const uploadAudio = vi.fn(async () => {
      entry.aborted = true;
      return 'https://example.com/audio.wav';
    });
    const submit = vi.fn();

    await runHostedVideoJob(job, {
      runner, entry, meta, audioFilePath: audioPath,
      uploadFrame: vi.fn(), uploadAudio, buildRequest: vi.fn(), submit, collect: vi.fn(),
    });

    expect(uploadAudio).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Canceled');
  });

  it('uploads media, records sentRequest and metaPatch, marks submitted, and collects', async () => {
    const { entry, run, runner, job, meta } = makeHarness();
    const uploadFrame = vi.fn(async ({ path, aspect }) => ({
      url: `https://example.com/${path}`,
      conformed: aspect ? { from: '48x24', to: '24x24' } : null,
    }));
    const uploadAudio = vi.fn(async () => 'https://example.com/clip.wav');
    const buildRequest = vi.fn(({ imageUrl, endImageUrl, referenceImageUrls, audioUrl, audioUrls }) => ({
      endpoint: '/v1/render',
      body: { imageUrl, endImageUrl, referenceImageUrls, audioUrl, audioUrls, seed: 42 },
    }));
    const submit = vi.fn(async () => ({
      request: { requestId: 'req-1' },
      metaPatch: { providerJobId: 'req-1' },
      finish: { seed: 42 },
    }));
    const collect = vi.fn(async () => {});

    await runHostedVideoJob(job, {
      runner, entry, meta,
      uploadedTempPath: 'tmp-a', uploadedTempPaths: ['tmp-b'],
      sourceImagePath: 'start.png', lastImagePath: 'end.png', referenceImagePaths: ['ref.png'],
      audioFilePath: audioPath, frameAspect: '1:1',
      uploadFrame, uploadAudio, buildRequest, submit, collect,
    });

    expect(runner.begin).toHaveBeenCalledWith(job, entry, { inputs: ['tmp-a', audioPath, 'tmp-b'] });
    expect(uploadFrame.mock.calls.map(([arg]) => [arg.path, arg.aspect])).toEqual([
      ['start.png', '1:1'],
      ['end.png', '1:1'],
      ['ref.png', null],
    ]);
    expect(meta.frameConformed).toEqual({
      aspect: '1:1',
      start: { from: '48x24', to: '24x24' },
      end: { from: '48x24', to: '24x24' },
    });
    expect(meta.sentRequest).toEqual({
      endpoint: '/v1/render',
      body: {
        imageUrl: 'https://example.com/start.png',
        endImageUrl: 'https://example.com/end.png',
        referenceImageUrls: ['https://example.com/ref.png'],
        audioUrl: 'https://example.com/clip.wav',
        audioUrls: ['https://example.com/clip.wav'],
        seed: 42,
      },
    });
    expect(job.sentRequest).toEqual(meta.sentRequest);
    expect(meta.providerJobId).toBe('req-1');
    expect(run.markSubmitted).toHaveBeenCalledWith({ requestId: 'req-1' }, { meta, finish: { seed: 42 } });
    expect(collect).toHaveBeenCalledWith(job, run, { meta, finish: { seed: 42 } });
  });

  it('forwards unexpected errors to run.fail', async () => {
    const { entry, run, runner, job, meta } = makeHarness();
    const boom = new Error('upload failed');
    await runHostedVideoJob(job, {
      runner, entry, meta, sourceImagePath: 'start.png',
      uploadFrame: vi.fn().mockRejectedValue(boom),
      buildRequest: vi.fn(), submit: vi.fn(), collect: vi.fn(),
    });
    expect(run.fail).toHaveBeenCalledExactlyOnceWith(boom);
  });
});

describe('collectHostedVideoJob', () => {
  let job;
  let run;
  let runner;
  let meta;

  beforeEach(() => {
    job = { id: 'job-collect', clients: [] };
    meta = { id: 'job-collect', filename: 'job-collect.mp4' };
    run = {
      entry: { apiKey: 'key', aborted: false, requestId: 'req-1' },
      finishFailure: vi.fn(async () => {}),
      publish: vi.fn(async () => true),
      stageOutput: vi.fn(async () => '/tmp/staged.mp4'),
    };
    runner = { download: vi.fn(async () => Buffer.from('mp4-bytes')) };
  });

  it('finishes canceled when polling returns canceled', async () => {
    await collectHostedVideoJob(job, run, { meta, finish: { seed: 7 } }, {
      runner, timeoutMs: 1000, downloadLabel: 'Test video',
      poll: async () => ({ outcome: 'canceled' }),
      statusToPhase: () => [CLOUD_RENDER_PHASE.RENDER, 'Rendering…'],
    });
    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Canceled');
    expect(runner.download).not.toHaveBeenCalled();
    expect(run.publish).not.toHaveBeenCalled();
  });

  it('finishes with the failure reason when polling returns failed', async () => {
    await collectHostedVideoJob(job, run, { meta, finish: {} }, {
      runner, timeoutMs: 1000, downloadLabel: 'Test video',
      poll: async () => ({ outcome: 'failed', reason: 'Moderation rejected' }),
      statusToPhase: () => [CLOUD_RENDER_PHASE.RENDER, 'Rendering…'],
    });
    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Moderation rejected');
    expect(runner.download).not.toHaveBeenCalled();
  });

  it('emits activity/status updates, downloads, publishes with actualSeed, and calls onPublished', async () => {
    const activity = vi.fn();
    const sse = { write: vi.fn() };
    job.clients.push(sse);
    videoGenEvents.on('activity', activity);
    const onPublished = vi.fn();
    try {
      await collectHostedVideoJob(job, run, { meta, finish: { seed: 99 } }, {
        runner, timeoutMs: 5000, downloadLabel: 'Test video',
        poll: async ({ onPoll, onStatus }) => {
          onPoll();
          onStatus('processing');
          return { outcome: 'completed', outputUrl: 'https://example.com/out.mp4' };
        },
        statusToPhase: (s) => (s === 'processing'
          ? [CLOUD_RENDER_PHASE.RENDER, 'Rendering…']
          : [CLOUD_RENDER_PHASE.SUBMIT, 'Queued…']),
        onPublished,
      });
    } finally {
      videoGenEvents.off('activity', activity);
    }

    expect(activity).toHaveBeenCalledTimes(3);
    expect(activity).toHaveBeenCalledWith({ generationId: 'job-collect' });
    expect(sse.write).toHaveBeenCalledWith(expect.stringContaining('Rendering…'));
    expect(sse.write).toHaveBeenCalledWith(expect.stringContaining('Downloading video…'));
    expect(runner.download).toHaveBeenCalledWith(run.entry, 'https://example.com/out.mp4', {
      timeoutMs: DEFAULT_HOSTED_VIDEO_DOWNLOAD_TIMEOUT_MS,
      label: 'Test video',
    });
    expect(run.publish).toHaveBeenCalledWith({ buffer: Buffer.from('mp4-bytes'), meta, actualSeed: 99 });
    expect(onPublished).toHaveBeenCalledExactlyOnceWith({ entry: run.entry, jobId: 'job-collect' });
  });

  it('skips publication and onPublished when aborted during download', async () => {
    runner.download.mockImplementation(async () => {
      run.entry.aborted = true;
      return Buffer.from('mp4-bytes');
    });
    const onPublished = vi.fn();

    await collectHostedVideoJob(job, run, { meta, finish: {} }, {
      runner, timeoutMs: 5000, downloadLabel: 'Test video',
      poll: async () => ({ outcome: 'completed', outputUrl: 'https://example.com/out.mp4' }),
      statusToPhase: () => [CLOUD_RENDER_PHASE.RENDER, 'Rendering…'],
      onPublished,
    });

    expect(run.finishFailure).toHaveBeenCalledExactlyOnceWith('Canceled');
    expect(run.publish).not.toHaveBeenCalled();
    expect(onPublished).not.toHaveBeenCalled();
  });

  it('skips onPublished when publish returns false', async () => {
    run.publish.mockResolvedValue(false);
    const onPublished = vi.fn();

    await collectHostedVideoJob(job, run, { meta, finish: {} }, {
      runner, timeoutMs: 5000, downloadLabel: 'Test video',
      poll: async () => ({ outcome: 'completed', outputUrl: 'https://example.com/out.mp4' }),
      statusToPhase: () => [CLOUD_RENDER_PHASE.RENDER, 'Rendering…'],
      onPublished,
    });

    expect(run.publish).toHaveBeenCalledOnce();
    expect(onPublished).not.toHaveBeenCalled();
  });

  it('supports custom fetchOutput hook without calling runner.download', async () => {
    const fetchOutput = vi.fn(async () => ({ buffer: null }));

    await collectHostedVideoJob(job, run, { meta, finish: { avatar: true } }, {
      runner, timeoutMs: 5000,
      poll: async () => ({ outcome: 'completed', outputUrl: 'https://example.com/take.m3u8' }),
      statusToPhase: () => [CLOUD_RENDER_PHASE.RENDER, 'Rendering avatar…'],
      fetchOutput,
    });

    expect(runner.download).not.toHaveBeenCalled();
    expect(fetchOutput).toHaveBeenCalledWith({
      entry: run.entry,
      url: 'https://example.com/take.m3u8',
      stageOutput: run.stageOutput,
    });
    expect(run.publish).toHaveBeenCalledWith({ buffer: null, meta });
  });
});
