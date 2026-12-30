import { describe, expect, it } from 'vitest';
import { musicVideoSceneUpdateSchema } from './musicVideoValidation.js';
import { joinedOpening, openingCut, openingPiece } from './openingShotEdits.js';

describe('opening cuts', () => {
  it('continues the underlying track and accounts for a held first frame before speed takes effect', () => {
    const shot = { videoHistoryId: 'take', speedFps: 12, offsetFrames: -24, preMusic: {
      durationSec: 4, layers: [{ trackId: 'track', atSec: 0.75 }, { effect: 'play-button', atSec: 0.25 }],
    } };
    expect(openingPiece(shot, 0.5, 4).offsetFrames).toBe(-12);
    const later = openingPiece(shot, 2, 4);
    expect(later).toMatchObject({ offsetFrames: 36, preMusic: { durationSec: 2, layers: [
      { trackId: 'track', atSec: 0, sourceInSec: 1.25, durationSec: null },
    ] } });
    expect(musicVideoSceneUpdateSchema.parse(later)).toEqual(later);
    const left = { ...shot, ...openingPiece(shot, 0, 2) };
    const right = { ...shot, ...later };
    expect(joinedOpening(left, right, right)).toMatchObject({ offsetFrames: -24, preMusic: { durationSec: 4,
      layers: [{ trackId: 'track', atSec: 0.75, durationSec: null }, { effect: 'play-button', atSec: 0.25 }] } });
  });

  it('rejects destructive truncation and rounds a linked panel boundary once', () => {
    const short = { sceneId: 'short', preMusic: { durationSec: 1 } };
    const long = { sceneId: 'long', videoHistoryId: 'take', preMusic: { durationSec: 120 } };
    const layered = { preMusic: { durationSec: 2, layers: Array.from({ length: 5 }, () => ({ effect: 'tape-hiss' })) } };
    expect(() => joinedOpening(short, long, short)).toThrow(/between 0.5 and 120/);
    expect(() => joinedOpening(layered, layered, layered)).toThrow(/cannot hold all/);
    expect(() => openingPiece(long, 61, 120)).toThrow(/clip offset/);
    const board = { storyboardSync: true, storyboardId: 'board', scenes: [short, { ...short, sceneId: 'next' }] };
    const changes = openingCut(board, 'short', 'end', 1.125);
    expect(changes.map(([, patch]) => patch.preMusic.durationSec)).toEqual([1.13, 0.87]);
    expect(() => openingCut(board, 'short', 'end', 1.95)).toThrow(/between 0.5 and 120/);
  });
});
