import { beforeEach, describe, expect, it, vi } from 'vitest';

const extractLastFrame = vi.fn();
const stitchVideos = vi.fn();
const resolveGalleryImage = vi.fn((filename) => `/images/${filename}`);
const unlinkGuarded = vi.fn(async () => {});

vi.mock('./frameExtraction.js', () => ({ extractLastFrame: (...args) => extractLastFrame(...args) }));
vi.mock('./stitchVideos.js', () => ({ stitchVideos: (...args) => stitchVideos(...args) }));
vi.mock('../../lib/fileUtils.js', () => ({
  resolveGalleryImage: (...args) => resolveGalleryImage(...args),
  unlinkGuarded: (...args) => unlinkGuarded(...args),
}));
vi.mock('./generateVideoHelpers.js', () => ({ CLOUD_RENDER_PHASE: { SUBMIT: 'submit', RENDER: 'render', FETCH: 'fetch' } }));

const { videoGenEvents } = await import('./events.js');
const { cancelAllGrokChains, cancelGrokChain, runGrokDurationChain } = await import('./grokChain.js');

const collect = (name, generationId) => {
  const events = [];
  const listener = (event) => { if (event.generationId === generationId) events.push(event); };
  videoGenEvents.on(name, listener);
  return { events, stop: () => videoGenEvents.off(name, listener) };
};

const CONTINUE = {
  id: 'continue-clip', label: 'Continue from the previous clip',
  text: 'Continue from the starting frame, which is the previous clip\'s last frame. Do not reset the scene.',
};

describe('Grok duration chain', () => {
  beforeEach(() => {
    extractLastFrame.mockReset();
    stitchVideos.mockReset();
    resolveGalleryImage.mockClear();
    unlinkGuarded.mockClear();
    extractLastFrame.mockResolvedValue({ filename: 'anchor.png' });
    stitchVideos.mockImplementation(async (_ids, opts) => ({
      id: opts.id, filename: `${opts.id}.mp4`, thumbnail: 'thumb.png',
    }));
  });

  it('renders part 2 from part 1\'s last frame and stitches them as the parent job', async () => {
    const clips = [];
    const renderClip = vi.fn(async (clip) => {
      clips.push(clip);
      videoGenEvents.emit('completed', { generationId: clip.jobId, filename: `${clip.jobId}.mp4` });
    });
    const done = new Promise((resolve) => {
      const onDone = (event) => {
        if (event.generationId !== 'parent-job') return;
        videoGenEvents.off('completed', onDone);
        resolve(event);
      };
      videoGenEvents.on('completed', onDone);
    });

    const result = await runGrokDurationChain({
      jobId: 'parent-job',
      prompt: 'A masked mechanic builds a machine.',
      chainDurations: [15, 15],
      sourceImagePath: null,
    }, renderClip);

    expect(clips).toHaveLength(2);
    expect(clips[0].duration).toBe(15);
    expect(clips[0].hidden).toBe(true);
    expect(clips[0].chainDurations).toBeUndefined();
    expect(clips[0].sourceImagePath).toBeNull();
    expect(clips[1].sourceImagePath).toBe('/images/anchor.png');
    expect(extractLastFrame).toHaveBeenCalledWith(clips[0].jobId);
    expect(stitchVideos).toHaveBeenCalledWith(
      [clips[0].jobId, clips[1].jobId],
      expect.objectContaining({ id: 'parent-job', historyKey: 'chainedFrom' }),
    );
    expect(result.filename).toBe('parent-job.mp4');
    await expect(done).resolves.toMatchObject({ generationId: 'parent-job', filename: 'parent-job.mp4' });
  });

  it('fails the parent job when the next frame cannot be extracted', async () => {
    extractLastFrame.mockResolvedValue(null);
    const failed = new Promise((resolve) => {
      const onFail = (event) => {
        if (event.generationId !== 'parent-job') return;
        videoGenEvents.off('failed', onFail);
        resolve(event);
      };
      videoGenEvents.on('failed', onFail);
    });
    const renderClip = vi.fn(async (clip) => {
      videoGenEvents.emit('completed', { generationId: clip.jobId });
    });
    const result = await runGrokDurationChain({
      jobId: 'parent-job', prompt: 'A duel.', chainDurations: [15, 15],
    }, renderClip);
    expect(result).toBeNull();
    expect(stitchVideos).not.toHaveBeenCalled();
    await expect(failed).resolves.toMatchObject({ generationId: 'parent-job' });
  });

  it.each([1, 2])('fails the whole video when clip %i fails, and renders and joins no more', async (failing) => {
    const failed = collect('failed', 'parent-job');
    // A clip ends after its render call returns, so only the wait for its event can see the failure.
    const renderClip = vi.fn(async (clip) => {
      const outcome = renderClip.mock.calls.length === failing ? 'failed' : 'completed';
      setTimeout(() => videoGenEvents.emit(outcome, { generationId: clip.jobId, error: 'Grok refused the clip' }), 0);
    });
    const result = await runGrokDurationChain({
      jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15, 15],
    }, renderClip);
    failed.stop();
    expect(result).toBeNull();
    expect(failed.events).toEqual([{ generationId: 'parent-job', error: 'Grok refused the clip' }]);
    expect(renderClip).toHaveBeenCalledTimes(failing);
    expect(stitchVideos).not.toHaveBeenCalled();
  });

  it('leaves no listener behind when a clip cannot start', async () => {
    const failed = collect('failed', 'parent-job');
    const listeners = () => Object.fromEntries(videoGenEvents.eventNames().map((name) => [name, videoGenEvents.listenerCount(name)]));
    const before = listeners();
    await runGrokDurationChain({ jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15] }, async () => { throw new Error('Grok is not signed in'); });
    expect(listeners()).toEqual(before);
    failed.stop();
    expect(failed.events).toEqual([{ generationId: 'parent-job', error: 'Grok is not signed in' }]);
  });

  const style = { id: 'style', label: 'Style', text: 'Soft light' };
  it.each([
    ['tells later clips to continue and labels that text', 'A walk. Soft light', 'A walk. Soft light\n\n' + CONTINUE.text, [CONTINUE]],
    ['adds nothing for a job without a prompt', '', '', []],
  ])('%s', async (_label, prompt, laterPrompt, added) => {
    const clips = [];
    await runGrokDurationChain({
      jobId: 'parent-job', prompt, promptAdditions: [style], chainDurations: [15, 15, 5], sourceImagePath: null,
    }, async (clip) => {
      clips.push(clip);
      videoGenEvents.emit('completed', { generationId: clip.jobId });
    });
    const later = { prompt: laterPrompt, promptAdditions: [style, ...added] };
    expect(clips.map((clip) => ({ prompt: clip.prompt, promptAdditions: clip.promptAdditions })))
      .toEqual([{ prompt, promptAdditions: [style] }, later, later]);
    // The joined video is the only clip the user sees, so it must name the text too.
    expect(stitchVideos.mock.calls[0][1].laterClipAdditions).toEqual(added);
  });

  it('reports each clip on the parent job, keeps cast references and rebuilds no first frame after clip 1', async () => {
    const status = collect('status', 'parent-job');
    const progress = collect('progress', 'parent-job');
    const clips = [];
    const renderClip = vi.fn(async (clip) => {
      clips.push(clip);
      videoGenEvents.emit('status', { generationId: clip.jobId, message: 'Rendering…', phase: 'render' });
      videoGenEvents.emit('completed', { generationId: clip.jobId });
    });
    await runGrokDurationChain({
      jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15],
      sourceImagePath: '/uploads/start.png', uploadedTempPath: '/uploads/start.png',
      uploadedTempPaths: ['/uploads/ref.png'], castReferences: [{ path: '/uploads/ref.png', label: 'ref' }],
      guidanceImagePath: '/uploads/panel.png', referenceImagePaths: ['/uploads/look.png'], startFrameLayout: true,
    }, renderClip);
    status.stop();
    progress.stop();

    expect(clips[0]).toMatchObject({ guidanceImagePath: '/uploads/panel.png', startFrameLayout: true });
    expect(clips[1].guidanceImagePath).toBeUndefined();
    expect(clips[1].referenceImagePaths).toBeUndefined();
    expect(clips[1].startFrameLayout).toBeUndefined();
    expect(clips[1].castReferences).toEqual([{ path: '/uploads/ref.png', label: 'ref' }]);
    // The chain owns staged uploads: no clip deletes them, the chain does once at the end.
    for (const clip of clips) {
      expect(clip.uploadedTempPath).toBeUndefined();
      expect(clip.uploadedTempPaths).toBeUndefined();
    }
    expect(unlinkGuarded.mock.calls.map(([path]) => path)).toEqual(['/uploads/start.png', '/uploads/ref.png']);
    expect(status.events.map((event) => event.message)).toEqual([
      'Clip 1 of 2', 'Clip 1 of 2 · Rendering…', 'Clip 2 of 2', 'Clip 2 of 2 · Rendering…', 'Joining 2 clips',
    ]);
    expect(progress.events.map((event) => event.progress)).toEqual([0, 0.5, 0.97]);
  });

  it('passes each clip\'s activity to the parent job, once per clip, and never for another job', async () => {
    const activity = collect('activity', 'parent-job');
    const renderClip = vi.fn(async (clip) => {
      videoGenEvents.emit('activity', { generationId: clip.jobId });
      videoGenEvents.emit('activity', { generationId: 'unrelated-job' });
      videoGenEvents.emit('completed', { generationId: clip.jobId });
    });
    await runGrokDurationChain({ jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15] }, renderClip);
    activity.stop();
    expect(renderClip).toHaveBeenCalledTimes(2);
    expect(activity.events).toEqual([{ generationId: 'parent-job' }, { generationId: 'parent-job' }]);
  });

  describe.each([
    ['cancelGrokChain', (cancelClip) => cancelGrokChain('parent-job', cancelClip), null],
    ['cancelAllGrokChains', cancelAllGrokChains, false],
  ])('%s', (_name, cancelChain, idle) => {
    it('cancels the clip in flight and starts no more', async () => {
      const failed = collect('failed', 'parent-job');
      const clips = [];
      const cancelClip = vi.fn((clipId) => {
        videoGenEvents.emit('failed', { generationId: clipId, error: 'Render canceled' });
      });
      const renderClip = vi.fn(async (clip) => {
        clips.push(clip);
        expect(cancelChain(cancelClip)).toBe(true);
        // A cancel that misses the clip leaves it rendering to the end.
        videoGenEvents.emit('completed', { generationId: clip.jobId });
      });
      const result = await runGrokDurationChain({
        jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15],
      }, renderClip);
      failed.stop();

      expect(result).toBeNull();
      expect(clips).toHaveLength(1);
      expect(cancelClip).toHaveBeenCalledExactlyOnceWith(clips[0].jobId);
      expect(failed.events).toEqual([{ generationId: 'parent-job', error: 'Render canceled' }]);
      expect(cancelChain(cancelClip)).toBe(idle);
      expect(stitchVideos).not.toHaveBeenCalled();
    });

    it('stops a chain that is between clips', async () => {
      const failed = collect('failed', 'parent-job');
      const cancelClip = vi.fn();
      const renderClip = vi.fn(async (clip) => {
        setTimeout(() => videoGenEvents.emit('completed', { generationId: clip.jobId }), 0);
      });
      extractLastFrame.mockImplementation(async () => {
        // Between clips: no clip is rendering, so only the chain flag can stop the next one.
        expect(cancelChain(cancelClip)).toBe(true);
        return { filename: 'frame.png' };
      });
      const result = await runGrokDurationChain({
        jobId: 'parent-job', prompt: 'A walk.', chainDurations: [15, 15],
      }, renderClip);
      failed.stop();

      expect(result).toBeNull();
      expect(renderClip).toHaveBeenCalledTimes(1);
      expect(cancelClip).not.toHaveBeenCalled();
      expect(failed.events).toEqual([{ generationId: 'parent-job', error: 'Render canceled' }]);
      expect(stitchVideos).not.toHaveBeenCalled();
    });
  });
});
