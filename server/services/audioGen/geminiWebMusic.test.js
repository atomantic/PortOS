import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { readdir, stat } from 'fs/promises';
import { join } from 'path';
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
const { generateMusicOnGeminiWeb } = await import('./geminiWebMusic.js');
const { GEMINI_WEB_TOOLS } = await import('../videoGen/geminiWebDriver.js');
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
});

