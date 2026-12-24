import { describe, expect, it } from 'vitest';
import { initialPlaybackPhase, resolveSceneClips, withMainClip } from './fableLoomClips.js';
import { fableLoomExportAssetRequests } from './fableLoomExport.js';

describe('the clips a scene plays', () => {
  it.each([
    ['a scene-button clip attached over a batch clip', { videoHistoryId: 'newer', playbackAssets: { entryVideoHistoryId: 'batch' } }, 'newer'],
    ['a hold loop stored before the entry clip existed', { videoHistoryId: 'loop', playbackAssets: { holdLoopVideoHistoryIds: ['loop'] } }, null],
    ['a hold loop chosen as the main clip too', { videoHistoryId: 'loop', playbackAssets: { entryVideoHistoryId: 'loop', holdLoopVideoHistoryIds: ['loop'] } }, 'loop'],
    ['a typed entry clip alone', { playbackAssets: { entryVideoHistoryId: 'typed' } }, 'typed'],
  ])('reads the main clip of an older record: %s', (_label, node, entry) => {
    expect(resolveSceneClips(node).entry).toBe(entry);
  });

  it.each([
    ['no scene', null, 'ended'],
    ['an ending', { isEnding: true, videoHistoryId: 'clip' }, 'ended'],
    ['a decision with a batch entry clip', { playbackAssets: { entryVideoHistoryId: 'clip' } }, 'entry'],
    ['a decision with only a hold loop', { playbackAssets: { holdLoopVideoHistoryIds: ['loop'] } }, 'hold'],
    ['a decision with a scene-button clip and a hold loop', { videoHistoryId: 'clip', playbackAssets: { holdLoopVideoHistoryIds: ['loop'] } }, 'entry'],
    ['a decision whose only clip came from a scene button', { videoHistoryId: 'clip' }, 'hold'],
    ['a cut whose only clip came from a scene button', { videoHistoryId: 'clip', playbackMode: 'cut' }, 'entry'],
  ])('opens %s', (_label, node, phase) => {
    expect(initialPlaybackPhase(node)).toBe(phase);
  });

  it.each([
    ['a cut', { playbackMode: 'cut' }, ['entry:clip']],
    ['an ending', { isEnding: true }, ['entry:clip']],
    ['a decision', { playbackMode: 'decision' }, ['entry:clip', 'hold:loop', 'exit:exit']],
  ])('exports for %s with saved hold and exit clips only what it plays', (_label, scene, videos) => {
    const node = {
      image: 'still.png', videoHistoryId: 'clip', transitions: [{ id: 'go' }, { id: 'stay' }], ...scene,
      playbackAssets: { entryVideoHistoryId: 'clip', holdLoopVideoHistoryIds: ['loop'], exitByTransition: { go: 'exit' } },
    };
    expect(fableLoomExportAssetRequests(node).filter(({ kind }) => kind === 'video').map(({ role, sourceId }) => `${role}:${sourceId}`))
      .toEqual(videos);
  });

  it('leaves a scene without production clips on its one field', () => {
    const node = { id: 'a', videoHistoryId: 'old', playbackAssets: null };
    expect(withMainClip(node, 'new')).toEqual({ id: 'a', videoHistoryId: 'new', visualConditioning: null, playbackAssets: null });
  });
});
