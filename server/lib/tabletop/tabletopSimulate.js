/**
 * Tabletop balance simulator — plays many seeded bot-vs-bot matches of a rules spec and summarises win rates, length, usage and balance flags.
 *
 * `createTabletopSimulation` returns a stepper (`runBatch(n)`) rather than a
 * single blocking call, so the browser can run a thousand matches in slices
 * between paints and the result is the same whether it ran in one slice or
 * fifty. Match `i` uses seed `seed + i`, so a run is reproducible and a
 * single odd match can be replayed in the Play tab with the same seed.
 */

import { seededRandom } from '../seededRandom.js';
import { chooseTabletopMove, TABLETOP_BOT } from './tabletopBots.js';
import { createTabletopEngine } from './tabletopEngine.js';

export const TABLETOP_SIM_LIMITS = Object.freeze({
  MATCHES_MAX: 2000,
  MOVES_PER_MATCH_MAX: 5000,
  DEFAULT_MATCHES: 200,
  DEFAULT_MOVES_PER_MATCH: 2000,
});

// Balance flags: a seat this far above its fair share of wins, or this much
// of the run stalling, drawing or running out the clock, is worth a look.
const SEAT_EDGE_FLAG = 0.15;
const STALL_FLAG = 0.05;
const DRAW_FLAG = 0.25;
const ROUND_LIMIT_FLAG = 0.5;

const pct = (n) => `${Math.round(n * 100)}%`;

export function createTabletopSimulation(rules, game, {
  matches = TABLETOP_SIM_LIMITS.DEFAULT_MATCHES,
  players,
  bots = [],
  seed = 1,
  maxMoves = TABLETOP_SIM_LIMITS.DEFAULT_MOVES_PER_MATCH,
} = {}) {
  const engine = createTabletopEngine(rules, game);
  const total = Math.max(1, Math.min(TABLETOP_SIM_LIMITS.MATCHES_MAX, Math.floor(matches)));
  const moveCap = Math.max(1, Math.min(TABLETOP_SIM_LIMITS.MOVES_PER_MATCH_MAX, Math.floor(maxMoves)));
  const seatBots = Array.from({ length: players }, (_, i) => bots[i] || TABLETOP_BOT.GREEDY);

  const acc = {
    played: 0,
    stalled: 0,
    draws: 0,
    roundLimit: 0,
    rounds: 0,
    moves: 0,
    wins: Array(players).fill(0),
    scores: Array(players).fill(0),
    actions: {},
    cards: {},
    endReasons: {},
    errors: 0,
    firstError: null,
  };

  function playOne(index) {
    const matchSeed = (seed + index) >>> 0;
    const rand = seededRandom((matchSeed ^ 0x9E3779B9) >>> 0);
    let state = engine.newMatch({ players, seed: matchSeed });
    while (!state.over && state.moves < moveCap) {
      const move = chooseTabletopMove(engine, state, seatBots[state.current], rand);
      if (!move) break;
      state = engine.applyMove(state, move);
    }
    return state;
  }

  function record(state) {
    acc.played += 1;
    acc.rounds += state.round;
    acc.moves += state.moves;
    if (!state.over || state.stalled) acc.stalled += 1;
    const reason = state.over ? state.endReason : 'move cap reached';
    acc.endReasons[reason] = (acc.endReasons[reason] || 0) + 1;
    if (state.endReason === 'round limit') acc.roundLimit += 1;
    if (state.over && state.draw) acc.draws += 1;
    if (state.over && !state.draw) acc.wins[state.winners[0]] += 1;
    if (engine.scoreResource) {
      state.players.forEach((p, i) => { acc.scores[i] += p.resources[engine.scoreResource] ?? 0; });
    }
    for (const [id, n] of Object.entries(state.counts.actions)) acc.actions[id] = (acc.actions[id] || 0) + n;
    for (const [id, n] of Object.entries(state.counts.cards)) acc.cards[id] = (acc.cards[id] || 0) + n;
  }

  function runBatch(size) {
    const stop = Math.min(total, acc.played + acc.errors + Math.max(1, size));
    while (acc.played + acc.errors < stop) {
      const index = acc.played + acc.errors;
      try {
        record(playOne(index));
      } catch (err) {
        // A spec can still fail at run time (an effect on an empty zone is
        // fine, but a bad hand-edit may not be); count it and keep going.
        acc.errors += 1;
        acc.firstError ??= `match ${index + 1}: ${err.message}`;
      }
    }
    return { done: acc.played + acc.errors >= total, completed: acc.played + acc.errors, total };
  }

  function result() {
    const n = acc.played || 1;
    const decided = acc.played - acc.draws - acc.stalled;
    const seats = seatBots.map((bot, i) => ({
      seat: i + 1,
      bot,
      wins: acc.wins[i],
      winRate: acc.wins[i] / n,
      avgScore: engine.scoreResource ? acc.scores[i] / n : null,
    }));

    const flags = [];
    const fair = decided > 0 ? 1 / players : 0;
    // Seat edge is only meaningful when every seat runs the same bot.
    if (players > 1 && new Set(seatBots).size === 1 && decided >= 20) {
      for (const s of seats) {
        const share = s.wins / decided;
        if (share - fair > SEAT_EDGE_FLAG) flags.push(`Seat ${s.seat} wins ${pct(share)} of decided games (fair share ${pct(fair)}) — turn order may be unbalanced.`);
      }
    }
    if (acc.stalled / n > STALL_FLAG) flags.push(`${pct(acc.stalled / n)} of matches stalled or hit the move cap — some turns may offer no way forward.`);
    if (acc.draws / n > DRAW_FLAG) flags.push(`${pct(acc.draws / n)} of matches were draws.`);
    if (acc.roundLimit / n > ROUND_LIMIT_FLAG) flags.push(`${pct(acc.roundLimit / n)} of matches ran to the round limit — the end condition may be too hard to reach.`);
    const offered = new Set(engine.phases.flatMap((p) => p.actions));
    for (const action of rules.actions) {
      if (offered.has(action.id) && !acc.actions[action.id]) flags.push(`Action "${action.name}" was never taken.`);
    }
    if (acc.errors) flags.push(`${acc.errors} match(es) failed: ${acc.firstError}`);

    return {
      matches: acc.played,
      errors: acc.errors,
      players,
      seed,
      stalled: acc.stalled,
      draws: acc.draws,
      roundLimit: acc.roundLimit,
      avgRounds: acc.rounds / n,
      avgMoves: acc.moves / n,
      seats,
      scoreResource: engine.scoreResource,
      actions: rules.actions.map((a) => ({ id: a.id, name: a.name, perMatch: (acc.actions[a.id] || 0) / n })),
      cards: Object.entries(acc.cards)
        .map(([componentId, count]) => ({ componentId, name: engine.component(componentId)?.name || componentId, perMatch: count / n }))
        .sort((a, b) => b.perMatch - a.perMatch),
      endReasons: acc.endReasons,
      flags,
    };
  }

  return { total, runBatch, result };
}
