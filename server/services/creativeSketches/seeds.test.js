/** Which seeds a daily set starts from, over days of history, with a fixed random source. */
import { describe, expect, it } from 'vitest';
import { findSeed, pickSeeds, seedNames } from './seeds.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-05-01T06:30:00Z');
const seeded = (state = 7) => () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
const many = (count, kind, prefix) => Array.from({ length: count }, (_, i) => ({ kind, id: `${prefix}-${i + 1}`, label: `${prefix} ${i + 1}`, text: `${prefix} text ${i + 1}` }));
const boards = many(10, 'mood-board', 'board');
const ideas = many(5, 'brain.idea', 'idea');
const memory = many(6, 'taste-section', 'gap');
const keyOf = ({ refs }) => refs.map(({ id }) => id).sort().join('+');

/** Run one set a day and feed each day's seeds back as history. */
function runDays(days, options, rate = () => null) {
  const random = seeded();
  const recent = [];
  return Array.from({ length: days }, (_, day) => {
    const now = NOW + day * DAY;
    const set = pickSeeds({ ...options, recent, random, now });
    for (const seed of set.filter(Boolean)) recent.push({ seed, rating: rate(seed), ratedAt: new Date(now + 1000), createdAt: new Date(now) });
    return set;
  });
}
const used = (seed, daysAgo, rating = null) => ({ seed, rating, ratedAt: new Date(NOW - daysAgo * DAY), createdAt: new Date(NOW - daysAgo * DAY) });
const boardSeed = id => ({ type: 'board', refs: [{ kind: 'mood-board', id, label: id }] });

describe('pickSeeds', () => {
  it('uses no seed twice in 14 daily sets of four while unused ones are left', () => {
    const seeds = runDays(14, { boards, ideas, explorePercent: 25, count: 4 }).flat();
    expect(seeds).toHaveLength(56);
    expect(new Set(seeds.map(keyOf)).size).toBe(56);
    expect(new Set(seeds.map(({ type }) => type))).toEqual(new Set(['board', 'mashup', 'idea', 'explore']));
  });

  it('keeps to weighted seeds at 0 percent and to explore seeds at 100', () => {
    const all = { boards, ideas, memory, count: 4 };
    expect(runDays(10, { ...all, explorePercent: 0 }).flat().some(({ type }) => type === 'explore')).toBe(false);
    const explored = runDays(10, { ...all, explorePercent: 100 }).flat();
    expect(explored.every(({ type }) => type === 'explore')).toBe(true);
    // Taste gaps come first, then the boards nobody has used; only then does one come round again.
    expect(new Set(explored.slice(0, 16).map(keyOf)).size).toBe(16);
    expect(explored.slice(0, 6).every(({ refs }) => refs[0].kind === 'taste-section')).toBe(true);
  });

  it('gives one of four sketches to exploring at the default share', () => {
    for (const set of runDays(5, { boards, ideas, memory, explorePercent: 25, count: 4 })) expect(set.filter(({ type }) => type === 'explore')).toHaveLength(1);
  });

  it('pairs two boards, with both texts, and not again for 60 days', () => {
    const two = { boards: boards.slice(0, 2), sources: ['mashup'], explorePercent: 0, count: 1, now: NOW, random: seeded() };
    const [mashup] = pickSeeds(two);
    expect(mashup).toEqual({ type: 'mashup', texts: ['board text 1', 'board text 2'],
      refs: [{ kind: 'mood-board', id: 'board-1', label: 'board 1' }, { kind: 'mood-board', id: 'board-2', label: 'board 2' }] });
    const seed = { type: 'mashup', refs: [...mashup.refs].reverse() };
    expect(pickSeeds({ ...two, recent: [used(seed, 59)] })).toEqual([null]);
    expect(pickSeeds({ ...two, recent: [used(seed, 61)] })).toHaveLength(1);
  });

  it('rests a board and a source for 14 days after two dislikes in a row', () => {
    const options = { boards: boards.slice(0, 2), sources: ['board'], explorePercent: 0, count: 1, now: NOW };
    const picks = recent => new Set(Array.from({ length: 30 }, (_, i) => pickSeeds({ ...options, recent, random: seeded(i + 1) })[0].refs[0].id));
    // Boards last used 20 days ago are free again; these reactions came later.
    const disliked = daysAgo => [20, 21].map(days => ({ ...used(boardSeed('board-1'), days, 'bad'), ratedAt: new Date(NOW - daysAgo * DAY) }));
    const other = [30, 31].map(days => used(boardSeed('board-2'), days, 'good'));
    expect(picks([...disliked(3), ...other])).toEqual(new Set(['board-2']));
    expect(picks([...disliked(15), ...other])).toEqual(new Set(['board-1', 'board-2']));

    const sources = { boards, ideas, sources: ['board', 'idea'], explorePercent: 0, count: 1, now: NOW };
    const recent = ['board-1', 'board-2'].map((id, i) => used(boardSeed(id), i + 1, 'bad'));
    expect(Array.from({ length: 30 }, (_, i) => pickSeeds({ ...sources, recent, random: seeded(i + 1) })[0].type).every(type => type === 'idea')).toBe(true);
  });

  it('picks a liked source and a liked board more often', () => {
    const recent = [16, 17, 18, 19].map(days => used(boardSeed('board-1'), days, 'good'));
    const counts = {};
    const random = seeded();
    for (let i = 0; i < 600; i += 1) {
      const [{ type, refs }] = pickSeeds({ boards: boards.slice(0, 2), ideas, sources: ['board', 'idea'], explorePercent: 0, count: 1, recent, now: NOW, random });
      counts[type] = (counts[type] ?? 0) + 1;
      if (type === 'board') counts[refs[0].id] = (counts[refs[0].id] ?? 0) + 1;
    }
    expect(counts.board).toBeGreaterThan(counts.idea * 2);
    expect(counts['board-1']).toBeGreaterThan(counts['board-2'] * 2);
  });

  it('offers an idea once and unfinished work only after 30 quiet days', () => {
    const work = days => ({ kind: 'storyboard', id: `sb-${days}`, label: 'Example', text: '', updatedAt: new Date(NOW - days * DAY).toISOString() });
    const options = { ideas: ideas.slice(0, 1), unfinished: [work(29), work(31)], explorePercent: 0, count: 3, now: NOW, random: seeded() };
    const recent = [used({ type: 'idea', refs: [{ kind: 'brain.idea', id: 'idea-1' }] }, 400)];
    expect(pickSeeds({ ...options, recent })).toEqual([expect.objectContaining({ type: 'unfinished', refs: [{ kind: 'storyboard', id: 'sb-31', label: 'Example' }] }), null, null]);
    expect(pickSeeds({ ...options, sources: [] })).toEqual([null, null, null]);
  });

  it('counts an idea shown in the look of a board as used, and not the board', () => {
    const joined = { type: 'idea', refs: [{ kind: 'brain.idea', id: 'idea-1' }, { kind: 'mood-board', id: 'board-1' }] };
    const options = { recent: [used(joined, 3)], explorePercent: 0, count: 1, now: NOW, random: seeded() };
    expect(pickSeeds({ ...options, ideas: ideas.slice(0, 1) })).toEqual([null]);
    expect(pickSeeds({ ...options, boards: boards.slice(0, 1) })).toEqual([expect.objectContaining({ type: 'board' })]);
  });

  it('goes on when a board or an idea it used before is gone', () => {
    const recent = [used(boardSeed('deleted-board'), 1, 'good'), used({ type: 'mashup', refs: [boardSeed('deleted-board').refs[0], boardSeed('board-1').refs[0]] }, 2, 'good')];
    const set = pickSeeds({ boards: boards.slice(0, 4), ideas, recent, explorePercent: 25, count: 4, now: NOW, random: seeded() });
    expect(set.every(Boolean)).toBe(true);
    expect(set.map(keyOf).join()).not.toContain('deleted-board');
  });
});

describe('findSeed', () => {
  const work = { kind: 'storyboard', id: 'sb-1', label: 'Example', text: '' };
  const candidates = { boards, ideas, unfinished: [work], memory };

  it('rebuilds an offered seed from its names, and joins one subject with up to two boards', () => {
    const [mashup] = pickSeeds({ boards, sources: ['mashup'], explorePercent: 0, count: 1, now: NOW, random: seeded() });
    expect(findSeed(seedNames(mashup), candidates)).toEqual({ type: 'mashup', refs: mashup.refs });
    expect(findSeed(['mood-board:board-1'], candidates)).toEqual({ type: 'board', refs: [{ kind: 'mood-board', id: 'board-1', label: 'board 1' }] });
    const types = [['mood-board:board-2', 'brain.idea:idea-3', 'mood-board:board-1'], ['storyboard:sb-1', 'mood-board:board-1'], ['taste-section:gap-1']]
      .map(names => findSeed(names, candidates)).map(({ type, refs }) => [type, refs.map(({ id }) => id)]);
    expect(types).toEqual([['idea', ['idea-3', 'board-2', 'board-1']], ['unfinished', ['sb-1', 'board-1']], ['explore', ['gap-1']]]);
  });

  it.each([
    ['a record that is gone', ['mood-board:board-1', 'brain.idea:gone']],
    ['two subjects', ['brain.idea:idea-1', 'storyboard:sb-1']],
    ['three boards', ['mood-board:board-1', 'mood-board:board-2', 'mood-board:board-3']],
  ])('refuses %s', (_, names) => {
    expect(findSeed(names, candidates)).toBeNull();
  });
});
