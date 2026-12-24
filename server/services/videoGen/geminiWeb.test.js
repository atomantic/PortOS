import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { chmod, copyFile, mkdir, rm, writeFile, access, readFile, symlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const TEST_ROOT = join(tmpdir(), `portos-gemini-video-test-${process.pid}-${Date.now()}`);

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  actual.PATHS.videos = join(TEST_ROOT, 'videos');
  actual.PATHS.data = join(TEST_ROOT, 'data');
  actual.PATHS.videoThumbnails = join(TEST_ROOT, 'thumbnails');
  actual.PATHS.uploads = join(TEST_ROOT, 'uploads');
  actual.PATHS.images = join(TEST_ROOT, 'images');
  actual.PATHS.imageRefs = join(TEST_ROOT, 'image-refs');
  return { ...actual, ensureDir: vi.fn(async (dir) => mkdir(dir, { recursive: true })) };
});

vi.mock('../../lib/ffmpeg.js', async () => ({
  ...(await vi.importActual('../../lib/ffmpeg.js')),
  optimizeForStreaming: vi.fn(async () => {}),
  generateThumbnail: vi.fn(async (_path, jobId) => `${jobId}.jpg`),
  probeVideoGeometry: vi.fn(async () => ({ width: 1280, height: 720, fps: 24, durationSec: 10, numFrames: 240 })),
  stripMediaContainerMetadata: vi.fn(async (src, dst) => { await copyFile(src, dst); await chmod(dst, 0o600); return dst; }),
}));

// Short waits so the busy-retry tests run in milliseconds; the classifier and loop are the real ones.
vi.mock('../../lib/provider/providerTransientRetry.js', async () => {
  const actual = await vi.importActual('../../lib/provider/providerTransientRetry.js');
  const delaysMs = [20, 20];
  return {
    ...actual,
    TRANSIENT_RETRY_DELAYS_MS: delaysMs,
    runWithTransientRetry: (attempt, options) => actual.runWithTransientRetry(attempt, { ...options, delaysMs, tickMs: 10 }),
  };
});

const BUSY = "Gemini did not render this clip: I'm sorry, I'm experiencing unusually high traffic right now generating videos and am at full capacity. Please try again later.";
const refused = (message) => Object.assign(new Error(message), { code: 'GEMINI_WEB_REFUSED' });

const renderOnGeminiWeb = vi.fn();
// The driver's pure busy-retry rules stay real; only the browser work is faked.
vi.mock('./geminiWebDriver.js', async (importOriginal) => ({
  ...(await importOriginal()), renderOnGeminiWeb, closeGeminiWebSession: vi.fn(async () => {}),
}));

const gemini = await import('./geminiWeb.js');
const { probeVideoGeometry } = await import('../../lib/ffmpeg.js');
const { videoGenEvents } = await import('./events.js');
const { loadHistory, mutateVideoHistory } = await import('./history.js');

const finished = (jobId) => new Promise((resolve) => {
  for (const type of ['completed', 'failed']) {
    videoGenEvents.on(type, (event) => { if (event.generationId === jobId) resolve({ type, ...event }); });
  }
});

let staged;
let sheet;
let bikes;
beforeEach(async () => {
  videoGenEvents.removeAllListeners();
  renderOnGeminiWeb.mockReset();
  await rm(TEST_ROOT, { recursive: true, force: true });
  await mkdir(join(TEST_ROOT, 'data'), { recursive: true });
  await mkdir(join(TEST_ROOT, 'uploads'), { recursive: true });
  staged = join(TEST_ROOT, 'uploads', 'frame.png');
  await writeFile(staged, 'frame');
  // Cast sheets live in the image library: a gallery image and a reference image.
  await mkdir(join(TEST_ROOT, 'images'), { recursive: true });
  await mkdir(join(TEST_ROOT, 'image-refs'), { recursive: true });
  sheet = join(TEST_ROOT, 'images', 'sheet.png');
  bikes = join(TEST_ROOT, 'image-refs', 'bikes.png');
  for (const path of [sheet, bikes]) await writeFile(path, 'image');
});
afterAll(() => rm(TEST_ROOT, { recursive: true, force: true }));

describe('Gemini web video lane', () => {
  it('publishes the clip Gemini delivered and records the chat it came from', async () => {
    const progress = [];
    videoGenEvents.on('progress', (event) => progress.push(event.progress));
    renderOnGeminiWeb.mockImplementation(async ({ outputPath, onPhase }) => {
      for (const phase of ['open', 'attach', 'send', 'wait', 'wait', 'fetch']) onPhase(phase);
      await writeFile(outputPath, 'clip');
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });
    const done = finished('job-1');
    await gemini.generateVideo({
      jobId: 'job-1', prompt: 'she rides past', frameAspect: '9:16', sourceImagePath: staged, uploadedTempPath: staged,
      castReferences: [{ path: sheet, label: 'Ada' }, { path: bikes, label: 'Bikes' }],
    });
    expect((await done).type).toBe('completed');

    // The start frame goes first with sanitized staged filenames, and the prompt and aspect reach the composer as chosen.
    expect(renderOnGeminiWeb).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'she rides past', aspectChoice: 'Portrait (9:16)',
    }));
    const uploadedFiles = renderOnGeminiWeb.mock.calls[0][0].files;
    expect(uploadedFiles.map((p) => basename(p))).toEqual(['input-1.png', 'input-2.png', 'input-3.png']);
    await expect(access(dirname(uploadedFiles[0]))).rejects.toThrow();
    const record = (await loadHistory()).find((item) => item.id === 'job-1');
    expect(record).toMatchObject({
      modelId: 'gemini:gemini-omni-1.2-flash',
      sentPrompt: 'she rides past',
      geminiChatUrl: 'https://gemini.google.com/app/example',
      durationSec: 10,
      sourceImageFile: 'frame.png',
      castReferenceFiles: ['sheet.png', 'bikes.png'],
    });
    // The queue's meter only moves forward, and the staged copy is gone.
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBeGreaterThan(0.9);
    await expect(access(staged)).rejects.toThrow();
  });

  it('attaches start frame, end frame, and cast references in order with a frame-role guide', async () => {
    const endFrame = join(TEST_ROOT, 'images', 'end.png');
    await writeFile(endFrame, 'end-image');
    renderOnGeminiWeb.mockImplementation(async ({ outputPath }) => {
      await writeFile(outputPath, 'clip');
      return { chatUrl: 'https://gemini.google.com/app/end-frame' };
    });
    const done = finished('job-end-1');
    await gemini.generateVideo({
      jobId: 'job-end-1', prompt: 'she smiles at the lens', frameAspect: '16:9',
      sourceImagePath: staged, lastImagePath: endFrame, uploadedTempPath: staged,
      castReferences: [{ path: sheet, label: 'Ada' }, { path: bikes, label: 'Bikes' }],
    });
    expect((await done).type).toBe('completed');

    const expectedGuide = 'Image 1 is the start frame of the video. Image 2 is the end frame of the video. Image 3 is the reference for Ada. Image 4 is the reference for Bikes.';
    const expectedPrompt = `${expectedGuide}\n\nshe smiles at the lens`;
    expect(renderOnGeminiWeb).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expectedPrompt,
      aspectChoice: 'Landscape (16:9)',
      keepTabOnSuccess: true,
    }));
    expect(renderOnGeminiWeb.mock.calls[0][0].files.map((p) => basename(p))).toEqual([
      'input-1.png', 'input-2.png', 'input-3.png', 'input-4.png',
    ]);
    const record = (await loadHistory()).find((item) => item.id === 'job-end-1');
    expect(record).toMatchObject({
      modelId: 'gemini:gemini-omni-1.2-flash',
      prompt: 'she smiles at the lens',
      sentPrompt: expectedPrompt,
      promptAdditions: [{ id: 'gemini-frame-guide', label: 'Start & end frames', text: expectedGuide }],
    });
  });

  it('refuses an end frame without a start frame or alongside clip refinement', async () => {
    await expect(gemini.generateVideo({
      jobId: 'job-end-missing-start', prompt: 'she smiles', lastImagePath: sheet,
    })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    const source = await sourceTake({ filename: 'orig-end.mp4' });
    await expect(gemini.generateVideo({
      jobId: 'job-end-refine', prompt: 'keep motion', ...source, lastImagePath: sheet,
    })).rejects.toMatchObject({ status: 400, code: 'VIDEO_REFINE_INPUT_INVALID' });
  });

  async function sourceTake({ filename = 'original.mp4', link = null } = {}) {
    await mkdir(join(TEST_ROOT, 'videos'), { recursive: true });
    const sourceVideoPath = join(TEST_ROOT, 'videos', filename);
    if (link) await symlink(link, sourceVideoPath);
    else await writeFile(sourceVideoPath, 'original clip');
    const refinement = { sourceId: 'original-take', sourceFilename: filename };
    await mutateVideoHistory((history) => [...history, { id: refinement.sourceId, filename }], { stampOrigin: false });
    return { sourceVideoPath, refinement };
  }

  it('refines the stored source clip with exactly the selected images and stores a separate result', async () => {
    const source = await sourceTake();
    const prompt = 'Keep the motion.\nMatch the reference lighting.';
    renderOnGeminiWeb.mockImplementation(async ({ outputPath }) => {
      await writeFile(outputPath, 'refined clip');
      return { chatUrl: 'https://gemini.google.com/app/edit' };
    });
    const done = finished('refine-1');
    await gemini.generateVideo({ jobId: 'refine-1', prompt, ...source, frameAspect: '9:16',
      castReferences: [{ path: bikes }, { path: sheet }] });
    expect((await done).type).toBe('completed');
    expect(renderOnGeminiWeb).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sourceClip: true, aspectChoice: null, prompt,
    }));
    const refineFiles = renderOnGeminiWeb.mock.calls[0][0].files;
    expect(refineFiles.map((p) => basename(p))).toEqual(['input-clip.mp4', 'input-1.png', 'input-2.png']);
    await expect(access(dirname(refineFiles[0]))).rejects.toThrow();
    expect(await readFile(source.sourceVideoPath, 'utf8')).toBe('original clip');
    expect(await loadHistory()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'original-take', filename: 'original.mp4' }),
      expect.objectContaining({ id: 'refine-1', filename: 'refine-1.mp4', refinedFrom: 'original-take', mode: 'video', sentPrompt: prompt }),
    ]));
  });

  it.each([
    ['an arbitrary path', ({ outside }) => ({ sourceVideoPath: outside })],
    ['a disappeared take', ({ source }) => ({ refinement: { ...source.refinement, sourceId: 'gone' } })],
    ['a traversing filename', ({ source }) => ({ refinement: { ...source.refinement, sourceFilename: '../original.mp4' } })],
    ['a linked source file', () => ({})],
    ['a separate start frame', () => ({ sourceImagePath: sheet })],
    ['more than five images', () => ({ castReferences: Array.from({ length: 6 }, () => ({ path: sheet })) })],
    ['a missing reference path', () => ({ castReferences: [{ path: bikes }, {}] })],
    ['an outside reference with a matching library basename', () => ({ castReferences: [{ path: join(TEST_ROOT, 'somewhere-else', 'sheet.png') }] })],
  ])('refuses %s before opening Gemini', async (label, override) => {
    const outside = join(TEST_ROOT, 'outside.mp4');
    await writeFile(outside, 'outside');
    const source = await sourceTake({ link: label === 'a linked source file' ? outside : null });
    const done = finished('refine-2');
    await gemini.generateVideo({ jobId: 'refine-2', prompt: 'keep motion', ...source, ...override({ source, outside }) });
    expect((await done).type).toBe('failed');
    expect(renderOnGeminiWeb).not.toHaveBeenCalled();
    await expect(access(source.sourceVideoPath)).resolves.toBeUndefined();
    expect(await readFile(outside, 'utf8')).toBe('outside');
  });

  it('will not replace or clean up the source if an invalid job id collides with it', async () => {
    const source = await sourceTake();
    await expect(gemini.generateVideo({ jobId: 'original', prompt: 'keep motion', ...source }))
      .rejects.toMatchObject({ code: 'VIDEO_REFINE_SOURCE_UNAVAILABLE' });
    expect(renderOnGeminiWeb).not.toHaveBeenCalled();
    expect(await readFile(source.sourceVideoPath, 'utf8')).toBe('original clip');
  });

  // The browser uploads whatever it is handed, and job params are persisted state a planner
  // can author: only this job's own staged uploads and library images may reach it.
  it.each([
    ['a start frame outside the image library', (outside) => ({ sourceImagePath: outside })],
    ['a reference outside the image library', (outside) => ({ sourceImagePath: staged, uploadedTempPath: staged, castReferences: [{ path: outside, label: 'Ada' }] })],
    ['a staged upload this job does not own', () => ({ sourceImagePath: staged })],
  ])('refuses %s before the browser opens', async (_label, inputs) => {
    const outside = join(TEST_ROOT, 'private-notes.png');
    await writeFile(outside, 'private');
    const params = inputs(outside);
    const done = finished('job-9');
    await gemini.generateVideo({ jobId: 'job-9', prompt: 'x', ...params });
    const outcome = await done;
    expect(outcome.type).toBe('failed');
    expect(outcome.error).toContain('outside the allowed image roots');
    expect(renderOnGeminiWeb).not.toHaveBeenCalled();
    // The refused file is untouched. A staged input is removed only by the job that owns it.
    await expect(access(outside)).resolves.toBeUndefined();
    if (params.uploadedTempPath) await expect(access(staged)).rejects.toThrow();
    else await expect(access(staged)).resolves.toBeUndefined();
  });

  it('fails the job with what the driver reported and removes the staged input', async () => {
    renderOnGeminiWeb.mockRejectedValue(refused('Gemini did not render this clip: you reached your limit'));
    const done = finished('job-2');
    await gemini.generateVideo({ jobId: 'job-2', prompt: 'x', sourceImagePath: staged, uploadedTempPath: staged });
    const outcome = await done;
    expect(outcome.type).toBe('failed');
    expect(outcome.error).toContain('you reached your limit');
    // A usage limit is not a busy answer: no resend.
    expect(renderOnGeminiWeb).toHaveBeenCalledTimes(1);
    await expect(access(staged)).rejects.toThrow();
  });

  it('resends after Gemini says it is at capacity and shows the wait on the job', async () => {
    const retries = [];
    videoGenEvents.on('progress', (event) => { if (event.retry) retries.push(event.retry); });
    renderOnGeminiWeb
      .mockRejectedValueOnce(refused(BUSY))
      .mockImplementationOnce(async ({ outputPath }) => {
        await writeFile(outputPath, 'clip');
        return { chatUrl: 'https://gemini.google.com/app/example' };
      });
    const done = finished('job-4');
    await gemini.generateVideo({ jobId: 'job-4', prompt: 'x' });
    expect((await done).type).toBe('completed');
    expect(renderOnGeminiWeb).toHaveBeenCalledTimes(2);
    // One session across the resends, so the second presses Retry in the first one's chat.
    const [[first], [second]] = renderOnGeminiWeb.mock.calls;
    expect(first.session).toBeTruthy();
    expect(second.session).toBe(first.session);
    expect(retries[0]).toMatchObject({ attempt: 1, of: 2, reason: 'busy' });
  });

  it('fails with Gemini\'s words and the Retry step once it stays busy through every retry', async () => {
    renderOnGeminiWeb.mockRejectedValue(refused(BUSY));
    const done = finished('job-5');
    await gemini.generateVideo({ jobId: 'job-5', prompt: 'x' });
    const outcome = await done;
    expect(outcome.type).toBe('failed');
    expect(renderOnGeminiWeb).toHaveBeenCalledTimes(3);
    expect(outcome.error).toContain('at full capacity');
    expect(outcome.error).toContain('still busy after 2 retries');
    expect(outcome.error).toContain('tap Retry');
  });

  it('never resends a render that timed out, since it may still finish and charge', async () => {
    renderOnGeminiWeb.mockRejectedValue(Object.assign(new Error('Gemini did not deliver a video in time. Please try again later.'), { code: 'GEMINI_WEB_TIMEOUT' }));
    const done = finished('job-6');
    await gemini.generateVideo({ jobId: 'job-6', prompt: 'x' });
    expect((await done).type).toBe('failed');
    expect(renderOnGeminiWeb).toHaveBeenCalledTimes(1);
  });

  it('cancels the wait through the driver signal', async () => {
    renderOnGeminiWeb.mockImplementation(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Canceled')));
    }));
    const done = finished('job-3');
    await gemini.generateVideo({ jobId: 'job-3', prompt: 'x' });
    await vi.waitFor(() => expect(renderOnGeminiWeb).toHaveBeenCalled());
    expect(gemini.cancel('job-3')).toBe(true);
    expect((await done).type).toBe('failed');
  });

  it('discards output and skips publication when canceled during probeVideoGeometry', async () => {
    let releaseProbe;
    const probeEntered = new Promise((resolve) => {
      probeVideoGeometry.mockImplementationOnce(() => new Promise((finishProbe) => {
        releaseProbe = () => finishProbe({ width: 1280, height: 720, fps: 24, durationSec: 10, numFrames: 240 });
        resolve();
      }));
    });
    let downloadedPath;
    renderOnGeminiWeb.mockImplementation(async ({ outputPath }) => {
      downloadedPath = outputPath;
      await writeFile(outputPath, 'clip');
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });
    const events = [];
    for (const type of ['completed', 'failed']) {
      videoGenEvents.on(type, (event) => { if (event.generationId === 'job-7') events.push(type); });
    }
    const done = finished('job-7');
    await gemini.generateVideo({ jobId: 'job-7', prompt: 'x', sourceImagePath: staged, uploadedTempPath: staged });
    await probeEntered;
    expect(gemini.cancel('job-7')).toBe(true);
    releaseProbe();
    const outcome = await done;
    expect(outcome.type).toBe('failed');
    expect(outcome.error).toBe('Canceled');
    expect(events).toEqual(['failed']);
    await expect(access(downloadedPath)).rejects.toThrow();
    await expect(access(staged)).rejects.toThrow();
    expect((await loadHistory()).find((item) => item.id === 'job-7')).toBeUndefined();
  });

  it('cancels cleanly when outputPath is already absent at discard time', async () => {
    renderOnGeminiWeb.mockImplementation(async () => {
      expect(gemini.cancel('job-8')).toBe(true);
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });
    const done = finished('job-8');
    await gemini.generateVideo({ jobId: 'job-8', prompt: 'x' });
    const outcome = await done;
    expect(outcome.type).toBe('failed');
    expect(outcome.error).toBe('Canceled');
    expect((await loadHistory()).find((item) => item.id === 'job-8')).toBeUndefined();
  });
});

// The lane's observable contract: the SSE frames a subscriber sees and the
// lifecycle events the queue settles on. Captured from the lane's own
// pre-#21622 lifecycle; the hosted video runner must reproduce them exactly.
describe('Gemini web video lane — frame sequence', () => {
  const record = (jobId) => {
    const frames = [];
    const res = { writeHead: vi.fn(), write: (msg) => frames.push(JSON.parse(msg.slice(6))), end: vi.fn(), on: vi.fn() };
    expect(gemini.attachSseClient(jobId, res)).toBe(true);
    const events = [];
    for (const name of ['status', 'progress', 'completed', 'failed']) {
      videoGenEvents.on(name, (payload) => { if (payload.generationId === jobId) events.push(name === 'failed' ? `${name}:${payload.error}` : name); });
    }
    return { frames, events };
  };
  const strip = (frames) => frames.map(({ type, message, phase, error, code }) =>
    Object.fromEntries(Object.entries({ type, message, phase, error, code }).filter(([, v]) => v !== undefined)));
  const later = () => new Promise((resolve) => setImmediate(resolve));

  it('success', async () => {
    renderOnGeminiWeb.mockImplementation(async ({ outputPath, onPhase }) => {
      await later();
      for (const phase of ['open', 'attach', 'send', 'wait', 'fetch']) onPhase(phase);
      await writeFile(outputPath, 'clip');
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });
    const done = finished('seq-success');
    await gemini.generateVideo({ jobId: 'seq-success', prompt: 'x' });
    const seen = record('seq-success');
    await done;
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Waiting for the PortOS Browser…', phase: 'submit' },
      { type: 'status', message: 'Opening Gemini in the PortOS Browser…', phase: 'submit' },
      { type: 'status', message: 'Uploading the media and references…', phase: 'submit' },
      { type: 'status', message: 'Sending the prompt to Gemini…', phase: 'submit' },
      { type: 'status', message: 'Gemini is rendering…', phase: 'render' },
      { type: 'status', message: 'Downloading video…', phase: 'fetch' },
      { type: 'complete' },
    ]);
    expect(seen.events).toEqual([
      'progress', 'status', 'progress', 'status', 'progress', 'status', 'progress', 'status', 'progress', 'status', 'completed',
    ]);
  });

  it('provider failure', async () => {
    renderOnGeminiWeb.mockImplementation(async ({ onPhase }) => {
      await later();
      onPhase('open');
      throw refused('Gemini did not render this clip: you reached your limit');
    });
    const done = finished('seq-failure');
    await gemini.generateVideo({ jobId: 'seq-failure', prompt: 'x' });
    const seen = record('seq-failure');
    await done;
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Waiting for the PortOS Browser…', phase: 'submit' },
      { type: 'status', message: 'Opening Gemini in the PortOS Browser…', phase: 'submit' },
      { type: 'error', error: 'Gemini did not render this clip: you reached your limit' },
    ]);
    expect(seen.events).toEqual(['progress', 'status', 'failed:Gemini did not render this clip: you reached your limit']);
  });

  it('refused input', async () => {
    const done = finished('seq-refused');
    await gemini.generateVideo({ jobId: 'seq-refused', prompt: 'x', sourceImagePath: join(TEST_ROOT, 'elsewhere.png') });
    const seen = record('seq-refused');
    await done;
    // The refusal carries no error code on the wire.
    expect(strip(seen.frames).at(-1)).toEqual(
      { type: 'error', error: 'A start frame or reference for this render is unavailable or outside the allowed image roots: elsewhere.png' },
    );
    expect(renderOnGeminiWeb).not.toHaveBeenCalled();
  });

  it('cancel', async () => {
    renderOnGeminiWeb.mockImplementation(({ onPhase, signal }) => new Promise((_, reject) => {
      setImmediate(() => onPhase('open'));
      signal.addEventListener('abort', () => reject(new Error('Canceled')));
    }));
    const done = finished('seq-cancel');
    await gemini.generateVideo({ jobId: 'seq-cancel', prompt: 'x' });
    const seen = record('seq-cancel');
    await vi.waitFor(() => expect(seen.frames).toHaveLength(2));
    expect(gemini.cancel('seq-cancel')).toBe(true);
    await done;
    expect(strip(seen.frames)).toEqual([
      { type: 'status', message: 'Waiting for the PortOS Browser…', phase: 'submit' },
      { type: 'status', message: 'Opening Gemini in the PortOS Browser…', phase: 'submit' },
      { type: 'error', error: 'Canceled' },
    ]);
    expect(seen.events).toEqual(['progress', 'status', 'failed:Canceled']);
  });
});
