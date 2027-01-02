import { describe, expect, it } from 'vitest';
import { movedCuts, reversedCuts, rolledCue, rolledCuts, rolledEndPatch, rolledStartPatch } from './rolledCutPatch.js';
import { filmScript, moveFilmShotCut, setFilmShotLength } from '../filmScript.js';
import { applyShotPatch } from '../shotFinishing.js';
import { resolveSoundtrackCues } from '../soundtrack/cues.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';

const video = { video: true };
const text = (startSec, endSec) => ({ textEffect: { text: 'Hi', ...(startSec ? { startSec } : {}), ...(endSec == null ? {} : { endSec }) } });
const patch = (entry, delta, side) => rolledStartPatch(entry, delta, side).patch;
// The entry after the cut moved by each of `deltas` in turn, as saved between moves.
const after = (entry, deltas) => deltas.reduce((next, delta) => applyShotPatch({ a: next }, 'a', patch(next, delta)).a, entry);

describe('the finishing of two shots when their cut moves (#28326)', () => {
  it('moves the clip start of the later shot by the take time the cut moved, never before the first frame', () => {
    expect(patch({ clipStartSec: 2 }, -1, video)).toEqual({ clipStartSec: 1 });
    expect(patch({ clipStartSec: 2 }, 1, video)).toEqual({ clipStartSec: 3 });
    // `speedFps` is added to the 24 fps timeline, so 24 plays the take at 2x.
    expect(patch({ clipStartSec: 2, speedFps: 24 }, 1, video)).toEqual({ clipStartSec: 4 });
    expect(rolledStartPatch({}, -1, video)).toEqual({ patch: { clipStartSec: 0 }, lost: ['clip'] });
    expect(patch({ clipStartSec: 2 }, 1, { video: false })).toEqual({});
  });

  it('leaves a held clip a frame to hold', () => {
    const held = { holdLastFrame: true };
    const { patch: moved, lost } = rolledStartPatch(held, 3, { video: true, takeSec: 3 });
    expect(3 - moved.clipStartSec).toBeGreaterThanOrEqual(0.05);
    expect(lost).toEqual(['clip']);
    // Without a hold the cut asks for more footage, as it did before.
    expect(patch({}, 3, { video: true, takeSec: 3 })).toEqual({ clipStartSec: 3 });
  });

  it('leaves the later reversed clip alone and moves the earlier one, whose window counts from the moved end', () => {
    const entry = { reverse: true, clipStartSec: 2 };
    expect(patch(entry, 1, video)).toEqual({});
    expect(rolledEndPatch(entry, 1, video).patch).toEqual({ clipStartSec: 1 });
    expect(rolledEndPatch({ clipStartSec: 2 }, 1, video).patch).toEqual({});
  });

  it('drops a glitch that ends before the new start, and shortens one it cuts into', () => {
    const glitches = [
      { atSec: 0.2, style: 'glitch', lengthSec: 0.5 },
      { atSec: 1.2, style: 'glitch', lengthSec: 0.5 },
      { atSec: 2, style: 'glitch' },
      { atSec: 0, style: 'signal-tune', wholeShot: true },
    ];
    expect(rolledStartPatch({ glitches }, 1.5)).toEqual({
      patch: { glitches: [{ atSec: 0, style: 'glitch', lengthSec: 0.2 }, { atSec: 0.5, style: 'glitch' }, glitches[3]] },
      lost: ['glitch'],
    });
  });

  it('keeps the repeats left on their own times, also when the new start cuts into one', () => {
    const glitches = [{ atSec: 0, style: 'glitch', lengthSec: 0.5, count: 6, everySec: 1 }];
    // The repeat at 0 s is cut into at 0.25 s and goes; the others stay at 1 s, 2 s and so on.
    expect(patch({ glitches }, 0.25).glitches).toEqual([{ atSec: 0.75, style: 'glitch', lengthSec: 0.5, count: 5, everySec: 1 }]);
    expect(patch({ glitches }, 5.25).glitches).toEqual([{ atSec: 0, style: 'glitch', lengthSec: 0.25, count: 1, everySec: 1 }]);
    expect(patch({ glitches }, 5.5).glitches).toEqual([]);
  });

  it('keeps text in film time, and hides text that ended before the new start', () => {
    expect(patch(text(1.5, 3), 1)).toEqual(text(0.5, 2));
    expect(patch(text(1.5), -1)).toEqual(text(2.5));
    expect(rolledStartPatch(text(0.5, 0.8), 1)).toMatchObject({ patch: { textEffect: { startSec: 0, hidden: true } }, lost: ['text'] });
    // Text with only an end appears at the start of the shot and ends when it did.
    expect(patch(text(0, 2), -1)).toEqual(text(0, 3));
    expect(patch(text(0, 2), 3).textEffect).toMatchObject({ hidden: true });
    const untimed = { textEffect: { text: 'Hi' } };
    expect(patch(untimed, 1)).toEqual(untimed);
  });

  it.each([
    ['a caption that stays', text(0.5, 2), [1, 0.5]],
    ['a caption that ends', text(0.5, 2), [1, 1.5]],
    ['a caption nudged a frame at a time', text(0.5, 2), Array(48).fill(0.042)],
    ['a glitch nudged past', { glitches: [{ atSec: 0.5, style: 'glitch', lengthSec: 0.5 }] }, Array(48).fill(0.042)],
  ])('ends the same after several moves as after one: %s', (_name, entry, deltas) => {
    const one = after(entry, [deltas.reduce((sum, delta) => sum + delta, 0)]);
    const several = after(entry, deltas);
    expect(several).toEqual(one);
  });
});

describe('a sound cue when the cut before its shot moves (#28563)', () => {
  const SCRIPT = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.\n\n[[SHOT c 5s]]\nThree.';
  const scenesOf = (script) => filmScript(script).scenes;
  const cue = (anchorShotId, offsetSec) => ({ id: 'bell', role: 'effects', filename: 'bell.wav', offsetSec, anchorShotId });
  const heardAt = (script, track) => resolveSoundtrackCues(filmScript(script), [track])[0].startSec;
  const move = (script, track, next) => rolledCue(track, rolledCuts(scenesOf(script), scenesOf(next)), scenesOf(next));
  // The cue after the cut before `b` moved to each of `seconds` in turn, as saved between moves.
  const moves = (track, seconds) => seconds.reduce(({ script, track: now }, second) => {
    const next = moveFilmShotCut(script, 'b', 'start', second);
    return { script: next, track: move(script, now, next).cue };
  }, { script: SCRIPT, track }).track;

  it.each([
    ['moved earlier', 3, ['b', 1.5, 3]],
    ['moved later, before the cue', 4.25, ['b', 0.25, 4.25]],
    ['moved to the cue', 4.5, ['b', 0, 4.5]],
    // An offset cannot be negative, so the shot that now covers 4.5 s holds the cue.
    ['moved past the cue', 5, ['a', 4.5, 0]],
  ])('keeps its film second with the cut %s', (_name, cut, place) => {
    const next = moveFilmShotCut(SCRIPT, 'b', 'start', cut);
    const { cue: moved, lost } = move(SCRIPT, cue('b', 0.5), next);
    expect([moved.anchorShotId, moved.offsetSec, moved.anchorAtSec]).toEqual(place);
    expect(lost).toBe(false);
    expect(heardAt(next, moved)).toBe(4.5);
  });

  it('leaves the cues of the shots that keep their start, and film-wide sound', () => {
    const next = moveFilmShotCut(SCRIPT, 'b', 'start', 5);
    for (const track of [cue('a', 1), cue('c', 1), cue(undefined, 1)]) expect(move(SCRIPT, track, next).cue).toBe(track);
  });

  it('rounds to the millisecond through a move and back', () => {
    const next = moveFilmShotCut(SCRIPT, 'b', 'start', 3.9);
    const cuts = rolledCuts(scenesOf(SCRIPT), scenesOf(next));
    const { cue: moved } = rolledCue(cue('b', 0.3), cuts, scenesOf(next));
    expect(moved.offsetSec).toBe(0.4);
    expect(rolledCue(moved, reversedCuts(cuts), scenesOf(SCRIPT)).cue).toMatchObject({ anchorShotId: 'b', offsetSec: 0.3, anchorAtSec: 4 });
  });

  it.each([
    ['in the shot after the cut', cue('b', 0.4), 6],
    ['on the cut', cue('b', 0), 6],
    ['with a stop of its own', { ...cue('b', 0.4), endSec: 3 }, 6],
    ['in the shot before the cut', cue('a', 3.5), 2],
    ['on the second the cut moves to', cue('a', 2), 2],
  ])('gives a cue %s the shot that plays at its time, and its old place when the cut moves back (#28737)', (_name, track, to) => {
    const there = { ...track, anchorShotId: to === 6 ? 'a' : 'b', offsetSec: to === 6 ? 4 + track.offsetSec : track.offsetSec - 2, anchorAtSec: to === 6 ? 0 : 2 };
    expect(moves(track, [to])).toEqual(there);
    expect(moves(track, [4.1, 5.3, 2.7, 3, 3.9, to])).toEqual(there);
    const anchorAtSec = { a: 0, b: 4 }[track.anchorShotId];
    expect(moves(track, [to, 4])).toEqual({ ...track, anchorAtSec });
    expect(moves(track, [5, 2, 6, 3, 4])).toEqual({ ...track, anchorAtSec });
  });

  it('leaves a cue that started after the end of its shot with that shot (#28737)', () => {
    // At 4 s, right when shot `a` ends, and at 7 s.
    for (const track of [cue('a', 4), cue('a', 7)]) expect(moves(track, [3])).toBe(track);
    expect(moves(cue('b', 7), [3])).toMatchObject({ anchorShotId: 'b', offsetSec: 8 });
    // The cue at 7 s is in shot `a` while the cut is at 8 s, so a cut that moves back to 5 s passes it.
    expect(moves(cue('a', 7), [8, 5])).toMatchObject({ anchorShotId: 'b', offsetSec: 2 });
  });

  it('keeps a cue with its shot when the shot that covers it now shares its ID with another', () => {
    const twice = `${SCRIPT}\n\n[[SHOT b 2s]]\nAgain.`;
    const track = cue('a', 3.5);
    expect(move(twice, track, moveFilmShotCut(twice, 'a', 'end', 3))).toEqual({ cue: track, lost: false });
  });

  it('starts the cue with its shot and says so when the shot before shares its ID with another', () => {
    const twice = `${SCRIPT}\n\n[[SHOT a 2s]]\nAgain.`;
    const next = moveFilmShotCut(twice, 'b', 'start', 5);
    const { cue: moved, lost } = move(twice, cue('b', 0.5), next);
    expect(moved).toMatchObject({ anchorShotId: 'b', offsetSec: 0, anchorAtSec: 5 });
    expect(lost).toBe(true);
  });

  it('finds only the shots whose start moved', () => {
    const moved = (next) => movedCuts(scenesOf(SCRIPT), scenesOf(next));
    expect(moved(moveFilmShotCut(SCRIPT, 'b', 'start', 3.9))).toEqual([{ shotId: 'b', delta: -0.1, previousId: 'a' }]);
    expect(moved(moveFilmShotCut(moveFilmShotCut(SCRIPT, 'b', 'start', 5), 'c', 'start', 9))).toEqual([
      { shotId: 'b', delta: 1, previousId: 'a' }, { shotId: 'c', delta: -1, previousId: 'b' },
    ]);
    expect(moved(setFilmShotLength(SCRIPT, 'c', 7))).toEqual([]);
  });
});

describe('what is seen and heard at each film second, over random cut moves', () => {
  // A fixed seed, so a failure repeats.
  let seed = 28563;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const between = (low, high) => Math.round((low + random() * (high - low)) * 10) / 10;
  const pick = (list) => list[Math.floor(random() * list.length)];

  const seen = (shot, { clipStartSec = 0, speedFps, reverse, textEffect, glitches = [] }, t) => {
    const at = t - shot.startSec;
    const played = (reverse ? shot.endSec - t : at) * clipSpeedRate({ speedFps });
    const shows = textEffect && !textEffect.hidden && at >= (textEffect.startSec ?? 0) && at < (textEffect.endSec ?? Infinity);
    return [Math.round((clipStartSec + played) * 1000), shows ? textEffect.text : '', glitches.some(({ atSec, lengthSec }) => at >= atSec && at < atSec + lengthSec)].join();
  };
  const randomEntry = () => ({
    clipStartSec: between(40, 50), ...pick([{}, { speedFps: 12 }, { speedFps: 48 }]), ...pick([{}, { reverse: true }]),
    textEffect: { text: 'Hi', startSec: between(0.1, 3), endSec: between(3.5, 9) }, glitches: [{ atSec: between(0, 6), lengthSec: between(0.1, 0.9), style: 'glitch' }],
  });

  it('is the same in both shots and for every cue', () => {
    for (let run = 0; run < 300; run += 1) {
      const lengths = { a: between(4, 9), b: between(4, 9), c: between(4, 9) };
      const script = Object.entries(lengths).map(([id, sec]) => `[[SHOT ${id} ${sec}s]]\nLine.`).join('\n\n');
      const before = filmScript(script).scenes;
      const next = moveFilmShotCut(script, 'b', 'start', between(1, lengths.a + lengths.b - 1));
      const after = filmScript(next).scenes;
      const cuts = rolledCuts(before, after);
      if (!cuts.length) continue;
      const shots = { a: randomEntry(), b: randomEntry() };
      const delta = cuts[0].delta;
      const moved = {
        a: { ...shots.a, ...rolledEndPatch(shots.a, delta, video).patch },
        b: { ...shots.b, ...rolledStartPatch(shots.b, delta, video).patch },
      };
      const context = JSON.stringify({ run, lengths, delta, shots, moved });
      // Right after the cut, text with less than its shortest window left is hidden.
      const cutSec = Math.max(before[1].startSec, after[1].startSec) + 0.15;
      for (let t = 0.05; t < after[1].endSec; t += 0.1) {
        const index = t < Math.min(before[1].startSec, after[1].startSec) ? 0 : t > cutSec ? 1 : null;
        if (index === null) continue; // The shot itself changed here.
        const id = ['a', 'b'][index];
        expect(seen(after[index], moved[id], t), `${t} ${context}`).toBe(seen(before[index], shots[id], t));
      }
      const cues = ['a', 'b', 'c'].map((id) => ({ id, role: 'effects', filename: 'bell.wav', anchorShotId: id, offsetSec: between(0, 5) }));
      const heard = (text, tracks) => resolveSoundtrackCues(filmScript(text), tracks).map((track) => track.startSec);
      const rolled = cues.map((cue) => rolledCue(cue, cuts, after));
      expect(rolled.every(({ cue, lost }) => !lost && cue.offsetSec >= 0), context).toBe(true);
      expect(heard(next, rolled.map(({ cue }) => cue)), context).toEqual(heard(script, cues));
      // A cue that played in its shot still does, and moving the cut back gives it its old place.
      cues.forEach((cue, index) => {
        const sec = heard(script, [cue])[0];
        if (sec >= before.find(({ sceneId }) => sceneId === cue.id).endSec) return;
        const now = rolled[index].cue;
        const shot = after.find(({ sceneId }) => sceneId === now.anchorShotId);
        expect(sec >= shot.startSec && sec < shot.endSec, context).toBe(true);
        expect(rolledCue(now, reversedCuts(cuts), before).cue, context).toMatchObject(cue);
      });
    }
  });
});
