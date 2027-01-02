import { describe, it, expect } from 'vitest';
import { filmVersionChanges } from './versionChanges.js';

const shot = (id, { seconds = 2, takes = [`[[TAKE ${id}.png]]`] } = {}) => `[[SHOT ${id} ${seconds}s]]\n${takes.join('\n')}\nAction for ${id}.\n`;
const script = (...shots) => `INT. ROOM - DAY\n\n${shots.join('\n')}`;
const base = { script: script(shot('a'), shot('b'), shot('c')) };
const listed = (after, before = base) => filmVersionChanges(before, after).shots.map((item) => [item.shotId, item.changes, item.from, item.to]);

describe('filmVersionChanges', () => {
  it('reports one added shot and none moved for a shot inserted near the start', () => {
    expect(listed({ script: script(shot('a'), shot('new'), shot('b'), shot('c')) })).toEqual([['new', ['added'], null, 2]]);
  });

  it('reports only the shot whose order changed as moved, and removed shots', () => {
    expect(listed({ script: script(shot('b'), shot('c'), shot('a')) })).toEqual([['a', ['moved'], 1, 3]]);
    expect(listed({ script: script(shot('b'), shot('c')) })).toEqual([['a', ['removed'], 1, null]]);
  });

  it('labels a changed default take, length, clip start and finishing', () => {
    expect(listed({ script: script(shot('a', { takes: ['[[TAKE other.mp4]]'] }), shot('b'), shot('c')) })).toEqual([['a', ['take'], 1, 1]]);
    expect(listed({ script: script(shot('a', { seconds: 3 }), shot('b'), shot('c')) })).toEqual([['a', ['length'], 1, 1]]);
    expect(listed({ ...base, finishing: { shots: { b: { clipStartSec: 1 } } } })).toEqual([['b', ['clipStart'], 2, 2]]);
    expect(listed({ ...base, finishing: { shots: { c: { mirror: true } } } })).toEqual([['c', ['finishing'], 3, 3]]);
  });

  it('names the settings that differ, sorted, and none on a change of another kind (#28337)', () => {
    const before = { ...base, finishing: { shots: { c: { mirror: true, speedFps: -6, transitionIn: 'camera-flash' } } } };
    const after = { ...base, finishing: { shots: { c: { speedFps: -12, transitionIn: 'camera-flash', reverse: true } } } };
    expect(filmVersionChanges(before, after).shots).toEqual([expect.objectContaining({
      shotId: 'c', changes: ['finishing'], settings: ['mirror', 'reverse', 'speedFps'],
    })]);
    expect(filmVersionChanges(base, { script: script(shot('a', { seconds: 3 }), shot('b'), shot('c')) }).shots[0]).not.toHaveProperty('settings');
  });

  it('ignores a TAKE note that leaves the default take alone and direction for a later render', () => {
    const takes = ['[[TAKE a.png | Kept | approved]]', '[[TAKE alternate.png]]'];
    expect(listed({ script: script(shot('a', { takes }), shot('b'), shot('c')), finishing: { shots: { a: { prompt: 'Wide.' } } } })).toEqual([]);
  });

  it('flags the soundtrack and the film-wide look, but not a kept alternative take', () => {
    const soundtrack = { revision: 'one', tracks: [{ role: 'score', filename: 'score.wav' }] };
    const kept = { revision: 'two', tracks: [{ ...soundtrack.tracks[0], takes: [{ filename: 'alt.wav' }] }] };
    expect(filmVersionChanges({ ...base, soundtrack }, { ...base, soundtrack: kept })).toMatchObject({ soundtrack: false, look: false });
    expect(filmVersionChanges({ ...base, soundtrack }, { ...base, finishing: { frame: { aspect: '4:3' } } }))
      .toMatchObject({ soundtrack: true, look: true, shots: [] });
  });
});
