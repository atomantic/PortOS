import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { link, mkdir, writeFile, stat, readdir, rm, unlink, readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('topaz-job-') }));
const state = vi.hoisted(() => ({
  rows: [],
  get result() { return this.job.result; },
  set result(result) { this.job.result = result; }, key: 'test-key', phase: null, fetches: [], audio: true, invalid: false, failPreparedProbe: false, invalidOutput: false, pixelAspect: { numerator: 1, denominator: 1 } }));
vi.mock('../../lib/maintenanceAdmission.js', async original => {
  const mod = await original();
  const unsettled = ['markCurrentUnsettled', 'markResourceUnsettled'];
  return { ...mod, maintenance: new Proxy({}, { get: (_target, property) => unsettled.includes(property) ? (...args) => { state.unsettled.push([property, ...args]); } : mod.maintenance[property] }) };
});
vi.mock('../settings.js', () => ({ getSettings: async () => ({ videoGen: { topaz: { apiKey: state.key } } }) }));
vi.mock('./history.js', () => ({
  HISTORY_UNCHANGED: Symbol('unchanged'),
  loadHistory: async () => state.rows,
  getHistoryItem: async id => state.rows.find(row => row.id === id) ?? null,
  mutateVideoHistory: async fn => {
    state.onHistory?.();
    const next = await fn([...state.rows]);
    if (state.failHistoryOnce) { state.failHistoryOnce = false; throw new Error('synthetic history failure'); }
    if (Array.isArray(next)) state.rows = next;
  },
}));
vi.mock('./upscaleVideo.js', () => ({
  resolveHistoryItem: async id => state.rows.find(row => row.id === id),
  resolveSourcePath: row => join(state.videos, row.filename),
}));
vi.mock('../mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(async job => { state.enqueued = job; return { jobId: state.jobId, status: 'queued' }; }),
  getJob: () => state.job,
  listJobs: () => state.related || [],
  updateJobResult: async (id, patch) => {
    if (state.failResultPersistence || state.failResultFor === id) throw new Error('synthetic result persistence failure');
    state.updates.push({ id, patch }); Object.assign(state.result, patch); return true;
  },
}));
vi.mock('../../lib/ffmpeg.js', () => ({
  safeUnder: (base, name) => name && !name.includes('/') ? join(base, name) : null,
  probeVideoStreamInfo: async path => path.endsWith('.final.mp4') && state.finalInfo ? state.finalInfo : path.includes('source') ? { width: state.invalid ? 0 : 640, height: 480, fps: 24, frameCount: 24 } : path.includes('topaz-staging') && !path.endsWith('.output.mp4') && !path.endsWith('.final.mp4') ? { width: 864, height: 486, fps: 24, frameCount: state.failPreparedProbe ? null : 24 } : { width: state.invalidOutput ? 1280 : 1920, height: 1080, fps: 24, frameCount: 24 },
  probeFrameCount: async () => { if (state.failPreparedProbe) throw new Error('probe failed'); return 24; },
  probeVideoDuration: async path => path.endsWith('.final.mp4') && state.finalDuration != null ? state.finalDuration : 1,
  probeVideoPixelAspect: async () => state.pixelAspect,
  probeSquareVideoPixels: async () => state.squarePixels,
  probeVideoAudioPresence: async path => path.endsWith('.final.mp4') && state.finalAudio !== undefined ? state.finalAudio : state.audio,
  generateThumbnail: async () => null,
}));
vi.mock('./upscaleFfmpeg.js', () => ({
  padSourceForUpscale: async (_input, output) => { await writeFile(output, 'prepared'); return { ok: true }; },
  finalizeUpscaleOutput: async (_input, output) => { await writeFile(output, 'final'); return { ok: true }; },
}));
const { PATHS } = await import('../../lib/fileUtils.js');
const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
const { quoteTopaz } = await import('./topazQuote.js');
const { topazPreparedPath, topazOutputPath, topazFinalPath, registerStaging, releaseTopazStaging, cleanupTopazStaging, cleanupOrphanTopazStaging } = await import('./topazStaging.js');
const { assertNoPendingTopaz, enqueueTopazUpscale, runVideoUpscale, cancel, recoverTopazResult, reconcileTopazStatus } = await import('./topazJob.js');
const { videoGenEvents } = await import('./events.js');
const { enqueueJob } = await import('../mediaJobQueue/index.js');
const sourceId = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const jobId = '33333333-3333-4333-8333-333333333333';
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(async () => {
  state.videos = PATHS.videos;
  state.jobId = jobId;
  state.key = 'test-key'; state.rows = [{ id: sourceId, filename: 'source.mp4' }]; state.job = { result: {} }; state.related = []; state.updates = []; state.fetches = []; state.audio = true; state.invalid = false; state.failPreparedProbe = false; state.invalidOutput = false; state.failHistoryOnce = false; state.pixelAspect = { numerator: 1, denominator: 1 };
  Object.assign(state, { finalInfo: null, finalDuration: null, finalAudio: undefined, squarePixels: true });
  state.failResultPersistence = false;
  Object.assign(state, { failResultFor: null, onHistory: null, unsettled: [], enqueued: null });
  await mkdir(PATHS.videos, { recursive: true });
  await unlink(join(PATHS.videos, `${jobId}.mp4`)).catch(() => {});
  await writeFile(join(PATHS.videos, 'source.mp4'), 'source');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    state.fetches.push([url, opts.method || 'GET']);
    if (url === 'https://api.topazlabs.com/video/') return response({ requestId, estimates: { cost: [4, 6] } });
    if (url.endsWith('/accept')) return response({ urls: ['https://bucket.s3.amazonaws.com/upload'] });
    if (url === 'https://bucket.s3.amazonaws.com/upload') {
      await new Response(opts.body).arrayBuffer();
      return new Response('', { status: 200 });
    }
    if (url.endsWith('/complete-upload/')) return response({});
    if (url.endsWith('/status')) return response({ status: 'complete', download: { url: 'https://bucket.s3.amazonaws.com/output' } });
    if (url === 'https://bucket.s3.amazonaws.com/output') return new Response('rendered');
    throw new Error('Unexpected request');
  }));
});
afterAll(() => { vi.unstubAllGlobals(); cleanupTempDataRoots(); });

async function queued(attribution) {
  const estimate = await quoteTopaz(sourceId);
  await enqueueTopazUpscale(sourceId, estimate.token, attribution);
  state.job = { kind: 'video-upscale', status: 'failed', params: state.enqueued.params, result: {} };
  return { estimate, params: { ...state.enqueued.params, jobId } };
}

describe('Topaz job boundary', () => {
  it('checks and persists an existing terminal request without resubmitting or canceling', async () => {
    state.job = { kind: 'video-upscale', status: 'failed', params: { mode: 'topaz', requestId } };
    state.result = { topazUncertain: true };
    await expect(reconcileTopazStatus(jobId)).resolves.toMatchObject({ status: 'complete' });
    expect(state.result).toMatchObject({ topazUncertain: false, topazProviderStatus: 'complete', topazRecoveryAvailable: true });
    expect(state.fetches).toEqual([[`https://api.topazlabs.com/video/${requestId}/status`, 'GET']]);
  });

  it('retains an uncertain request when the provider is still running or persistence fails', async () => {
    state.job = { kind: 'video-upscale', status: 'failed', params: { mode: 'topaz', requestId } };
    state.result = { topazUncertain: true };
    vi.stubGlobal('fetch', vi.fn(async () => response({ status: 'processing' })));
    await expect(reconcileTopazStatus(jobId)).resolves.toMatchObject({ status: 'processing' });
    expect(state.result.topazUncertain).toBe(true);
    state.failResultPersistence = true;
    vi.stubGlobal('fetch', vi.fn(async () => response({ status: 'complete' })));
    await expect(reconcileTopazStatus(jobId)).rejects.toThrow('persistence failure');
    expect(state.result.topazUncertain).toBe(true);
    expect(fetch.mock.calls.every(([, options]) => !options.method || options.method === 'GET')).toBe(true);
  });
  describe('requests that could be paid twice', () => {
    const otherId = '44444444-4444-4444-8444-444444444444';
    const requestUrl = `https://api.topazlabs.com/video/${requestId}`;
    const openRequest = patch => ({ id: otherId, params: { mode: 'topaz', historyId: sourceId }, ...patch });
    const lastJob = (status, result) => { state.job = { kind: 'video-upscale', status, params: { mode: 'topaz', requestId, historyId: sourceId }, result }; };
    const answerStatus = status => vi.stubGlobal('fetch', vi.fn(async (url, { method }) => {
      state.fetches.push([url, method]);
      return response(method === 'DELETE' ? {} : { status });
    }));
    afterEach(() => rm(join(PATHS.videos, '.topaz-staging'), { recursive: true, force: true }));

    it.each([
      ['queued', { status: 'queued' }],
      ['running', { status: 'running' }],
      ['uncertain', { status: 'failed', result: { topazUncertain: true } }],
    ])('refuses a second upscale while a request for the clip is %s', async (_label, patch) => {
      const { token } = await quoteTopaz(sourceId);
      state.related = [openRequest(patch)];
      await expect(enqueueTopazUpscale(sourceId, token)).rejects.toMatchObject({ status: 409, code: 'TOPAZ_PENDING' });
      expect(state.enqueued).toBeNull();
    });

    it('cancels an uncertain request at Topaz before it settles the job', async () => {
      lastJob('failed', { topazUncertain: true });
      answerStatus('canceled');
      await expect(reconcileTopazStatus(jobId, { cancelRemote: true })).resolves.toMatchObject({ status: 'canceled' });
      expect(state.fetches).toEqual([[requestUrl, 'DELETE'], [`${requestUrl}/status`, 'GET']]);
      expect(state.result).toEqual({ topazUncertain: false, topazProviderStatus: 'canceled', topazRecoveryAvailable: false });
    });

    it.each([
      ['queued', true, 'TOPAZ_JOB_ACTIVE'],
      ['running', true, 'TOPAZ_JOB_ACTIVE'],
      ['failed', false, 'TOPAZ_JOB_SETTLED'],
    ])('sends no remote cancel for a %s job with topazUncertain=%s', async (status, topazUncertain, code) => {
      lastJob(status, { topazUncertain });
      answerStatus('canceled');
      await expect(reconcileTopazStatus(jobId, { cancelRemote: true })).rejects.toMatchObject({ status: 409, code });
      expect(state.fetches).toEqual([]);
      expect(state.updates).toEqual([]);
    });

    it.each([
      ['Topaz is still processing it', 'processing', [], 'TOPAZ_RECOVERY_UNAVAILABLE'],
      ['the clip has another open request', 'complete', [openRequest({ status: 'running' })], 'TOPAZ_PENDING'],
    ])('does not retrieve a result while %s', async (_label, providerStatus, related, code) => {
      lastJob('failed', { topazRecoveryAvailable: true });
      state.related = related;
      answerStatus(providerStatus);
      await expect(recoverTopazResult(jobId)).rejects.toMatchObject({ status: 409, code });
      expect(state.enqueued).toBeNull();
    });
  });

  it.each([true, false])('estimates without upload, then preserves the original with audio=%s', async audio => {
    state.audio = audio;
    const { estimate, params } = await queued();
    expect(estimate.credits).toEqual([4, 6]);
    expect(state.fetches).toEqual([['https://api.topazlabs.com/video/', 'POST']]);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ output: { resolution: { width: 1920, height: 1080 }, audioTransfer: 'None', cropToFit: false }, filters: [{ model: 'prob-4' }] });
    const completed = vi.fn(); videoGenEvents.once('completed', completed);
    await runVideoUpscale(params);
    expect(completed).toHaveBeenCalledOnce();
    expect(state.rows).toHaveLength(2);
    expect(state.rows[0]).toMatchObject({ id: jobId, upscaledFrom: sourceId, upscaleMethod: 'topaz', width: 1920, height: 1080 });
    expect(state.rows[1].filename).toBe('source.mp4');
    await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    [undefined, { projectId: 'mv-source', sceneId: 'shot-source' }],
    [{ musicVideoProjectId: 'mv-other' }, { projectId: 'mv-other' }],
    [{ musicVideo: { projectId: 'mv-explicit', sceneId: 'shot-explicit', tier: 'final', selectOnComplete: true } },
      { projectId: 'mv-explicit', sceneId: 'shot-explicit' }],
  ])('queues and persists the resolved Music Video attribution for %j', async (options, musicVideo) => {
    Object.assign(state.rows[0], { musicVideo: { projectId: 'mv-source', sceneId: 'shot-source' }, durationSec: 99, hidden: true });
    const { params } = await queued(options);
    expect(params.musicVideoProjectId).toBe(musicVideo.projectId);
    expect(params.musicVideo).toEqual(options?.musicVideo ?? { ...musicVideo, tier: 'final' });
    await expect(runVideoUpscale(params)).resolves.toMatchObject({
      musicVideo, duration: 1, durationSec: 1, hidden: false,
      renderMs: expect.any(Number), renderStartedAt: expect.any(String), renderCompletedAt: expect.any(String),
    });
    expect(state.rows[0].musicVideo).toEqual(musicVideo);
  });

  it('does not accept again when a restart finds an uncertain submission', async () => {
    const { params } = await queued();
    state.result.topazPhase = 'accepting';
    vi.stubGlobal('fetch', vi.fn(async () => response({ status: 'requested' })));
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed.mock.calls[0][0].error).toMatch(/uncertain/);
    expect(fetch.mock.calls.every(([url]) => !url.endsWith('/accept'))).toBe(true);
    expect(state.rows).toHaveLength(1);
  });

  it.each([
    ['requested', true, undefined],
    ['complete', false, true],
  ])('keeps failed job flags in memory when persistence fails after a %s provider status', async (providerStatus, uncertain, recoverable) => {
    const { params } = await queued();
    state.result = { topazPhase: 'accepting' };
    state.related = [state.job];
    state.failResultPersistence = true;
    state.invalidOutput = true;
    const baseFetch = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => providerStatus === 'requested'
      ? response({ status: providerStatus }) : baseFetch(url, options)));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runVideoUpscale(params)).resolves.toBeNull();
      expect(state.result.topazUncertain).toBe(uncertain);
      expect(state.result.topazRecoveryAvailable).toBe(recoverable);
      expect(state.result.topazRequestId).toBe(requestId);
      if (uncertain) expect(() => assertNoPendingTopaz(sourceId)).toThrow(expect.objectContaining({ code: 'TOPAZ_PENDING' }));
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`job=${jobId} request=${requestId}`));
    } finally {
      log.mockRestore();
    }
  });

  it('fails before upload if credentials are absent', async () => {
    state.key = '';
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_KEY_MISSING' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an unmeasurable audio stream before contacting Topaz', async () => {
    state.audio = null;
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_AUDIO_UNKNOWN' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects invalid source dimensions before contacting Topaz', async () => {
    state.invalid = true;
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_INVALID_DIMENSIONS' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses unknown pixel aspect before a provider request', async () => {
    state.pixelAspect = null;
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_PIXEL_ASPECT_UNSUPPORTED' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discloses exact square-pixel normalization for an anamorphic source', async () => {
    state.pixelAspect = { numerator: 4, denominator: 3 };
    const quote = await quoteTopaz(sourceId);
    expect(quote.normalized).toEqual({ width: 864, height: 486 });
    expect(quote.padding).toEqual({ width: 864, height: 486 });
    await enqueueTopazUpscale(sourceId, quote.token);
    await runVideoUpscale({ ...state.enqueued.params, jobId });
  });

  it('cleans its prepared file when an estimate fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ message: 'private provider data' }, 500)));
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_REQUEST_FAILED' });
    expect(await readdir(join(PATHS.videos, '.topaz-staging'))).toEqual([]);
  });

  // Uniquely catches a price offered for an estimate Topaz did not give a request id for.
  it('offers no price and deletes the prepared copy when Topaz answers without a request id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ estimates: { cost: [4, 6] } })));
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ status: 502, code: 'TOPAZ_QUOTE_FAILED' });
    expect(await readdir(join(PATHS.videos, '.topaz-staging'))).toEqual([]);
  });

  // Uniquely catches a price offered for a credit range that is reversed or not whole credits.
  it.each([[[6, 4]], [[4.5, 6]]])('offers no price for the credit range %j and deletes the prepared copy', async (cost) => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ requestId, estimates: { cost } })));
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ status: 502, code: 'TOPAZ_QUOTE_FAILED' });
    expect(await readdir(join(PATHS.videos, '.topaz-staging'))).toEqual([]);
  });

  // Uniquely catches a source whose prepared copy is not square-pixel or otherwise differs from it being sent to Topaz.
  it('refuses a prepared copy that does not match the source before any Topaz request', async () => {
    state.squarePixels = false;
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ status: 409, code: 'TOPAZ_SOURCE_CHANGED' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(join(PATHS.videos, '.topaz-staging'))).toEqual([]);
  });

  it('cleans its prepared file when the fallback frame probe fails', async () => {
    state.failPreparedProbe = true;
    await expect(quoteTopaz(sourceId)).rejects.toMatchObject({ code: 'TOPAZ_PREPARE_FAILED' });
    expect(await readdir(join(PATHS.videos, '.topaz-staging'))).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sweeps only marked orphan staging files, retaining live jobs and unrelated files', async () => {
    const orphan = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const live = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await registerStaging(orphan); await registerStaging(live);
    await writeFile(topazPreparedPath(orphan), 'orphan'); await writeFile(topazPreparedPath(live), 'live');
    releaseTopazStaging(orphan); releaseTopazStaging(live);
    const unrelated = join(PATHS.videos, '.topaz-staging', 'unrelated.mp4');
    await writeFile(unrelated, 'other');
    await cleanupOrphanTopazStaging([{ kind: 'video-upscale', status: 'queued', params: { mode: 'topaz', preparedId: live } }]);
    await expect(stat(topazPreparedPath(orphan))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(topazPreparedPath(live))).resolves.toBeDefined();
    await expect(stat(unrelated)).resolves.toBeDefined();
    await cleanupTopazStaging(live);
    await unlink(unrelated);
  });

  it('fails closed and removes local files after upload failure', async () => {
    const { params } = await queued();
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (url.endsWith('/accept')) return response({ urls: ['https://bucket.s3.amazonaws.com/upload?secret=private'] });
      return response({ message: 'private provider data' }, 500);
    }));
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed.mock.calls[0][0].error).not.toMatch(/secret|private/);
    expect(state.result.topazUncertain).toBe(true);
    expect(state.rows).toHaveLength(1);
    await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('signed transfers', () => {
    const deadline = 10 * 60 * 1000;
    const signedUrl = 'https://bucket.s3.amazonaws.com/output?signature=private';

    afterEach(() => vi.useRealTimers());

    it('times out a stalled upload, releases the worker, and retains the uncertain request', async () => {
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { promise: started, resolve: start } = Promise.withResolvers();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        if (opts?.method !== 'PUT') return base(url, opts);
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error(signedUrl)), { once: true });
          start();
        });
      }));
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await started;
      await vi.advanceTimersByTimeAsync(deadline);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith({
        generationId: jobId, error: 'Topaz video transfer timed out.', remoteCancellationConfirmed: false,
      });
      expect(state.result).toMatchObject({ topazPhase: 'accepted', topazUncertain: true });
      expect(cancel(jobId)).toBe(false);
      state.related = [{ ...state.job, result: state.result }];
      expect(() => assertNoPendingTopaz(sourceId)).toThrow(/uncertain outcome/);
      await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('shares the download deadline across the response headers and body and leaves the result recoverable', async () => {
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { promise: requested, resolve: requestStarted } = Promise.withResolvers();
      const { promise: streaming, resolve: bodyStarted } = Promise.withResolvers();
      const { promise: headers, resolve: sendHeaders } = Promise.withResolvers();
      const cancelBody = vi.fn();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        if (url.endsWith('/status')) return response({ status: 'complete', download: { url: signedUrl } });
        if (url !== signedUrl) return base(url, opts);
        requestStarted();
        await headers;
        videoGenEvents.once('activity', bodyStarted);
        return new Response(new ReadableStream({
          start: controller => controller.enqueue(new Uint8Array([1, 2, 3])),
          cancel: cancelBody,
        }));
      }));
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await requested;
      await vi.advanceTimersByTimeAsync(deadline - 1000);
      sendHeaders();
      await streaming;
      await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith({
        generationId: jobId, error: 'Topaz video transfer timed out.', remoteCancellationConfirmed: false,
      });
      expect(cancelBody).toHaveBeenCalledOnce();
      expect(cancel(jobId)).toBe(false);
      expect(state.result).toMatchObject({ topazUncertain: false, topazRecoveryAvailable: true });
      state.related = [{ ...state.job, result: state.result }];
      expect(() => assertNoPendingTopaz(sourceId)).not.toThrow();
      expect(state.rows).toHaveLength(1);
      await expect(stat(topazOutputPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('redacts signed URL errors that surface while consuming the response body', async () => {
      const { params } = await queued();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        if (url.endsWith('/status')) return response({ status: 'complete', download: { url: signedUrl } });
        if (url !== signedUrl) return base(url, opts);
        return new Response(new ReadableStream({
          start: controller => controller.error(new Error(signedUrl)),
        }));
      }));
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed.mock.calls[0][0].error).toBe('Topaz video transfer failed.');
    });
  });

  describe('status poll resilience', () => {
    const statusOutcomes = outcomes => {
      const queue = [...outcomes];
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (!String(url).endsWith('/status')) return base(url, opts);
        state.statusCalls = (state.statusCalls || 0) + 1;
        const next = queue.length ? queue.shift() : 'complete';
        if (next === 'network') throw new Error('socket hang up');
        if (typeof next === 'number') return response({ message: 'private provider data' }, next);
        if (next === 'invalid') return new Response('not json', { status: 200 });
        return response({ status: 'complete', download: { url: 'https://bucket.s3.amazonaws.com/output' } });
      }));
    };
    beforeEach(() => {
      state.statusCalls = 0;
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 0 : ms, ...args));
    });
    afterEach(() => vi.restoreAllMocks());

    it('publishes the result after a network error and an HTTP 503 on the status poll', async () => {
      const { params } = await queued();
      statusOutcomes(['network', 503]);
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed).not.toHaveBeenCalled();
      expect(state.updates.some(update => update.patch.topazUncertain === false)).toBe(false);
      expect(state.rows[0]).toMatchObject({ upscaleMethod: 'topaz' });
      expect(state.statusCalls).toBe(3);
    });

    it('resets the failure count after a successful status read', async () => {
      const { params } = await queued();
      const processing = response({ status: 'processing', progress: 10 });
      const base = fetch;
      const queue = ['network', 429, 'processing', 502, 'network'];
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (!String(url).endsWith('/status')) return base(url, opts);
        const next = queue.shift();
        if (next === 'network') throw new Error('offline');
        if (typeof next === 'number') return response({}, next);
        if (next === 'processing') return processing.clone();
        return response({ status: 'complete', download: { url: 'https://bucket.s3.amazonaws.com/output' } });
      }));
      await runVideoUpscale(params);
      expect(state.rows[0]).toMatchObject({ upscaleMethod: 'topaz' });
    });

    it('still fails as uncertain after more than the allowed consecutive transient failures', async () => {
      const { params } = await queued();
      statusOutcomes([503, 503, 503]);
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(state.result.topazUncertain).toBe(true);
      expect(state.statusCalls).toBe(3);
      expect(state.rows).toHaveLength(1);
    });

    it.each([[401], [403], [404], ['invalid']])('does not retry a non-transient status failure (%s)', async outcome => {
      const { params } = await queued();
      statusOutcomes([outcome]);
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(state.result.topazUncertain).toBe(true);
      expect(state.statusCalls).toBe(1);
    });
  });

  describe('poll deadlines and abort-aware wait', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it('exits stalled processing at the default 30-minute deadline, persists uncertain state, and releases the worker', async () => {
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { promise: polled, resolve: onPolled } = Promise.withResolvers();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (!String(url).endsWith('/status')) return base(url, opts);
        onPolled();
        return response({ status: 'processing', progress: 42 });
      }));
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await polled;
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith({
        generationId: jobId, error: 'Topaz processing timed out after 1800s.', remoteCancellationConfirmed: false,
      });
      expect(state.result).toMatchObject({ topazUncertain: true, topazRequestId: requestId });
      expect(cancel(jobId)).toBe(false);
      state.related = [{ ...state.job, result: state.result }];
      expect(() => assertNoPendingTopaz(sourceId)).toThrow(/uncertain outcome/);
      await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('honors TOPAZ_RENDER_TIMEOUT_MS override and clamps the final poll sleep to the exact deadline', async () => {
      vi.stubEnv('TOPAZ_RENDER_TIMEOUT_MS', '12000');
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { promise: polled, resolve: onPolled } = Promise.withResolvers();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (!String(url).endsWith('/status')) return base(url, opts);
        onPolled();
        return response({ status: 'processing', progress: 15 });
      }));
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await polled;
      await vi.advanceTimersByTimeAsync(11_000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith({
        generationId: jobId, error: 'Topaz processing timed out after 12s.', remoteCancellationConfirmed: false,
      });
      expect(state.result).toMatchObject({ topazUncertain: true, topazRequestId: requestId });
      expect(cancel(jobId)).toBe(false);
    });

    it('exits stalled canceling at the 2-minute cancel deadline without busy-spinning and persists uncertain state', async () => {
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { promise: sleeping, resolve: onSleeping } = Promise.withResolvers();
      const { promise: sawCanceling, resolve: onCanceling } = Promise.withResolvers();
      let cancelingStarted = false;
      let cancelingPolls = 0;
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (opts.method === 'DELETE') return response({});
        if (!String(url).endsWith('/status')) return base(url, opts);
        if (cancelingStarted) {
          cancelingPolls += 1;
          onCanceling();
          return response({ status: 'canceling' });
        }
        return response({ status: 'processing', progress: 10 });
      }));
      videoGenEvents.once('progress', onSleeping);
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await sleeping;
      cancelingStarted = true;
      expect(cancel(jobId)).toBe(true);
      await sawCanceling;
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000 - 1000);
      expect(failed).not.toHaveBeenCalled();
      // 2 minutes at 5s intervals ≈ 24 polls (not a busy-spin).
      expect(cancelingPolls).toBeGreaterThanOrEqual(20);
      expect(cancelingPolls).toBeLessThanOrEqual(30);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledOnce();
      expect(failed.mock.calls[0][0]).toMatchObject({
        generationId: jobId, remoteCancellationConfirmed: false,
      });
      expect(failed.mock.calls[0][0].error).toMatch(/unconfirmed/);
      expect(state.result).toMatchObject({ topazUncertain: true, topazRequestId: requestId });
      expect(cancel(jobId)).toBe(false);
      await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('wakes immediately during the 5s poll sleep when cancel() aborts entry.abort.signal', async () => {
      const { params } = await queued();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { promise: sleeping, resolve: onSleeping } = Promise.withResolvers();
      let sawDelete = false;
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (opts.method === 'DELETE') { sawDelete = true; return response({}); }
        if (!String(url).endsWith('/status')) return base(url, opts);
        return response({ status: sawDelete ? 'canceled' : 'processing', progress: 25 });
      }));
      videoGenEvents.once('progress', onSleeping);
      const failed = vi.fn();
      videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      await sleeping;
      // Without advancing timers at all, cancel() must wake wait() immediately.
      expect(cancel(jobId)).toBe(true);
      await expect(running).resolves.toBeNull();
      expect(sawDelete).toBe(true);
      expect(failed).toHaveBeenCalledExactlyOnceWith({
        generationId: jobId, error: 'Topaz confirmed cancellation.', remoteCancellationConfirmed: true,
      });
      expect(state.result).toMatchObject({ topazUncertain: false, topazRequestId: requestId });
      expect(cancel(jobId)).toBe(false);
      await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects unexpected provider geometry without publishing a result', async () => {
    const { params } = await queued();
    state.invalidOutput = true;
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed.mock.calls[0][0].error).toMatch(/unexpected output dimensions/);
    expect(state.rows).toHaveLength(1);
    await expect(stat(topazPreparedPath(params.preparedId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails rather than treating an unmeasurable output soundtrack as silence', async () => {
    const { params } = await queued();
    state.audio = null;
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed.mock.calls[0][0].error).toMatch(/timeline or audio/);
    expect(state.rows).toHaveLength(1);
  });

  it('retrieves an already completed provider result without accepting or uploading again', async () => {
    const { params } = await queued();
    state.invalidOutput = true;
    await runVideoUpscale(params);
    expect(state.result.topazRecoveryAvailable).toBe(true);
    state.invalidOutput = false;
    state.key = 'rotated-key-for-same-account';
    state.fetches = [];
    await recoverTopazResult(jobId);
    const recovered = { ...state.enqueued.params, jobId };
    expect(recovered.resumeOnly).toBe(true);
    expect(state.result.topazRecoveryAvailable).toBe(true);
    state.result = {};
    await runVideoUpscale(recovered);
    expect(state.rows[0]).toMatchObject({ upscaledFrom: sourceId, upscaleMethod: 'topaz' });
    expect(state.fetches.every(([url]) => !url.endsWith('/accept') && !url.includes('/upload'))).toBe(true);
  });

  it('keeps the verified Topaz result staged while a long backup cut is open', async () => {
    const { params } = await queued();
    const activity = vi.fn();
    const release = await acquireBackupSnapshotCut();
    videoGenEvents.on('activity', activity);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const work = runVideoUpscale(params);
    try {
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
      activity.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(state.rows).toHaveLength(1);
      expect(activity).toHaveBeenCalledWith({ generationId: jobId });
      expect(_backupSnapshotWaitersForTests().publications).toBe(1);
    } finally {
      release();
      vi.useRealTimers();
      videoGenEvents.off('activity', activity);
    }
    expect(await work).toMatchObject({ id: jobId, upscaleMethod: 'topaz' });
    expect(await readFile(join(PATHS.videos, `${jobId}.mp4`), 'utf8')).toBe('final');
  });

  it('honors a cancel acknowledged while the publication waits on a backup cut', async () => {
    const { params } = await queued();
    const completed = vi.fn(); const failed = vi.fn();
    videoGenEvents.on('completed', completed); videoGenEvents.once('failed', failed);
    const release = await acquireBackupSnapshotCut();
    const work = runVideoUpscale(params);
    try {
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
      expect(cancel(jobId)).toBe(true);
    } finally {
      release();
      videoGenEvents.off('completed', completed);
    }
    expect(await work).toBeNull();
    expect(completed).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0][0].error).toBe('Topaz completed before cancellation; retrieve the result from the queue.');
    expect(state.rows).toHaveLength(1);
    await expect(stat(join(PATHS.videos, `${jobId}.mp4`))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.result.topazRecoveryAvailable).toBe(true);
  });

  it('reports the job terminal once the history commit begins', async () => {
    const { params } = await queued();
    const cancelResults = [];
    state.onHistory = () => { cancelResults.push(cancel(jobId)); state.onHistory = null; };
    await expect(runVideoUpscale(params)).resolves.toMatchObject({ id: jobId, upscaleMethod: 'topaz' });
    expect(cancelResults).toEqual([false]);
    expect(state.rows[0].id).toBe(jobId);
  });

  describe('when retiring a prior recovery offer fails after delivery', () => {
    const priorId = '44444444-4444-4444-8444-444444444444';
    it.each([['a fresh publication', false], ['a restart that finds the published row', true]])('still completes %s', async (_label, existing) => {
      const { params } = await queued();
      if (existing) state.rows.unshift({ id: jobId, filename: `${jobId}.mp4`, upscaledFrom: sourceId, upscaleMethod: 'topaz' });
      state.related = [{ id: priorId, params, result: { topazRecoveryAvailable: true } }];
      state.failResultFor = priorId;
      const completed = vi.fn(); const failed = vi.fn();
      videoGenEvents.on('completed', completed); videoGenEvents.on('failed', failed);
      try {
        await expect(runVideoUpscale(params)).resolves.toMatchObject({ id: jobId, upscaleMethod: 'topaz' });
      } finally { videoGenEvents.off('failed', failed); videoGenEvents.off('completed', completed); }
      expect(completed).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      expect(state.unsettled).toEqual([['markCurrentUnsettled'], ['markResourceUnsettled', 'media', jobId]]);
      expect(state.result.topazRecoveryAvailable).not.toBe(true);
    });
  });

  it('retires the parent recovery offer when restart finds a published result', async () => {
    const { params } = await queued();
    state.rows.unshift({ id: jobId, filename: `${jobId}.mp4`, upscaledFrom: sourceId, upscaleMethod: 'topaz' });
    state.result.topazRecoveryAvailable = true;
    state.related = [
      { id: '44444444-4444-4444-8444-444444444444', params, result: { topazRecoveryAvailable: true } },
      { id: '55555555-5555-4555-8555-555555555555', params, result: { topazRecoveryAvailable: true } },
      { id: '66666666-6666-4666-8666-666666666666', params: { ...params, requestId: '77777777-7777-4777-8777-777777777777' }, result: { topazRecoveryAvailable: true } },
    ];
    await runVideoUpscale({ ...params, recoveryParentId: '44444444-4444-4444-8444-444444444444' });
    expect(state.updates.filter(update => update.patch.topazRecoveryAvailable === false).map(update => update.id)).toEqual([
      '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555',
    ]);
    expect(state.fetches).toEqual([['https://api.topazlabs.com/video/', 'POST']]);
  });

  it('does not overwrite a pre-existing output path', async () => {
    const { params } = await queued();
    const collision = join(PATHS.videos, `${jobId}.mp4`);
    await writeFile(collision, 'keep this');
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed).toHaveBeenCalledOnce();
    expect(await readFile(collision, 'utf8')).toBe('keep this');
    expect(state.rows).toHaveLength(1);
  });

  it('rolls back the new output when its history publication fails', async () => {
    const { params } = await queued();
    state.failHistoryOnce = true;
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    await runVideoUpscale(params);
    expect(failed).toHaveBeenCalledOnce();
    expect(state.rows).toHaveLength(1);
    await expect(stat(join(PATHS.videos, `${jobId}.mp4`))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.result.topazRecoveryAvailable).toBe(true);
  });

  it.each([['canceled', true, false, false], ['processing', false, true, false], ['complete', false, false, true]])('reports remote cancellation only when status is %s', async (providerStatus, confirmed, uncertain, recoverable) => {
    const { params } = await queued();
    let uploadStarted;
    const started = new Promise(resolve => { uploadStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/accept')) return response({ urls: ['https://bucket.s3.amazonaws.com/upload'] });
      if (url.includes('amazonaws.com/upload')) return new Promise((_resolve, reject) => {
        uploadStarted(); opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      if (opts.method === 'DELETE') return response({});
      if (url.endsWith('/status')) return response({ status: providerStatus });
      throw new Error('Unexpected request');
    }));
    const failed = vi.fn(); videoGenEvents.once('failed', failed);
    const running = runVideoUpscale(params);
    await started;
    expect(cancel(jobId)).toBe(true);
    await running;
    expect(failed.mock.calls[0][0].remoteCancellationConfirmed).toBe(confirmed);
    if (confirmed) expect(failed.mock.calls[0][0].error).toBe('Topaz video transfer was canceled.');
    expect(state.result.topazUncertain).toBe(uncertain);
    expect(state.result.topazRecoveryAvailable === true).toBe(recoverable);
  });

  describe('worker precondition and result checks', () => {
    const SOURCE_AT = 1_700_000_000;
    const sourcePath = () => join(PATHS.videos, 'source.mp4');
    // A whole-second mtime survives a utimes round trip exactly, so a test can change content
    // while holding size and mtime (or change only the mtime) and isolate one comparison.
    const pinSource = async (content = 'source', at = SOURCE_AT) => { await writeFile(sourcePath(), content); await utimes(sourcePath(), at, at); };
    const runFailing = async params => {
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed).toHaveBeenCalledOnce();
      return failed.mock.calls[0][0].error;
    };
    const sourceChangeAfterAcceptance = {
      size: async () => pinSource('source-longer'),
      digest: async () => pinSource('sourcX'),
      mtime: async () => utimes(sourcePath(), SOURCE_AT + 100, SOURCE_AT + 100),
    };

    it.each([
      ['an unusable prepared id', p => ({ ...p, preparedId: 'not-a-uuid' })],
      ['an unusable provider request id', p => ({ ...p, requestId: 'not-a-uuid' })],
      ['an unusable job id', p => ({ ...p, jobId: 'not-a-uuid' })],
      ['an unknown model', p => ({ ...p, model: 'not-a-model' })],
      ['a target width other than 1920', p => ({ ...p, target: { ...p.target, width: 1280 } })],
      ['a target height other than 1080', p => ({ ...p, target: { ...p.target, height: 720 } })],
      ['a missing source record', p => ({ ...p, source: undefined })],
      ['a non-positive prepared size', p => ({ ...p, source: { ...p.source, size: 0 } })],
      ['a fractional frame count', p => ({ ...p, source: { ...p.source, frameCount: 2.5 } })],
      ['a zero frame count', p => ({ ...p, source: { ...p.source, frameCount: 0 } })],
      ['a non-finite frame rate', p => ({ ...p, source: { ...p.source, frameRate: Infinity } })],
      ['a zero frame rate', p => ({ ...p, source: { ...p.source, frameRate: 0 } })],
      ['a non-finite duration', p => ({ ...p, source: { ...p.source, duration: NaN } })],
      ['a zero duration', p => ({ ...p, source: { ...p.source, duration: 0 } })],
      ['a non-boolean audio flag', p => ({ ...p, sourceHasAudio: 'yes' })],
      ['a malformed source digest', p => ({ ...p, sourceDigest: 'abc' })],
      ['a malformed prepared digest', p => ({ ...p, preparedDigest: 'F'.repeat(64) })],
    ])('refuses a persisted record with %s before any provider request', async (_label, mutate) => {
      const { params } = await queued();
      state.fetches = [];
      expect(await runFailing(mutate(params))).toBe('Invalid Topaz job record.');
      expect(state.fetches).toEqual([]);
      expect(state.updates.filter(update => update.patch.topazPhase)).toEqual([]);
      expect(state.rows).toHaveLength(1);
    });

    it.each([
      ['a different size', async () => pinSource('source-longer')],
      ['different content of the same size and mtime', async () => pinSource('sourcX')],
      ['a different mtime', async () => utimes(sourcePath(), SOURCE_AT + 100, SOURCE_AT + 100)],
      ['a missing file', async () => unlink(sourcePath())],
    ])('refuses to start when the source has %s since the estimate', async (_label, change) => {
      await pinSource();
      const { params } = await queued();
      await change();
      state.fetches = [];
      expect(await runFailing(params)).toBe('The source changed or the prepared video is missing.');
      expect(state.fetches).toEqual([]);
      expect(state.updates.filter(update => update.patch.topazPhase)).toEqual([]);
    });

    it.each([
      ['is missing', async params => unlink(topazPreparedPath(params.preparedId))],
      ['has a different size', async params => writeFile(topazPreparedPath(params.preparedId), 'prepared-longer')],
      ['has the same size but different content', async params => writeFile(topazPreparedPath(params.preparedId), 'preparex')],
    ])('refuses to start when the prepared video %s', async (_label, change) => {
      const { params } = await queued();
      await writeFile(topazPreparedPath(params.preparedId), 'prepared');
      params.source = { ...params.source, size: 8 };
      await change(params);
      state.fetches = [];
      expect(await runFailing(params)).toBe('The source changed or the prepared video is missing.');
      expect(state.fetches).toEqual([]);
    });

    it('resumes a provider result without needing the local prepared video', async () => {
      const { params } = await queued();
      await unlink(topazPreparedPath(params.preparedId)).catch(() => {});
      state.result.topazPhase = 'processing';
      await runVideoUpscale({ ...params, resumeOnly: true });
      expect(state.rows[0]).toMatchObject({ id: jobId, upscaleMethod: 'topaz' });
    });

    it.each(Object.keys(sourceChangeAfterAcceptance))('does not publish when the source %s changes while Topaz is processing', async kind => {
      await pinSource();
      const { params } = await queued();
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        state.fetches.push([url, opts.method || 'GET']);
        if (url.endsWith('/accept')) return response({ urls: ['https://bucket.s3.amazonaws.com/upload'] });
        if (url === 'https://bucket.s3.amazonaws.com/upload') return new Response('', { status: 200 });
        if (url.endsWith('/complete-upload/')) return response({});
        if (url.endsWith('/status')) return response({ status: 'complete', download: { url: 'https://bucket.s3.amazonaws.com/output' } });
        if (url === 'https://bucket.s3.amazonaws.com/output') { await sourceChangeAfterAcceptance[kind](); return new Response('rendered'); }
        throw new Error('Unexpected request');
      }));
      expect(await runFailing(params)).toBe('The source changed while Topaz was processing.');
      expect(state.rows).toHaveLength(1);
      expect(state.result.topazRecoveryAvailable).toBe(true);
      await expect(stat(join(PATHS.videos, `${jobId}.mp4`))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('saves each step before its request and confirms the upload before it polls', async () => {
      const { params } = await queued();
      const steps = [];
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        steps.push([state.result.topazPhase, opts.method || 'GET', url.replace(`https://api.topazlabs.com/video/${requestId}`, '')]);
        return base(url, opts);
      }));
      await expect(runVideoUpscale(params)).resolves.toMatchObject({ id: jobId });
      const [, confirmation] = fetch.mock.calls.find(([url]) => url.endsWith('/complete-upload/'));
      expect(JSON.parse(confirmation.body)).toEqual({ uploadResults: [{ partNum: 1, eTag: 'unused' }] });
      expect(steps).toEqual([
        ['accepting', 'PATCH', '/accept'],
        ['accepted', 'PUT', 'https://bucket.s3.amazonaws.com/upload'],
        ['completing', 'PATCH', '/complete-upload/'],
        ['processing', 'GET', '/status'],
        ['processing', 'GET', 'https://bucket.s3.amazonaws.com/output'],
      ]);
    });

    it('returns the receipt of every part when Topaz splits the upload', async () => {
      const { params } = await queued();
      state.result.topazPhase = 'accepted';
      const parts = [];
      let uploadResults;
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (url.endsWith('/status') && !uploadResults) return response({ status: 'accepted', urls: [1, 2].map(n => `https://bucket.s3.amazonaws.com/part-${n}`) });
        if (url.endsWith('/complete-upload/')) ({ uploadResults } = JSON.parse(opts.body));
        if (opts.method !== 'PUT') return base(url, opts);
        parts.push([url.at(-1), opts.headers['content-length']]);
        return new Response('', { headers: { etag: `"receipt-${url.at(-1)}"` } });
      }));
      // `resumeOnly` skips the check of the prepared file, so the record can need a second 500 MB part without one on disk.
      await expect(runVideoUpscale({ ...params, resumeOnly: true, source: { ...params.source, size: 500_000_001 } })).resolves.toMatchObject({ id: jobId });
      expect(parts).toEqual([['1', '500000000'], ['2', '1']]);
      expect(uploadResults).toEqual([{ partNum: 1, eTag: '"receipt-1"' }, { partNum: 2, eTag: '"receipt-2"' }]);
    });

    it.each([
      ['plain http', 'http://bucket.s3.amazonaws.com/upload'],
      ['another host', 'https://uploads.example.com/upload'],
      ['an allowed host inside another name', 'https://bucket.s3.amazonaws.com.example.com/upload'],
      ['a name that only ends like an allowed host', 'https://exampleamazonaws.com/upload'],
      ['a user name', 'https://user@bucket.s3.amazonaws.com/upload'],
      ['a password', 'https://:password@bucket.s3.amazonaws.com/upload'],
      ['a port', 'https://bucket.s3.amazonaws.com:8443/upload'],
      ['no host', '/upload'],
    ])('does not send the video to a transfer URL with %s', async (_label, uploadUrl) => {
      const { params } = await queued();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => url.endsWith('/accept') ? response({ urls: [uploadUrl] }) : base(url, opts)));
      expect(await runFailing(params)).toBe('Topaz returned an unsupported transfer URL.');
      expect(fetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT')).toEqual([]);
      expect(state.result.topazUncertain).toBe(true);
    });

    it.each(['completing', 'processing'])('stops as uncertain when a restart finds %s and Topaz still waits for the upload', async phase => {
      const { params } = await queued();
      state.result.topazPhase = phase;
      state.fetches = [];
      const base = fetch;
      let reads = 0;
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        reads += 1;
        // The third answer ends the poll, so a run that does not stop here publishes instead of waiting forever.
        return reads <= 2 ? response({ status: 'accepted' }) : base(url, opts);
      }));
      expect(await runFailing(params)).toMatch(/upload completion is uncertain/);
      expect(fetch.mock.calls.every(([url, opts]) => url.endsWith('/status') && opts.method === 'GET')).toBe(true);
      expect(state.result.topazUncertain).toBe(true);
      expect(state.rows).toHaveLength(1);
    });

    describe('after a crash between the file link and the history row', () => {
      const outputPath = () => join(PATHS.videos, `${jobId}.mp4`);
      const crashAfterLink = async () => {
        const { params } = await queued();
        await writeFile(topazFinalPath(params.preparedId), 'before the crash');
        await link(topazFinalPath(params.preparedId), outputPath());
        state.result.topazPhase = 'processing';
        return params;
      };

      it('publishes the clip once', async () => {
        const params = await crashAfterLink();
        await expect(runVideoUpscale(params)).resolves.toMatchObject({ id: jobId, filename: `${jobId}.mp4` });
        expect(state.rows.map(row => row.id)).toEqual([jobId, sourceId]);
        expect(await readFile(outputPath(), 'utf8')).toBe('final');
        expect((await stat(outputPath())).nlink).toBe(1);
        expect(state.unsettled).toEqual([]);
      });

      it.each([
        ['another history row names it', async () => { state.rows.unshift({ id: 'other-row', filename: `${jobId}.mp4` }); }],
        ['another link to it exists', async () => { await link(outputPath(), join(PATHS.videos, 'kept.mp4')); }],
      ])('keeps the file when %s', async (_label, claim) => {
        const params = await crashAfterLink();
        await claim();
        const rows = [...state.rows];
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          expect(await runFailing(params)).toBe('The existing output is referenced elsewhere.');
        } finally {
          log.mockRestore();
          await rm(join(PATHS.videos, 'kept.mp4'), { force: true });
        }
        expect(await readFile(outputPath(), 'utf8')).toBe('before the crash');
        expect(state.rows).toEqual(rows);
        expect(state.result.topazRecoveryAvailable).toBe(true);
      });
    });

    const good = { width: 1920, height: 1080, fps: 24, frameCount: 24 };
    it.each([
      ['the wrong width', { finalInfo: { ...good, width: 1280 } }],
      ['the wrong height', { finalInfo: { ...good, height: 720 } }],
      ['non-square pixels', { squarePixels: false }],
      ['a different frame count', { finalInfo: { ...good, frameCount: 23 } }],
      ['an unmeasurable frame rate', { finalInfo: { ...good, fps: 0 } }],
      ['a frame rate outside tolerance', { finalInfo: { ...good, fps: 24.5 } }],
      ['an unmeasurable duration', { finalDuration: 0 }],
      ['a duration outside tolerance', { finalDuration: 1.2 }],
      ['audio where the source had none', { finalAudio: false }],
      ['no audio where the source had some', { finalAudio: null }],
    ])('does not publish an output with %s', async (_label, knobs) => {
      const { params } = await queued();
      Object.assign(state, knobs);
      expect(await runFailing(params)).toMatch(/did not preserve/);
      expect(state.rows).toHaveLength(1);
      expect(state.result.topazRecoveryAvailable).toBe(true);
      await expect(stat(join(PATHS.videos, `${jobId}.mp4`))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not publish when the source audio flag disagrees with the measured source', async () => {
      const { params } = await queued();
      expect(await runFailing({ ...params, sourceHasAudio: false })).toMatch(/did not preserve/);
      expect(state.rows).toHaveLength(1);
    });

    it.each([
      ['an unmeasured frame count falls back to a probe', { finalInfo: { ...good, frameCount: null } }],
      ['a frame rate within tolerance', { finalInfo: { ...good, fps: 24.005 } }],
      ['a duration within tolerance', { finalDuration: 1.05 }],
    ])('publishes an output with %s', async (_label, knobs) => {
      const { params } = await queued();
      Object.assign(state, knobs);
      const completed = vi.fn(); videoGenEvents.once('completed', completed);
      await runVideoUpscale(params);
      expect(completed).toHaveBeenCalledOnce();
      expect(state.rows[0]).toMatchObject({ id: jobId, upscaleMethod: 'topaz' });
    });

    describe('after a local cancellation', () => {
      const cancelDuringUpload = async (params, { statusResponse, beforeCancel }) => {
        let uploadStarted;
        const started = new Promise(resolve => { uploadStarted = resolve; });
        const requests = [];
        vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
          requests.push(opts.method || 'GET');
          if (url.endsWith('/accept')) return response({ urls: ['https://bucket.s3.amazonaws.com/upload'] });
          if (url.includes('amazonaws.com/upload')) return new Promise((_resolve, reject) => {
            uploadStarted(); opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
          if (opts.method === 'DELETE') return response({});
          if (url.endsWith('/status')) return statusResponse();
          throw new Error('Unexpected request');
        }));
        const failed = vi.fn(); videoGenEvents.once('failed', failed);
        const running = runVideoUpscale(params);
        await started;
        beforeCancel?.();
        expect(cancel(jobId)).toBe(true);
        await running;
        return { failed: failed.mock.calls[0][0], requests };
      };

      it('does not query or cancel the provider with a credential that changed since the estimate', async () => {
        const { params } = await queued();
        const { failed, requests } = await cancelDuringUpload(params, { statusResponse: () => response({ status: 'canceled' }), beforeCancel: () => { state.key = 'a-different-account-key'; } });
        expect(requests).not.toContain('DELETE');
        expect(failed.remoteCancellationConfirmed).toBe(false);
        expect(failed.error).toMatch(/unconfirmed/);
        expect(state.result.topazUncertain).toBe(true);
        expect(state.result.topazRecoveryAvailable).toBeUndefined();
      });

      it('stays uncertain when the provider status cannot be read after the cancel request', async () => {
        const { params } = await queued();
        const { failed, requests } = await cancelDuringUpload(params, { statusResponse: () => response({ message: 'down' }, 500) });
        expect(requests).toContain('DELETE');
        expect(failed.remoteCancellationConfirmed).toBe(false);
        expect(failed.error).toMatch(/unconfirmed/);
        expect(state.result.topazUncertain).toBe(true);
      });

      it('tells the user when Topaz completed before the cancellation', async () => {
        const { params } = await queued();
        const { failed } = await cancelDuringUpload(params, { statusResponse: () => response({ status: 'complete' }) });
        expect(failed.error).toBe('Topaz completed before cancellation; retrieve the result from the queue.');
        expect(failed.remoteCancellationConfirmed).toBe(false);
      });
    });
  });

  describe('charges after a cancel or a second click', () => {
    const estimateRequest = ['https://api.topazlabs.com/video/', 'POST'];
    const requestUrl = `https://api.topazlabs.com/video/${requestId}`;
    const stagingDir = () => join(PATHS.videos, '.topaz-staging');
    const clearStaging = () => rm(stagingDir(), { recursive: true, force: true });
    const run = async params => {
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      await runVideoUpscale(params);
      expect(failed).toHaveBeenCalledOnce();
      return failed.mock.calls[0][0];
    };
    // Changes only the `/status` reply; every other request keeps the default answer and is still recorded.
    const answerStatus = (...statuses) => {
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (!url.endsWith('/status')) return base(url, opts);
        state.fetches.push([url, opts.method || 'GET']);
        return response({ status: statuses.length > 1 ? statuses.shift() : statuses[0], download: { url: 'https://bucket.s3.amazonaws.com/output' } });
      }));
    };
    beforeEach(async () => { await clearStaging(); vi.mocked(enqueueJob).mockClear(); });
    afterEach(async () => { videoGenEvents.removeAllListeners('failed'); vi.restoreAllMocks(); await clearStaging(); });

    it('ends as a confirmed cancel without accepting when canceled during the source check', async () => {
      const { params } = await queued();
      const failed = vi.fn(); videoGenEvents.once('failed', failed);
      const running = runVideoUpscale(params);
      expect(cancel(jobId)).toBe(true);
      await expect(running).resolves.toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith({ generationId: jobId, error: 'Canceled before Topaz acceptance.', remoteCancellationConfirmed: true });
      expect(state.fetches).toEqual([estimateRequest]);
    });

    it('does not accept after a restart when the cancel was saved before acceptance', async () => {
      const { params } = await queued();
      await expect(run({ ...params, topazCancelRequested: true })).resolves.toMatchObject({ error: 'Canceled before Topaz acceptance.', remoteCancellationConfirmed: true });
      expect(state.fetches).toEqual([estimateRequest]);
    });

    it.each(['accepted', 'processing'])('cancels at Topaz after a restart when the request was already %s, without uploading the video', async phase => {
      const { params } = await queued();
      state.result.topazPhase = phase;
      state.fetches = [];
      answerStatus(phase, 'canceled');
      await expect(run({ ...params, topazCancelRequested: true })).resolves.toMatchObject({ error: 'Topaz confirmed cancellation.', remoteCancellationConfirmed: true });
      expect(state.fetches).toEqual([[`${requestUrl}/status`, 'GET'], [requestUrl, 'DELETE'], [`${requestUrl}/status`, 'GET']]);
    });

    it('queues one paid upscale when two tabs start the same clip at once', async () => {
      const quotes = [await quoteTopaz(sourceId), await quoteTopaz(sourceId)];
      const results = await Promise.allSettled(quotes.map(({ token }) => enqueueTopazUpscale(sourceId, token)));
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(result => result.status === 'rejected').reason).toMatchObject({ code: 'TOPAZ_PENDING' });
      expect(enqueueJob).toHaveBeenCalledTimes(1);
    });

    it('queues one recovery when two tabs ask for the same finished result', async () => {
      state.job = { kind: 'video-upscale', status: 'failed', params: { mode: 'topaz', requestId, historyId: sourceId }, result: { topazRecoveryAvailable: true } };
      const results = await Promise.allSettled([recoverTopazResult(jobId), recoverTopazResult(jobId)]);
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(result => result.status === 'rejected').reason).toMatchObject({ code: 'TOPAZ_PENDING' });
      expect(enqueueJob).toHaveBeenCalledTimes(1);
    });

    it('sends nothing when the API key changed since the estimate', async () => {
      const { params } = await queued();
      state.key = 'a-different-account-key';
      await expect(run(params)).resolves.toMatchObject({ error: expect.stringContaining('credential changed since the estimate') });
      expect(state.fetches).toEqual([estimateRequest]);
      // Nothing was bought, so the clip stays free for a new estimate.
      state.related = [state.job];
      expect(() => assertNoPendingTopaz(sourceId)).not.toThrow();
    });

    it('queues nothing and deletes the prepared copy when the source was replaced after the estimate', async () => {
      const { token } = await quoteTopaz(sourceId);
      expect(await readdir(stagingDir())).not.toEqual([]);
      await writeFile(join(PATHS.videos, 'source.mp4'), 'a replaced source');
      await expect(enqueueTopazUpscale(sourceId, token)).rejects.toMatchObject({ status: 409, code: 'TOPAZ_SOURCE_CHANGED' });
      expect(enqueueJob).not.toHaveBeenCalled();
      expect(state.fetches).toEqual([estimateRequest]);
      expect(await readdir(stagingDir())).toEqual([]);
    });

    it('queues an estimate only once', async () => {
      const { token } = await quoteTopaz(sourceId);
      await enqueueTopazUpscale(sourceId, token);
      // An estimate that stays listed also deletes the queued job's prepared copy when it expires.
      await expect(enqueueTopazUpscale(sourceId, token)).rejects.toMatchObject({ status: 409, code: 'TOPAZ_QUOTE_EXPIRED' });
      expect(enqueueJob).toHaveBeenCalledOnce();
    });

    it('queues nothing for an estimate older than 15 minutes', async () => {
      const { token } = await quoteTopaz(sourceId);
      const later = Date.now() + 16 * 60_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      await expect(enqueueTopazUpscale(sourceId, token)).rejects.toMatchObject({ status: 409, code: 'TOPAZ_QUOTE_EXPIRED' });
      expect(enqueueJob).not.toHaveBeenCalled();
    });

    it('deletes the prepared copy when the queue refuses the job', async () => {
      const { token } = await quoteTopaz(sourceId);
      vi.mocked(enqueueJob).mockRejectedValueOnce(new Error('synthetic queue refusal'));
      await expect(enqueueTopazUpscale(sourceId, token)).rejects.toThrow('synthetic queue refusal');
      expect(state.fetches).toEqual([estimateRequest]);
      expect(await readdir(stagingDir())).toEqual([]);
    });

    it('settles the job when Topaz says the render failed, so the clip can be upscaled again', async () => {
      const { params } = await queued();
      answerStatus('failed');
      await expect(run(params)).resolves.toMatchObject({ error: 'Topaz reported that processing failed.' });
      expect(state.result.topazUncertain).toBe(false);
      state.related = [{ ...state.job, result: state.result }];
      expect(() => assertNoPendingTopaz(sourceId)).not.toThrow();
    });

    it('leaves the job uncertain after an answer Topaz does not document', async () => {
      const { params } = await queued();
      // A run that wrongly keeps polling gets `complete` next; skip its poll sleep so it fails on the assertions.
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 0 : ms, ...args));
      answerStatus('paused', 'complete');
      await expect(run(params)).resolves.toMatchObject({ error: 'Topaz returned an unknown request state.' });
      expect(state.result.topazUncertain).toBe(true);
    });

    it('does not confirm an upload Topaz storage refused', async () => {
      const { params } = await queued();
      const base = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (opts.method !== 'PUT') return base(url, opts);
        state.fetches.push([url, 'PUT']);
        return new Response('', { status: 403 });
      }));
      await expect(run(params)).resolves.toMatchObject({ error: 'Topaz video transfer failed (HTTP 403).' });
      expect(state.fetches).toEqual([estimateRequest, [`${requestUrl}/accept`, 'PATCH'], ['https://bucket.s3.amazonaws.com/upload', 'PUT']]);
      expect(state.result.topazUncertain).toBe(true);
    });
  });
});
