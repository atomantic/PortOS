import { basename } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('node:fs/promises', async (load) => ({ ...await load(), stat: vi.fn(async () => ({ isFile: () => true })), access: vi.fn(async () => {}) }));
vi.mock('node:fs', async (load) => ({ ...await load(), existsSync: () => true }));
vi.mock('../../../lib/ffmpeg.js', async (load) => ({
  ...await load(),
  findFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg'),
  probeVideoDuration: vi.fn(async () => 30),
  probeVideoGeometryResult: vi.fn(),
  hasAudioStream: vi.fn(),
}));
vi.mock('../../tracks/index.js', async (load) => ({ ...await load(), getTrack: vi.fn() }));
vi.mock('../../videoGen/history.js', async (load) => ({ ...await load(), loadHistory: vi.fn() }));

import { hasAudioStream, probeVideoGeometryResult } from '../../../lib/ffmpeg.js';
import { loadHistory } from '../../videoGen/history.js';
import { getTrack } from '../../tracks/index.js';
import { planMusicVideoRender, planMusicVideoRoughCut, resolveSoundBedPath } from './renderPlan.js';

describe('planMusicVideoRender clip probes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('shares history and deduplicates bounded probes without changing the cut order', async () => {
    const files = ['shared.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'f.mp4'];
    const geometry = { width: 768, height: 512, fps: 24, numFrames: 96 };
    const measured = { id: 'measured', filename: 'recorded.mp4', ...geometry };
    loadHistory.mockResolvedValue([
      ...files.map((filename) => ({ id: filename, filename })),
      { id: 'alternate-id', filename: 'shared.mp4' },
      measured,
    ]);

    let active = 0;
    const peaks = { geometry: 0, audio: 0 };
    const recordConcurrency = async (kind, result) => {
      peaks[kind] = Math.max(peaks[kind], ++active);
      await Promise.resolve();
      active--;
      return result;
    };
    probeVideoGeometryResult.mockImplementation(() => recordConcurrency('geometry', { status: 'ok', geometry }));
    hasAudioStream.mockImplementation((path) => recordConcurrency('audio', basename(path) !== 'f.mp4'));
    const songScenes = [...files, 'alternate-id', 'measured'].map((videoHistoryId, order) => ({
      sceneId: `song-${order}`, order, videoHistoryId,
      ...(videoHistoryId === 'measured' ? {} : { clipSound: { volume: order === 6 ? 0.5 : 1 } }),
    }));

    const plan = await planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      scenes: [
        ...songScenes.toReversed(),
        { sceneId: 'cold-open', videoHistoryId: 'alternate-id', preMusic: { durationSec: 2 } },
      ],
    });

    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(plan.coldOpen.clips).toEqual([expect.objectContaining({ sceneId: 'cold-open', duration: 2 })]);
    expect(plan.clips.map(({ sceneId }) => sceneId)).toEqual(songScenes.map(({ sceneId }) => sceneId));
    expect(plan.clips.map(({ clipSound }) => clipSound?.volume)).toEqual([1, 1, 1, 1, 1, undefined, 0.5, undefined]);
    expect(probeVideoGeometryResult.mock.calls.map(([path]) => basename(path))).toEqual(files);
    expect(hasAudioStream.mock.calls.map(([path]) => basename(path))).toEqual(files);
    expect(peaks).toEqual({ geometry: 4, audio: 4 });
  });

  // Kept answers outlive a test, so each of these cases names its own file.
  const keptCase = async (filename, { status = 'ok', audio = true } = {}) => {
    const { stat } = await import('node:fs/promises');
    const file = { isFile: () => true, dev: 1, ino: 1, size: 100, mtimeMs: 1000 };
    stat.mockImplementation(async () => ({ ...file }));
    const geometry = { width: 768, height: 512, fps: 24, numFrames: 96 };
    loadHistory.mockResolvedValue([{ id: 'clip', filename }]);
    probeVideoGeometryResult.mockResolvedValue(status === 'ok' ? { status, geometry } : { status });
    hasAudioStream.mockResolvedValue(audio);
    const plan = () => planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      scenes: [{ sceneId: 'shot', videoHistoryId: 'clip', clipSound: { volume: 1 } }],
    });
    return { file, plan, geometry };
  };

  it('keeps successful probe answers between plans of an unchanged clip', async () => {
    const { plan } = await keptCase('kept.mp4');
    const first = await plan();
    expect(await plan()).toEqual(first);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(1);
    expect(hasAudioStream).toHaveBeenCalledTimes(1);
  });

  it.each(['size', 'mtimeMs'])('probes a clip again when its %s changes', async (key) => {
    const { file, plan } = await keptCase(`changed-${key}.mp4`);
    await plan();
    file[key] += 1;
    await plan();
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);
    expect(hasAudioStream).toHaveBeenCalledTimes(2);
  });

  it('asks again after an unavailable geometry probe or a silent answer', async () => {
    const { plan, geometry } = await keptCase('retried.mp4', { status: 'unavailable', audio: false });
    await expect(plan()).rejects.toMatchObject({ code: 'CLIP_PROBE_UNAVAILABLE' });
    probeVideoGeometryResult.mockResolvedValue({ status: 'ok', geometry });
    expect((await plan()).clips[0]).not.toHaveProperty('clipSound');
    hasAudioStream.mockResolvedValue(true);
    expect((await plan()).clips[0]).toHaveProperty('clipSound');
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);
    expect(hasAudioStream).toHaveBeenCalledTimes(2);
  });

  it('leaves video history unread for a card-only composition', async () => {
    const plan = await planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      composition: { mode: 'composed' },
      scenes: [{ sceneId: 'title', visualLayer: 'card', startSec: 0, endSec: 4 }],
    });

    expect(plan.clips).toEqual([expect.objectContaining({ sceneId: 'title', layer: 'card' })]);
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it('resolves selected footage files with async stat and classifies a missing file', async () => {
    const { stat } = await import('node:fs/promises');
    stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    loadHistory.mockResolvedValue([{ id: 'clip', filename: 'missing.mp4' }]);
    await expect(planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      scenes: [{ sceneId: 'shot', videoHistoryId: 'clip' }],
    })).rejects.toMatchObject({ code: 'MISSING_CLIPS', context: { sceneIds: ['shot'] } });
  });

  it('handles falsy still image paths cleanly without calling fs access on null', async () => {
    await expect(planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      composition: { mode: 'composed' },
      scenes: [{ sceneId: 'still-1', visualLayer: 'still', startSec: 0, endSec: 4, referenceImageId: null }],
    })).rejects.toMatchObject({ code: 'MISSING_STILLS', context: { sceneIds: ['still-1'] } });
  });
});

// A draft cut keeps every timed shot in place and names what it could not play, so the export review can see the gaps.
describe('planMusicVideoRoughCut keeps timed shots in place and names what is missing', () => {
  const geometry = { width: 768, height: 512, fps: 24, numFrames: 96 };
  const roughCut = (available) => ({
    localMedia: vi.fn(async (_dir, id) => (available.includes(id) ? `/media/${id}` : null)),
    probeGeometry: vi.fn(async () => geometry),
  });
  const timed = (sceneId, startSec, over = {}) => ({ sceneId, startSec, endSec: startSec + 1, ...over });
  beforeEach(() => {
    loadHistory.mockResolvedValue([{ id: 'clip-a', filename: 'a.mp4', ...geometry }]);
  });

  it('plays a still whose end frame is missing without its effect and names the missing end frame', async () => {
    const project = { uploadedAudioFilename: 'master.wav', composition: { mode: 'composed' }, scenes: [
      timed('still', 0, { visualLayer: 'still', referenceImageId: 'ref-start', imageEffect: 'end-fade', endImageId: 'ref-end' }),
    ] };
    const plan = await planMusicVideoRoughCut(project, null, roughCut(['ref-start']));
    expect(plan.problems).toEqual([{ sceneId: 'still', reason: 'missing-end-frame' }]);
    expect(plan.clips).toEqual([expect.objectContaining({ sceneId: 'still', layer: 'still', imagePath: '/media/ref-start' })]);
    expect(plan.clips[0]).not.toHaveProperty('effect');
  });

  it('keeps a shot with no rendered take in its authored place as a gap and names it', async () => {
    const project = { uploadedAudioFilename: 'master.wav', composition: { mode: 'composed' }, scenes: [
      timed('first', 0, { videoHistoryId: 'clip-a' }), timed('unrendered', 1), timed('last', 2, { videoHistoryId: 'clip-a' }),
    ] };
    const plan = await planMusicVideoRoughCut(project, null, roughCut(['a.mp4']));
    expect(plan.problems).toContainEqual({ sceneId: 'unrendered', reason: 'unrendered-take' });
    expect(plan.clips.map(({ sceneId }) => sceneId)).toEqual(['first', 'unrendered', 'last']);
    expect(plan.clips[0]).toMatchObject({ sceneId: 'first', videoPath: '/media/a.mp4' });
    expect(plan.clips[1]).toMatchObject({ sceneId: 'unrendered', layer: 'gap', inSec: 0, outSec: 1 });
  });

  it('frames a footage shot set to a still fit with black when that still is missing, and names it', async () => {
    const project = { uploadedAudioFilename: 'master.wav', composition: { mode: 'composed' }, scenes: [
      timed('fit', 0, { videoHistoryId: 'clip-a', frameFit: 'still', referenceImageId: 'ref-gone' }),
    ] };
    const plan = await planMusicVideoRoughCut(project, null, roughCut(['a.mp4']));
    expect(plan.problems).toEqual([{ sceneId: 'fit', reason: 'missing-frame-fit-image' }]);
    expect(plan.clips[0]).toMatchObject({ sceneId: 'fit', frameFit: 'black' });
  });

  it('keeps a repeated shot that starts after its clip ends as a gap and names it', async () => {
    const project = { uploadedAudioFilename: 'master.wav', composition: { mode: 'composed' }, scenes: [
      timed('first', 0, { videoHistoryId: 'clip-a' }), timed('repeat', 1, { sourceTake: { sceneId: 'first', offsetSec: 30 } }),
    ] };
    const plan = await planMusicVideoRoughCut(project, null, roughCut(['a.mp4']));
    expect(plan.problems).toEqual([{ sceneId: 'repeat', reason: 'empty-source-window' }]);
    expect(plan.clips.map(({ sceneId, layer }) => [sceneId, layer])).toEqual([['first', undefined], ['repeat', 'gap']]);
  });

  it('names a shot left out because it has no times', async () => {
    const project = { uploadedAudioFilename: 'master.wav', composition: { mode: 'composed' }, scenes: [
      timed('first', 0, { videoHistoryId: 'clip-a' }), { sceneId: 'loose', order: 1, videoHistoryId: 'clip-gone' },
    ] };
    const plan = await planMusicVideoRoughCut(project, null, roughCut(['a.mp4']));
    expect(plan.problems).toEqual([{ sceneId: 'loose', reason: 'missing-clip' }, { sceneId: 'loose', reason: 'untimed' }]);
    expect(plan.clips.map(({ sceneId }) => sceneId)).toEqual(['first']);
  });
});

// The render plan refuses a film whose song or media no longer matches what it may cut, before any picture is planned.
describe('planMusicVideoRender refuses a changed song and media its mode does not allow', () => {
  const geometry = { width: 768, height: 512, fps: 24, numFrames: 96 };
  beforeEach(() => vi.resetAllMocks());

  it('refuses a film whose beat grid was made from an earlier song master', async () => {
    await expect(planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      audioAnalysis: { masterFilename: 'previous-master.wav' },
      scenes: [],
    })).rejects.toMatchObject({ code: 'SONG_AUDIO_CHANGED', context: { masterFilename: 'master.wav', analysisStale: true } });
  });

  it('plans a draft with a cutaway in place of a stale performance take', async () => {
    loadHistory.mockResolvedValue([
      { id: 'perf-clip', filename: 'performance.mp4', ...geometry },
      { id: 'cutaway-clip', filename: 'cutaway.mp4', ...geometry },
    ]);
    const plan = await planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      scenes: [{
        sceneId: 'sung', shotMode: 'performance', videoHistoryId: 'perf-clip', startSec: 0, endSec: 4,
        takes: [
          { kind: 'video', assetId: 'perf-clip', shotInstruction: { shotMode: 'performance' } },
          { kind: 'video', assetId: 'cutaway-clip', shotInstruction: { shotMode: 'cutaway' } },
        ],
      }],
    }, { draft: true });

    expect(plan.clips).toEqual([expect.objectContaining({ sceneId: 'sung' })]);
    expect(JSON.stringify(plan.clips[0])).toContain('cutaway.mp4');
    expect(JSON.stringify(plan.clips[0])).not.toContain('performance.mp4');
  });

  it('refuses a code-only film that holds a video clip', async () => {
    loadHistory.mockResolvedValue([{ id: 'clip', filename: 'clip.mp4', ...geometry }]);
    await expect(planMusicVideoRender({
      uploadedAudioFilename: 'master.wav',
      mediaMode: 'code-only',
      scenes: [{ sceneId: 'shot', videoHistoryId: 'clip', startSec: 0, endSec: 4 }],
    })).rejects.toMatchObject({ code: 'MUSIC_VIDEO_MEDIA_POLICY' });
  });
});

describe('resolveSoundBedPath refuses a film whose background sound is missing', () => {
  it.each([
    ['its track was deleted', null, true],
    ['its track has no file', { audioFilename: null }, true],
    ['its file is gone', { audioFilename: 'bed.wav' }, false],
  ])('when %s', async (_case, track, onDisk) => {
    getTrack.mockResolvedValue(track);
    const { access } = await import('node:fs/promises');
    if (onDisk) access.mockResolvedValue(); else access.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await expect(resolveSoundBedPath({ trackId: 'song', soundBed: { trackId: 'bed', volume: 0.3 } }))
      .rejects.toMatchObject({ status: 404, code: 'SOUND_BED_MISSING' });
  });
});
