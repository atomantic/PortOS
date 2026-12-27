import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { closeLoopbackServer, startLoopbackServer, waitForAbort } from '../lib/testHelper.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';

const { auth, upstream, save, runStills, updatePrompt } = vi.hoisted(() => ({
  auth: { enabled: false },
  upstream: vi.fn(),
  save: vi.fn(async () => ({ id: 'example-examination' })),
  runStills: vi.fn(),
  updatePrompt: vi.fn(async (_id, prompt) => ({ prompt })),
}));
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: upstream }));
// The gallery clip is a stub with no readable tags; `strip` decides what the location check returns.
const { strip } = vi.hoisted(() => ({ strip: vi.fn() }));
vi.mock('../lib/ffmpeg.js', async original => ({ ...await original(), withoutLocationTag: strip }));
vi.mock('../lib/fileUtils.js', async original => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-native-video-'),
}));
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-native-video-'),
}));
vi.mock('../services/auth.js', async original => ({
  ...await original(),
  isAuthEnabled: async () => auth.enabled,
}));
vi.mock('../services/promptRunner.js', async original => ({
  ...await original(),
  runPromptThroughProvider: runStills,
}));
vi.mock('../services/mediaPromptHistory.js', () => ({ saveMediaPromptExamination: save }));
vi.mock('../services/videoGen/historyOps.js', async original => ({
  ...await original(),
  updateHistoryItemPrompt: updatePrompt,
}));
vi.mock('../services/videoGen/history.js', async original => ({
  ...await original(),
  loadHistory: async () => [{ id: 'upload-00000000', filename: 'clip.mp4' }],
}));

const { PATHS } = await import('../lib/fileUtils.js');
const { default: router } = await import('./mediaJobs.js');
const MOUNTS = [['/api/media-jobs', router]];
const PATH = '/api/media-jobs/prompt-from-media/native-video';
const FILE = 'clip.mp4';
const CONSENTED = { sourceKind: 'video', filename: FILE, targets: ['video'], cloudMediaConsent: true };
const ID = 'file-example';
const API = 'https://api.openai.com/v1';
const ANALYSIS = {
  status: 'completed',
  output: [
    { type: 'video_read_call_output', execution: 'server', status: 'completed', output: {
      frames: [{ timestamp_seconds: 0.5 }], audio: { start_seconds: 0 },
    } },
    { type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: '{"videoPrompt":"A blue field interrupted by a yellow square and a chime"}' },
    ] },
  ],
};

const submit = async (body = CONSENTED) => callRoute(await hostControlApp('127.0.0.1', MOUNTS), ['post', PATH, body]);
const calls = () => upstream.mock.calls.map(([url, options]) => [url.slice(API.length), options.method]);

beforeAll(async () => {
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.videos, FILE), Buffer.from('0000ftypisom'));
});
afterAll(cleanupTempDataRoots);
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  auth.enabled = false;
  vi.clearAllMocks();
  vi.stubEnv('OPENAI_API_KEY', 'example-key');
  strip.mockReset().mockImplementation(async path => path);
  upstream.mockReset().mockImplementation(async (url, { method }) => {
    if (url === API + '/files' && method === 'POST') return Response.json({ id: ID });
    if (url === API + '/responses' && method === 'POST') return Response.json(ANALYSIS);
    if (url === API + '/files/' + ID && method === 'DELETE') return Response.json({ id: ID, deleted: true });
    throw new Error('Unexpected OpenAI API call');
  });
});

describe('manual native video Prompt From Media', () => {
  it('refuses a password-free remote request through the production host-control gate', async () => {
    await expectRemoteRefusal(MOUNTS, ['post', PATH, CONSENTED, upstream]);
    expect(save).not.toHaveBeenCalled();
  });

  it('admits local and authenticated delegated operators through the same gate', async () => {
    await expectAuthorizedWorkflows({ auth, mounts: MOUNTS, workflows: [['post', PATH, CONSENTED, save, 200]] });
  });

  it.each([undefined, false, 'true'])('refuses consent value %s before upload', async (cloudMediaConsent) => {
    expect((await submit({ ...CONSENTED, cloudMediaConsent })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('reports the missing server credential before upload', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(await submit()).toMatchObject({ status: 400, body: { code: 'NATIVE_VIDEO_KEY_REQUIRED' } });
    expect(upstream).not.toHaveBeenCalled();
    expect(runStills).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('refuses a symlinked gallery entry', async () => {
    await symlink(join(PATHS.videos, FILE), join(PATHS.videos, 'linked.mp4'));
    expect(await submit({ ...CONSENTED, filename: 'linked.mp4' })).toMatchObject({
      status: 400, body: { code: 'NATIVE_VIDEO_FILE_UNSUPPORTED' },
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses to upload a different file when the gallery entry has changed', async () => {
    expect(await submit({ ...CONSENTED, videoId: 'upload-00000000', filename: 'previous.mp4' })).toMatchObject({
      status: 409, body: { code: 'NATIVE_VIDEO_SOURCE_CHANGED' },
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('uploads with an expiry, analyzes using the hosted tool, deletes, and saves the ordinary result', async () => {
    expect(await submit()).toMatchObject({ status: 200, body: {
      mediaKind: 'video', frameCount: 0, targets: ['video'], providerId: 'openai',
      model: 'gpt-6.3-astra', videoPrompt: 'A blue field interrupted by a yellow square and a chime',
      videoNegativePrompt: '', rationale: '', examinationId: 'example-examination',
      assetPromptSaved: { kind: 'video', id: 'upload-00000000', filename: FILE, prompt: 'A blue field interrupted by a yellow square and a chime' },
    } });
    expect(calls()).toEqual([['/files', 'POST'], ['/responses', 'POST'], ['/files/' + ID, 'DELETE']]);
    const [upload, analyze, remove] = upstream.mock.calls.map(([, options]) => options);
    expect(upload.body.get('file')).toMatchObject({ name: 'clip.mp4', type: 'video/mp4' });
    expect(upload.body.get('purpose')).toBe('user_data');
    expect(upload.body.get('expires_after[anchor]')).toBe('created_at');
    expect(upload.body.get('expires_after[seconds]')).toBe('3600');
    expect(JSON.parse(analyze.body)).toMatchObject({
      model: 'gpt-6.3-astra', store: false, background: false,
      tools: [{ type: 'video_read', execution: 'server' }],
      input: [{ role: 'user', content: [
        { type: 'input_video_reference', execution: 'server', file_id: ID },
        { type: 'input_text', text: expect.stringContaining('including its audio if present') },
      ] }],
    });
    expect([upload.redirect, analyze.redirect, remove.redirect]).toEqual(['error', 'error', 'error']);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      { sourceKind: 'video', filename: FILE, videoId: 'upload-00000000' },
      expect.objectContaining({ videoPrompt: expect.any(String) }),
    );
    expect(updatePrompt).toHaveBeenCalledExactlyOnceWith('upload-00000000',
      'A blue field interrupted by a yellow square and a chime',
      { onlyIfMissing: true, expectedFilename: FILE });
  });

  it('uploads a clip with a filming location as a copy without it', async () => {
    strip.mockImplementation(async (_path, outPath) => {
      await writeFile(outPath, '0000ftypisom without a location');
      return outPath;
    });
    expect((await submit()).status).toBe(200);
    expect(await upstream.mock.calls[0][1].body.get('file').text()).toBe('0000ftypisom without a location');
  });

  it.each([
    ['upstream error', () => new Response(null, { status: 429 }), 'NATIVE_VIDEO_FAILED'],
    ['oversized response', () => new Response('ignored', { headers: { 'Content-Length': '33554433' } }), 'NATIVE_VIDEO_FAILED'],
    ['no frame reads', () => Response.json({ ...ANALYSIS, output: ANALYSIS.output.slice(1) }), 'NATIVE_VIDEO_FAILED'],
    ['invalid prompt JSON', () => Response.json({
      ...ANALYSIS,
      output: [ANALYSIS.output[0], { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'invalid' }] }],
    }), 'PROMPT_FROM_MEDIA_BAD_JSON'],
  ])('deletes the uploaded object after %s without saving or sampling stills', async (_case, response, code) => {
    const real = upstream.getMockImplementation();
    upstream.mockImplementation((url, options) => url.endsWith('/responses') ? response() : real(url, options));
    expect(await submit()).toMatchObject({ status: 502, body: { code } });
    expect(calls().at(-1)).toEqual(['/files/' + ID, 'DELETE']);
    expect(runStills).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('reports unconfirmed file cleanup without claiming success', async () => {
    const real = upstream.getMockImplementation();
    upstream.mockImplementation((url, options) => options.method === 'DELETE' ? new Response(null, { status: 503 }) : real(url, options));
    expect(await submit()).toMatchObject({ status: 502, body: { code: 'NATIVE_VIDEO_CLEANUP_FAILED' } });
    expect(save).not.toHaveBeenCalled();
  });

  it('reports a lost upload response and sends no analysis or fallback', async () => {
    upstream.mockRejectedValueOnce(new Error('connection closed'));
    const response = await submit();
    expect(response).toMatchObject({ status: 502, body: { code: 'NATIVE_VIDEO_FAILED' } });
    expect(response.body.error).toMatch(/cleanup could not be confirmed/i);
    expect(calls()).toEqual([['/files', 'POST']]);
    expect(save).not.toHaveBeenCalled();
    expect(runStills).not.toHaveBeenCalled();
  });

  it.each(['/files', '/responses'])('cleans up when the caller disconnects during %s', async (phase) => {
    const reached = Promise.withResolvers();
    const upload = Promise.withResolvers();
    const cleaned = Promise.withResolvers();
    const real = upstream.getMockImplementation();
    upstream.mockImplementation(async (url, options) => {
      if (url === API + phase) {
        reached.resolve();
        if (phase === '/files') await upload.promise;
        else {
          await waitForAbort(options.signal);
          options.signal.throwIfAborted();
        }
      }
      if (options.method === 'DELETE') {
        expect(options.signal?.aborted).not.toBe(true);
        cleaned.resolve();
      }
      return real(url, options);
    });
    const server = await startLoopbackServer(await hostControlApp('127.0.0.1', MOUNTS));
    const closed = Promise.withResolvers();
    server.once('request', (_req, res) => res.once('close', () => closed.resolve()));
    const controller = new AbortController();
    try {
      const response = fetch(`http://127.0.0.1:${server.address().port}${PATH}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify(CONSENTED), signal: controller.signal,
      }).catch(error => error);
      await reached.promise;
      controller.abort();
      expect(await response).toMatchObject({ name: 'AbortError' });
      // During an upload, the service must recover the object ID before it can delete.
      await closed.promise;
      upload.resolve();
      await cleaned.promise;
      expect(save).not.toHaveBeenCalled();
      if (phase === '/files') expect(calls()).toEqual([['/files', 'POST'], ['/files/' + ID, 'DELETE']]);
    } finally {
      upload.resolve();
      await closeLoopbackServer(server);
    }
  });
});
