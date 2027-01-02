import { describe, expect, it } from 'vitest';
import { filmScript } from '../filmScript.js';
import { canFollowShots, followShotsLayout, followShotsPieces, followShotsTrack, mergeFollowPiece, splitFollowPiece } from './followShots.js';

// `a 4 | b 3`: shots of those lengths, each playing its own clip.
const plan = (text, take = (id) => `${id}.mp4`) => filmScript(text.split('|').map((item) => {
  const [id, sec] = item.trim().split(' ');
  return `[[SHOT ${id} ${sec}s]]\n[[TAKE ${take(id)}]]\nLine.`;
}).join('\n'));
const part = (atSec, inSec, durationSec) => ({ atSec, inSec, durationSec });
const original = plan('a 4 | b 3 | c 5');
const follow = { pieces: followShotsPieces(original, null) };
const parts = (text, finishing = null, from = follow) => followShotsLayout(plan(text), finishing, from).parts;

describe('followShotsLayout', () => {
  it('plays an untouched plan as one part with no join', () => {
    expect(followShotsLayout(original, null, follow)).toEqual({ durationSec: 12, parts: [part(0, 0, 12)], silentShotIds: [] });
  });

  it('moves each piece with its shot when shots are reordered', () => {
    expect(parts('b 3 | a 4 | c 5')).toEqual([part(0, 4, 3), part(3, 0, 4), part(7, 7, 5)]);
  });

  it('uses less of a trimmed shot\'s piece and starts the next one at its cut', () => {
    expect(parts('a 2.5 | b 3 | c 5')).toEqual([part(0, 0, 2.5), part(2.5, 4, 8)]);
  });

  it('is silent past the end of an extended shot\'s piece', () => {
    expect(parts('a 4 | b 6 | c 5')).toEqual([part(0, 0, 7), part(10, 7, 5)]);
  });

  it('leaves an inserted shot silent and names it', () => {
    const layout = followShotsLayout(plan('a 4 | new 2 | b 3 | c 5'), null, follow);
    expect(layout.parts).toEqual([part(0, 0, 4), part(6, 4, 8)]);
    expect(layout.silentShotIds).toEqual(['new']);
  });

  it('drops a removed shot\'s sound and brings it back with the shot', () => {
    expect(parts('a 4 | c 5')).toEqual([part(0, 0, 4), part(4, 7, 5)]);
    expect(parts('a 4 | b 3 | c 5')).toEqual([part(0, 0, 12)]);
  });

  it('moves inside the piece with the same take\'s clip start, and never into a neighbour\'s sound', () => {
    const at = (clipStartSec, extra) => ({ shots: { b: { clipStartSec, ...extra } } });
    expect(parts('a 4 | b 3 | c 5', at(1))).toEqual([part(0, 0, 4), part(4, 5, 2), part(7, 7, 5)]);
    // Double speed: one take second is half a film second.
    expect(parts('a 4 | b 3 | c 5', at(1, { speedFps: 24 }))[1]).toEqual(part(4, 4.5, 2.5));
    const later = { pieces: followShotsPieces(original, at(2)) };
    expect(parts('a 4 | b 3 | c 5', at(1.5), later)[1]).toEqual(part(4.5, 4, 2.5));
    expect(followShotsLayout(plan('a 4 | b 3 | c 5'), at(9), follow).silentShotIds).toEqual(['b']);
  });

  it('keeps the piece in place when another take plays', () => {
    const retaken = plan('a 4 | b 3 | c 5', (id) => (id === 'b' ? 'b-2.mp4' : `${id}.mp4`));
    expect(followShotsLayout(retaken, { shots: { b: { clipStartSec: 1 } } }, follow).parts).toEqual([part(0, 0, 12)]);
  });

  it('keeps a reversed shot\'s sound with its picture when the shot is trimmed', () => {
    const reversed = { shots: { b: { reverse: true } } };
    const from = { pieces: followShotsPieces(original, reversed) };
    expect(parts('a 4 | b 3 | c 5', reversed, from)).toEqual([part(0, 0, 12)]);
    // The picture now opens one second closer to the clip's start, which the old cut reached one second in.
    expect(parts('a 4 | b 2 | c 5', reversed, from)).toEqual([part(0, 0, 4), part(4, 5, 7)]);
  });
});

describe('followShotsPieces', () => {
  it('reads each shot\'s source range, take and clip start from the plan', () => {
    expect(followShotsPieces(original, { shots: { b: { clipStartSec: 1.5 } } })[1])
      .toEqual({ shotId: 'b', inSec: 4, durationSec: 3, clipStartSec: 1.5, take: 'b.mp4' });
  });

  it('honours where the source starts and ends', () => {
    const late = { pieces: followShotsPieces(original, null, { offsetSec: 5, sourceSec: 4 }) };
    expect(late.pieces.map(({ shotId, inSec, durationSec }) => [shotId, inSec, durationSec])).toEqual([['b', -1, 3], ['c', 2, 2]]);
    const layout = followShotsLayout(original, null, late);
    expect(layout.parts).toEqual([part(5, 0, 4)]);
    expect(layout.silentShotIds).toEqual(['a']);
  });
});

describe('splitFollowPiece', () => {
  const halves = plan('a 4 | b 1 | b-2 2 | c 5', (id) => `${id.replace('-2', '')}.mp4`);
  const split = (entry, shots, from = follow) => followShotsLayout(halves, { shots },
    splitFollowPiece(from, original.scenes[1], entry, { toId: 'b-2', firstSec: 1 })).parts;

  it('carries the rest of the piece to the second half', () => {
    expect(split(null, { 'b-2': { clipStartSec: 1 } })).toEqual([part(0, 0, 12)]);
  });

  it('carries it for a reversed clip, whose first half takes the later source', () => {
    const entry = { reverse: true };
    const from = { pieces: followShotsPieces(original, { shots: { b: entry } }) };
    expect(split(entry, { b: { reverse: true, clipStartSec: 2 }, 'b-2': entry }, from)).toEqual([part(0, 0, 12)]);
  });

  it('changes nothing for a shot with no sound', () => {
    const none = { pieces: [] };
    expect(splitFollowPiece(none, original.scenes[1], null, { toId: 'b-2', firstSec: 1 })).toBe(none);
  });
});

it('plays the built file from the film start and only for a film-wide stem', () => {
  expect(followShotsTrack({ role: 'score', filename: 'a.wav', gain: 0.5, muted: false, offsetSec: 3, endSec: 9, followShots: follow }, 'built.flac'))
    .toEqual({ role: 'score', filename: 'built.flac', gain: 0.5, muted: false, offsetSec: 0 });
  expect([{ role: 'score' }, { role: 'effects', id: 'x' }, { role: 'effects', anchorShotId: 'a' }, { role: 'master' }].map(canFollowShots))
    .toEqual([true, true, false, false]);
});

describe('mergeFollowPiece (#28487)', () => {
  // Every shot here plays the take its piece was measured from.
  const shotOf = (text, id) => plan(text).scenes.find((shot) => shot.sceneId === id);
  // Joins `first` and `second` of the plan `before`, keeping `keptId`, and returns the result with the layout `after` it.
  const merge = (before, after, [first, second], keptId, { pieces = follow, entries = {}, mergedEntry = entries[keptId] } = {}) => {
    const { followShots, silenced } = mergeFollowPiece(pieces, {
      first: { shot: shotOf(before, first), entry: entries[first] }, second: { shot: shotOf(before, second), entry: entries[second] },
      merged: { shot: shotOf(after, keptId), entry: mergedEntry }, keptId, removedId: keptId === first ? second : first, ownerId: keptId,
    });
    return { followShots, silenced, parts: followShotsLayout(plan(after), { shots: { [keptId]: mergedEntry } }, followShots).parts };
  };
  const whole = 'a 4 | b 3 | c 5';

  it.each([['a', 'a-2'], ['a-2', 'a']])('gives a split piece back, keeping %s', (kept) => {
    const text = 'a 2 | a-2 2';
    const shot = shotOf('a 4', 'a');
    const one = { pieces: [{ shotId: 'a', inSec: 0, durationSec: 4, clipStartSec: 0, take: 'a.mp4' }] };
    const halves = splitFollowPiece(one, shot, undefined, { toId: 'a-2', firstSec: 2 });
    const takes = (id) => plan(text, () => 'a.mp4').scenes.find((item) => item.sceneId === id);
    expect(mergeFollowPiece(halves, {
      first: { shot: takes('a') }, second: { shot: takes('a-2'), entry: { clipStartSec: 2 } }, merged: { shot: plan(`${kept} 4`, () => 'a.mp4').scenes[0] },
      keptId: kept, removedId: kept === 'a' ? 'a-2' : 'a', ownerId: kept,
    })).toEqual({ followShots: { pieces: [{ ...one.pieces[0], shotId: kept }] }, silenced: false });
  });

  it('gives a split piece back after its clip start moved, with the gap still silent', () => {
    const from = { shots: { a: { clipStartSec: 1 } } };
    const one = { pieces: followShotsPieces(plan('a 4'), from) };
    // The clip now starts a second earlier than the piece, so the sound comes in a second late.
    const halves = splitFollowPiece(one, shotOf('a 4', 'a'), undefined, { toId: 'a-2', firstSec: 2 });
    const same = (text, id) => plan(text, () => 'a.mp4').scenes.find((item) => item.sceneId === id);
    const { followShots } = mergeFollowPiece(halves, {
      first: { shot: same('a 2 | a-2 2', 'a') }, second: { shot: same('a 2 | a-2 2', 'a-2'), entry: { clipStartSec: 2 } },
      merged: { shot: same('a 4', 'a') }, keptId: 'a', removedId: 'a-2', ownerId: 'a',
    });
    expect(followShots).toEqual(one);
    expect(followShotsLayout(plan('a 4'), null, followShots).parts).toEqual([part(1, 0, 3)]);
  });

  it.each([['a', 'b'], ['b', 'a']])('joins neighbouring shots with their own clips that run on in the sound, keeping %s', (kept) => {
    const result = merge(whole, `${kept} 7 | c 5`, ['a', 'b'], kept);
    expect(result.parts).toEqual([part(0, 0, 12)]);
    expect(result.silenced).toBe(false);
    expect(result.followShots.pieces.at(-1)).toEqual({ shotId: kept, inSec: 0, durationSec: 7, clipStartSec: 0, take: `${kept}.mp4` });
  });

  it('does not bring back the sound of a shot removed between the two', () => {
    const result = merge('a 4 | c 5', 'a 9', ['a', 'c'], 'a');
    expect(result.parts).toEqual([part(0, 0, 4)]);
    expect(result.silenced).toBe(true);
  });

  it('leaves a new silent shot silent once merged into the next', () => {
    const result = merge('a 4 | new 2 | b 3 | c 5', 'a 4 | b 5 | c 5', ['new', 'b'], 'b');
    expect(result.parts).toEqual([part(0, 0, 4), part(6, 4, 8)]);
    expect(result.silenced).toBe(false);
  });

  it('does not play a moved shot\'s sound twice', () => {
    const result = merge('b 3 | a 4 | c 5', 'b 7 | c 5', ['b', 'a'], 'b');
    expect(result.parts).toEqual([part(0, 4, 3), part(7, 7, 5)]);
    expect(result.silenced).toBe(true);
  });

  it.each([[2.5, 5], [3.5, 5], [3, 4.5]])('keeps a reversed clip\'s sound in place with shots resized to %ss and %ss', (kept, other) => {
    const entries = { b: { reverse: true } };
    const before = `a 4 | b ${kept} | c ${other}`;
    const heard = followShotsLayout(plan(before), { shots: entries }, follow).parts;
    expect(merge(before, `a 4 | b ${kept + other}`, ['b', 'c'], 'b', { entries }).parts).toEqual(heard);
  });

  it('joins parts that still line up after the cut between them moved', () => {
    const result = merge('a 4.5 | b 2.5 | c 5', whole.replace('a 4 | b 3', 'a 7'), ['a', 'b'], 'a', { entries: { b: { clipStartSec: 0.5 } }, mergedEntry: undefined });
    expect(result.parts).toEqual([part(0, 0, 12)]);
    expect(result.silenced).toBe(false);
  });

  it('does not join across a removed shot because the next clip starts earlier', () => {
    const pieces = { pieces: followShotsPieces(original, { shots: { c: { clipStartSec: 3 } } }) };
    const result = merge('a 4 | c 5', 'a 9', ['a', 'c'], 'a', { pieces });
    expect(result.parts).toEqual([part(0, 0, 4)]);
    expect(result.silenced).toBe(true);
  });

  it('leaves the trimmed end of the kept shot silent when the parts do not join', () => {
    const result = merge('a 3 | b 3 | c 5', 'a 6 | c 5', ['a', 'b'], 'a');
    expect(result.parts).toEqual([part(0, 0, 3), part(6, 7, 5)]);
    expect(result.silenced).toBe(true);
  });

  it('measures the joined piece from the take that plays when the kept shot was switched to it', () => {
    // `b` now plays `a`'s file, 6 s in; merged, that clip starts 2 s in.
    const shot = (text, id, take) => plan(text, () => take).scenes.find((item) => item.sceneId === id);
    const { followShots } = mergeFollowPiece(follow, {
      first: { shot: shot(whole, 'a', 'a.mp4') }, second: { shot: shot(whole, 'b', 'a.mp4'), entry: { clipStartSec: 6 } },
      merged: { shot: shot('b 7 | c 5', 'b', 'a.mp4'), entry: { clipStartSec: 2 } }, keptId: 'b', removedId: 'a', ownerId: 'b',
    });
    expect(followShots.pieces.at(-1)).toEqual({ shotId: 'b', inSec: 0, durationSec: 7, clipStartSec: 2, take: 'a.mp4' });
  });

  it('changes nothing when neither shot has sound', () => {
    const bare = { pieces: [] };
    expect(merge(whole, 'a 7 | c 5', ['a', 'b'], 'a', { pieces: bare }).followShots).toBe(bare);
  });
});
