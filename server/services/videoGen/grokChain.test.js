import { beforeEach, describe, expect, it, vi } from 'vitest';

const extractLastFrame = vi.fn();
const stitchVideos = vi.fn();
const resolveGalleryImage = vi.fn((filename) => `/images/${filename}`);

vi.mock('./frameExtraction.js', () => ({ extractLastFrame: (...args) => extractLastFrame(...args) }));
vi.mock('./stitchVideos.js', () => ({ stitchVideos: (...args) => stitchVideos(...args) }));
vi.mock('../../lib/fileUtils.js', () => ({ resolveGalleryImage: (...args) => resolveGalleryImage(...args) }));

const { videoGenEvents } = await import('./events.js');
const { runGrokDurationChain } = await import('./grokChain.js');

describe('Grok duration chain', () => {
  beforeEach(() => {
    extractLastFrame.mockReset();
    stitchVideos.mockReset();
    resolveGalleryImage.mockClear();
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
    expect(clips[1].prompt).toContain('previous clip\'s last frame');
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
});
