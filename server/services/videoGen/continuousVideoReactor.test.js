// An episode on the real Reactor adapter: only its renderer process, token request, file work and stitch are replaced.
import { EventEmitter } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = join(tmpdir(), `reactor-episode-test-${process.pid}`);
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), finalize: vi.fn(), samples: vi.fn() }));
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: mocks.spawn }));
vi.mock('./reactorRuntime.js', () => ({ ensureReactorRuntime: async () => 'python' }));
vi.mock('../../lib/ffmpeg.js', () => ({ extractEvaluationFrames: mocks.samples, probeFrameCount: vi.fn(), trimVideoFromFrame: vi.fn() }));
vi.mock('./history.js', () => ({ mutateVideoHistory: vi.fn(), getHistoryItem: async () => ({ clipId: 'example-clip' }) }));
vi.mock('./generateVideoHelpers.js', async (importOriginal) => ({ ...await importOriginal(), finalizeGeneratedVideo: mocks.finalize }));
vi.mock('./frameExtraction.js', () => ({ extractLastFrame: vi.fn() }));
vi.mock('./stitchVideos.js', () => ({ stitchVideos: async () => ({ filename: 'example-episode.mp4' }) }));
vi.mock('../settings.js', () => ({ getSettings: async () => ({ videoGen: { reactor: { apiKey: 'example-key' } } }) }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, videos: join(root, 'videos'), videoThumbnails: root, data: root }, ensureDir: (dir) => mkdir(dir, { recursive: true }) };
});
const { videoGenEvents } = await import('./events.js');
const { generateContinuousVideoEpisode } = await import('./continuousVideo.js');

const words = Array(20).fill('word').join(' ');
const episode = () => generateContinuousVideoEpisode({
  scenes: [{ sceneId: 'scene-1', location: 'loc1', lines: [{ type: 'action', text: words }, { type: 'action', text: words }] }],
  bible: { styleDescriptor: 'Style: painterly line art.', locations: { loc1: { descriptor: 'Location: an alley.' } }, cast: {} },
  framings: [null, 'medium shot'],
  backend: 'reactor',
});

const accepted = { type: 'status', message: 'Rendering clip' };
const complete = { type: 'complete', clipId: 'example-clip', seconds: 6, frames: 144 };
const failsIn = (phase, more = {}) => ({ type: 'error', phase, errorType: 'RuntimeError', ...more });

let sessions;
/** The renderer output of the second session. Every other session delivers its clip. */
let secondSession;
beforeEach(async () => {
  vi.clearAllMocks();
  videoGenEvents.removeAllListeners();
  await mkdir(root, { recursive: true });
  sessions = 0;
  mocks.samples.mockResolvedValue([]);
  mocks.finalize.mockImplementation(async ({ jobId }) => { videoGenEvents.emit('completed', { generationId: jobId }); });
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ jwt: 'example-jwt' }) }));
  mocks.spawn.mockImplementation(() => {
    sessions += 1;
    const { messages, file = true } = sessions === 2 ? secondSession : { messages: [accepted, complete] };
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), kill: vi.fn() });
    child.stdin.end = async (body) => {
      if (file) await writeFile(JSON.parse(body).outputPath, 'example-video');
      child.stdout.emit('data', Buffer.from(messages.map((message) => `${JSON.stringify(message)}\n`).join('')));
      child.emit('close', messages.at(-1).type === 'complete' ? 0 : 1);
    };
    return child;
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe('a Reactor episode whose second clip fails', () => {
  it.each([
    ['generating', { messages: [accepted, failsIn('generating', { errorType: 'TimeoutError' })] }],
    ['playing', { messages: [accepted, failsIn('playing')] }],
    ['capture', { messages: [accepted, failsIn('capture')] }],
    ['encoding', { messages: [accepted, failsIn('encoding')] }],
    ['a crash after the submit', { messages: [accepted, { type: 'status', message: 'example' }] }],
    ['a missing file', { messages: [accepted, complete], file: false }],
  ])('asks before paying again after %s', async (_name, session) => {
    secondSession = session;
    const result = await episode();
    expect(result).toMatchObject({ ok: false, failedClipIndex: 1, error: expect.stringContaining('may be billed') });
    expect(result.error).not.toContain('no longer hold');
    expect(sessions).toBe(2);
  });

  it('asks before paying again when the clip is blank', async () => {
    secondSession = { messages: [accepted, complete] };
    mocks.samples.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      await sharp({ create: { width: 32, height: 32, channels: 3, background: '#000000' } }).png().toFile(join(root, 'blank.png'));
      return ['blank.png'];
    });
    expect((await episode()).error).toMatch(/may be billed.*every sampled frame was blank/);
    expect(sessions).toBe(2);
  });

  it('asks before paying again when the clip cannot be saved', async () => {
    secondSession = { messages: [accepted, complete] };
    const deliver = mocks.finalize.getMockImplementation();
    mocks.finalize.mockImplementationOnce(deliver).mockRejectedValueOnce(new Error('History write failed'));
    expect((await episode()).error).toMatch(/may be billed.*History write failed/);
    expect(sessions).toBe(2);
  });

  it.each([
    ['a connection timeout', [failsIn('connecting', { errorType: 'TimeoutError' })]],
    ['a connection failure', [failsIn('connecting', { errorType: 'BadRequestError', httpStatus: 503 })]],
    ['an upload timeout', [failsIn('uploading', { errorType: 'TimeoutError' })]],
    ['an enqueue refusal', [failsIn('enqueue')]],
    ['a clip that Reactor rejected', [accepted, failsIn('generating', { code: 'CLIP_REJECTED' })]],
  ])('tries the clip fresh once after %s', async (_name, messages) => {
    secondSession = { messages };
    const errors = [];
    videoGenEvents.on('failed', ({ error }) => errors.push(error));
    expect(await episode()).toMatchObject({ ok: true });
    expect(sessions).toBe(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain('may be billed');
    expect(errors[0]).toContain('no longer hold');
  });
});
