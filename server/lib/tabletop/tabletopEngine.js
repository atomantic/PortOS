/**
 * Tabletop rules engine — runs a rules spec as a deterministic match: setup, phases, legal moves, effects, end conditions.
 *
 * `createTabletopEngine(rules, game)` indexes a spec (refusing one with
 * reference errors) and returns pure functions over a plain, serializable
 * match state. `applyMove` never mutates its input: it clones, applies, and
 * returns the next state, so the play UI can keep history and the bots can
 * look ahead. Randomness (shuffles, dice) comes from a mulberry32 state held
 * in the match, so a seed replays the same match everywhere.
 *
 * Termination: the round limit is mandatory and every automatic phase walk is
 * bounded, so no spec can loop forever inside one call.
 */

import { mulberry32Step } from '../seededRandom.js';
import { isTabletopCardBack, TABLETOP_LIMITS } from './tabletopTemplates.js';
import {
  checkTabletopRules, tabletopRulesErrors, TABLETOP_PASS_ACTION, TABLETOP_RULES_LIMITS,
} from './tabletopRules.js';

const LOG_MAX = 300;
// Safety ceiling on top of the per-match budget below. A legal spec walks at
// most players × phases × maxRounds automatic steps before the round limit
// ends it; anything past this ceiling is not a spec the schema can express.
const AUTO_STEPS_CEILING = 2_000_000;

const list = (v) => (Array.isArray(v) ? v : []);

// Callers branch on `code` and show `issues`.
function rulesError(issues) {
  const err = new Error(`The rules have ${issues.length} error(s): ${issues.slice(0, 3).map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  err.code = 'TABLETOP_RULES_INVALID';
  err.issues = issues;
  return err;
}

function compare(a, cmp, b) {
  switch (cmp) {
    case '==': return a === b;
    case '!=': return a !== b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '<': return a < b;
    case '<=': return a <= b;
    default: return false;
  }
}

export function createTabletopEngine(rules, game) {
  const errors = tabletopRulesErrors(checkTabletopRules(rules, game));
  if (errors.length) throw rulesError(errors);

  const zoneById = new Map(rules.zones.map((z) => [z.id, z]));
  const resourceById = new Map(rules.resources.map((r) => [r.id, r]));
  const actionById = new Map(rules.actions.map((a) => [a.id, a]));
  const cardRuleById = new Map(list(rules.cards).map((c) => [c.componentId, c]));
  const componentById = new Map(list(game?.components).map((c) => [c.id, c]));
  const phases = rules.turn.phases;
  const end = rules.end;

  // ── state helpers (operate on a state the caller already cloned) ──────────

  const random = (state) => {
    const step = mulberry32Step(state.rng);
    state.rng = step.state;
    return step.value;
  };

  const log = (state, text) => {
    state.log.push({ round: state.round, player: state.current, text });
    if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
  };

  const zoneCards = (state, zoneId, player) => (zoneById.get(zoneId).owner === 'player'
    ? state.players[player].zones[zoneId]
    : state.zones[zoneId]);

  const targets = (state, who, self) => {
    const n = state.players.length;
    switch (who || 'self') {
      case 'each': return Array.from({ length: n }, (_, i) => (self + i) % n);
      case 'others': return Array.from({ length: n - 1 }, (_, i) => (self + i + 1) % n);
      case 'next': return [(self + 1) % n];
      case 'previous': return [(self + n - 1) % n];
      default: return [self];
    }
  };

  const shuffle = (state, cards) => {
    for (let i = cards.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random(state) * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
  };

  const value = (state, ctx, v) => {
    if (typeof v === 'number') return v;
    if (!v || typeof v !== 'object') return 0;
    let base = 0;
    if (v.var === 'roll') base = ctx.roll ?? 0;
    else if (v.var === 'round') base = state.round;
    else if ('resource' in v) base = targets(state, v.who, ctx.self).reduce((sum, p) => sum + (state.players[p].resources[v.resource] ?? 0), 0);
    else if ('count' in v) base = targets(state, v.who, ctx.self).reduce((sum, p) => sum + zoneCards(state, v.count, p).length, 0);
    return typeof v.times === 'number' ? base * v.times : base;
  };

  const holds = (state, ctx, c) => {
    if (!c) return true;
    if (c.all) return c.all.every((x) => holds(state, ctx, x));
    if (c.any) return c.any.some((x) => holds(state, ctx, x));
    if (c.not) return !holds(state, ctx, c.not);
    return compare(value(state, ctx, c.left), c.cmp, value(state, ctx, c.right));
  };

  const clampResource = (id, n) => {
    const r = resourceById.get(id);
    let out = n;
    if (r.min != null) out = Math.max(r.min, out);
    if (r.max != null) out = Math.min(r.max, out);
    return out;
  };

  // Draw the top card of a zone, refilling it from its refill zone first when empty.
  // `refilled` remembers zones already reshuffled during this one effect, so a
  // move that draws into its own refill source cannot cycle for the whole count.
  const drawTop = (state, zoneId, player, refilled) => {
    const cards = zoneCards(state, zoneId, player);
    const refillFrom = zoneById.get(zoneId).refillFrom;
    if (!cards.length && refillFrom) {
      const key = `${player}:${zoneId}`;
      if (refilled.has(key)) return undefined;
      const source = zoneCards(state, refillFrom, player);
      if (!source.length) return undefined;
      refilled.add(key);
      cards.push(...source.splice(0));
      shuffle(state, cards);
      log(state, `${zoneById.get(refillFrom).name} reshuffled into ${zoneById.get(zoneId).name}`);
    }
    return cards.pop();
  };

  const endGame = (state, winnerRule, self, reason) => {
    if (state.over) return;
    state.over = true;
    state.endReason = reason;
    if (winnerRule === 'self') {
      state.winners = [self];
    } else if (!end.scoreResource) {
      state.winners = [];
    } else {
      const scores = state.players.map((p) => p.resources[end.scoreResource] ?? 0);
      const best = end.lowestWins ? Math.min(...scores) : Math.max(...scores);
      state.winners = scores.flatMap((s, i) => (s === best ? [i] : []));
    }
    state.draw = state.winners.length !== 1;
    log(state, state.draw ? `Game over (${reason}): draw` : `Game over (${reason}): player ${state.winners[0] + 1} wins`);
  };

  const runEffects = (state, ctx, effects, depth = 0) => {
    if (depth > TABLETOP_RULES_LIMITS.NESTING_MAX) {
      endGame(state, 'score', ctx.self, 'stalled: rules are nested too deeply');
      return;
    }
    for (const effect of list(effects)) {
      if (state.over) return;
      for (const p of targets(state, effect.who, ctx.self)) {
        const local = { ...ctx, self: p };
        runEffect(state, local, effect, depth);
        ctx.roll = local.roll;
        if (state.over) return;
      }
    }
  };

  function runEffect(state, ctx, e, depth) {
    switch (e.op) {
      case 'move': {
        const receiver = e.toWho ? targets(state, e.toWho, ctx.self)[0] : ctx.self;
        const count = Math.min(
          TABLETOP_RULES_LIMITS.COUNT_MAX,
          Math.max(0, Math.floor(value(state, ctx, e.count ?? 1))),
        );
        const refilled = new Set();
        let moved = 0;
        for (let i = 0; i < count; i += 1) {
          const card = drawTop(state, e.from, ctx.self, refilled);
          if (card === undefined) break;
          zoneCards(state, e.to, receiver).push(card);
          moved += 1;
        }
        if (moved) log(state, `P${ctx.self + 1}: ${moved} card${moved === 1 ? '' : 's'} ${zoneById.get(e.from).name} → ${zoneById.get(e.to).name}${receiver !== ctx.self ? ` (P${receiver + 1})` : ''}`);
        break;
      }
      case 'shuffle':
        shuffle(state, zoneCards(state, e.zone, ctx.self));
        break;
      case 'fill': {
        // A card back is the reverse of its group. It is never a card in play,
        // including when a fill names its id outright.
        const wanted = (e.componentIds
          ? list(e.componentIds).map((id) => componentById.get(id)).filter(Boolean)
          : list(game?.components).filter((c) => c.group === e.group))
          .filter((c) => !isTabletopCardBack(c));
        const cards = zoneCards(state, e.zone, ctx.self);
        for (const component of wanted) {
          for (let i = 0; i < (component.quantity || 1); i += 1) {
            if (state.nextUid > TABLETOP_RULES_LIMITS.CARDS_IN_PLAY_MAX) {
              if (!state.cardsCapped) {
                state.cardsCapped = true;
                log(state, `Card cap reached (${TABLETOP_RULES_LIMITS.CARDS_IN_PLAY_MAX}); no more cards will be added`);
              }
              return;
            }
            const uid = `c${state.nextUid}`;
            state.nextUid += 1;
            state.cards[uid] = component.id;
            cards.push(uid);
          }
        }
        break;
      }
      case 'gain':
      case 'set': {
        const player = state.players[ctx.self];
        const amount = value(state, ctx, e.amount);
        const before = player.resources[e.resource];
        player.resources[e.resource] = clampResource(e.resource, e.op === 'gain' ? before + amount : amount);
        const delta = player.resources[e.resource] - before;
        if (delta) log(state, `P${ctx.self + 1}: ${resourceById.get(e.resource).name} ${delta > 0 ? '+' : ''}${delta} (${player.resources[e.resource]})`);
        break;
      }
      case 'roll': {
        const sides = e.sides ?? 6;
        const count = e.count ?? 1;
        let sum = 0;
        for (let i = 0; i < count; i += 1) sum += 1 + Math.floor(random(state) * sides);
        ctx.roll = sum;
        log(state, `P${ctx.self + 1} rolls ${count}d${sides}: ${sum}`);
        break;
      }
      case 'if':
        runEffects(state, ctx, holds(state, ctx, e.when) ? e.then : e.else, depth + 1);
        break;
      case 'endTurn':
        state.pendingEndTurn = true;
        break;
      case 'endGame':
        endGame(state, e.winner || 'score', ctx.self, 'game ended by an effect');
        break;
      default:
        break;
    }
  }

  const checkTriggers = (state) => {
    if (state.over) return;
    for (const trigger of list(end.triggers)) {
      // A finish-the-round trigger that already fired waits for the round to end.
      if (trigger.finishRound && state.finalRound) continue;
      for (const p of targets(state, 'each', state.current)) {
        if (!holds(state, { self: p }, trigger.when)) continue;
        if (trigger.finishRound) {
          // Everyone gets the same number of turns: the game ends when the
          // last seat finishes this round, so seat 1 reaching the goal first
          // does not win by turn order alone.
          state.finalRound = { winner: trigger.winner || 'self', player: p };
          log(state, `P${p + 1} met the end condition — finishing the round`);
          break;
        }
        endGame(state, trigger.winner || 'self', p, 'end condition met');
        return;
      }
    }
  };

  const affordable = (state, cost) => list(cost).every((c) => (state.players[state.current].resources[c.resource] ?? 0) >= c.amount);
  const pay = (state, cost) => {
    const player = state.players[state.current];
    for (const c of list(cost)) player.resources[c.resource] = clampResource(c.resource, player.resources[c.resource] - c.amount);
  };

  // ── legal moves ──────────────────────────────────────────────────────────

  function legalMoves(state) {
    if (state.over) return [];
    const phase = phases[state.phase];
    if (phase.limit != null && state.phaseActions >= phase.limit) return [];
    const ctx = { self: state.current };
    const moves = [];
    for (const actionId of list(phase.actions)) {
      if (actionId === TABLETOP_PASS_ACTION) continue;
      const action = actionById.get(actionId);
      if (action.limitPerTurn != null && (state.turnActions[actionId] || 0) >= action.limitPerTurn) continue;
      if (!affordable(state, action.cost) || !holds(state, ctx, action.requires)) continue;
      if (!action.play) {
        moves.push({ action: actionId, label: action.name });
        continue;
      }
      // One move per distinct component in the source zone: identical copies are the same choice.
      const seen = new Set();
      for (const uid of zoneCards(state, action.play.from, state.current)) {
        const componentId = state.cards[uid];
        if (seen.has(componentId)) continue;
        seen.add(componentId);
        const cardRule = cardRuleById.get(componentId);
        const totalCost = [...list(action.cost), ...list(cardRule?.cost)];
        if (!affordable(state, totalCost) || !holds(state, ctx, cardRule?.requires)) continue;
        moves.push({ action: actionId, card: uid, componentId, label: `${action.name}: ${componentById.get(componentId)?.name || componentId}` });
      }
    }
    if (list(phase.actions).includes(TABLETOP_PASS_ACTION) && moves.length) {
      moves.push({ action: TABLETOP_PASS_ACTION, label: `End ${phase.name}` });
    }
    return moves;
  }

  // ── turn flow ────────────────────────────────────────────────────────────

  function enterPhase(state, index) {
    state.phase = index;
    state.phaseActions = 0;
    const phase = phases[index];
    log(state, `P${state.current + 1}: ${phase.name}`);
    runEffects(state, { self: state.current }, phase.start);
    checkTriggers(state);
  }

  function nextTurn(state) {
    state.pendingEndTurn = false;
    state.turnActions = {};
    state.current = (state.current + 1) % state.players.length;
    if (state.current === 0 && state.finalRound) {
      endGame(state, state.finalRound.winner, state.finalRound.player, 'end condition met');
      return;
    }
    if (state.current === 0) {
      state.round += 1;
      if (state.round > end.maxRounds) {
        state.round = end.maxRounds;
        endGame(state, 'score', state.current, 'round limit');
        return;
      }
    }
    enterPhase(state, 0);
  }

  // Enough automatic steps to reach the round limit (every player, every phase,
  // every round) before the safety ceiling. A fixed cap below that declared a
  // long automatic game stalled while it still had rounds left.
  function autoStepBudget(state) {
    const rounds = Math.max(1, Number(end.maxRounds) || 1);
    const steps = state.players.length * Math.max(1, phases.length) * rounds + phases.length + 2;
    return Math.min(steps, AUTO_STEPS_CEILING);
  }

  // Walk phases and turns until the current player has a real choice or the game ends.
  function settle(state) {
    const budget = autoStepBudget(state);
    for (let step = 0; step < budget; step += 1) {
      if (state.over) return;
      if (state.pendingEndTurn) { nextTurn(state); continue; }
      const moves = legalMoves(state);
      if (moves.some((m) => m.action !== TABLETOP_PASS_ACTION)) return;
      if (state.phase + 1 < phases.length) enterPhase(state, state.phase + 1);
      else nextTurn(state);
    }
    state.stalled = true;
    endGame(state, 'score', state.current, 'stalled: no player had a move');
  }

  function matchPlayerCount(players) {
    if (!Number.isInteger(players) || players < 1 || players > TABLETOP_LIMITS.PLAYERS_MAX) {
      const err = new Error(`A match needs 1–${TABLETOP_LIMITS.PLAYERS_MAX} players`);
      err.code = 'TABLETOP_PLAYERS_INVALID';
      throw err;
    }
    return players;
  }

  function newMatch({ players, seed = 1 }) {
    const count = matchPlayerCount(players);
    const state = {
      version: 1,
      seed,
      rng: seed >>> 0,
      round: 1,
      current: 0,
      phase: 0,
      phaseActions: 0,
      turnActions: {},
      pendingEndTurn: false,
      finalRound: null,
      players: Array.from({ length: count }, () => ({
        resources: Object.fromEntries(rules.resources.map((r) => [r.id, clampResource(r.id, r.initial ?? 0)])),
        zones: Object.fromEntries(rules.zones.filter((z) => z.owner === 'player').map((z) => [z.id, []])),
      })),
      zones: Object.fromEntries(rules.zones.filter((z) => z.owner === 'shared').map((z) => [z.id, []])),
      cards: {},
      nextUid: 1,
      moves: 0,
      over: false,
      stalled: false,
      draw: false,
      winners: [],
      endReason: '',
      cardsCapped: false,
      log: [],
      counts: { actions: {}, cards: {} },
    };
    runEffects(state, { self: 0 }, rules.setup);
    if (!state.over) enterPhase(state, 0);
    settle(state);
    return state;
  }

  function applyMove(input, move) {
    const legal = legalMoves(input).find((m) => m.action === move?.action
      && (m.card === undefined || input.cards[m.card] === input.cards[move.card]));
    if (!legal) {
      const err = new Error('That move is not legal now');
      err.code = 'TABLETOP_ILLEGAL_MOVE';
      throw err;
    }
    const state = structuredClone(input);
    state.moves += 1;
    state.counts.actions[legal.action] = (state.counts.actions[legal.action] || 0) + 1;
    if (legal.action === TABLETOP_PASS_ACTION) {
      log(state, `P${state.current + 1} ends ${phases[state.phase].name}`);
      if (state.phase + 1 < phases.length) enterPhase(state, state.phase + 1);
      else nextTurn(state);
      settle(state);
      return state;
    }

    const action = actionById.get(legal.action);
    const ctx = { self: state.current };
    pay(state, action.cost);
    if (legal.card) {
      // Play the chosen copy (the first of that component still in the zone).
      const from = zoneCards(state, action.play.from, state.current);
      const index = from.indexOf(legal.card);
      from.splice(index, 1);
      zoneCards(state, action.play.to, state.current).push(legal.card);
      const cardRule = cardRuleById.get(legal.componentId);
      state.counts.cards[legal.componentId] = (state.counts.cards[legal.componentId] || 0) + 1;
      log(state, `P${state.current + 1} plays ${componentById.get(legal.componentId)?.name || legal.componentId}`);
      if (cardRule) {
        pay(state, cardRule.cost);
        runEffects(state, ctx, cardRule.effects);
      }
    } else {
      log(state, `P${state.current + 1}: ${action.name}`);
    }
    runEffects(state, ctx, action.effects);
    state.phaseActions += 1;
    state.turnActions[legal.action] = (state.turnActions[legal.action] || 0) + 1;
    checkTriggers(state);
    settle(state);
    return state;
  }

  /** Cards in a zone as `[{ uid, componentId }]`, for a player zone the given player's. */
  function cardsIn(state, zoneId, player = state.current) {
    return zoneCards(state, zoneId, player).map((uid) => ({ uid, componentId: state.cards[uid] }));
  }

  return {
    rules,
    zones: rules.zones,
    resources: rules.resources,
    phases,
    scoreResource: end.scoreResource || null,
    lowestWins: Boolean(end.lowestWins),
    component: (id) => componentById.get(id) || null,
    newMatch,
    legalMoves,
    applyMove,
    cardsIn,
  };
}
