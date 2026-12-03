import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GEMINI_WEB_IMAGE_MODEL } from '../../lib/geminiWebImage.js';
import { cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/paths.js';
import { imageGenEvents } from '../imageGenEvents.js';

vi.mock('../../lib/paths.js', async (original) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-gemini-web-image-') });
});

const renderOnGeminiWebImage = vi.fn();
const closeGeminiWebImageSession = vi.fn(async () => {});
const checkPortosBrowserReady = vi.fn();
vi.mock('./geminiWebDriver.js', () => ({
  renderOnGeminiWebImage,
  closeGeminiWebImageSession,
  checkPortosBrowserReady,
}));

const {
  cancelAll,
  checkConnection,
  geminiWebImageSentPrompt,
  generateImage,
  getActiveJobs,
} = await import('./geminiWeb.js');

const terminal = new Map();
const onComplete = (event) => terminal.set(event.generationId, { type: 'completed', ...event });
const onFail = (event) => terminal.set(event.generationId, { type: 'failed', ...event });
const waitForTerminal = async (jobId) => {
  await vi.waitFor(() => expect(terminal.has(jobId)).toBe(true));
  return terminal.get(jobId);
};

let generatedPng;
beforeAll(async () => {
  const width = 64;
  const height = 32;
  const pixels = Buffer.from(Array.from({ length: width * height * 3 }, (_, i) => (i % (width * 3) < (width / 2) * 3 ? 40 : 220)));
  generatedPng = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
  await mkdir(PATHS.images, { recursive: true });
});
afterAll(cleanupTempDataRoots);

beforeEach(() => {
  renderOnGeminiWebImage.mockReset();
  closeGeminiWebImageSession.mockReset().mockResolvedValue(undefined);
  checkPortosBrowserReady.mockReset().mockResolvedValue({ ok: true });
  imageGenEvents.on('completed', onComplete);
  imageGenEvents.on('failed', onFail);
});

afterEach(async () => {
  try {
    cancelAll();
    await vi.waitFor(() => expect(getActiveJobs()).toEqual([]));
  } finally {
    imageGenEvents.off('completed', onComplete);
    imageGenEvents.off('failed', onFail);
    terminal.clear();
  }
});

describe('imageGen/geminiWeb', () => {
  it('reports connection status from the PortOS Browser health probe', async () => {
    expect(await checkConnection()).toEqual({
      connected: true,
      mode: 'gemini',
      model: GEMINI_WEB_IMAGE_MODEL.label,
      modelId: GEMINI_WEB_IMAGE_MODEL.id,
    });
    checkPortosBrowserReady.mockResolvedValueOnce({ ok: false, reason: 'PortOS Browser is not running.' });
    expect(await checkConnection()).toMatchObject({
      connected: false,
      mode: 'gemini',
      reason: 'PortOS Browser is not running.',
    });
  });

  it('folds negativePrompt as Avoid: and records prompt additions', () => {
    const { fullPrompt, record } = geminiWebImageSentPrompt({
      prompt: 'industrial loft concert photo',
      negativePrompt: 'blurry, cartoon',
      inputImages: { initPath: null, referencePaths: [] },
    });
    expect(fullPrompt).toBe('industrial loft concert photo\nAvoid: blurry, cartoon');
    expect(record.sentPrompt).toBe(fullPrompt);
    expect(record.promptAdditions.some((a) => a.id === 'avoid')).toBe(true);
  });

  it('publishes generated PNG bytes and sidecar metadata with geminiChatUrl', async () => {
    renderOnGeminiWebImage.mockImplementation(async ({ onPhase }) => {
      onPhase?.('open');
      onPhase?.('send');
      onPhase?.('fetch');
      return { bytes: generatedPng, chatUrl: 'https://gemini.google.com/app/chat-123' };
    });

    const job = await generateImage({
      jobId: 'gemini-web-img-1',
      prompt: 'concert photo in hell loft',
      width: 1536,
      height: 640,
    });
    expect(job.mode).toBe('gemini');
    const done = await waitForTerminal(job.jobId);
    expect(done.type).toBe('completed');
    await access(join(PATHS.images, `${job.jobId}.png`));
    const sidecar = JSON.parse(await readFile(join(PATHS.images, `${job.jobId}.metadata.json`), 'utf8'));
    expect(sidecar.mode).toBe('gemini');
    expect(sidecar.model).toBe(GEMINI_WEB_IMAGE_MODEL.id);
    expect(sidecar.geminiChatUrl).toBe('https://gemini.google.com/app/chat-123');
    expect(sidecar.aspectRatio).toBe('16:9');
  });

  it('stages sanitized input images and fails cleanly when prompt is empty', async () => {
    await expect(generateImage({ jobId: 'empty-prompt', prompt: '   ' })).rejects.toMatchObject({ status: 400 });

    const refPath = join(PATHS.images, 'gemini-ref-src.png');
    await writeFile(refPath, generatedPng);
    let capturedFiles = [];
    renderOnGeminiWebImage.mockImplementation(async ({ files }) => {
      capturedFiles = files;
      return { bytes: generatedPng, chatUrl: 'https://gemini.google.com/app/chat-ref' };
    });

    const job = await generateImage({
      jobId: 'gemini-web-img-ref',
      prompt: 'relight as concert photo',
      referenceImagePaths: [refPath],
    });
    const done = await waitForTerminal(job.jobId);
    expect(done.type).toBe('completed');
    expect(capturedFiles).toHaveLength(1);
    expect(capturedFiles[0]).not.toBe(refPath);
  });
});
