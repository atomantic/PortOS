/**
 * Pick where each sketch of a set starts: a mood board, two boards at once, an idea nobody has used,
 * unfinished work, or something the owner's taste says nothing about. Pure; `seedSources.js` reads the candidates.
 */
import { SKETCH_SEED_SOURCES } from '../../lib/creative/creativeCommissionSpec.js';

const DAY = 86_400_000;
const REUSE_DAYS = 14;
const PAIR_DAYS = 60;
const REST_DAYS = 14;
const IDLE_DAYS = 30;
const RECENT_RATINGS = 4;

const refKey = ({ kind, id }) => `${kind}:${id}`;
const seedKey = refs => refs.map(refKey).sort().join('+');
const append = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));

// What earlier sketches say: when each seed was last used, how often each record was, and the reactions to it, newest first.
function readHistory(recent) {
  const last = new Map();
  const uses = new Map();
  const ratings = new Map();
  const at = value => new Date(value).getTime();
  for (const { seed: { refs }, createdAt } of recent) {
    // An idea shown in the look of a board is used as much as one on its own; the board is not.
    const content = refs.filter(({ kind }) => kind !== 'mood-board');
    for (const key of new Set((content.length ? [refs, content] : [refs]).map(seedKey))) last.set(key, Math.max(at(createdAt), last.get(key) ?? 0));
    for (const ref of refs) uses.set(refKey(ref), (uses.get(refKey(ref)) ?? 0) + 1);
  }
  for (const { seed: { type, refs }, rating, ratedAt } of recent.filter(row => row.rating).sort((a, b) => at(b.ratedAt) - at(a.ratedAt))) {
    for (const key of [type, ...refs.map(refKey)]) append(ratings, key, { rating, at: at(ratedAt) });
  }
  return { last, uses, ratings };
}

/** The names of a seed's records, as `findSeed` takes them. */
export const seedNames = ({ refs }) => refs.map(refKey);

/**
 * The seed a maker built from named records: at most one idea, work or unknown, in the look of at most two boards.
 * Null when a record is gone or they do not fit together.
 */
export function findSeed(names, { boards, ideas, unfinished, memory }) {
  const known = Object.entries({ board: boards, idea: ideas, unfinished, explore: memory })
    .flatMap(([type, records]) => records.map(record => ({ type, record })));
  const found = [...new Set(names)].map(name => known.find(({ record }) => refKey(record) === name));
  const looks = found.filter(item => item?.type === 'board');
  const content = found.filter(item => item && item.type !== 'board');
  if (!found.every(Boolean) || looks.length > 2 || content.length > 1) return null;
  return {
    type: content[0]?.type ?? (looks.length === 2 ? 'mashup' : 'board'),
    refs: [...content, ...looks].map(({ record: { kind, id, label } }) => ({ kind, id, label })),
  };
}

const pick = (list, random) => list[Math.floor(random() * list.length)] ?? null;

function pickWeighted(list, weigh, random) {
  let left = random() * list.reduce((total, item) => total + weigh(item), 0);
  return list.find(item => (left -= weigh(item)) < 0) ?? list.at(-1) ?? null;
}

const pairs = boards => boards.flatMap((one, i) => boards.slice(i + 1).map(two => [one, two]));

/**
 * One seed per item, `{ type, refs: [{ kind, id, label }], texts }` with one text per ref, or null
 * where nothing is left to start from. Every candidate is `{ kind, id, label, text }`; unfinished work
 * also has `updatedAt`. `recent` is every earlier sketch's `{ seed, rating, ratedAt, createdAt }`.
 */
export function pickSeeds({
  boards = [], ideas = [], unfinished = [], memory = [], recent = [],
  sources = SKETCH_SEED_SOURCES, explorePercent, count, random = Math.random, now = Date.now(),
}) {
  const { last, uses, ratings } = readHistory(recent);
  const seed = (type, ...records) => ({
    type, refs: records.map(({ kind, id, label }) => ({ kind, id, label })), texts: records.map(({ text }) => text), key: seedKey(records),
  });
  const usedWithin = (key, days) => last.get(key) > now - days * DAY;
  // Two dislikes in a row rest a source or a board; likes among its latest reactions raise it.
  const rests = key => {
    const [newest, before] = ratings.get(key) ?? [];
    return newest?.rating === 'bad' && before?.rating === 'bad' && newest.at > now - REST_DAYS * DAY;
  };
  const liking = key => 1 + (ratings.get(key) ?? []).slice(0, RECENT_RATINGS).filter(({ rating }) => rating === 'good').length / 2;

  const from = {
    board: () => boards.map(board => seed('board', board)),
    mashup: () => pairs(boards).map(pair => seed('mashup', ...pair)).filter(({ key }) => !usedWithin(key, PAIR_DAYS)),
    idea: () => ideas.map(idea => seed('idea', idea)).filter(({ key }) => !last.has(key)),
    unfinished: () => unfinished.filter(({ updatedAt }) => new Date(updatedAt).getTime() < now - IDLE_DAYS * DAY).map(work => seed('unfinished', work)),
  };
  const weighted = explorePercent < 100 ? sources.flatMap(source => from[source]()) : [];
  const gaps = explorePercent > 0 ? memory.map(gap => seed('explore', gap)) : [];
  const quiet = explorePercent > 0 && sources.includes('board') ? boards.map(board => seed('explore', board)) : [];

  const taken = new Set();
  const inSet = new Set();
  const open = list => list.filter(({ key }) => !taken.has(key));
  const fresh = list => open(list).filter(({ key }) => !usedWithin(key, REUSE_DAYS));

  const pickLiked = () => {
    const unused = fresh(weighted);
    const welcome = unused.filter(({ refs }) => !refs.some(ref => rests(refKey(ref))));
    const awake = welcome.filter(({ type }) => !rests(type));
    // Two sketches of one morning should not start from the same board.
    const apart = awake.filter(({ refs }) => !refs.some(ref => inSet.has(refKey(ref))));
    const best = [apart, awake, welcome, unused].find(list => list.length) ?? [];
    const type = pickWeighted([...new Set(best.map(item => item.type))], liking, random);
    return pickWeighted(best.filter(item => item.type === type), ({ refs }) => refs.reduce((weight, ref) => weight * liking(refKey(ref)), 1), random);
  };
  const pickUnexplored = () => {
    const used = ({ refs }) => uses.get(refKey(refs[0])) ?? 0;
    const boardsLeft = fresh(quiet);
    const fewest = Math.min(...boardsLeft.map(used));
    return pick(fresh(gaps), random) ?? pick(boardsLeft.filter(item => used(item) === fewest), random);
  };
  const longestAgo = () => open([...weighted, ...gaps, ...quiet]).sort((a, b) => last.get(a.key) - last.get(b.key))[0] ?? null;

  let exploring = Math.floor((count * explorePercent) / 100 + random());
  return Array.from({ length: count }, (_, i) => {
    const explore = random() < exploring / (count - i);
    if (explore) exploring -= 1;
    const chosen = (explore ? pickUnexplored() ?? pickLiked() : pickLiked() ?? pickUnexplored()) ?? longestAgo();
    if (!chosen) return null;
    const { key, ...rest } = chosen;
    taken.add(key);
    for (const ref of rest.refs) inSet.add(refKey(ref));
    return rest;
  });
}
