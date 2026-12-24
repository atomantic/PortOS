import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import sharp from 'sharp';

const { fetchWithTimeout, imageGenEvents } = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
  imageGenEvents: { emit: vi.fn() },
}));

vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout }));
// One double answers both transports; `transport.real` sends the picture request to a loopback server instead.
const transport = vi.hoisted(() => ({ real: false }));
vi.mock('../../lib/aiToolkit/internal/streamTransport.js', async (importOriginal) => {
  const { requestProviderStream } = await importOriginal();
  return { requestProviderStream: (...args) => (transport.real ? requestProviderStream(...args) : fetchWithTimeout(...args)) };
});
// Real writes into a per-run temp dir, so the provider's own frame gate judges real bytes.
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  const actual = await importOriginal();
  return makePathsProxy(actual, {
    dataRoot: () => lazyTempDataRoot('portos-external-image-'),
    overrides: { atomicWrite: vi.fn(actual.atomicWrite) },
  });
});
vi.mock('../../lib/image/imageClean.js', () => ({ autoCleanGeneratedImage: vi.fn() }));
vi.mock('../imageGenEvents.js', () => ({ imageGenEvents }));
vi.mock('../instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));

import { atomicWrite } from '../../lib/fileUtils.js';
import { cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { closeLoopbackServer, startLoopbackServer } from '../../lib/testHelper.js';
import { naturalUniverseVisualProfile } from '../../lib/universe/universeVisualProfile.js';
import { generateImage, cancel, sdTarget } from './external.js';

const response = (json) => ({ ok: true, json: vi.fn().mockResolvedValue(json) });

afterAll(cleanupTempDataRoots);
afterEach(() => vi.useRealTimers());

beforeEach(() => {
  fetchWithTimeout.mockReset();
  imageGenEvents.emit.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('external image generation lifecycle', () => {
  it('uses the supplied queue id throughout the request, progress and publication', async () => {
    fetchWithTimeout.mockImplementation(async url => response(url.endsWith('/txt2img')
      ? { images: ['aGVsbG8='] }
      : { sd_model_checkpoint: 'example-model' }));
    const jobId = '22222222-2222-4222-8222-222222222222';
    const result = await generateImage({ sdapiUrl: 'http://example.test', prompt: 'a test image', jobId });
    expect(result).toMatchObject({ generationId: jobId, filename: `${jobId}.png` });
    expect(imageGenEvents.emit).toHaveBeenCalledWith('started', { generationId: jobId, totalSteps: 25 });
    const [, init] = fetchWithTimeout.mock.calls.find(([url]) => url.endsWith('/txt2img'));
    expect(JSON.parse(init.body).force_task_id).toBe(jobId);
    expect(cancel(jobId)).toBe(false);
  });

  it('refuses to send a pending prompt to a changed endpoint', async () => {
    await expect(generateImage({ sdapiUrl: 'https://new.example.test', sdTarget: sdTarget('https://example.test'), prompt: 'a test image' }))
      .rejects.toThrow('endpoint changed');
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('keeps the prompt and private endpoint out of logs without changing the render request', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const prompt = 'Example private portrait for alice@example.com';
    const sdapiUrl = 'https://example.com/private-model?key=example-secret';
    fetchWithTimeout.mockImplementation(async (url) => {
      if (url.endsWith('/txt2img')) throw new Error('stop after payload');
      return response({ sd_model_checkpoint: 'example-model', progress: 0, state: {} });
    });

    try {
      await expect(generateImage({ sdapiUrl, prompt })).rejects.toThrow('stop after payload');
      const [url, init] = fetchWithTimeout.mock.calls.find(([url]) => url.endsWith('/txt2img'));
      expect(url).toBe('https://example.com/sdapi/v1/txt2img');
      expect(JSON.parse(init.body).prompt).toBe(prompt);
      expect(log.mock.calls.flat().join('\n')).not.toMatch(/alice@example\.com|Example private portrait|example\.com|example-secret/);
    } finally {
      log.mockRestore();
    }
  });

  it('emits a failure when a terminal response cannot be read', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(response({ sd_model_checkpoint: 'example-model' }))
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockRejectedValue(new Error('malformed response')) });

    await expect(generateImage({ sdapiUrl: 'http://example.com', prompt: 'a test image' }))
      .rejects.toThrow('malformed response');

    expect(imageGenEvents.emit).toHaveBeenCalledWith('failed', expect.objectContaining({ error: 'malformed response' }));
  });

  it('sends no negative prompt unless the caller supplies one', async () => {
    // A built-in default ("blurry, low quality, …") used to be injected here and
    // fought deliberately soft, grainy looks; empty means the model gets none.
    fetchWithTimeout.mockImplementation(async (url) => {
      if (url.endsWith('/txt2img')) throw new Error('stop after payload');
      return response({ sd_model_checkpoint: 'example-model', progress: 0, state: {} });
    });

    await expect(generateImage({ sdapiUrl: 'http://example.com', prompt: 'a test image' }))
      .rejects.toThrow('stop after payload');

    const [, init] = fetchWithTimeout.mock.calls.find(([url]) => url.endsWith('/txt2img'));
    expect(JSON.parse(init.body).negative_prompt).toBe('');
  });

  it('only publishes progress for the active provider task during overlapping renders', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const lateProgress = Promise.withResolvers();
    const taskIds = new Map();
    const firstFrame = 'data:image/png;base64,Zmlyc3Q=';
    const secondFrame = 'data:image/jpeg;base64,c2Vjb25k';
    let delayProgress = false;
    let observation = { activeTask: 'independently-started-task', progress: 0.9, live_preview: secondFrame };

    fetchWithTimeout.mockImplementation(async (url, init) => {
      if (url.endsWith('/options')) return response({ sd_model_checkpoint: 'example-model' });
      if (url.endsWith('/txt2img')) {
        const { prompt, force_task_id: taskId } = JSON.parse(init.body);
        taskIds.set(prompt, taskId);
        return prompt === 'first' ? first.promise : second.promise;
      }
      if (url.endsWith('/sdapi/v1/progress')) {
        return response({ progress: observation.progress, current_image: 'Zmlyc3Q=' });
      }
      expect(url).toBe('http://example.test/internal/progress');
      expect(init.method).toBe('POST');
      const { id_task: taskId } = JSON.parse(init.body);
      if (delayProgress) return lateProgress.promise;
      const { activeTask, ...data } = observation;
      return response({ ...data, active: taskId === activeTask });
    });

    const sdapiUrl = 'http://example.test';
    const firstResult = generateImage({ sdapiUrl, prompt: 'first' });
    const secondResult = generateImage({ sdapiUrl, prompt: 'second' });
    const outcomes = Promise.all([firstResult, secondResult]);
    const progressEvents = () => imageGenEvents.emit.mock.calls.filter(([event]) => event === 'progress');
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(progressEvents()).toEqual([]);
      const firstId = taskIds.get('first');
      const secondId = taskIds.get('second');
      expect(firstId).toEqual(expect.any(String));
      expect(secondId).toEqual(expect.any(String));
      expect(firstId).not.toBe(secondId);

      observation = { activeTask: firstId, progress: 0.25, live_preview: firstFrame };
      await vi.advanceTimersByTimeAsync(500);
      expect(progressEvents()).toEqual([['progress', expect.objectContaining({
        generationId: firstId, progress: 0.25, currentImage: 'Zmlyc3Q=',
      })]]);

      first.resolve(response({ images: ['aGVsbG8='] }));
      await firstResult;

      observation = { activeTask: secondId, id_task: firstId, progress: 0.4, live_preview: firstFrame };
      await vi.advanceTimersByTimeAsync(500);
      expect(progressEvents()).toHaveLength(1);

      observation = { activeTask: secondId, progress: 0.5, eta: 3, live_preview: secondFrame };
      await vi.advanceTimersByTimeAsync(500);
      expect(progressEvents()).toHaveLength(2);
      expect(progressEvents()[1]).toEqual(['progress', expect.objectContaining({
        generationId: secondId, progress: 0.5, etaMs: 3000, currentImage: 'c2Vjb25k',
      })]);

      delayProgress = true;
      await vi.advanceTimersByTimeAsync(500);
      second.resolve(response({ images: ['aW1hZ2U='] }));
      await secondResult;
      lateProgress.resolve(response({ active: true, progress: 0.8 }));
      await vi.advanceTimersByTimeAsync(500);
      expect(progressEvents()).toHaveLength(2);
    } finally {
      first.resolve(response({ images: ['aGVsbG8='] }));
      second.resolve(response({ images: ['aW1hZ2U='] }));
      lateProgress.resolve(response({ active: false }));
      await outcomes;
    }
  });

  it.each([
    ['missing endpoint', { ok: false, status: 404 }, true],
    ['response without task activity', response({ progress: 0.75, live_preview: 'data:image/png;base64,Zmlyc3Q=' }), false],
    ['missing percent', response({ active: true, progress: null }), true],
  ])('settles generation with indeterminate progress for a %s', async (_name, observation, succeeds) => {
    vi.useFakeTimers();
    const render = Promise.withResolvers();
    fetchWithTimeout.mockImplementation(async (url) => {
      if (url.endsWith('/options')) return response({ sd_model_checkpoint: 'example-model' });
      if (url.endsWith('/txt2img')) return render.promise;
      return observation;
    });
    const pending = generateImage({ sdapiUrl: 'http://example.test', prompt: 'a test image' });
    const settled = succeeds
      ? expect(pending).resolves.toMatchObject({ path: expect.stringMatching(/^\/data\/images\//) })
      : expect(pending).rejects.toThrow('SD API error 503');
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      const urls = fetchWithTimeout.mock.calls.map(([url]) => url);
      expect(urls).toContain('http://example.test/internal/progress');
      expect(urls).not.toContain('http://example.test/sdapi/v1/progress');
      expect(imageGenEvents.emit).not.toHaveBeenCalledWith('progress', expect.anything());
    } finally {
      render.resolve(succeeds ? response({ images: ['aGVsbG8='] }) : { ok: false, status: 503, text: async () => '' });
      await settled;
    }
  });

  it('clears the polling interval when an unexpected progress handler error occurs', async () => {
    vi.useFakeTimers();
    const progressError = new Error('progress handler failed');
    imageGenEvents.emit.mockImplementation((event) => {
      if (event === 'progress') throw progressError;
    });
    const generation = Promise.withResolvers();
    fetchWithTimeout.mockImplementation(async url => {
      if (url.endsWith('/options')) return response({ sd_model_checkpoint: 'example-model' });
      if (url.endsWith('/txt2img')) return generation.promise;
      return response({ active: true, progress: 0.5 });
    });

    const pending = generateImage({ sdapiUrl: 'http://example.test', prompt: 'a test image' });
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('progress handler failed'));
      const polls = () => fetchWithTimeout.mock.calls.filter(([url]) => url.endsWith('/internal/progress'));
      expect(polls()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(polls()).toHaveLength(1);
    } finally {
      generation.resolve(response({ images: ['aW1hZ2U='] }));
      await pending;
    }
  });

});

it('publishes a source sidecar with exact prompt and profile facts for optional finishing', async () => {
  fetchWithTimeout.mockImplementation(async url => response(url.endsWith('/txt2img') ? { images: ['aGVsbG8='] } : { sd_model_checkpoint: 'example-model' }));
  const profile = naturalUniverseVisualProfile();
  const result = await generateImage({ sdapiUrl: 'http://example.test', prompt: 'Exact source prompt', visualProfile: profile, visualProfileRevision: 'example-revision' });
  const write = atomicWrite.mock.calls.find(([path]) => path.endsWith(result.filename.replace('.png', '.metadata.json')));
  expect(write).toBeDefined();
  expect(write[1]).toMatchObject({ prompt: 'Exact source prompt', visualProfile: profile, visualProfileRevision: 'example-revision', mode: 'external' });
});

it('records what a plain render was made with, so the gallery can show and remix it', async () => {
  atomicWrite.mockClear();
  fetchWithTimeout.mockImplementation(async url => response(url.endsWith('/txt2img')
    ? { images: ['aGVsbG8='], info: JSON.stringify({ seed: 987654 }) } : { sd_model_checkpoint: 'example-model' }));
  const result = await generateImage({ sdapiUrl: 'http://example.test', prompt: 'Plain prompt', negativePrompt: 'fog', width: 640, height: 512, cfgScale: 5 });
  const write = atomicWrite.mock.calls.find(([path]) => path.endsWith(result.filename.replace('.png', '.metadata.json')));
  expect(write?.[1]).toMatchObject({
    originInstanceId: 'local-inst', createdAt: expect.any(String), mode: 'external', model: 'example-model',
    prompt: 'Plain prompt', negativePrompt: 'fog', width: 640, height: 512, steps: 25, cfgScale: 5, seed: 987654,
  });
});

it('stops the render on the SD server when it is canceled', async () => {
  const jobId = '33333333-3333-4333-8333-333333333333';
  let submitted;
  const started = new Promise((resolve) => { submitted = resolve; });
  fetchWithTimeout.mockImplementation((url, init) => {
    if (url.endsWith('/txt2img')) {
      submitted();
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    return Promise.resolve(response(url.endsWith('/internal/progress')
      ? { active: JSON.parse(init.body).id_task === jobId } : { sd_model_checkpoint: 'example-model' }));
  });
  const pending = generateImage({ sdapiUrl: 'http://example.test', prompt: 'a test image', jobId });
  const settled = expect(pending).rejects.toThrow('aborted');
  await started;
  expect(cancel(jobId)).toBe(true);
  await settled;
  expect(fetchWithTimeout.mock.calls.some(([url, init]) => url === 'http://example.test/sdapi/v1/interrupt' && init.method === 'POST')).toBe(true);
});

it('fails a solid-fill render with DEGENERATE_FRAME and leaves no PNG behind', async () => {
  const solid = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
  fetchWithTimeout.mockImplementation(async url => response(url.endsWith('/txt2img') ? { images: [solid.toString('base64')] } : { sd_model_checkpoint: 'example-model' }));
  atomicWrite.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(generateImage({ sdapiUrl: 'http://example.test', prompt: 'a test image' }))
    .rejects.toMatchObject({ code: 'DEGENERATE_FRAME' });

  // The frame reached disk and was removed again, with no sidecar and no gallery completion.
  expect(atomicWrite.mock.calls.map(([path]) => path)).toEqual([expect.stringMatching(/\.png$/)]);
  expect(existsSync(atomicWrite.mock.calls[0][0])).toBe(false);
  expect(imageGenEvents.emit).not.toHaveBeenCalledWith('completed', expect.anything());
  expect(imageGenEvents.emit).toHaveBeenCalledWith('failed', expect.anything());
});

describe('a render that takes longer than five minutes', () => {
  const MINUTE = 60_000;
  const jobId = '44444444-4444-4444-8444-444444444444';
  const urls = () => fetchWithTimeout.mock.calls.map(([url]) => url);
  // Starts a render whose picture request stays open; `observe()` answers each progress read.
  const startSlowRender = async (observe) => {
    vi.useFakeTimers();
    const picture = Promise.withResolvers();
    fetchWithTimeout.mockImplementation(async (url, init) => {
      if (url.endsWith('/txt2img')) {
        init.signal.addEventListener('abort', () => picture.reject(init.signal.reason), { once: true });
        return picture.promise;
      }
      return url.endsWith('/internal/progress') ? observe() : response({ sd_model_checkpoint: 'example-model' });
    });
    const pending = generateImage({ sdapiUrl: 'http://example.test', prompt: 'a slow image', steps: 90, jobId });
    const outcome = pending.then((result) => ({ result }), (error) => ({ error: error.message }));
    await vi.advanceTimersByTimeAsync(0);
    return { picture, outcome };
  };

  it('saves the picture that arrives after six minutes, with its settings, and keeps the job alive', async () => {
    atomicWrite.mockClear();
    const { picture, outcome } = await startSlowRender(() => response({ active: true, progress: 0.5 }));
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    // The queue ends a job without activity, and this progress value never changed.
    expect(imageGenEvents.emit.mock.calls.filter(([event]) => event === 'activity').length).toBeGreaterThan(600);
    picture.resolve(response({ images: ['aGVsbG8='] }));
    expect(await outcome).toMatchObject({ result: { filename: `${jobId}.png` } });
    const sidecar = atomicWrite.mock.calls.find(([path]) => path.endsWith(`${jobId}.metadata.json`));
    expect(sidecar?.[1]).toMatchObject({ prompt: 'a slow image', steps: 90, mode: 'external' });
  });

  it.each([
    ['stops answering', () => { throw new TypeError('fetch failed'); }, 'stopped answering during the render'],
    ['restarts and no longer knows the task', () => response({ active: false, queued: false, completed: false }), 'ended the render without sending a picture'],
  ])('fails within minutes when the server %s', async (_name, afterwards, message) => {
    let alive = true;
    const { outcome } = await startSlowRender(() => (alive ? response({ active: true, progress: 0.5 }) : afterwards()));
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    alive = false;
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await outcome).toEqual({ error: expect.stringContaining(message) });
    expect(imageGenEvents.emit).toHaveBeenCalledWith('failed', expect.objectContaining({ generationId: jobId, error: expect.stringContaining(message) }));
  });

  it('gives up after 30 minutes on a server that never reports the task', async () => {
    const { outcome } = await startSlowRender(() => ({ ok: false, status: 404 }));
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(await outcome).toEqual({ error: 'The external image server did not finish within 30 minutes' });
  });

  it('stops the render on the server when it is canceled after six minutes', async () => {
    const { outcome } = await startSlowRender(() => response({ active: true, progress: 0.5 }));
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(urls()).not.toContain('http://example.test/sdapi/v1/interrupt');
    cancel(jobId);
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toHaveProperty('error');
    expect(urls()).toContain('http://example.test/sdapi/v1/interrupt');
  });
});

it('names a dropped connection without the address of the server', async () => {
  const server = await startLoopbackServer((req) => { req.resume(); req.on('end', () => req.socket.resetAndDestroy()); });
  transport.real = true;
  fetchWithTimeout.mockImplementation(async () => response({ sd_model_checkpoint: 'example-model' }));
  try {
    await expect(generateImage({ sdapiUrl: `http://127.0.0.1:${server.address().port}`, prompt: 'a test image' })).rejects.toThrow('fetch failed');
    expect(imageGenEvents.emit).toHaveBeenCalledWith('failed', expect.objectContaining({ error: 'Network error contacting image generation service' }));
  } finally {
    transport.real = false;
    await closeLoopbackServer(server);
  }
});
