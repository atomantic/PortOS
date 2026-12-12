/**
 * Tabletop bots — move pickers for hot-seat opponents and the balance simulator: random and one-move greedy.
 *
 * Bots see the same legal moves a human does. The greedy bot looks one move
 * ahead, but never at the real dice: each candidate is scored over a few
 * re-seeded copies of the match, so it judges a move by its expected outcome
 * rather than by peeking at the next shuffle or roll.
 */

import { seededRandom } from '../seededRandom.js';
import { TABLETOP_PASS_ACTION } from './tabletopRules.js';

export const TABLETOP_BOT = Object.freeze({ RANDOM: 'random', GREEDY: 'greedy' });
export const TABLETOP_BOTS = Object.freeze(Object.values(TABLETOP_BOT));
export const TABLETOP_BOT_LABELS = Object.freeze({
  [TABLETOP_BOT.RANDOM]: 'Random bot',
  [TABLETOP_BOT.GREEDY]: 'Greedy bot',
});

const GREEDY_SAMPLES = 3;
const WIN = 1e6;

// How good a state is for `seat`: a decided game dominates, otherwise the
// score lead over the best opponent (sign flipped when the lowest score wins).
function evaluate(engine, state, seat) {
  if (state.over) {
    if (state.draw || !state.winners.length) return 0;
    return state.winners.includes(seat) ? WIN : -WIN;
  }
  if (!engine.scoreResource) return 0;
  const scores = state.players.map((p) => p.resources[engine.scoreResource] ?? 0);
  const mine = scores[seat];
  const others = scores.filter((_, i) => i !== seat);
  if (!others.length) return engine.lowestWins ? -mine : mine;
  const lead = engine.lowestWins ? Math.min(...others) - mine : mine - Math.max(...others);
  return lead;
}

/**
 * The bot's own generator for one decision, separate from the match's dice.
 * Keyed by the match seed and how many moves have been played, so Undo and a
 * Simulate replay of the same seed make the same choice without carrying a
 * generator across the match.
 */
export function tabletopDecisionRandom(matchSeed, moves) {
  const mixed = ((matchSeed >>> 0) ^ 0x9E3779B9 ^ Math.imul((moves >>> 0) + 1, 0x85EBCA6B)) >>> 0;
  return seededRandom(mixed);
}

/**
 * Pick a move for the current player. `rand` is the bot's own seeded
 * generator, separate from the match's, so bot choices never shift the
 * match's dice.
 */
export function chooseTabletopMove(engine, state, bot, rand) {
  const moves = engine.legalMoves(state);
  if (!moves.length) return null;
  if (bot !== TABLETOP_BOT.GREEDY || moves.length === 1) return moves[Math.floor(rand() * moves.length)];

  const seat = state.current;
  let best = [];
  let bestScore = -Infinity;
  for (const move of moves) {
    let total = 0;
    for (let s = 0; s < GREEDY_SAMPLES; s += 1) {
      const resampled = { ...state, rng: Math.floor(rand() * 4294967296) };
      total += evaluate(engine, engine.applyMove(resampled, move), seat);
    }
    // A pass breaks ties against acting, so an even trade still gets played.
    const score = total / GREEDY_SAMPLES - (move.action === TABLETOP_PASS_ACTION ? 1e-3 : 0);
    if (score > bestScore + 1e-9) {
      bestScore = score;
      best = [move];
    } else if (Math.abs(score - bestScore) <= 1e-9) {
      best.push(move);
    }
  }
  return best[Math.floor(rand() * best.length)];
}
