/** Real Seedance extension media verification runs on the hosted shard provisioned with ffmpeg and ffprobe. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { browserSuiteCanRun } from '../../lib/browserSuiteGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('fal-extension-') }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { PATHS } = await import('../../lib/paths.js');
const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { generateVideo, verifyFalRefinementSource, falVideoSentPrompt } = await import('./fal.js');
const { loadHistory } = await import('./history.js');
const { videoGenEvents } = await import('./events.js');

const ffmpegBin = await findFfmpeg({ requiredEncoder: 'libx264' }).catch(() => null);
const canRun = browserSuiteCanRun('fal extension video verification', { 'ffmpeg with libx264': ffmpegBin, ffprobe: await findFfprobe() });
const exec = promisify(execFile);
const jsonResponse = body => ({ ok: true, status: 200, json: async () => body });
const modelId = 'bytedance/seedance-2.5/reference-to-video';
const sourceFilename = 'source.mp4';

afterEach(() => {
  videoGenEvents.removeAllListeners();
  vi.unstubAllGlobals();
});
afterAll(cleanupTempDataRoots);

describe.skipIf(!canRun)('fal extension video responses', () => {
  const sourceVideoPath = join(PATHS.videos, sourceFilename);
  let sourceBytes;
  let source;
  beforeAll(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await exec(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:size=640x360:rate=24:duration=5', '-c:v', 'libx264', '-y', sourceVideoPath]);
    sourceBytes = await readFile(sourceVideoPath);
    source = await verifyFalRefinementSource(sourceVideoPath, { sourceFilename, modelId });
  });

  // Exercise the published fal response envelope through download, measured interval and history publication.
  it.each([
    ['before', 'white', 'black', 120], ['after', 'black', 'white', 120],
    ['before', 'white', null, 120], ['after', 'white', null, 120],
    ['before', 'white', null, 72],
  ])('keeps the generated frames for %s with %s / %s (%i output frames)', async (direction, first, second, standaloneFrames) => {
    const returned = join(PATHS.data, 'response.mp4');
    // Black frames stand for the source. White frames are the newly generated interval.
    const color = (name, duration) => `color=${name}:size=128x72:rate=24:duration=${duration}`;
    const inputs = second ? ['-f', 'lavfi', '-i', color(second, 5), '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0'] : [];
    await exec(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', color(first, standaloneFrames / 24), ...inputs, '-c:v', 'libx264', '-y', returned]);
    const bytes = await readFile(returned);
    const prompt = '  The camera moves.  ';
    const preview = falVideoSentPrompt({
      modelId, prompt, extensionDirection: direction, sourceSec: 5, width: source.width, height: source.height, hasVideo: true,
    });
    let posted;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (url.startsWith('https://rest.fal.ai/storage/upload/initiate')) return jsonResponse({ upload_url: 'https://upload.example.com/source', file_url: 'https://cdn.example.com/source.mp4' });
      if (url === 'https://upload.example.com/source') return { ok: true, status: 200 };
      if (url === `https://queue.fal.run/${modelId}`) {
        posted = JSON.parse(opts.body);
        return jsonResponse({ request_id: 'req-extension', status_url: 'https://queue.fal.run/s', response_url: 'https://queue.fal.run/r' });
      }
      if (url === 'https://queue.fal.run/s') return jsonResponse({ status: 'COMPLETED' });
      if (url === 'https://queue.fal.run/r') return jsonResponse({ video: { url: 'https://cdn.fal.ai/extension.mp4' }, seed: 42 });
      if (url === 'https://cdn.fal.ai/extension.mp4') return { ok: true, status: 200, arrayBuffer: async () => bytes };
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const terminal = new Promise(resolve => {
      videoGenEvents.once('completed', event => resolve({ type: 'completed', ...event }));
      videoGenEvents.once('failed', event => resolve({ type: 'failed', ...event }));
    });
    const job = await generateVideo({
      apiKey: 'test-key', modelId, prompt, sourceVideoPath, extendedFrom: 'original', extendSourceSec: 5,
      extension: { direction, sourceFilename, sourceIdentity: source.identity },
    });
    const result = await terminal;
    expect(posted).toEqual({ ...preview.planned.body, video_urls: ['https://cdn.example.com/source.mp4'] });
    if (standaloneFrames === 72) {
      expect(result).toMatchObject({ type: 'failed', error: expect.stringContaining('generated interval') });
      expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: job.jobId }));
      return;
    }
    expect(result).toMatchObject({ type: 'completed' });
    const entry = (await loadHistory()).find(row => row.id === job.jobId);
    expect(entry).toMatchObject({ extensionDirection: direction, extendedFrom: 'original', numFrames: 120, sentPrompt: posted.prompt, promptAdditions: [preview.planned.directionAddition] });
    const { stdout } = await exec(ffmpegBin, ['-v', 'error', '-i', join(PATHS.videos, entry.filename), '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    expect([...stdout].every((luma) => luma > 220)).toBe(true);
    expect(await readFile(sourceVideoPath)).toEqual(sourceBytes);
  });
});
