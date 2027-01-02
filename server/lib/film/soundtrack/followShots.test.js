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
  const side = (from, id) => ({ shot: from.scenes.find((shot) => shot.sceneId === id), entry: undefined });
  const merge = (followShots, merged, [first, second], keptId, before = original) => mergeFollowPiece(followShots, {
    first: side(before, first), second: side(before, second), merged: side(plan(merged, () => `${keptId}.mp4`), keptId),
    keptId, removedId: keptId === first ? second : first, ownerId: keptId,
  }).pieces;
  const piece = (shotId, inSec, durationSec) => ({ shotId, inSec, durationSec, clipStartSec: 0, take: `${shotId}.mp4` });

  it('joins two parts that run on in the source, under either shot', () => {
    expect(merge(follow, 'a 7 | c 5', ['a', 'b'], 'a')).toEqual([piece('c', 7, 5), piece('a', 0, 7)]);
    expect(merge(follow, 'b 7 | c 5', ['a', 'b'], 'b')).toEqual([piece('c', 7, 5), piece('b', 0, 7)]);
  });

  it('keeps the kept shot\'s sound in place and runs it through a part from elsewhere', () => {
    const swapped = plan('b 3 | a 4 | c 5');
    expect(merge(follow, 'b 7 | c 5', ['b', 'a'], 'b', swapped)).toEqual([piece('c', 7, 5), piece('b', 4, 7)]);
    expect(merge(follow, 'a 7 | c 5', ['b', 'a'], 'a', swapped)).toEqual([piece('c', 7, 5), piece('a', -3, 7)]);
  });

  it('changes nothing when neither shot has sound', () => {
    const bare = { pieces: [] };
    expect(mergeFollowPiece(bare, { first: side(original, 'a'), second: side(original, 'b'), merged: side(original, 'a'), keptId: 'a', removedId: 'b', ownerId: 'a' })).toBe(bare);
  });
});
