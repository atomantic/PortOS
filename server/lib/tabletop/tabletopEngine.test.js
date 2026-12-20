/**
 * Tabletop rules engine, bots and simulator — the contract the Play and Simulate tabs rely on.
 *
 * Specs are built from the starter plus targeted edits so each case states
 * only the rule under test.
 */

import { describe, expect, it } from 'vitest';
import { chooseTabletopMove, tabletopDecisionRandom } from './tabletopBots.js';
import { createTabletopEngine } from './tabletopEngine.js';
import {
  checkTabletopRules, starterTabletopRules, TABLETOP_PASS_ACTION, TABLETOP_RULES_LIMITS,
} from './tabletopRules.js';
import { accumulateTabletopMatch, createTabletopSimulation } from './tabletopSimulate.js';
import { tabletopRulesSchema } from './tabletopValidation.js';
import { seededRandom } from '../seededRandom.js';

const game = {
  components: [
    { id: 'cmp-gold', kind: 'card', name: 'Gold', group: 'Deck', quantity: 6 },
    { id: 'cmp-storm', kind: 'card', name: 'Storm', group: 'Deck', quantity: 4 },
  ],
};

const spec = (edit = (r) => r) => edit(structuredClone(starterTabletopRules(game)));

// Play the first offered non-pass move until the game ends (or a step cap).
function playOut(engine, state, cap = 500) {
  let s = state;
  for (let i = 0; i < cap && !s.over; i += 1) {
    const moves = engine.legalMoves(s);
    s = engine.applyMove(s, moves.find((m) => m.action !== TABLETOP_PASS_ACTION) || moves[0]);
  }
  return s;
}

describe('tabletop rules spec', () => {
  it('the starter spec is well-formed and has no reference issues', () => {
    const rules = spec();
    expect(tabletopRulesSchema.safeParse(rules).success).toBe(true);
    expect(checkTabletopRules(rules, game)).toEqual([]);
  });

  it('names dangling references, and the engine refuses them', () => {
    const rules = spec((r) => {
      r.turn.phases[1].actions.push('steal');
      r.setup.push({ op: 'move', from: 'nowhere', to: 'hand', count: 1 });
      r.cards.push({ componentId: 'cmp-missing', cost: [], requires: null, effects: [] });
      return r;
    });
    const messages = checkTabletopRules(rules, game).map((i) => i.message);
    expect(messages).toEqual(expect.arrayContaining(['Unknown action "steal"', 'Unknown zone "nowhere"', 'Unknown component "cmp-missing"']));
    expect(() => createTabletopEngine(rules, game)).toThrow(expect.objectContaining({ code: 'TABLETOP_RULES_INVALID' }));
  });

  it('rejects an effect the grammar does not have', () => {
    const rules = spec((r) => { r.setup.push({ op: 'teleport' }); return r; });
    expect(tabletopRulesSchema.safeParse(rules).success).toBe(false);
  });

  it('reserves "pass" for ending a phase and names a spec that nests too deep', () => {
    const reserved = spec((r) => {
      r.actions.push({ id: 'pass', name: 'Pass', play: null, cost: [], requires: null, effects: [], limitPerTurn: null });
      return r;
    });
    expect(tabletopRulesSchema.safeParse(reserved).success).toBe(false);
    expect(checkTabletopRules(reserved, game).some((i) => i.message.includes('reserved'))).toBe(true);

    const nested = spec((r) => {
      let condition = { left: 1, cmp: '==', right: 1 };
      for (let i = 0; i < TABLETOP_RULES_LIMITS.NESTING_MAX + 5; i += 1) condition = { not: condition };
      r.actions[0].requires = condition;
      return r;
    });
    expect(() => checkTabletopRules(nested, game)).not.toThrow();
    expect(checkTabletopRules(nested, game)).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('nest deeper') }),
    ]);
  });
});

describe('tabletop engine', () => {
  it('sets up from the components and deals each player a hand', () => {
    const engine = createTabletopEngine(spec(), game);
    const state = engine.newMatch({ players: 3, seed: 5 });
    // 10 cards: 3 players × 3 dealt, then player 1 draws 1 in the Draw phase.
    expect(state.players.map((p) => p.zones.hand.length)).toEqual([4, 3, 3]);
    expect(state.zones.deck).toHaveLength(0);
    expect(engine.legalMoves(state).map((m) => m.label)).toEqual(
      expect.arrayContaining(['Play a card: Gold', 'End Main']),
    );
  });

  it('replays identically from the same seed and differs across seeds', () => {
    const engine = createTabletopEngine(spec(), game);
    const a = playOut(engine, engine.newMatch({ players: 2, seed: 42 }));
    const b = playOut(engine, engine.newMatch({ players: 2, seed: 42 }));
    expect(b.log).toEqual(a.log);
    const deals = new Set([1, 2, 3, 4, 5, 6].map((seed) => engine.newMatch({ players: 2, seed }).players[0].zones.hand.map((uid) => engine.newMatch({ players: 2, seed }).cards[uid]).join()));
    expect(deals.size).toBeGreaterThan(1);
  });

  it('never mutates the state it is given', () => {
    const engine = createTabletopEngine(spec(), game);
    const state = engine.newMatch({ players: 2, seed: 3 });
    const before = structuredClone(state);
    engine.applyMove(state, engine.legalMoves(state)[0]);
    expect(state).toEqual(before);
  });

  it('applies card effects to the chosen players and ends on a trigger', () => {
    const rules = spec((r) => {
      r.cards = [
        { componentId: 'cmp-gold', cost: [], requires: null, effects: [{ op: 'gain', resource: 'vp', amount: 4 }] },
        { componentId: 'cmp-storm', cost: [], requires: null, effects: [{ op: 'gain', resource: 'vp', amount: -2, who: 'others' }] },
      ];
      r.actions[0].effects = [];
      r.end.triggers = [{ when: { left: { resource: 'vp' }, cmp: '>=', right: 10 }, winner: 'score' }];
      return r;
    });
    const engine = createTabletopEngine(rules, game);
    let state = engine.newMatch({ players: 2, seed: 9 });
    const gold = engine.legalMoves(state).find((m) => m.componentId === 'cmp-gold');
    state = engine.applyMove(state, gold);
    expect(state.players[0].resources.vp).toBe(4);
    // Phase limit 1 → the turn passed to player 2.
    expect(state.current).toBe(1);
    const final = playOut(engine, state);
    expect(final.over).toBe(true);
    expect(final.endReason).toBe('end condition met');
    expect(final.players[final.winners[0]].resources.vp).toBeGreaterThanOrEqual(10);
  });

  it('keeps the cards when a solo match moves to others', () => {
    const rules = spec((r) => {
      r.actions[0].effects = [{ op: 'move', from: 'deck', to: 'hand', toWho: 'others' }];
      return r;
    });
    const engine = createTabletopEngine(rules, game);
    const state = engine.newMatch({ players: 1, seed: 6 });
    const move = engine.legalMoves(state).find((m) => m.action !== TABLETOP_PASS_ACTION);
    const next = engine.applyMove(state, move);
    const held = (s) => [...Object.values(s.zones), ...s.players.flatMap((p) => Object.values(p.zones))].flat().sort();
    expect(held(next)).toEqual(held(state));
  });

  it('refills an empty deck from the discard pile', () => {
    const rules = spec((r) => {
      r.end.triggers = [];
      r.end.maxRounds = 30;
      return r;
    });
    const engine = createTabletopEngine(rules, game);
    const final = playOut(engine, engine.newMatch({ players: 2, seed: 4 }));
    expect(final.log.some((e) => e.text.includes('reshuffled into Draw deck'))).toBe(true);
    expect(final.endReason).toBe('round limit');
    expect(final.round).toBe(30);
  });

  it('enforces costs, per-turn limits and requirements', () => {
    const rules = spec((r) => {
      r.resources.push({ id: 'coin', name: 'Coins', initial: 1, min: 0, max: null });
      r.actions.push({ id: 'buy', name: 'Buy a point', play: null, cost: [{ resource: 'coin', amount: 1 }], requires: null, effects: [{ op: 'gain', resource: 'vp', amount: 1 }], limitPerTurn: 1 });
      r.actions.push({ id: 'cash-in', name: 'Cash in', play: null, cost: [], requires: { left: { resource: 'vp' }, cmp: '>=', right: 5 }, effects: [{ op: 'endGame', winner: 'self' }], limitPerTurn: null });
      r.turn.phases[1] = { id: 'main', name: 'Main', start: [], actions: ['buy', 'cash-in', TABLETOP_PASS_ACTION], limit: null };
      return r;
    });
    const engine = createTabletopEngine(rules, game);
    let state = engine.newMatch({ players: 2, seed: 1 });
    expect(engine.legalMoves(state).map((m) => m.action)).toEqual(['buy', TABLETOP_PASS_ACTION]);
    state = engine.applyMove(state, { action: 'buy' });
    expect(state.players[0].resources).toMatchObject({ coin: 0, vp: 1 });
    // Out of coins and the per-turn limit spent: nothing left, so the turn passes on.
    expect(state.current).toBe(1);
    expect(() => engine.applyMove(state, { action: 'cash-in' })).toThrow(expect.objectContaining({ code: 'TABLETOP_ILLEGAL_MOVE' }));
  });

  it('ends a match whose phases never offer a move at the round limit, not in a loop', () => {
    const rules = spec((r) => {
      r.setup = [];
      r.end.triggers = [];
      r.turn.phases = [{ id: 'idle', name: 'Idle', start: [], actions: [], limit: null }];
      return r;
    });
    const state = createTabletopEngine(rules, game).newMatch({ players: 2, seed: 1 });
    expect(state.over).toBe(true);
    expect(state.endReason).toBe('round limit');
    expect(state.draw).toBe(true);
  });

  it('reaches the round limit of a long automatic game instead of stalling', () => {
    const rules = spec((r) => {
      r.setup = [];
      r.end.triggers = [];
      r.end.maxRounds = 800;
      r.turn.phases = [{ id: 'idle', name: 'Idle', start: [], actions: [], limit: null }];
      return r;
    });
    const state = createTabletopEngine(rules, game).newMatch({ players: 8, seed: 1 });
    expect(state.endReason).toBe('round limit');
    expect(state.stalled).toBe(false);
    expect(state.round).toBe(800);
  });

  it('stops a draw that refills from the pile it is filling, and caps how many cards a fill creates', () => {
    const cycling = spec((r) => {
      r.zones[0].refillFrom = 'discard';
      r.setup = [
        { op: 'fill', zone: 'deck', componentIds: ['cmp-gold'] },
        { op: 'move', from: 'deck', to: 'discard', count: 1_000_000 },
        { op: 'endGame', winner: 'score' },
      ];
      r.end.triggers = [];
      return r;
    });
    const cycled = createTabletopEngine(cycling, game).newMatch({ players: 2, seed: 1 });
    expect(cycled.log.filter((e) => e.text.includes('reshuffled'))).toHaveLength(1);
    expect(cycled.over).toBe(true);

    const big = { components: [{ id: 'cmp-gold', kind: 'card', name: 'Gold', group: 'Deck', quantity: 500 }] };
    const flooding = starterTabletopRules(big);
    flooding.setup = [
      ...Array.from({ length: 20 }, () => ({ op: 'fill', zone: 'deck', componentIds: ['cmp-gold'] })),
      { op: 'endGame', winner: 'score' },
    ];
    flooding.end.triggers = [];
    const flooded = createTabletopEngine(flooding, big).newMatch({ players: 2, seed: 1 });
    expect(Object.keys(flooded.cards)).toHaveLength(TABLETOP_RULES_LIMITS.CARDS_IN_PLAY_MAX);
    expect(flooded.log.some((e) => e.text.includes('Card cap reached'))).toBe(true);
  });

  it('refuses a player count the table cannot seat', () => {
    const engine = createTabletopEngine(spec(), game);
    expect(() => engine.newMatch({ players: 0, seed: 1 })).toThrow(expect.objectContaining({ code: 'TABLETOP_PLAYERS_INVALID' }));
    expect(() => engine.newMatch({ players: 100, seed: 1 })).toThrow(expect.objectContaining({ code: 'TABLETOP_PLAYERS_INVALID' }));
  });

  it('rolls dice into later effects of the same move', () => {
    const rules = spec((r) => {
      r.actions[0].effects = [{ op: 'roll', sides: 6, count: 2 }, { op: 'gain', resource: 'vp', amount: { var: 'roll' } }];
      r.end.triggers = [];
      r.resources[0].max = null;
      return r;
    });
    const engine = createTabletopEngine(rules, game);
    const state = engine.newMatch({ players: 2, seed: 11 });
    const next = engine.applyMove(state, engine.legalMoves(state)[0]);
    const roll = Number(next.log.find((e) => e.text.includes('rolls 2d6')).text.split(': ')[1]);
    expect(roll).toBeGreaterThanOrEqual(2);
    expect(roll).toBeLessThanOrEqual(12);
    expect(next.players[0].resources.vp).toBe(roll);
  });
});

describe('tabletop engine per-resource cost aggregation', () => {
  // Play-card costs `actionCost` and the Gold card costs `cardCost`, both in the coin resource
  // the player starts with. A free "rest" action keeps the match alive when no play is affordable.
  const coinSpec = (actionCost, cardCost, coin) => spec((r) => {
    r.resources.push({ id: 'coin', name: 'Coins', initial: coin, min: 0, max: null });
    r.actions[0].cost = actionCost;
    r.actions.push({ id: 'rest', name: 'Rest', play: null, cost: [], requires: null, effects: [], limitPerTurn: null });
    r.turn.phases[1].actions = ['play-card', 'rest', TABLETOP_PASS_ACTION];
    r.cards = [{ componentId: 'cmp-gold', cost: cardCost, requires: null, effects: [] }];
    return r;
  });

  // A fresh match in which player 1 holds a Gold card.
  function matchHoldingGold(engine) {
    for (let seed = 1; seed < 200; seed += 1) {
      const state = engine.newMatch({ players: 2, seed });
      if (state.players[0].zones.hand.some((uid) => state.cards[uid] === 'cmp-gold')) return state;
    }
    throw new Error('no seed in range deals a Gold card to player 1');
  }
  const goldMoves = (engine, state) => engine.legalMoves(state).filter((m) => m.componentId === 'cmp-gold');

  it('omits a play whose combined action and card cost exceeds the balance', () => {
    const engine = createTabletopEngine(coinSpec([{ resource: 'coin', amount: 2 }], [{ resource: 'coin', amount: 2 }], 3), game);
    const state = matchHoldingGold(engine);
    expect(state.over).toBe(false);
    expect(goldMoves(engine, state)).toEqual([]);
    const card = state.players[0].zones.hand.find((uid) => state.cards[uid] === 'cmp-gold');
    expect(() => engine.applyMove(state, { action: 'play-card', card, componentId: 'cmp-gold' }))
      .toThrow(expect.objectContaining({ code: 'TABLETOP_ILLEGAL_MOVE' }));
  });

  it('offers a play that covers the combined cost and deducts all of it', () => {
    const engine = createTabletopEngine(coinSpec([{ resource: 'coin', amount: 2 }], [{ resource: 'coin', amount: 2 }], 4), game);
    const state = matchHoldingGold(engine);
    const [move] = goldMoves(engine, state);
    expect(move).toBeDefined();
    const after = engine.applyMove(state, move);
    expect(after.players[0].resources.coin).toBe(0);
  });

  it('sums duplicate resource entries within one action cost list', () => {
    const cost = [{ resource: 'coin', amount: 1 }, { resource: 'coin', amount: 1 }];
    const short = createTabletopEngine(coinSpec(cost, [], 1), game);
    expect(goldMoves(short, matchHoldingGold(short))).toEqual([]);
    const enough = createTabletopEngine(coinSpec(cost, [], 2), game);
    const state = matchHoldingGold(enough);
    const after = enough.applyMove(state, goldMoves(enough, state)[0]);
    expect(after.players[0].resources.coin).toBe(0);
  });

  it('sums duplicate resource entries within one card cost list', () => {
    const cost = [{ resource: 'coin', amount: 1 }, { resource: 'coin', amount: 1 }];
    const short = createTabletopEngine(coinSpec([], cost, 1), game);
    expect(goldMoves(short, matchHoldingGold(short))).toEqual([]);
    const enough = createTabletopEngine(coinSpec([], cost, 2), game);
    expect(goldMoves(enough, matchHoldingGold(enough))).not.toEqual([]);
  });
});

describe('tabletop bots and simulator', () => {
  const rules = spec((r) => {
    r.cards = [{ componentId: 'cmp-storm', cost: [], requires: null, effects: [{ op: 'gain', resource: 'vp', amount: -3 }] }];
    return r;
  });

  it('the greedy bot avoids a card that costs it points', () => {
    const engine = createTabletopEngine(rules, game);
    let state = engine.newMatch({ players: 2, seed: 2 });
    // Find a deal where player 1 holds both kinds.
    for (let seed = 2; !engine.legalMoves(state).some((m) => m.componentId === 'cmp-storm') || !engine.legalMoves(state).some((m) => m.componentId === 'cmp-gold'); seed += 1) {
      state = engine.newMatch({ players: 2, seed });
    }
    const move = chooseTabletopMove(engine, state, 'greedy', seededRandom(1));
    expect(move.componentId).toBe('cmp-gold');
  });

  it('reproduces a run from its seed, in any slice size, and ranks greedy over random', () => {
    const run = (slice) => {
      const sim = createTabletopSimulation(rules, game, { matches: 60, players: 2, bots: ['greedy', 'random'], seed: 3 });
      while (!sim.runBatch(slice).done);
      return sim.result();
    };
    const whole = run(60);
    expect(run(7)).toEqual(whole);
    expect(whole.matches).toBe(60);
    expect(whole.errors).toBe(0);
    expect(whole.seats[0].winRate).toBeGreaterThan(whole.seats[1].winRate);
    expect(whole.cards.find((c) => c.componentId === 'cmp-gold').perMatch).toBeGreaterThan(0);
  });

  it('does not count a stalled match as a win or a draw', () => {
    const acc = {
      played: 0, stalled: 0, draws: 0, roundLimit: 0, rounds: 0, moves: 0,
      wins: [0, 0], scores: [0, 0], actions: {}, cards: {}, endReasons: {},
    };
    accumulateTabletopMatch(acc, {
      over: true, stalled: true, draw: true, winners: [0], round: 3, moves: 4,
      endReason: 'stalled: no player had a move',
      players: [{ resources: { vp: 4 } }, { resources: { vp: 1 } }],
      counts: { actions: { 'play-card': 2 }, cards: {} },
    }, { scoreResource: 'vp' });
    expect(acc).toMatchObject({ stalled: 1, draws: 0, wins: [0, 0], roundLimit: 0, scores: [4, 1] });
  });

  it('picks the same bot move for the same seed and move count', () => {
    const engine = createTabletopEngine(rules, game);
    const state = engine.newMatch({ players: 2, seed: 4 });
    const pick = () => chooseTabletopMove(engine, state, 'greedy', tabletopDecisionRandom(state.seed, state.moves));
    expect(pick()).toEqual(pick());
  });

  it('does not deal a card back, even when a fill names it', () => {
    const withBack = {
      components: [
        ...game.components,
        { id: 'cmp-back', kind: 'card', name: 'Back', group: 'Deck', quantity: 4, cardBack: true },
      ],
    };
    const rules = spec((r) => {
      r.setup = [
        { op: 'fill', zone: 'deck', componentIds: ['cmp-gold', 'cmp-back'] },
        { op: 'fill', zone: 'discard', group: 'Deck' },
        { op: 'endGame', winner: 'score' },
      ];
      r.end.triggers = [];
      return r;
    });
    const state = createTabletopEngine(rules, withBack).newMatch({ players: 2, seed: 1 });
    const dealt = Object.values(state.cards);
    expect(dealt).not.toContain('cmp-back');
    expect(dealt.filter((id) => id === 'cmp-gold').length).toBeGreaterThan(0);
    expect(checkTabletopRules(rules, withBack).some((issue) => issue.message.includes('never dealt'))).toBe(true);
  });

  it('keeps the starter in the compatible v1 schema with equal turns', () => {
    const rules = spec();
    expect(rules.end.triggers).toEqual([]);
    const engine = createTabletopEngine(rules, game);
    const state = playOut(engine, engine.newMatch({ players: 3, seed: 2 }));
    const turns = [0, 0, 0];
    for (const entry of state.log) if (entry.text.includes(': Draw')) turns[entry.player] += 1;
    expect(state.over).toBe(true);
    expect(state.endReason).toBe('round limit');
    expect(turns).toEqual([turns[0], turns[0], turns[0]]);
    expect(turns[0]).toBeGreaterThan(0);
  });

  it('the round limit makes the starter fair to both seats', () => {
    const sim = createTabletopSimulation(spec(), game, { matches: 100, players: 2, bots: ['greedy', 'greedy'], seed: 1 });
    sim.runBatch(100);
    const result = sim.result();
    expect(result.flags.some((f) => f.startsWith('Seat 1 wins'))).toBe(false);
    // The second seat has the same number of scoring opportunities.
    expect(result.draws).toBeGreaterThan(0);
  });

  it('flags a seat that wins far more than its share', () => {
    // Player 1 starts with a 9-point head start.
    const lopsided = spec((r) => {
      r.setup.push({ op: 'gain', resource: 'vp', amount: 9 });
      return r;
    });
    const sim = createTabletopSimulation(lopsided, game, { matches: 40, players: 2, bots: ['random', 'random'], seed: 1 });
    sim.runBatch(40);
    expect(sim.result().flags.some((f) => f.startsWith('Seat 1 wins'))).toBe(true);
  });
});

describe('tabletop move.count references', () => {
  const moveWithCount = (count) => spec((r) => {
    r.setup = [{ op: 'move', from: 'deck', to: 'hand', count }];
    return r;
  });

  it('reports an unknown zone in move.count and the engine refuses the spec', () => {
    const rules = moveWithCount({ count: 'unknown_zone' });
    expect(checkTabletopRules(rules, game)).toEqual([
      expect.objectContaining({ path: 'setup[0].count.count', severity: 'error', message: 'Unknown zone "unknown_zone"' }),
    ]);
    expect(() => createTabletopEngine(rules, game)).toThrow(expect.objectContaining({ code: 'TABLETOP_RULES_INVALID' }));
  });

  it('reports an unknown resource in move.count and the engine refuses the spec', () => {
    const rules = moveWithCount({ resource: 'unknown_resource' });
    expect(checkTabletopRules(rules, game)).toEqual([
      expect.objectContaining({ path: 'setup[0].count.resource', severity: 'error', message: 'Unknown resource "unknown_resource"' }),
    ]);
    expect(() => createTabletopEngine(rules, game)).toThrow(expect.objectContaining({ code: 'TABLETOP_RULES_INVALID' }));
  });

  it('accepts valid numeric, var, resource and count values on move.count', () => {
    expect(checkTabletopRules(moveWithCount(1), game)).toEqual([]);
    expect(checkTabletopRules(moveWithCount({ var: 'roll' }), game)).toEqual([]);
    expect(checkTabletopRules(moveWithCount({ resource: 'vp' }), game)).toEqual([]);
    expect(checkTabletopRules(moveWithCount({ count: 'deck' }), game)).toEqual([]);
  });
});
