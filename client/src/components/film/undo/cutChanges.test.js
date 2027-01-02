import { describe, expect, it } from 'vitest';
import { restoreShots, shotChanges } from './cutChanges.js';
import { swapChanges } from './settingChanges.js';
import { rolledStartPatch } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { applyShotPatch } from '../../../../../server/lib/film/shotFinishing.js';

const glitch = (atSec, rest = {}) => ({ atSec, style: 'glitch', lengthSec: 0.5, ...rest });
const caption = (rest = {}) => ({ text: 'Harbour', font: 'serif', position: 'center', entrance: 'fade', entranceSec: 0.2, size: 70, ...rest });

/** Shot `b` as the cut before it, moved `delta` seconds, leaves it, and its Undo and Redo after `change` was made by hand. */
function edited(entry, delta, change = (shot) => shot) {
  const cuts = [{ shotId: 'b', delta, previous: { shotId: 'a' } }];
  const before = applyShotPatch({}, 'b', entry);
  const moved = applyShotPatch(before, 'b', rolledStartPatch(before.b, delta).patch);
  const changes = shotChanges(before, moved, cuts);
  const mine = applyShotPatch({}, 'b', change(moved.b ?? {}));
  const undone = restoreShots(mine, changes, 'undo', { cuts });
  const last = swapChanges(shotChanges(mine, undone, cuts));
  const redone = restoreShots(undone, changes, 'redo', { cuts, last });
  return { before, moved, mine, undone, redone, changes, cuts, last };
}
const undoneGlitches = (...args) => edited(...args).undone.b.glitches;
const withGlitches = (change) => (shot) => ({ ...shot, glitches: change(shot.glitches ?? []) });

describe('glitches after the cut before their shot moves back (#28565)', () => {
  const two = { glitches: [glitch(2), glitch(4)] };

  it('gives a changed glitch its times back and keeps the change', () => {
    expect(undoneGlitches(two, 1, withGlitches(([first, second]) => [{ ...first, strength: 2 }, second]))).toEqual([glitch(2, { strength: 2 }), glitch(4)]);
  });

  it('gives back the repeats and the length that the cut took', () => {
    const repeated = glitch(0.5, { count: 4, everySec: 1 });
    const stronger = withGlitches((list) => list.map((item) => ({ ...item, strength: 2 })));
    expect(edited({ glitches: [repeated] }, 2).moved.b.glitches).toEqual([glitch(0.5, { count: 2, everySec: 1 })]);
    expect(undoneGlitches({ glitches: [repeated] }, 2, stronger)).toEqual([{ ...repeated, strength: 2 }]);
    expect(edited({ glitches: [glitch(0.8)] }, 1).moved.b.glitches).toEqual([glitch(0, { lengthSec: 0.3 })]);
    expect(undoneGlitches({ glitches: [glitch(0.8)] }, 1, stronger)).toEqual([glitch(0.8, { strength: 2 })]);
  });

  it('brings back a glitch that the cut removed, but not one removed by hand', () => {
    const three = { glitches: [glitch(0), glitch(2), glitch(4)] };
    expect(edited(three, 1).moved.b.glitches).toEqual([glitch(1), glitch(3)]);
    expect(undoneGlitches(three, 1, withGlitches(([first]) => [first]))).toEqual([glitch(0), glitch(2)]);
    expect(undoneGlitches(three, 1, withGlitches(() => []))).toEqual([glitch(0)]);
  });

  it('leaves out a removed glitch when the shot is full', () => {
    const three = { glitches: [glitch(0), glitch(2)] };
    const full = undoneGlitches(three, 1, withGlitches((list) => [...list, ...Array.from({ length: 7 }, (_, index) => glitch(3 + index))]));
    expect(full).toEqual([glitch(2), ...Array.from({ length: 7 }, (_, index) => glitch(4 + index))]);
  });

  it('keeps an added one at its film time, or where it is when that is before the shot', () => {
    expect(undoneGlitches(two, -1, withGlitches((list) => [glitch(0.2, { style: 'flash', lengthSec: 0.1 }), ...list, glitch(6)]))).toEqual([glitch(0.2, { style: 'flash', lengthSec: 0.1 }), glitch(2), glitch(4), glitch(5)]);
  });

  it('does not guess which of two glitches with the same times a changed one was', () => {
    const { undone, redone, mine } = edited({ glitches: [glitch(0.1, { strength: 1 }), glitch(0.1, { strength: 3 })] }, 0.3, withGlitches((list) => list.map((item) => ({ ...item, strength: 2 }))));
    // Both were cut to their last 0.3 s, which is all that is sure, so both keep that.
    expect(undone.b.glitches).toEqual([glitch(0.3, { strength: 2, lengthSec: 0.3 }), glitch(0.3, { strength: 2, lengthSec: 0.3 })]);
    expect(redone).toEqual(mine);
  });

  it('leaves whole-shot tuning as it is', () => {
    const tuning = { atSec: 0, style: 'signal-tune', wholeShot: true };
    expect(undoneGlitches({ glitches: [tuning, glitch(2)] }, 1, withGlitches(([first, second]) => [{ ...first, strength: 2 }, second]))).toEqual([{ ...tuning, strength: 2 }, glitch(2)]);
  });
});

describe('a caption after the cut before its shot moves back (#28565)', () => {
  const undoneText = (...args) => edited(...args).undone.b.textEffect;
  const withText = (rest) => (shot) => ({ ...shot, textEffect: { ...shot.textEffect, ...rest } });

  it('shows a caption that the cut hid again, with its new words', () => {
    const entry = { textEffect: caption({ startSec: 0.5, endSec: 1.5 }) };
    expect(edited(entry, 2).moved.b.textEffect).toMatchObject({ hidden: true });
    const after = undoneText(entry, 2, withText({ text: 'Inside' }));
    expect(after).toEqual({ ...edited(entry, 2).before.b.textEffect, text: 'Inside' });
  });

  it('moves only the time that was set by hand', () => {
    expect(undoneText({ textEffect: caption({ startSec: 0.5, endSec: 4 }) }, 1, withText({ endSec: 5 }))).toMatchObject({ startSec: 0.5, endSec: 6 });
  });

  it('keeps an end set by hand that would hide the caption', () => {
    const after = undoneText({ textEffect: caption({ endSec: 2 }) }, -3, withText({ endSec: 1 }));
    expect(after).toMatchObject({ endSec: 1 });
    expect(after.hidden).toBeFalsy();
  });

  it('keeps a caption added since at its film time, and one deleted since deleted', () => {
    expect(undoneText({ mirror: true }, 1, withText(caption({ startSec: 1 })))).toMatchObject({ startSec: 2 });
    expect(undoneText({ mirror: true, textEffect: caption({ startSec: 2 }) }, 1, ({ textEffect: _text, ...shot }) => shot)).toBeUndefined();
  });

  it('leaves a caption that only another version has', () => {
    const { changes, cuts, mine } = edited({ textEffect: caption({ startSec: 2 }) }, 1);
    const copy = applyShotPatch(mine, 'b', { textEffect: caption({ startSec: 3 }) });
    expect(restoreShots(copy, changes, 'undo', { cuts, own: mine })).toEqual(copy);
  });
});

describe('what shows at each film second, over random cuts and edits', () => {
  // A fixed seed, so a failure repeats.
  let seed = 28565;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const between = (low, high) => Math.round((low + random() * (high - low)) * 10) / 10;
  const maybe = (value) => (random() < 0.5 ? value() : undefined);
  const some = (read) => Array.from({ length: Math.floor(random() * 4) }, read);

  const shown = ({ textEffect: text, glitches = [] } = {}, startSec, t) => {
    const at = t - startSec;
    const words = text && !text.hidden && at >= (text.startSec ?? 0) && at < (text.endSec ?? Infinity) ? text.text : null;
    const active = glitches.flatMap((item) => Array.from({ length: item.count ?? 1 }, (_, index) => item.atSec + index * (item.everySec ?? 0))
      .filter((from) => at >= from && at < from + item.lengthSec).map(() => `${item.style} ${item.strength}`));
    return [words, ...active.sort()].join();
  };
  const randomGlitch = (from = 0) => glitch(between(from, from + 5), {
    strength: between(1, 2), lengthSec: between(0.1, 0.9), ...(random() < 0.3 ? { count: 1 + Math.ceil(random() * 3), everySec: between(1, 2) } : {}),
  });

  it('is the same after Undo from the later of the two cuts on, and Redo gives the same settings', () => {
    for (let run = 0; run < 400; run += 1) {
      const delta = between(0.1, 3) * (random() < 0.5 ? -1 : 1);
      const entry = {
        mirror: true, glitches: some(() => randomGlitch()),
        textEffect: maybe(() => caption({ startSec: maybe(() => between(0.1, 3)), endSec: maybe(() => between(3.5, 7)) })),
      };
      const edits = [
        (shot) => shot,
        (shot) => (shot.textEffect ? { ...shot, textEffect: { ...shot.textEffect, text: 'Inside' } } : shot),
        (shot) => (shot.textEffect && !shot.textEffect.hidden && !(shot.textEffect.endSec < 4.5) ? { ...shot, textEffect: { ...shot.textEffect, startSec: between(3.1, 4) } } : shot),
        withGlitches((list) => list.map((item) => ({ ...item, strength: 3 }))),
        withGlitches((list) => list.slice(1)),
        withGlitches((list) => [randomGlitch(3.1), ...list]),
      ];
      const change = edits[Math.floor(random() * edits.length)];
      const { mine, undone, redone, changes, cuts } = edited(entry, delta, change);
      const context = JSON.stringify({ run, delta, entry, mine, undone });
      // Right after the cut the rule can leave out what Undo brings back: text with less than its shortest window left, and a
      // repeat that had begun. Both are over within the longest glitch.
      for (let t = 10.95 + Math.max(0, delta); t < 20; t += 0.1) {
        expect(shown(undone.b, 10, t), `${t} ${context}`).toBe(shown(mine.b, 10 + delta, t));
      }
      expect(redone, context).toEqual(mine);
      const last = shotChanges(undone, redone, cuts);
      expect(restoreShots(redone, changes, 'undo', { cuts, last }), context).toEqual(undone);
    }
  });
});
