import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup, waitFor } from '@testing-library/react';
import { musicVideoLinkedReferenceId } from '../../../server/lib/musicVideo/musicVideoConditioning.js';

// Every listener per event, like the real socket: the frame and end-frame
// lanes both listen on music-video:scene-image (#11173).
const listeners = new Map();
const handlers = {
  get: (event) => (data) => [...(listeners.get(event) || [])].forEach((fn) => fn(data)),
  clear: () => listeners.clear(),
};
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { listeners.set(event, new Set([...(listeners.get(event) || []), fn])); },
    off: (event, fn) => { listeners.get(event)?.delete(fn); },
    emit: () => {},
  },
}));

const getMusicVideoSceneJobs = vi.fn();
const renderMusicVideoSceneFrame = vi.fn(async () => ({ status: 'queued', jobId: 'new-job' }));
const generateVideo = vi.fn();
vi.mock('../services/apiMusicVideo.js', () => ({
  addMusicVideoSceneTake: vi.fn(),
  getMusicVideoSceneJobs: (...a) => getMusicVideoSceneJobs(...a),
  renderMusicVideoSceneFrame: (...a) => renderMusicVideoSceneFrame(...a),
  renderMusicVideoSceneClip: (_id, _sceneId, body) => generateVideo(body),
}));
const getMediaJob = vi.fn(async () => ({ status: 'failed' }));
vi.mock('../services/apiMediaJobs', () => ({ getMediaJob: (...a) => getMediaJob(...a) }));
vi.mock('../services/apiImageVideo.js', () => ({ generateVideo }));
vi.mock('../components/ui/Toast');
const { default: toast } = await import('../components/ui/Toast');
const toastError = toast.error;
const listCatalogIngredientMedia = vi.fn();
// The hook reads the cast in one batched call; the per-id mock below stands in for each member's result (any rejection fails the batch).
vi.mock('../services/apiCatalog.js', () => ({
  listCatalogIngredientsMedia: async (ids, options) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await listCatalogIngredientMedia(id, options)]))),
}));

const useMusicVideoSceneMedia = (await import('./useMusicVideoSceneMedia.js')).default;

const project = {
  id: 'p1',
  scenes: [
    { sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', referenceImageId: null, takes: [] },
    { sceneId: 's2', order: 1, label: 'Verse', prompt: 'a harbor', referenceImageId: null, takes: [] },
  ],
};

const setup = () => {
  const applyScenePatch = vi.fn();
  const view = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: {} }, applyScenePatch }));
  return { ...view, applyScenePatch };
};

describe('useMusicVideoSceneMedia in-flight restore and failure chip (#10154)', () => {
  beforeEach(() => { handlers.clear(); renderMusicVideoSceneFrame.mockClear(); getMusicVideoSceneJobs.mockReset(); });
  afterEach(cleanup);

  it('restores an upscale separately from clip renders and tracks its socket progress', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [
      { lane: 'video', sceneId: 's1', jobId: 'clip-job', status: 'queued' },
      { lane: 'upscale', sceneId: 's1', jobId: 'upscale-job', status: 'running' },
    ] });
    const { result } = setup();
    await waitFor(() => expect(result.current.upscaleSceneJobs.s1).toEqual([
      expect.objectContaining({ jobId: 'upscale-job', running: true }),
    ]));
    act(() => handlers.get('video-gen:progress')({ generationId: 'upscale-job', progress: 0.5 }));
    expect(result.current.upscaleSceneJobs.s1[0].progress).toBe(0.5);
    expect(result.current.videoSceneJobs.s1[0]).toMatchObject({ jobId: 'clip-job', running: false });
    act(() => handlers.get('video-gen:canceled')({ generationId: 'upscale-job' }));
    expect(result.current.upscaleSceneJobs.s1).toBeUndefined();
    expect(result.current.genVideoScenes.s1).toBe(true);
  });

  it('forwards a candidate refinement and reference opt-out for either frame slot', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { result } = setup();
    for (const [method, slot] of [['generateFrame', 'start'], ['generateEndFrame', 'end']]) {
      await act(async () => { await result.current[method](project.scenes[0], { referenceImageId: 'candidate.png', refine: '  Raise the hand  ', includeReferences: false }); });
      expect(renderMusicVideoSceneFrame).toHaveBeenLastCalledWith('p1', 's1', {
        slot, referenceImageId: 'candidate.png', refine: '  Raise the hand  ', includeReferences: false,
      }, { silent: true });
    }
  });

  it('restores spinners for the server queue\'s in-flight renders after a reload, and "generate missing" skips them', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [
      { jobId: 'job-a', lane: 'image', sceneId: 's1', status: 'running' },
      { jobId: 'job-b', lane: 'video', sceneId: 's2', status: 'queued' },
    ] });
    const { result } = setup();
    expect(getMusicVideoSceneJobs).toHaveBeenCalledWith('p1', { silent: true, includeFailed: true });
    await waitFor(() => expect(result.current.genScenes.s1).toBe(true));
    expect(result.current.genVideoScenes.s2).toBe(true);

    act(() => { result.current.generateMissingFrames(); result.current.generateMissingFrames(); });
    await waitFor(() => expect(renderMusicVideoSceneFrame).toHaveBeenCalledTimes(1));
    expect(renderMusicVideoSceneFrame.mock.calls[0]).toEqual(['p1', 's2', { slot: 'start' }, { silent: true }]);
  });

  it('skips a shot started manually in the same tick as a frame batch', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { result } = setup();
    await act(async () => {
      const manual = result.current.generateFrame(project.scenes[0]);
      await Promise.all([manual, result.current.generateMissingFrames()]);
    });
    expect(renderMusicVideoSceneFrame.mock.calls.map(([, sceneId]) => sceneId)).toEqual(['s1', 's2']);
  });

  it('reports a failed native continuation once', async () => {
    toastError.mockClear();
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    generateVideo.mockImplementationOnce(async (_body, { silent } = {}) => {
      if (!silent) toast.error('Continuation unavailable');
      throw new Error('Continuation unavailable');
    });
    const videoSettings = { settings: { backend: 'local' }, activeModel: { runtime: 'ltx25' } };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings }));
    await act(() => result.current.continueSceneVideo({ ...project.scenes[0], referenceImageId: 'f.png', videoHistoryId: 'clip-a' }));
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Continuation unavailable');
  });

  it('a failed lookup leaves the board usable (no restored spinners, no throw)', async () => {
    getMusicVideoSceneJobs.mockRejectedValue(new Error('offline'));
    const { result } = setup();
    await act(async () => { await Promise.resolve(); });
    expect(result.current.genScenes).toEqual({});
  });

  it('folds a persisted scene failure (and its later clearing) onto the scene', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { applyScenePatch } = setup();
    const lastFailure = { lane: 'image', error: 'CUDA out of memory', at: '2026-10-05T00:00:00.000Z' };
    act(() => handlers.get('music-video:scene-failure')({ projectId: 'p1', sceneId: 's1', lastFailure }));
    expect(applyScenePatch).toHaveBeenCalledWith('p1', 's1', { lastFailure });

    // A landed frame's attach event carries lastFailure: null and clears the chip.
    act(() => handlers.get('music-video:scene-image')({ projectId: 'p1', sceneId: 's1', referenceImageId: 'f.png', takes: [], lastFailure: null }));
    expect(applyScenePatch).toHaveBeenLastCalledWith('p1', 's1', { referenceImageId: 'f.png', takes: [], lastFailure: null });
  });

  it("marks a landed clip as drawn from the shot's code only when the event says so", () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { applyScenePatch } = setup();
    const landed = { projectId: 'p1', sceneId: 's1', videoHistoryId: 'clip-1', takes: [] };
    act(() => handlers.get('music-video:scene-video')({ ...landed, codeClip: true }));
    expect(applyScenePatch).toHaveBeenLastCalledWith('p1', 's1', { videoHistoryId: 'clip-1', takes: [], codeClip: true });
    act(() => handlers.get('music-video:scene-video')(landed));
    expect(applyScenePatch).toHaveBeenLastCalledWith('p1', 's1', { videoHistoryId: 'clip-1', takes: [] });
  });
});

describe('useMusicVideoSceneMedia socket reconnect reconcile (#15166)', () => {
  beforeEach(() => { handlers.clear(); getMusicVideoSceneJobs.mockReset(); getMediaJob.mockReset(); toastError.mockClear(); });
  afterEach(() => { cleanup(); getMediaJob.mockReset(); getMediaJob.mockResolvedValue({ status: 'failed' }); });

  const IN_FLIGHT = { jobs: [{ jobId: 'job-a', lane: 'image', sceneId: 's1', status: 'running' }] };

  // Mounts with one restored in-flight frame job, then reconnects with the server's next listing.
  const reconnectWith = async (nextListing) => {
    getMusicVideoSceneJobs.mockResolvedValueOnce(IN_FLIGHT);
    const onReconciled = vi.fn();
    const view = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: {} }, applyScenePatch: vi.fn(), onReconciled }));
    await waitFor(() => expect(view.result.current.genScenes.s1).toBe(true));
    getMusicVideoSceneJobs.mockResolvedValueOnce(nextListing);
    await act(async () => { handlers.get('connect')(); });
    return { ...view, onReconciled };
  };

  // Uniquely catches a spinner stranded forever by a terminal event lost in the disconnect gap.
  it('clears a spinner whose job completed during the gap, then reloads the project', async () => {
    getMediaJob.mockResolvedValue({ status: 'completed' });
    const { result, onReconciled } = await reconnectWith({ jobs: [] });
    await waitFor(() => expect(result.current.genScenes.s1).toBeUndefined());
    expect(getMediaJob).toHaveBeenCalledWith('job-a');
    expect(onReconciled).toHaveBeenCalledTimes(1);
    expect(onReconciled).toHaveBeenCalledWith('p1');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('marks the scene failed with one failure toast when the job failed during the gap', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      getMediaJob.mockResolvedValue({ status: 'failed', error: 'CUDA out of memory' });
      const { result } = await reconnectWith({ jobs: [] });
      await waitFor(() => expect(result.current.genScenes.s1).toBeUndefined());
      expect(result.current.failedScenes.frame.s1).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError.mock.calls[0][0]).toContain('CUDA out of memory');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the spinner of a job the server still lists, and does not reload', async () => {
    const { result, onReconciled } = await reconnectWith(IN_FLIGHT);
    expect(getMediaJob).not.toHaveBeenCalled();
    expect(result.current.genScenes.s1).toBe(true);
    expect(onReconciled).not.toHaveBeenCalled();
  });

  it('keeps the spinner when an unlisted job is not terminal yet', async () => {
    getMediaJob.mockResolvedValue({ status: 'running' });
    const { result, onReconciled } = await reconnectWith({ jobs: [] });
    expect(getMediaJob).toHaveBeenCalledWith('job-a');
    expect(result.current.genScenes.s1).toBe(true);
    expect(onReconciled).not.toHaveBeenCalled();
  });

  it('settles a tracked job once even when its live event arrives after the reconcile', async () => {
    getMediaJob.mockResolvedValue({ status: 'completed' });
    const { result, onReconciled } = await reconnectWith({ jobs: [] });
    await waitFor(() => expect(result.current.genScenes.s1).toBeUndefined());
    act(() => handlers.get('image-gen:completed')({ generationId: 'job-a' }));
    expect(onReconciled).toHaveBeenCalledTimes(1);
  });

  // Uniquely catches an older listing landing last and re-lighting a spinner for a job the newer one shows finished.
  it('ignores a stale listing that resolves after a newer reconnect listing', async () => {
    getMusicVideoSceneJobs.mockResolvedValueOnce(IN_FLIGHT);
    getMediaJob.mockResolvedValue({ status: 'completed' });
    const onReconciled = vi.fn();
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: {} }, applyScenePatch: vi.fn(), onReconciled }));
    await waitFor(() => expect(result.current.genScenes.s1).toBe(true));
    let resolveStale;
    getMusicVideoSceneJobs.mockReturnValueOnce(new Promise((resolve) => { resolveStale = resolve; }));
    getMusicVideoSceneJobs.mockResolvedValueOnce({ jobs: [] });
    await act(async () => { handlers.get('connect')(); });
    await act(async () => { handlers.get('connect')(); });
    await waitFor(() => expect(result.current.genScenes.s1).toBeUndefined());
    await act(async () => { resolveStale(IN_FLIGHT); });
    expect(result.current.genScenes.s1).toBeUndefined();
    expect(onReconciled).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes the connect listener on unmount', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { unmount } = setup();
    expect(listeners.get('connect')?.size).toBe(1);
    unmount();
    expect(listeners.get('connect')?.size ?? 0).toBe(0);
  });
});

describe('useMusicVideoSceneMedia queue changes from other clients (#24568)', () => {
  beforeEach(() => { handlers.clear(); renderMusicVideoSceneFrame.mockClear(); getMusicVideoSceneJobs.mockReset(); vi.useFakeTimers({ shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); cleanup(); });

  it('lights a spinner for a job queued elsewhere, skips it in the batch, and collapses a burst into one read', async () => {
    getMusicVideoSceneJobs.mockResolvedValueOnce({ jobs: [] });
    const { result } = setup();
    await waitFor(() => expect(getMusicVideoSceneJobs).toHaveBeenCalledTimes(1));
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [{ jobId: 'ext-job', lane: 'image', sceneId: 's1', status: 'queued' }] });
    act(() => { for (let i = 0; i < 10; i += 1) handlers.get('media-jobs:changed')({}); });
    expect(getMusicVideoSceneJobs).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(getMusicVideoSceneJobs).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.genScenes.s1).toBe(true));
    act(() => { result.current.generateMissingFrames(); });
    await waitFor(() => expect(renderMusicVideoSceneFrame).toHaveBeenCalledTimes(1));
    expect(renderMusicVideoSceneFrame.mock.calls[0][1]).toBe('s2');
  });

  it('skips a clip job queued elsewhere in the Videos batch and stops listening on unmount', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    const { result, unmount } = setup();
    await waitFor(() => expect(getMusicVideoSceneJobs).toHaveBeenCalledTimes(1));
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [{ jobId: 'ext-clip', lane: 'video', sceneId: 's1', status: 'running' }] });
    act(() => handlers.get('media-jobs:changed')({}));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await waitFor(() => expect(result.current.genVideoScenes.s1).toBe(true));
    unmount();
    expect(listeners.get('media-jobs:changed')?.size ?? 0).toBe(0);
  });
});

describe('useMusicVideoSceneMedia project render list (#24583)', () => {
  beforeEach(() => { handlers.clear(); getMusicVideoSceneJobs.mockReset(); vi.useFakeTimers({ shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); cleanup(); });

  const failed = (jobId, sceneId) => ({ jobId, lane: 'image', sceneId, slot: 'start', status: 'failed', error: 'nope', at: '2026-12-01T10:00:00.000Z' });

  it('is unread until the server answers, then carries the queued, running and failed renders a reload would have lost', async () => {
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [
      { jobId: 'q1', lane: 'image', sceneId: 's1', status: 'queued' },
      { jobId: 'r1', lane: 'video', sceneId: 's2', status: 'running' },
    ], failed: [failed('f1', 's1')] });
    const { result } = setup();
    expect(result.current.renders).toBeNull();
    await waitFor(() => expect(result.current.renders).toEqual({ queued: 1, running: 1, failed: [failed('f1', 's1')], holds: [], nextTryAt: null }));
  });

  it('stays unread when the server sends no failed list, and refreshes from the push event', async () => {
    getMusicVideoSceneJobs.mockResolvedValueOnce({ jobs: [] });
    const { result } = setup();
    await waitFor(() => expect(getMusicVideoSceneJobs).toHaveBeenCalledTimes(1));
    expect(result.current.renders).toBeNull();
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [], failed: [failed('f2', 's2')] });
    act(() => handlers.get('media-jobs:changed')({}));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await waitFor(() => expect(result.current.renders).toEqual({ queued: 0, running: 0, failed: [failed('f2', 's2')], holds: [], nextTryAt: null }));
  });
});

describe('useMusicVideoSceneMedia Casting guides (#12763)', () => {
  beforeEach(() => {
    handlers.clear();
    renderMusicVideoSceneFrame.mockReset();
    renderMusicVideoSceneFrame.mockResolvedValue({ status: 'queued', jobId: 'new-job' });
    getMusicVideoSceneJobs.mockReset();
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
    listCatalogIngredientMedia.mockReset();
    listCatalogIngredientMedia.mockResolvedValue([]);
  });
  afterEach(cleanup);

  // Uniquely catches the board waiting on cast media the server now loads itself.
  it('posts the shot while cast media is still loading, and again once it has loaded', async () => {
    let resolveMedia;
    listCatalogIngredientMedia.mockReturnValue(new Promise((resolve) => { resolveMedia = resolve; }));
    const cast = {
      id: 'p2',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', referenceImageId: null, takes: [], characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: cast, videoSettings: { settings: {} }, applyScenePatch: vi.fn() }));
    expect(listCatalogIngredientMedia).toHaveBeenCalledWith('cat-chr-x', { silent: true });

    await act(async () => { await result.current.generateFrame(cast.scenes[0]); });
    expect(renderMusicVideoSceneFrame).toHaveBeenCalledWith('p2', 's1', { slot: 'start' }, { silent: true });

    await act(async () => { resolveMedia([
      { mediaKey: 'adult.png', kind: 'reference', library: { variant: { age: 30 }, guide: true } },
      { mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } },
    ]); });
    await act(async () => { await result.current.generateFrame(cast.scenes[0]); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p2', 's1', { slot: 'start' }, { silent: true }]);
  });

  // Uniquely catches the board swallowing the server's refusal of a picked catalog asset.
  it.each(['linked', 'guide'])('toasts the server refusal when a picked %s asset cannot be rendered', async (kind) => {
    const { default: toast } = await import('../components/ui/Toast');
    toast.error.mockClear();
    listCatalogIngredientMedia.mockResolvedValue([]);
    renderMusicVideoSceneFrame.mockRejectedValueOnce(Object.assign(
      new Error('A reference picked for this shot is unavailable. Try again, or use Back to auto on its References row.'),
      { status: 409, code: 'MUSIC_VIDEO_FRAME_REFERENCE_MISSING' },
    ));
    const cast = {
      id: 'p2',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', referenceImageId: null, takes: [], characterVariant: { ingredientId: 'cat-chr-x' }, frameReferenceIds: [kind === 'guide' ? 'mvr-guide-face.png' : musicVideoLinkedReferenceId('face.png')] }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: cast, videoSettings: { settings: {} }, applyScenePatch: vi.fn() }));
    let outcome;
    await act(async () => { outcome = await result.current.generateFrame(cast.scenes[0]); });
    expect(outcome).toEqual({ ok: false });
    expect(renderMusicVideoSceneFrame).toHaveBeenCalledWith('p2', 's1', { slot: 'start' }, { silent: true });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/unavailable/));
  });

  // Uniquely catches a failed or in-flight guide read blocking a render the server can resolve.
  it('still submits frame and end-frame renders while a guide read has failed or is reloading', async () => {
    const { default: toast } = await import('../components/ui/Toast');
    toast.error.mockClear();
    listCatalogIngredientMedia.mockRejectedValueOnce(new Error('offline'));
    const cast = {
      id: 'p4',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', endFramePrompt: 'dusk', referenceImageId: null, takes: [], characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: cast, videoSettings: { settings: {} }, applyScenePatch: vi.fn() }));
    await waitFor(() => expect(result.current.castMedia['cat-chr-x']).toBeNull());
    await act(async () => { await result.current.generateFrame(cast.scenes[0]); await result.current.generateEndFrame(cast.scenes[0]); });
    expect(renderMusicVideoSceneFrame.mock.calls.map((call) => call[2])).toEqual([{ slot: 'start' }, { slot: 'end' }]);
    expect(toast.error).not.toHaveBeenCalled();

    let release;
    listCatalogIngredientMedia.mockReset();
    listCatalogIngredientMedia.mockReturnValueOnce(new Promise((r) => { release = r; }));
    await act(async () => { result.current.reloadCastMedia(); });
    expect(result.current.castMedia['cat-chr-x']).toBeUndefined();
    await act(async () => { await result.current.generateFrame(cast.scenes[0]); });
    expect(toast.error).not.toHaveBeenCalled();
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)[2]).toEqual({ slot: 'start' });
    await act(async () => { release([{ mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } }]); });
    await waitFor(() => expect(result.current.castMedia['cat-chr-x']).toHaveLength(1));
  });

  // Uniquely catches a failed reload on tab refocus wiping loaded guides, so renders go out without them.
  it('keeps the loaded guides when a reload on refocus fails', async () => {
    listCatalogIngredientMedia.mockResolvedValueOnce([{ mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } }]);
    const cast = {
      id: 'p3',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', referenceImageId: null, takes: [], characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: cast, videoSettings: { settings: {} }, applyScenePatch: vi.fn() }));
    await waitFor(() => expect(result.current.castMedia['cat-chr-x']).toHaveLength(1));
    // A refocus right after a load is skipped; one after the throttle window reloads.
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(listCatalogIngredientMedia).toHaveBeenCalledTimes(1);
    listCatalogIngredientMedia.mockRejectedValueOnce(new Error('offline'));
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 60_000);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(listCatalogIngredientMedia).toHaveBeenCalledTimes(2));
    nowSpy.mockRestore();
    await act(async () => { await Promise.resolve(); });
    expect(result.current.castMedia['cat-chr-x']).toHaveLength(1);
    await act(async () => { await result.current.generateFrame(cast.scenes[0]); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p3', 's1', { slot: 'start' }, { silent: true }]);
  });

  // Uniquely catches a synchronous frame, or a one-tap re-render, posting the take without the guides the server recorded.
  it('posts the server guides and a one-tap re-render on a frame that finishes inline', async () => {
    const { addMusicVideoSceneTake } = await import('../services/apiMusicVideo.js');
    const castInputs = { ingredientId: 'cat-chr-x', guides: ['child.png'], sheets: [] };
    addMusicVideoSceneTake.mockReset();
    addMusicVideoSceneTake.mockResolvedValue({ scene: { referenceImageId: 'done.png', takes: [] } });
    renderMusicVideoSceneFrame.mockResolvedValueOnce({ filename: 'done.png', castInputs });
    listCatalogIngredientMedia.mockResolvedValue([{ mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } }]);
    const cast = {
      id: 'p4',
      concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] },
      scenes: [{ sceneId: 's1', order: 0, label: 'Intro', prompt: 'a lighthouse', referenceImageId: null, takes: [], endFramePrompt: 'a sketch', characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: cast, videoSettings: { settings: {} }, applyScenePatch: vi.fn() }));
    await waitFor(() => expect(result.current.castMedia['cat-chr-x']).toHaveLength(1));
    await act(async () => { await result.current.generateFrame(cast.scenes[0], { replaceSelection: true }); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p4', 's1', { slot: 'start', select: true }, { silent: true }]);
    expect(addMusicVideoSceneTake).toHaveBeenCalledWith('p4', 's1', {
      kind: 'image', assetId: 'done.png', source: 'generated', castInputs, replaceSelection: true, expectedSelection: null,
    }, { silent: true });
    renderMusicVideoSceneFrame.mockResolvedValueOnce({ filename: 'end.png', castInputs });
    await act(async () => { await result.current.generateEndFrame(cast.scenes[0], { replaceSelection: true }); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p4', 's1', { slot: 'end', select: true }, { silent: true }]);
    expect(addMusicVideoSceneTake).toHaveBeenLastCalledWith('p4', 's1', {
      kind: 'endImage', assetId: 'end.png', source: 'generated', castInputs, replaceSelection: true, expectedSelection: null,
    }, { silent: true });
  });
});

describe('useMusicVideoSceneMedia clip from the storyboard panel', () => {
  afterEach(cleanup);

  // Uniquely catches the still render losing the lane the server animates it on.
  it('tags the still render with the lane its clip renders on', async () => {
    const boardProject = { id: 'p5', scenes: [{ sceneId: 's1', order: 0, prompt: 'she laces her skates', panelId: 'pn-1', panelArt: 'panel.png', takes: [], startSec: 0, endSec: 4 }] };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project: boardProject, videoSettings: { settings: { backend: 'grok' } }, applyScenePatch: vi.fn() }));
    await act(async () => { await result.current.generateFrame(boardProject.scenes[0], { thenClip: { backend: 'grok', songAudio: false } }); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p5', 's1', { slot: 'start', thenClip: { backend: 'grok', songAudio: false } }, { silent: true }]);
  });
});

describe('useMusicVideoSceneMedia cold-open clip sound', () => {
  afterEach(cleanup);

  // Uniquely catches a cold-open shot with Clip sound on rendering a silent local clip (or a song shot gaining sound).
  it('asks a local render for sound only on a cold-open shot playing its clip sound', async () => {
    const { generateVideo } = await import('../services/apiImageVideo.js');
    const scene = (sceneId, extra) => ({ sceneId, order: 0, prompt: 'the rink at dawn', referenceImageId: `${sceneId}.png`, takes: [], ...extra });
    const project = { id: 'p6', scenes: [scene('s1', { preMusic: { durationSec: 4, clipVolume: 1 } }), scene('s2', { startSec: 0, endSec: 4 })] };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: { backend: 'local' } }, applyScenePatch: vi.fn() }));
    for (const [index, disableAudio] of [[0, false], [1, true]]) {
      generateVideo.mockResolvedValueOnce({ jobId: `job-${index}`, status: 'queued' });
      await act(async () => { await result.current.generateSceneVideo(project.scenes[index]); });
      expect(generateVideo.mock.calls.at(-1)[0]).toMatchObject({ backend: 'local', disableAudio });
    }
  });
});

it('sends the clip card\'s expected reference files with the video request', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', order: 0, prompt: 'a rider', referenceImageId: 'start.png', takes: [], startSec: 0, endSec: 4 };
  const project = { id: 'p7', scenes: [shot] };
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: { backend: 'grok' } }, applyScenePatch: vi.fn() }));
  generateVideo.mockResolvedValueOnce({ jobId: 'job-reference', status: 'queued' });
  await act(async () => { await result.current.generateSceneVideo(shot, { card: { prompt: shot.prompt, expectedClipReferenceFiles: ['rider.png'] } }); });
  expect(JSON.parse(generateVideo.mock.calls.at(-1)[0].musicVideo)).toMatchObject({ expectedClipReferenceFiles: ['rider.png'] });
  cleanup();
});

// Uniquely catches a draft/final render sent at the pinned resolution, or without its tier (#16136).
it('sends a draft or final clip at its tier resolution, and an untiered one at the pinned resolution', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', order: 0, prompt: 'a rider', referenceImageId: 'start.png', takes: [], startSec: 0, endSec: 4 };
  const project = { id: 'p7', scenes: [shot] };
  const settings = { backend: 'fal', falModelId: 'bytedance/seedance-2.5/image-to-video', falResolution: '720p' };
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings }, applyScenePatch: vi.fn() }));
  for (const [tier, resolution] of [['draft', '480p'], ['final', '1080p'], [null, '720p']]) {
    generateVideo.mockResolvedValueOnce({ jobId: `job-${tier}`, status: 'queued' });
    await act(async () => { await result.current.generateSceneVideo(shot, tier ? { tier } : {}); });
    const body = generateVideo.mock.calls.at(-1)[0];
    expect(body.falResolution).toBe(resolution);
    expect(body.tier).toBe(tier ?? undefined);
  }
  cleanup();
});

it('sends LTX reference sheets separately from the opening frame on a shot', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', shotMode: 'cutaway', prompt: 'A rider turns', referenceImageId: 'start.png',
    startSec: 0, endSec: 4, videoHistoryId: 'selected-video', takes: [] };
  const project = { id: 'p-reference', scenes: [shot] };
  const videoSettings = { settings: { backend: 'local', modelId: 'ltx25_mlx_q8' } };
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings, applyScenePatch: vi.fn() }));
  generateVideo.mockResolvedValueOnce({ jobId: 'job-reference', status: 'queued' });
  await act(async () => { await result.current.generateSceneVideo(shot, {
    target: { numFrames: 123 },
    card: { prompt: 'Reference sheet: Ada.\n\nGenerated video: A rider turns', ltxReferences: true,
      songAudio: false, endFrame: false, expectedClipReferenceFiles: ['ada.png'], expectedClipReferenceLabels: ['Ada'] },
  }); });
  const payload = generateVideo.mock.calls.at(-1)[0];
  expect(payload).toMatchObject({
    modelId: 'ltx25_mlx_q8', mode: 'ic-ingredients-25', numFrames: 129,
    sourceImageFile: 'start.png', icReferenceImageFiles: ['ada.png'],
  });
  expect(JSON.parse(payload.musicVideo)).toMatchObject({ expectedClipReferenceFiles: ['ada.png'], expectedClipReferenceLabels: ['Ada'] });
  expect(payload).not.toHaveProperty('lastImageFile');
  cleanup();
});

it.each([[9, 193], [9.01, 201]])('covers a shot ending at %s when LTX references use the project renderer setting', async (endSec, frames) => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', shotMode: 'cutaway', prompt: 'A rider turns', referenceImageId: 'start.png',
    startSec: 1, endSec, takes: [] };
  const project = { id: 'p-reference', scenes: [shot] };
  const videoSettings = { settings: { backend: 'local', modelId: 'ltx25_mlx_q8' } };
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings, applyScenePatch: vi.fn() }));
  generateVideo.mockResolvedValueOnce({ jobId: 'job-reference', status: 'queued' });
  await act(async () => { await result.current.generateSceneVideo(shot, { card: {
    prompt: 'Reference sheet: Ada.\n\nGenerated video: A rider turns', ltxReferences: true,
    expectedClipReferenceFiles: ['ada.png'], expectedClipReferenceLabels: ['Ada'],
  } }); });
  expect(generateVideo.mock.calls.at(-1)[0]).toMatchObject({ mode: 'ic-ingredients-25', numFrames: frames });
  cleanup();
});

// Uniquely catches the project's LTX 2.5 References mode being ignored by a card-less render (bulk, revision), or still sending song audio or an end frame.
describe('project LTX 2.5 References mode (#15482)', () => {
  const models = [{ id: 'ltx25_mlx_q8', runtime: 'ltx25' }, { id: 'ltx23_example', runtime: 'ltx2' }];
  const shot = { sceneId: 's1', shotMode: 'cutaway', prompt: 'A rider turns', referenceImageId: 'start.png', clipReferenceIds: ['rider'],
    endFramePrompt: 'A rider leaves', endFrameImageId: 'end.png', startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'p-ref-mode', scenes: [shot], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const run = async (settings, scene = shot, options = {}) => {
    const { generateVideo } = await import('../services/apiImageVideo.js');
    generateVideo.mockClear();
    generateVideo.mockResolvedValueOnce({ jobId: 'job-mode', status: 'queued' });
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings, models, defaultModel: 'ltx25_mlx_q8' }, applyScenePatch: vi.fn() }));
    await act(async () => { await result.current.generateSceneVideo(scene, options); });
    cleanup();
    return generateVideo.mock.calls.at(-1)?.[0];
  };

  it('sends ic-ingredients-25 with the shot references, 121+ frames and no song audio or end frame', async () => {
    const payload = await run({ backend: 'local', modelId: 'ltx25_mlx_q8', generationMode: 'ltxReferences' });
    expect(payload).toMatchObject({ mode: 'ic-ingredients-25', numFrames: 121, sourceImageFile: 'start.png', icReferenceImageFiles: ['rider.png'], prompt: 'A rider turns' });
    expect(payload).not.toHaveProperty('lastImageFile');
    expect(JSON.parse(payload.musicVideo)).toMatchObject({ expectedClipReferenceFiles: ['rider.png'] });
    expect(JSON.parse(payload.musicVideo)).not.toHaveProperty('songAudio');
  });

  it('lets the card unticking References override the project mode', async () => {
    const payload = await run({ backend: 'local', modelId: 'ltx25_mlx_q8', generationMode: 'ltxReferences' }, shot,
      { card: { prompt: 'A rider turns', ltxReferences: false, expectedClipReferenceFiles: [] } });
    expect(payload.mode).toBe('image');
    expect(payload).not.toHaveProperty('icReferenceImageFiles');
  });

  it('renders a non-LTX-2.5 model, or a shot with no clip references, without silently sending references', async () => {
    const { default: toast } = await import('../components/ui/Toast');
    expect((await run({ backend: 'local', modelId: 'ltx23_example', generationMode: 'ltxReferences' })).mode).toBe('image');
    toast.error.mockClear();
    const payload = await run({ backend: 'local', modelId: 'ltx25_mlx_q8', generationMode: 'ltxReferences' }, { ...shot, clipReferenceIds: [] });
    expect(payload).toBeUndefined();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/at least one clip reference/i));
  });
});

it('asks for a shorter clip when a cold open exceeds the LTX frame limit', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const { default: toast } = await import('../components/ui/Toast');
  generateVideo.mockClear();
  toast.error.mockClear();
  const shot = { sceneId: 's1', shotMode: 'cutaway', prompt: 'A rider turns', referenceImageId: 'start.png',
    preMusic: { durationSec: 45 }, takes: [] };
  const project = { id: 'p-reference', scenes: [shot] };
  const videoSettings = { settings: { backend: 'local', modelId: 'ltx25_mlx_q8' } };
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings, applyScenePatch: vi.fn() }));
  let outcome;
  await act(async () => { outcome = await result.current.generateSceneVideo(shot, { card: {
    prompt: 'A rider turns', ltxReferences: true, expectedClipReferenceFiles: ['ada.png'],
  } }); });
  expect(outcome).toEqual({ ok: false });
  expect(generateVideo).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/split it or choose a shorter clip length/i));
  cleanup();
});

// Uniquely catches losing the reference picker's catalog snapshot on start/end still and clip submits.
it('binds shot render inputs to the catalog basis the board displayed', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', prompt: 'A rider turns', endFramePrompt: 'A rider leaves', referenceImageId: 'start.png',
    startSec: 0, endSec: 4, takes: [] };
  const catalogBasis = 'a'.repeat(64);
  const project = { id: 'p-basis', scenes: [shot], castAndSets: { source: 'catalog', catalogCheckin: { basis: catalogBasis, items: [] } } };
  getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
  renderMusicVideoSceneFrame.mockClear();
  generateVideo.mockResolvedValue({ jobId: 'clip', status: 'queued' });
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project,
    videoSettings: { settings: { backend: 'grok' } }, applyScenePatch: vi.fn() }));
  await act(async () => { await result.current.generateFrame(shot); });
  await act(async () => { await result.current.generateEndFrame(shot); });
  expect(renderMusicVideoSceneFrame.mock.calls.map((call) => call.slice(0, 3))).toEqual([
    ['p-basis', 's1', { slot: 'start' }],
    ['p-basis', 's1', { slot: 'end', fromFrame: true, referenceImageId: 'start.png' }],
  ]);
  await act(async () => { await result.current.generateSceneVideo(shot); });
  expect(JSON.parse(generateVideo.mock.calls.at(-1)[0].musicVideo)).toMatchObject({ catalogBasis });
  cleanup();
});

// Uniquely catches a second clip render on one shot clearing (or being blocked by) the first:
// each provider's render keeps its own placeholder until its own job settles (#15128).
it('tracks a local and a grok clip render on the same shot side by side', async () => {
  const { generateVideo } = await import('../services/apiImageVideo.js');
  const shot = { sceneId: 's1', order: 0, prompt: 'a rider', referenceImageId: 'start.png', takes: [], startSec: 0, endSec: 4 };
  const project = { id: 'p-parallel', scenes: [shot] };
  getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
  const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: { settings: { backend: 'local' } }, applyScenePatch: vi.fn() }));
  generateVideo.mockResolvedValueOnce({ jobId: 'job-local', status: 'queued' });
  await act(async () => { await result.current.generateSceneVideo(shot); });
  generateVideo.mockResolvedValueOnce({ jobId: 'job-grok', status: 'queued' });
  await act(async () => { await result.current.generateSceneVideo(shot, { target: { backend: 'grok' } }); });
  const jobs = () => (result.current.videoSceneJobs.s1 || []).map((job) => [job.jobId, job.label, job.running]);
  expect(jobs()).toEqual([['job-local', 'local', false], ['job-grok', 'grok', false]]);
  act(() => handlers.get('video-gen:progress')({ generationId: 'job-grok', progress: 0.5 }));
  expect(jobs()).toEqual([['job-local', 'local', false], ['job-grok', 'grok', true]]);
  act(() => handlers.get('video-gen:completed')({ generationId: 'job-local' }));
  expect(jobs()).toEqual([['job-grok', 'grok', true]]);
  expect(result.current.genVideoScenes.s1).toBe(true);
  act(() => handlers.get('video-gen:completed')({ generationId: 'job-grok' }));
  expect(result.current.videoSceneJobs.s1).toBeUndefined();
  expect(result.current.genVideoScenes.s1).toBeUndefined();
  cleanup();
});

describe('shot frame image service', () => {
  beforeEach(() => {
    handlers.clear();
    renderMusicVideoSceneFrame.mockClear();
    getMusicVideoSceneJobs.mockReset();
    getMusicVideoSceneJobs.mockResolvedValue({ jobs: [] });
  });

  // Uniquely catches a shot-card image service being dropped, or a project-setting render sending a stale mode.
  it('sends an explicit frame service and omits mode when the card follows the project pin', async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.generateFrame(project.scenes[0], { imageTarget: { mode: 'codex', cloudModel: 'example-model' } });
    });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual([
      'p1', 's1', { slot: 'start', imageTarget: { mode: 'codex', cloudModel: 'example-model' } }, { silent: true },
    ]);

    await act(async () => { await result.current.generateFrame(project.scenes[0]); });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual(['p1', 's1', { slot: 'start' }, { silent: true }]);

    await act(async () => {
      await result.current.generateEndFrame(
        { ...project.scenes[0], endFramePrompt: 'the light goes out' },
        { imageTarget: { mode: 'local', modelId: 'example-local' } },
      );
    });
    expect(renderMusicVideoSceneFrame.mock.calls.at(-1)).toEqual([
      'p1', 's1', { slot: 'end', imageTarget: { mode: 'local', modelId: 'example-local' } }, { silent: true },
    ]);
    cleanup();
  });
});
