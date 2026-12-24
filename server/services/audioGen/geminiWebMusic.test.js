import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-gemini-music-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
// Each test supplies its own render, so nothing reaches the PortOS Browser. ffmpeg discovery
// stays real (the media test needs it) but can be stubbed where no media is made.
vi.mock('../../lib/ffmpeg.js', async () => {
  const actual = await vi.importActual('../../lib/ffmpeg.js');
  return { ...actual, findFfmpeg: vi.fn(actual.findFfmpeg) };
});

const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { generateMusicOnGeminiWeb, normalizeStuckRetries } = await import('./geminiWebMusic.js');
const { GEMINI_WEB_TOOLS } = await import('../videoGen/geminiWebDriver.js');
const { ServerError } = await import('../../lib/errorHandler.js');
const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();

afterAll(cleanup);

const libraryFiles = async () => (await readdir(PATHS.music).catch(() => [])).sort();

describe('generateMusicOnGeminiWeb', () => {
  it('sends the message as written with the length and vocals choices', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const render = vi.fn(async () => { throw Object.assign(new Error('Sign in'), { code: 'PUBLISH_LOGIN_REQUIRED' }); });
    await expect(generateMusicOnGeminiWeb({
      prompt: 'Dusty soul ballad\n\nLyrics:\n[verse]\nslow light', length: 'Short', instrumentalOnly: true, render,
    })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    expect(render).toHaveBeenCalledOnce();
    const [request] = render.mock.calls[0];
    expect(request.tool).toBe(GEMINI_WEB_TOOLS.music);
    expect(request.prompt).toBe('Dusty soul ballad\n\nLyrics:\n[verse]\nslow light');
    expect(request.choices).toEqual([{ button: 'Length', choice: 'Short' }, { button: 'Vocals', choice: 'Instrumental' }]);
    // A failed render leaves nothing behind in the library.
    expect(await libraryFiles()).toEqual([]);
  });

  it('leaves the vocals to the prompt when the render is not instrumental', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const render = vi.fn(async () => { throw new Error('stop'); });
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', length: 'Standard', render })).rejects.toThrow('stop');
    expect(render.mock.calls[0][0]).toMatchObject({ prompt: 'Synth pop', choices: [{ button: 'Length', choice: 'Standard' }] });
  });

  it('refuses before the render, which spends a track, when ffmpeg is missing', async () => {
    findFfmpeg.mockResolvedValueOnce(null);
    const render = vi.fn();
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', render })).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });
    expect(render).not.toHaveBeenCalled();
  });

  it.skipIf(!ffmpeg || !ffprobe)("lands the MP4's audio in the library as a WAV and reports its measured length", async () => {
    const onActivity = vi.fn();
    const render = vi.fn(async ({ outputPath, onPhase }) => {
      onPhase('wait');
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'mp4', '-y', outputPath]);
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });
    const result = await generateMusicOnGeminiWeb({ prompt: 'A short tone', length: 'Short', render, onActivity });
    expect(result.filename).toMatch(/^music-gen-[0-9a-f-]+\.wav$/);
    expect(result.durationSec).toBeGreaterThan(1.5);
    expect(result.geminiChatUrl).toBe('https://gemini.google.com/app/example');
    expect(onActivity).toHaveBeenCalled();
    expect(await libraryFiles()).toEqual([result.filename]);
    expect((await stat(join(PATHS.music, result.filename))).size).toBeGreaterThan(44);
    expect(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', join(PATHS.music, result.filename)]).toString().trim()).toBe('audio');
  });

  it.skipIf(!ffmpeg || !ffprobe)('retries once on a stuck timeout, reports progress, and delivers the WAV on the second attempt', async () => {
    const progress = [];
    const onActivity = vi.fn();
    let calls = 0;
    const render = vi.fn(async ({ outputPath, onPhase }) => {
      calls += 1;
      onPhase('wait');
      if (calls === 1) {
        throw new ServerError('timed out', { status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true, stopped: true } });
      }
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'mp4', '-y', outputPath]);
      return { chatUrl: 'https://gemini.google.com/app/retry-ok' };
    });
    const result = await generateMusicOnGeminiWeb({
      prompt: 'Ambient synth', length: 'Short', instrumentalOnly: true, render, onActivity, onProgress: (payload) => progress.push(payload.message),
    });
    expect(render).toHaveBeenCalledTimes(2);
    expect(render.mock.calls[0][0]).toMatchObject({
      prompt: 'Ambient synth',
      choices: [{ button: 'Length', choice: 'Short' }, { button: 'Vocals', choice: 'Instrumental' }],
      stopOnStuck: true,
    });
    expect(render.mock.calls[1][0]).toMatchObject({
      prompt: 'Ambient synth',
      choices: [{ button: 'Length', choice: 'Short' }, { button: 'Vocals', choice: 'Instrumental' }],
      stopOnStuck: true,
    });
    expect(progress.some((msg) => /attempt 2 of 2/.test(msg) && /stuck/i.test(msg))).toBe(true);
    expect(result.geminiChatUrl).toBe('https://gemini.google.com/app/retry-ok');
    expect(result.durationSec).toBeGreaterThan(1.5);
  });

  it('fails with attempt count and stop status when all stuck retries are exhausted', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    let calls = 0;
    const render = vi.fn(async () => {
      calls += 1;
      throw new ServerError('timed out', {
        status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true, stopped: calls === 1 },
      });
    });
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', length: 'Standard', stuckRetries: 1, render }))
      .rejects.toMatchObject({
        code: 'GEMINI_WEB_TIMEOUT',
        message: expect.stringMatching(/2 attempts.*attempt 1: stopped.*attempt 2: not stopped/),
        context: { stuck: true, attempts: 2 },
      });
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('respects stuckRetries cap (0 = 1 attempt, 2 = 3 attempts, values > 2 clamped to 2)', async () => {
    expect(normalizeStuckRetries(undefined)).toBe(1);
    expect(normalizeStuckRetries(0)).toBe(0);
    expect(normalizeStuckRetries(2)).toBe(2);
    expect(normalizeStuckRetries(5)).toBe(2);
    expect(normalizeStuckRetries(-1)).toBe(0);

    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const renderZero = vi.fn(async () => {
      throw new ServerError('timed out', { status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true } });
    });
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', stuckRetries: 0, render: renderZero }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_TIMEOUT' });
    expect(renderZero).toHaveBeenCalledTimes(1);
    expect(renderZero.mock.calls[0][0].stopOnStuck).toBe(false);

    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const renderTwo = vi.fn(async () => {
      throw new ServerError('timed out', { status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true, stopped: true } });
    });
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', stuckRetries: 2, render: renderTwo }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_TIMEOUT', context: { attempts: 3 } });
    expect(renderTwo).toHaveBeenCalledTimes(3);
  });

  it('stops retrying when the signal is aborted during a stuck timeout', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const controller = new AbortController();
    const render = vi.fn(async () => {
      controller.abort();
      throw new ServerError('timed out', { status: 504, code: 'GEMINI_WEB_TIMEOUT', context: { stuck: true, stopped: true } });
    });
    await expect(generateMusicOnGeminiWeb({ prompt: 'Synth pop', stuckRetries: 2, signal: controller.signal, render }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_CANCELED' });
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('reports open, send, wait, and fetch phases with progress and status messages', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const onProgress = vi.fn();
    const onActivity = vi.fn();
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      const render = vi.fn(async ({ onPhase }) => {
        onPhase('open');
        onPhase('send');
        now += 30_000;
        onPhase('wait');
        now += 60_000;
        onPhase('wait');
        onPhase('fetch');
        throw new Error('stop-after-fetch');
      });
      await expect(generateMusicOnGeminiWeb({
        prompt: 'Ambient synth', length: 'Standard', render, onActivity, onProgress,
      })).rejects.toThrow('stop-after-fetch');

      expect(onActivity).toHaveBeenCalledTimes(5);
      expect(onProgress.mock.calls.map(([p]) => p.message)).toEqual([
        'Opening Gemini in the PortOS Browser…',
        'Sending the prompt to Gemini…',
        'Gemini is rendering…',
        'Gemini is rendering…',
        'Downloading the track…',
      ]);
      const progresses = onProgress.mock.calls.map(([p]) => p.progress);
      expect(progresses[0]).toBe(0.03);
      expect(progresses[1]).toBe(0.15);
      expect(progresses[2]).toBeGreaterThan(0.2);
      expect(progresses[3]).toBeGreaterThan(progresses[2]);
      expect(progresses[3]).toBeLessThan(0.9);
      expect(progresses[4]).toBe(0.95);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reports busy retry waits on progress with retry metadata', async () => {
    findFfmpeg.mockResolvedValueOnce('/example/ffmpeg');
    const ac = new AbortController();
    const onProgress = vi.fn((payload) => {
      if (payload.retry) ac.abort();
    });
    const onActivity = vi.fn();
    const busyErr = Object.assign(new Error('Something went wrong, please try again later'), { code: 'GEMINI_WEB_REFUSED' });
    const render = vi.fn(async () => { throw busyErr; });
    await expect(generateMusicOnGeminiWeb({
      prompt: 'Ambient synth', length: 'Standard', signal: ac.signal, render, onActivity, onProgress,
    })).rejects.toThrow();

    const retryCall = onProgress.mock.calls.map(([p]) => p).find((p) => p.retry);
    expect(retryCall).toBeDefined();
    expect(retryCall.progress).toBe(0.03);
    expect(retryCall.message).toMatch(/^Gemini is busy\. Trying again in .+ \(retry 1 of \d+\)…$/);
    expect(retryCall.retry).toMatchObject({ attempt: 1, reason: 'busy' });
    expect(onActivity).toHaveBeenCalled();
  });
});

