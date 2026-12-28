import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  attachNodeVideo: vi.fn(),
  browserClose: vi.fn(),
  connectOverCDP: vi.fn(),
  getHealthStatus: vi.fn(),
  getLoom: vi.fn(),
  getUniverse: vi.fn(),
  launchBrowser: vi.fn(),
  resolveGalleryImage: vi.fn(),
  saveUploadedGalleryVideoBuffer: vi.fn(),
  sleep: vi.fn(),
}));

vi.mock('playwright-core', () => ({
  chromium: { connectOverCDP: (...args) => mocks.connectOverCDP(...args) },
}));
vi.mock('../browserService.js', () => ({
  getHealthStatus: (...args) => mocks.getHealthStatus(...args),
  launchBrowser: (...args) => mocks.launchBrowser(...args),
}));
vi.mock('../../lib/pathSafety.js', async (original) => ({
  ...await original(),
  resolveGalleryImage: (...args) => mocks.resolveGalleryImage(...args),
}));
vi.mock('../../lib/fileUtils.js', async (original) => ({
  ...await original(),
  sleep: (...args) => mocks.sleep(...args),
}));
vi.mock('../videoUpload.js', () => ({
  MAX_GALLERY_VIDEO_UPLOAD_BYTES: 50 * 1024 * 1024,
  saveUploadedGalleryVideoBuffer: (...args) => mocks.saveUploadedGalleryVideoBuffer(...args),
}));
vi.mock('../universeBuilder.js', () => ({ getUniverse: mocks.getUniverse }));
vi.mock('../pipeline/series.js', () => ({ getSeries: vi.fn() }));
vi.mock('./records.js', () => ({
  attachNodeVideo: (...args) => mocks.attachNodeVideo(...args),
  getLoom: (...args) => mocks.getLoom(...args),
}));

import { listActiveRenders } from '../renderActivity.js';
import { FAL_H3_MAX_FREE_URL } from '../../lib/falVideoConstants.js';
import { hostedVideoConditioningModel } from '../../lib/generationModes.js';
import { plannedAssetPrompt } from '../../lib/fableLoom/fableLoomProduction.js';
import { compileFableLoomVisualRequest, fableLoomVideoCapabilities } from './visualConditioning.js';
import { SOCKET_EVENT_CONTRACTS } from '../../lib/socketEventContracts.js';

import {
  _resetFalVideoAutomations,
  cancelFalVideoAutomation,
  listActiveFalVideoAutomations,
  getFalVideoAutomation,
  startFalVideoAutomation,
} from './falVideoAutomation.js';

const loomWithImage = (image = 'scene.png') => ({
  id: 'loom-1',
  episodes: [{ id: 'ep-1', nodes: [{ id: 'node-1', image, prose: 'The example door opens.' }] }],
});

const makeBrowser = ({
  resultError = null,
  errorTexts = [],
  gotoError = null,
  hiddenChallengeFrame = false,
  privacyConsent = false,
  previousVideoUrl = '',
  resultVideoUrl = 'https://v3.fal.media/files/example.mp4',
} = {}) => {
  const prompt = { waitFor: vi.fn(async () => {}), fill: vi.fn(async () => {}), first: vi.fn() };
  prompt.first.mockReturnValue(prompt);
  const image = { setInputFiles: vi.fn(async () => {}), first: vi.fn() };
  image.first.mockReturnValue(image);
  const video = {
    waitFor: resultError ? vi.fn(async () => { throw resultError; }) : vi.fn(async () => {}),
    evaluate: vi.fn()
      .mockResolvedValueOnce(previousVideoUrl)
      .mockResolvedValue(resultVideoUrl),
    first: vi.fn(),
  };
  video.first.mockReturnValue(video);
  const errorLocator = {
    allInnerTexts: vi.fn(async () => errorTexts),
  };
  const controls = new Map(['16:9', '9:16', '1:1', '5s', 'Generate'].map((name) => [name, {
    click: vi.fn(async () => {}),
    waitFor: vi.fn(async () => {}),
  }]));
  let consentVisible = privacyConsent;
  const privacy = {
    click: vi.fn(async () => { consentVisible = false; }),
    first: vi.fn(),
    isVisible: vi.fn(async () => consentVisible),
    waitFor: vi.fn(async ({ state }) => {
      if ((state === 'visible' && !consentVisible) || (state === 'hidden' && consentVisible)) {
        throw new Error(`privacy prompt is not ${state}`);
      }
    }),
  };
  privacy.first.mockReturnValue(privacy);
  const setPrivacyConsent = (visible) => { consentVisible = visible; };
  const apiResponse = {
    body: vi.fn(async () => Buffer.from('example mp4 bytes')),
    dispose: vi.fn(async () => {}),
    headers: vi.fn(() => ({ 'content-length': '17' })),
    ok: vi.fn(() => true),
    status: vi.fn(() => 200),
  };
  const request = { get: vi.fn(async () => apiResponse) };
  const page = {
    close: vi.fn(async () => {}),
    getByRole: vi.fn((_role, { name }) => name === 'Reject All' ? privacy : controls.get(name)),
    goto: gotoError ? vi.fn(async () => { throw gotoError; }) : vi.fn(async () => {}),
    locator: vi.fn((selector) => {
      if (selector.startsWith('textarea')) return prompt;
      if (selector.startsWith('input')) return image;
      if (selector === 'video[src]') return video;
      if (selector.includes('iframe[')) {
        const visibleOnly = selector.split(',').every((part) => part.trim().endsWith(':visible'));
        return { count: vi.fn(async () => hiddenChallengeFrame && !visibleOnly ? 1 : 0) };
      }
      return errorLocator;
    }),
    url: vi.fn(() => 'about:blank'),
  };
  const context = {
    newPage: vi.fn(async () => page),
    pages: vi.fn(() => []),
    request,
  };
  const browser = {
    close: (...args) => mocks.browserClose(...args),
    contexts: vi.fn(() => [context]),
  };
  mocks.connectOverCDP.mockResolvedValue(browser);
  return {
    apiResponse, browser, context, controls, image, page, privacy, prompt, request, setPrivacyConsent, video,
  };
};

const waitForTerminalJob = async (job) => {
  let latest = null;
  await vi.waitFor(() => {
    latest = getFalVideoAutomation(job.loomId, job.episodeId, job.nodeId, job.id);
    expect(['completed', 'failed']).toContain(latest.status);
  });
  return latest;
};

beforeEach(() => {
  vi.clearAllMocks();
  _resetFalVideoAutomations();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.browserClose.mockResolvedValue(undefined);
  mocks.getHealthStatus.mockResolvedValue({ connected: true, cdpHost: '127.0.0.1', cdpPort: 5556 });
  mocks.getLoom.mockResolvedValue(loomWithImage());
  mocks.resolveGalleryImage.mockReturnValue('/example/images/scene.png');
  mocks.sleep.mockResolvedValue(undefined);
  mocks.saveUploadedGalleryVideoBuffer.mockResolvedValue({
    id: 'upload-ab12cd34', filename: 'upload-ab12cd34.mp4',
  });
  mocks.attachNodeVideo.mockResolvedValue({ id: 'node-1', videoHistoryId: 'upload-ab12cd34' });
});

describe('FableLoom fal.ai browser automation', () => {
  it('uploads the scene still and full prompt, downloads the result, and attaches the gallery video', async () => {
    const { apiResponse, controls, image, page, prompt, request } = makeBrowser();
    mocks.getLoom.mockResolvedValue({ ...loomWithImage(), styleNotes: 'blue dusk', renderSettings: { formatId: 'portrait-9-16' } });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    expect(queued).toMatchObject({ source: 'fal-browser', status: 'queued' });
    expect(queued).not.toHaveProperty('prompt');
    const completed = await waitForTerminalJob(queued);

    expect(completed).toMatchObject({
      status: 'completed', videoHistoryId: 'upload-ab12cd34', filename: 'upload-ab12cd34.mp4',
    });
    expect(mocks.connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:5556', {
      isLocal: true, noDefaults: true, timeout: 30_000,
    });
    expect(page.goto).toHaveBeenCalledWith(FAL_H3_MAX_FREE_URL, expect.any(Object));
    expect(image.setInputFiles).toHaveBeenCalledWith('/example/images/scene.png', expect.any(Object));
    expect(prompt.fill).toHaveBeenCalledWith('The example door opens.\n\nStyle: blue dusk');
    expect(controls.get('9:16').click).toHaveBeenCalledTimes(1);
    expect(controls.get('5s').click).toHaveBeenCalledTimes(1);
    expect(controls.get('Generate').click).toHaveBeenCalledTimes(1);
    expect(request.get).toHaveBeenCalledWith('https://v3.fal.media/files/example.mp4', {
      failOnStatusCode: false,
      timeout: 120_000,
    });
    expect(apiResponse.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.saveUploadedGalleryVideoBuffer).toHaveBeenCalledWith(
      Buffer.from('example mp4 bytes'),
      'fal.ai H3 Max scene video.mp4',
      'The example door opens.\n\nStyle: blue dusk',
    );
    expect(mocks.attachNodeVideo).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', {
      videoHistoryId: 'upload-ab12cd34',
    });
    expect(mocks.browserClose).toHaveBeenCalledTimes(1);
  });

  it('emits only public snapshots and completes once after both durable writes settle', async () => {
    makeBrowser();
    const io = recordingOperatorIo();
    let save, attach;
    mocks.saveUploadedGalleryVideoBuffer.mockImplementationOnce(() => new Promise(resolve => { save = resolve; }));
    mocks.attachNodeVideo.mockImplementationOnce(() => new Promise(resolve => { attach = resolve; }));
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1', { io });
    const frames = () => io.emit.mock.calls.map(([event, data]) => {
      expect(event).toBe('fableloom:fal-video:changed');
      return data;
    });
    await vi.waitFor(() => expect(save).toBeTypeOf('function'));
    expect(frames()[0]).toEqual(queued);
    expect(frames().at(-1)).toMatchObject({ status: 'running', progress: 0.9 });
    expect(frames().some(frame => frame.status === 'completed')).toBe(false);
    save({ id: 'upload-ab12cd34', filename: 'upload-ab12cd34.mp4' });
    await vi.waitFor(() => expect(attach).toBeTypeOf('function'));
    expect(frames().some(frame => frame.status === 'completed')).toBe(false);
    attach({ id: 'node-1', videoHistoryId: 'upload-ab12cd34' });
    const completed = await waitForTerminalJob(queued);
    expect(frames().filter(frame => frame.status === 'completed')).toEqual([completed]);
    expect(mocks.saveUploadedGalleryVideoBuffer).toHaveBeenCalledTimes(1);
    expect(mocks.attachNodeVideo).toHaveBeenCalledTimes(1);
    const contract = SOCKET_EVENT_CONTRACTS['fableloom:fal-video:changed'].payloadSchema;
    for (const frame of frames()) {
      expect(Object.keys(frame).sort()).toEqual([...contract.required].sort());
      expect(frame).not.toHaveProperty('prompt');
      expect(frame).not.toHaveProperty('imageFilename');
      expect(frame).not.toHaveProperty('io');
    }
  });

  it('emits one failure and no completion when durable attachment rejects', async () => {
    makeBrowser();
    const io = recordingOperatorIo();
    mocks.attachNodeVideo.mockRejectedValueOnce(new Error('Synthetic storage failure'));
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1', { io });
    const failed = await waitForTerminalJob(queued);
    const terminal = io.emit.mock.calls.map(([, data]) => data)
      .filter(data => ['completed', 'failed'].includes(data.status));
    expect(terminal).toEqual([failed]);
    expect(failed.status).toBe('failed');
    expect(mocks.attachNodeVideo).toHaveBeenCalledTimes(1);
  });

  it('preserves durable completion when socket delivery throws', async () => {
    makeBrowser();
    const io = recordingOperatorIo(vi.fn(() => { throw new Error('Synthetic socket failure'); }));
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1', { io });
    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({
      status: 'completed', videoHistoryId: 'upload-ab12cd34',
    });
    expect(mocks.attachNodeVideo).toHaveBeenCalledTimes(1);
    expect(io.emit.mock.calls.filter(([, data]) => data.status === 'failed')).toHaveLength(0);
  });

  it('dismisses a privacy prompt that appears after controls load before filling the scene', async () => {
    const { page, privacy, prompt, setPrivacyConsent } = makeBrowser();
    privacy.waitFor.mockImplementationOnce(async ({ state, timeout }) => {
      expect(state).toBe('visible');
      expect(timeout).toBe(1500);
      setPrivacyConsent(true);
    });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'completed' });
    expect(privacy.click).toHaveBeenCalledTimes(1);
    expect(privacy.click.mock.invocationCallOrder[0]).toBeLessThan(prompt.fill.mock.invocationCallOrder[0]);
    expect(page.getByRole).toHaveBeenCalledWith('button', { name: 'Reject All', exact: true });
  });

  it('coalesces repeated clicks for one scene instead of spending the free allowance twice', async () => {
    makeBrowser();
    let resolveLookup;
    mocks.getLoom.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    const firstRequest = startFalVideoAutomation('loom-1', 'ep-1', 'node-1');
    const secondRequest = startFalVideoAutomation('loom-1', 'ep-1', 'node-1');
    resolveLookup(loomWithImage());
    const [first, second] = await Promise.all([firstRequest, secondRequest]);

    expect(second.id).toBe(first.id);
    expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'fal-browser-video', to: '/fableloom/loom-1' })]);
    await waitForTerminalJob(first);
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
  });

  it('waits for a new result instead of downloading a video left in the persistent tab', async () => {
    const { request, video } = makeBrowser({
      previousVideoUrl: 'https://v3.fal.media/files/prior-scene.mp4',
      resultVideoUrl: 'https://v3.fal.media/files/current-scene.mp4',
    });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'completed' });
    expect(video.evaluate).toHaveBeenCalledTimes(2);
    expect(request.get).toHaveBeenCalledWith(
      'https://v3.fal.media/files/current-scene.mp4',
      expect.any(Object),
    );
  });

  it('paces polling while a stale persistent-tab result remains visible', async () => {
    const { video } = makeBrowser({
      previousVideoUrl: 'https://v3.fal.media/files/prior-scene.mp4',
      resultVideoUrl: 'https://v3.fal.media/files/current-scene.mp4',
    });
    video.evaluate
      .mockReset()
      .mockResolvedValueOnce('https://v3.fal.media/files/prior-scene.mp4')
      .mockResolvedValueOnce('https://v3.fal.media/files/prior-scene.mp4')
      .mockResolvedValue('https://v3.fal.media/files/current-scene.mp4');
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'completed' });
    expect(mocks.sleep).toHaveBeenCalledWith(2000);
  });

  it('keeps the final result probe finite when the render deadline is reached between checks', async () => {
    const { video } = makeBrowser();
    const now = vi.spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce((20 * 60 * 1000) - 1)
      .mockReturnValue(20 * 60 * 1000);
    try {
      const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

      await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'completed' });
      expect(video.waitFor).toHaveBeenCalledWith({ state: 'visible', timeout: 1 });
    } finally {
      now.mockRestore();
    }
  });

  it('ignores a hidden challenge iframe injected during an ordinary fal.ai render', async () => {
    const { video } = makeBrowser({
      hiddenChallengeFrame: true,
      previousVideoUrl: 'https://v3.fal.media/files/prior-scene.mp4',
      resultVideoUrl: 'https://v3.fal.media/files/current-scene.mp4',
    });
    video.evaluate
      .mockReset()
      .mockResolvedValueOnce('https://v3.fal.media/files/prior-scene.mp4')
      .mockResolvedValueOnce('https://v3.fal.media/files/prior-scene.mp4')
      .mockResolvedValue('https://v3.fal.media/files/current-scene.mp4');
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'completed' });
  });

  it('closes a newly created blank tab when fal.ai navigation fails', async () => {
    const { page } = makeBrowser({ gotoError: new Error('navigation failed') });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    await expect(waitForTerminalJob(queued)).resolves.toMatchObject({ status: 'failed' });
    expect(page.close).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('during Loading the fal.ai video tool'));
  });

  it('requires a current storyboard image before it consumes fal.ai', async () => {
    mocks.getLoom.mockResolvedValueOnce(loomWithImage(null));

    await expect(startFalVideoAutomation('loom-1', 'ep-1', 'node-1')).rejects.toMatchObject({ code: 'FAL_SCENE_IMAGE_REQUIRED' });
    expect(mocks.connectOverCDP).not.toHaveBeenCalled();
  });

  describe('in a story with a Universe', () => {
    const universe = {
      id: 'universe-1', influences: { embrace: ['painted ink'], avoid: ['photorealism'] },
      characters: [{ id: 'char-1', name: 'Mara', physicalDescription: 'grey coat' }], places: [], objects: [],
    };
    const linkedLoom = (characterId) => {
      const loom = { ...loomWithImage(), universeId: 'universe-1' };
      Object.assign(loom.episodes[0].nodes[0], {
        title: 'Door', prose: 'MARA\nIt is open.', videoPrompt: 'The door opens.', transitions: [],
        shot: { durationSeconds: 5, framing: 'Wide' },
        visualCanon: { mode: 'draft', characterAppearances: [{ characterId }], objectIds: [] },
      });
      return loom;
    };

    it('sends what a paid fal.ai render sends, with the avoid list in the text', async () => {
      const { prompt } = makeBrowser();
      const loom = linkedLoom('char-1');
      mocks.getLoom.mockResolvedValue(loom);
      mocks.getUniverse.mockResolvedValue(universe);
      const paid = await compileFableLoomVisualRequest({
        tag: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' }, kind: 'video', clipSeconds: 5,
        capability: fableLoomVideoCapabilities({ backend: 'fal', model: hostedVideoConditioningModel('fal') }),
        authoredPrompt: plannedAssetPrompt(loom, loom.episodes[0].nodes[0], { role: 'entry' }).prompt,
      });
      await waitForTerminalJob(await startFalVideoAutomation('loom-1', 'ep-1', 'node-1'));
      expect(paid.prompt).toContain('It is open.');
      expect(prompt.fill).toHaveBeenCalledWith(`${paid.prompt}\n\nAvoid: ${paid.negativePrompt}.`);
    });

    it('refuses a character that was deleted, as a paid render does', async () => {
      mocks.getLoom.mockResolvedValue(linkedLoom('char-gone'));
      mocks.getUniverse.mockResolvedValue(universe);
      await expect(startFalVideoAutomation('loom-1', 'ep-1', 'node-1')).rejects.toMatchObject({
        status: 409, code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE', message: expect.stringContaining('char-gone'),
      });
      expect(mocks.connectOverCDP).not.toHaveBeenCalled();
    });
  });

  it('refuses a scene without any text', async () => {
    const loom = loomWithImage();
    loom.episodes[0].nodes[0].prose = '';
    mocks.getLoom.mockResolvedValue(loom);
    await expect(startFalVideoAutomation('loom-1', 'ep-1', 'node-1')).rejects.toMatchObject({ code: 'FAL_SCENE_PROMPT_MISSING' });
  });

  it('refuses a scene locked to canon until its image is approved, as every other provider does', async () => {
    const loom = loomWithImage();
    loom.episodes[0].nodes[0].visualCanon = { mode: 'locked', storyboardImageApproved: false };
    mocks.getLoom.mockResolvedValue(loom);
    await expect(startFalVideoAutomation('loom-1', 'ep-1', 'node-1'))
      .rejects.toMatchObject({ status: 409, code: 'FAL_SCENE_IMAGE_UNAPPROVED' });
    expect(mocks.connectOverCDP).not.toHaveBeenCalled();
  });

  it('keeps a finished clip in Media History instead of attaching it to a newly changed still', async () => {
    makeBrowser();
    mocks.getLoom
      .mockResolvedValueOnce(loomWithImage('scene.png'))
      .mockResolvedValueOnce(loomWithImage('scene.png'))
      .mockResolvedValueOnce(loomWithImage('replacement.png'));
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    const failed = await waitForTerminalJob(queued);
    expect(failed).toMatchObject({
      status: 'failed',
      videoHistoryId: 'upload-ab12cd34',
      error: expect.stringContaining('saved in Media History but was not attached'),
    });
    expect(mocks.attachNodeVideo).not.toHaveBeenCalled();
  });

  it('keeps a non-MP4 fal result in Media History without attaching an unplayable scene id', async () => {
    makeBrowser();
    mocks.saveUploadedGalleryVideoBuffer.mockResolvedValueOnce({
      id: 'upload-ab12cd34', filename: 'upload-ab12cd34.webm',
    });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    const failed = await waitForTerminalJob(queued);
    expect(failed).toMatchObject({
      status: 'failed',
      videoHistoryId: 'upload-ab12cd34',
      filename: 'upload-ab12cd34.webm',
      error: expect.stringContaining('saved in Media History but was not attached'),
    });
    expect(mocks.attachNodeVideo).not.toHaveBeenCalled();
  });

  it('surfaces a free-allowance failure without saving or attaching a video', async () => {
    makeBrowser({
      resultError: new Error('result did not appear'),
      errorTexts: ['Daily free limit reached'],
    });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    const failed = await waitForTerminalJob(queued);
    expect(failed).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('free video allowance is exhausted'),
    });
    expect(mocks.saveUploadedGalleryVideoBuffer).not.toHaveBeenCalled();
    expect(mocks.attachNodeVideo).not.toHaveBeenCalled();
  });

  it('rejects an oversized result before buffering it into the media gallery', async () => {
    const { apiResponse } = makeBrowser();
    apiResponse.headers.mockReturnValue({ 'content-length': String((50 * 1024 * 1024) + 1) });
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');

    const failed = await waitForTerminalJob(queued);
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('too large') });
    expect(apiResponse.body).not.toHaveBeenCalled();
    expect(apiResponse.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.saveUploadedGalleryVideoBuffer).not.toHaveBeenCalled();
    expect(mocks.attachNodeVideo).not.toHaveBeenCalled();
  });

  it('still runs a later queued job after an earlier job rejects the shared run tail', async () => {
    // A plain error whose `.name` accessor itself throws reproduces a failure
    // that escapes executeJob()'s own internal try/catch (it throws again
    // while building the failure diagnostic), rejecting the promise chained
    // onto the module-level `runTail`. Without rejection recovery on that
    // chain, every subsequent job silently skips execution forever.
    class UnreadableNameError extends Error {
      get name() { throw new Error('name accessor blew up'); }
    }
    const loom = {
      id: 'loom-1',
      episodes: [{
        id: 'ep-1',
        nodes: [
          { id: 'node-1', image: 'scene.png', prose: 'One.' },
          { id: 'node-2', image: 'scene-2.png', prose: 'Two.' },
        ],
      }],
    };
    mocks.getLoom
      .mockResolvedValueOnce(loom) // first job's lookup while queuing
      .mockRejectedValueOnce(new UnreadableNameError('scene check failed')) // first job's in-flight scene check
      .mockResolvedValue(loom); // second job's lookup + in-flight scene check

    const firstJob = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');
    expect(firstJob.status).toBe('queued');
    // Let the queue actually attempt (and reject on) the first job before
    // enqueuing the second, so the rejection is in place first. The first
    // job must itself reach a terminal 'failed' state rather than staying
    // 'queued'/'running' forever, or it would permanently block this scene
    // from ever starting a new job (see ACTIVE_STATUSES).
    const firstResult = await waitForTerminalJob(firstJob);
    expect(firstResult.status).toBe('failed');

    makeBrowser();
    const secondJob = await startFalVideoAutomation('loom-1', 'ep-1', 'node-2');

    const settled = await waitForTerminalJob(secondJob);
    expect(settled.status).toBe('completed');
  });

  it('does not leave an unhandled rejection on the run tail while the queue sits idle', async () => {
    // Same failure shape as above, but with no follow-up job ever enqueued —
    // the recovery catch must be attached to `runTail` immediately when the
    // job starts, not deferred until a later job arrives to chain onto it.
    class UnreadableNameError extends Error {
      get name() { throw new Error('name accessor blew up'); }
    }
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      mocks.getLoom
        .mockResolvedValueOnce(loomWithImage())
        .mockRejectedValueOnce(new UnreadableNameError('scene check failed'));

      await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');
      // Give the queued job's promise chain a full turn to settle (and, if
      // unfixed, to surface as an unhandled rejection) with no other job
      // ever queued afterward.
      await vi.waitFor(() => expect(mocks.getLoom.mock.calls.length).toBeGreaterThanOrEqual(2));
      await new Promise((resolve) => { setImmediate(resolve); });
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('cancels a queued job before it touches the browser and lets the next job run', async () => {
    const { page } = makeBrowser();
    const io = recordingOperatorIo();
    let releaseSave;
    mocks.saveUploadedGalleryVideoBuffer.mockImplementationOnce(() => new Promise((resolve) => { releaseSave = resolve; }));
    mocks.getLoom.mockResolvedValue({
      id: 'loom-1',
      episodes: [{ id: 'ep-1', nodes: [{ id: 'node-1', image: 'scene.png', prose: 'One.' }, { id: 'node-2', image: 'scene.png', prose: 'Two.' }] }],
    });
    const first = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1', { io });
    const second = await startFalVideoAutomation('loom-1', 'ep-1', 'node-2', { io });
    expect(listActiveFalVideoAutomations('loom-1', 'ep-1').map((job) => job.id)).toEqual([first.id, second.id]);
    expect(listActiveFalVideoAutomations('loom-1', 'other-ep')).toEqual([]);

    await vi.waitFor(() => expect(releaseSave).toBeTypeOf('function'));
    const beforeCancel = listActiveRenders();
    let canceled;
    try {
      expect(beforeCancel).toHaveLength(2);
      canceled = cancelFalVideoAutomation('loom-1', 'ep-1', 'node-2', second.id);
      expect(listActiveRenders()).toEqual([beforeCancel[0]]);
    } finally {
      releaseSave({ id: 'upload-ab12cd34', filename: 'upload-ab12cd34.mp4' });
    }
    expect(canceled).toMatchObject({ id: second.id, status: 'canceled' });
    expect(io.emit).toHaveBeenCalledWith('fableloom:fal-video:changed', expect.objectContaining({ id: second.id, status: 'canceled' }));
    const contract = SOCKET_EVENT_CONTRACTS['fableloom:fal-video:changed'].payloadSchema;
    expect(contract.properties.status.enum).toContain('canceled');

    await vi.waitFor(() => expect(getFalVideoAutomation('loom-1', 'ep-1', 'node-1', first.id).status).toBe('completed'));
    expect(getFalVideoAutomation('loom-1', 'ep-1', 'node-2', second.id).status).toBe('canceled');
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(listActiveFalVideoAutomations('loom-1', 'ep-1')).toEqual([]);
  });

  it('aborts a running render promptly without recording a failure or attaching a video', async () => {
    const { video } = makeBrowser();
    video.evaluate.mockReset().mockResolvedValue('');
    // Yield a macrotask per poll so the never-finishing render loop cannot starve timers.
    mocks.sleep.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 1)));
    const io = recordingOperatorIo();
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1', { io });
    await vi.waitFor(() => expect(
      getFalVideoAutomation('loom-1', 'ep-1', 'node-1', queued.id).statusMsg,
    ).toBe('Generating the scene video on fal.ai…'));

    const { promise: closing, resolve: finishClose } = Promise.withResolvers();
    mocks.browserClose.mockReturnValue(closing);
    try {
      const canceled = cancelFalVideoAutomation('loom-1', 'ep-1', 'node-1', queued.id);
      expect(canceled.status).toBe('canceled');
      // Cancellation requests a close, then the runner closes during teardown.
      await vi.waitFor(() => expect(mocks.browserClose).toHaveBeenCalledTimes(2));
      expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'fal-browser-video' })]);
    } finally {
      finishClose();
    }
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    expect(listActiveFalVideoAutomations('loom-1', 'ep-1')).toEqual([]);
    expect(getFalVideoAutomation('loom-1', 'ep-1', 'node-1', queued.id)).toMatchObject({ status: 'canceled', error: null });
    expect(mocks.saveUploadedGalleryVideoBuffer).not.toHaveBeenCalled();
    expect(mocks.attachNodeVideo).not.toHaveBeenCalled();
    expect(io.emit.mock.calls.some(([, data]) => data.status === 'failed' || data.status === 'completed')).toBe(false);
  });

  it('returns terminal jobs unchanged and rejects unknown or mis-scoped cancel targets', async () => {
    makeBrowser();
    const queued = await startFalVideoAutomation('loom-1', 'ep-1', 'node-1');
    const done = await waitForTerminalJob(queued);
    expect(cancelFalVideoAutomation('loom-1', 'ep-1', 'node-1', queued.id)).toEqual(done);
    expect(() => cancelFalVideoAutomation('loom-1', 'ep-1', 'node-9', queued.id)).toThrow(/not found/);
    expect(() => cancelFalVideoAutomation('loom-1', 'ep-1', 'node-1', 'missing')).toThrow(/not found/);
  });
});
