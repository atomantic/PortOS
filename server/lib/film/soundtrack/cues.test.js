import { describe, expect, it } from 'vitest';
import { CUE_FADE_OUT_SEC, cueFadeLevel, cueWindow, resolveSoundtrackCues, soundtrackTrackKey } from './cues.js';
import { writersRoomSoundtrackSchema } from '../../writersRoomValidation.js';

const plan = { scenes: [{ sceneId: 'a', startSec: 0, endSec: 3 }, { sceneId: 'b', startSec: 3, endSec: 8 }] };
const track = (extra) => ({ role: 'score', filename: 'cue.wav', offsetSec: 0, gain: 1, muted: false, ...extra });
const parse = (tracks) => writersRoomSoundtrackSchema.safeParse({ baseRevision: null, tracks });

describe('resolveSoundtrackCues', () => {
  it('counts an anchored cue from its shot and an unanchored track from the film start', () => {
    const [film, anchored, late] = resolveSoundtrackCues(plan, [
      track({ offsetSec: 1 }), track({ id: 'c1', anchorShotId: 'b', offsetSec: 0.5 }), track({ id: 'c2', anchorShotId: 'b', offsetSec: 2, endSec: 1 }),
    ]);
    expect([film.startSec, anchored.startSec, late.startSec, late.stopSec]).toEqual([1, 3.5, 5, 6]);
    expect(film.stopSec).toBeNull();
  });

  it('moves a cue with its shot when an earlier shot is retimed', () => {
    const retimed = { scenes: [{ sceneId: 'a', startSec: 0, endSec: 5 }, { sceneId: 'b', startSec: 5, endSec: 10 }] };
    const cue = track({ id: 'c1', anchorShotId: 'b' });
    expect(resolveSoundtrackCues(plan, [cue])[0].startSec).toBe(3);
    expect(resolveSoundtrackCues(retimed, [cue])[0].startSec).toBe(5);
  });

  it('keeps a cue whose shot left the script at its last known second and flags it', () => {
    const [cue] = resolveSoundtrackCues(plan, [track({ id: 'c1', anchorShotId: 'gone', anchorAtSec: 4, offsetSec: 1 })]);
    expect(cue).toMatchObject({ startSec: 5, anchorMissing: true });
  });
});

describe('cueWindow', () => {
  it('clips a cue to the range and fades one that stops inside it', () => {
    const [cue] = resolveSoundtrackCues(plan, [track({ id: 'c1', anchorShotId: 'a', offsetSec: 1, endSec: 4 })]);
    expect(cueWindow(cue, 0, 8)).toEqual({ startSec: 1, durationSec: 4, mediaOffsetSec: 0, fadeOutSec: 0.5 });
    expect(cueWindow(cue, 3, 8)).toEqual({ startSec: 3, durationSec: 2, mediaOffsetSec: 2, fadeOutSec: 0.5 });
    expect(cueWindow(cue, 5, 8)).toBeNull();
    expect(cueWindow(cue, 0, 3)).toEqual({ startSec: 1, durationSec: 2, mediaOffsetSec: 0 });
  });

  it('skips muted and silent tracks', () => {
    expect(cueWindow({ ...resolveSoundtrackCues(plan, [track({ muted: true })])[0] }, 0, 8)).toBeNull();
    expect(cueWindow({ ...resolveSoundtrackCues(plan, [track({ gain: 0 })])[0] }, 0, 8)).toBeNull();
  });
});

describe('cueFadeLevel', () => {
  const cue = (extra) => resolveSoundtrackCues(plan, [track(extra)])[0];

  it('falls from full level to silence over the last half second before the stop', () => {
    const stopped = cue({ offsetSec: 1, endSec: 4 });
    expect([1, 4.5, 4.75, 5].map((t) => cueFadeLevel(stopped, t, 8))).toEqual([1, 1, 0.5, 0]);
  });

  it('fades over the length the export window uses, including a cue shorter than the fade', () => {
    for (const endSec of [4, 0.2]) {
      const stopped = cue({ offsetSec: 1, endSec });
      const { fadeOutSec } = cueWindow(stopped, 0, 8);
      expect(fadeOutSec).toBeCloseTo(Math.min(CUE_FADE_OUT_SEC, endSec));
      expect(cueFadeLevel(stopped, stopped.stopSec - fadeOutSec / 2, 8)).toBeCloseTo(0.5);
      expect(cueFadeLevel(stopped, stopped.startSec, 8)).toBeCloseTo(1);
    }
  });

  it('never fades a cue without a stop or one the film end stops', () => {
    expect(cueFadeLevel(cue({}), 7.9, 8)).toBe(1);
    expect(cueFadeLevel(cue({ offsetSec: 4, endSec: 4 }), 7.9, 8)).toBe(1);
  });
});

describe('soundtrack schema with cues', () => {
  it('accepts repeated score and effects cues and still loads a draft saved before cues', () => {
    expect(parse([track({ id: 'a', anchorShotId: 'a' }), track({ id: 'b', anchorShotId: 'b', endSec: 2 }), track({ role: 'effects', id: 'c' })]).success).toBe(true);
    expect(parse([track(), track({ role: 'effects' }), track({ role: 'dialogue' })]).success).toBe(true);
  });

  it('mixes independent voiceovers over a master without replacing scripted dialogue', () => {
    const voice = track({ role: 'voiceover', offsetSec: 3.125 });
    expect(parse([voice]).success).toBe(false);
    const { data } = parse([track({ role: 'master' }), track({ role: 'dialogue' }),
      { ...voice, id: 'first', muted: true }, { ...voice, id: 'second' }]);
    const cues = resolveSoundtrackCues(plan, data.tracks);
    expect(cueWindow(cues[2], 0, 8)).toBeNull();
    expect(cueWindow(cues[3], 0, 8)).toMatchObject({ startSec: 3.125, durationSec: 4.875 });
  });

  it('keeps master and dialogue single, and a master excludes score cues', () => {
    expect(parse([track({ role: 'dialogue' }), track({ role: 'dialogue', filename: 'b.wav' })]).success).toBe(false);
    expect(parse([track({ role: 'master' }), track({ role: 'master', filename: 'b.wav' })]).success).toBe(false);
    expect(parse([track({ role: 'master' }), track({ id: 'a' })]).success).toBe(false);
    expect(parse([track(), track()]).success).toBe(false);
  });

  it('refuses cue fields on other roles and duplicate ids while reading large soundtracks', () => {
    expect(parse([track({ role: 'dialogue', anchorShotId: 'a' })]).success).toBe(false);
    expect(parse([track({ id: 'a' }), track({ id: 'a' })]).success).toBe(false);
    expect(parse(Array.from({ length: 301 }, (_, index) => track({ id: `c${index}` }))).success).toBe(true);
  });

  it('names a track by its id, else its role', () => {
    expect([soundtrackTrackKey(track({ id: 'x' })), soundtrackTrackKey(track())]).toEqual(['x', 'score']);
  });
});
