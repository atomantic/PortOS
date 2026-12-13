/**
 * Tabletop rules spec — the structured, machine-playable rules format, its reference checker, a starter spec and the grammar text the AI writer is given.
 *
 * A rules spec describes a game the engine (`tabletopEngine.js`) can run:
 * per-player resources (points, coins, health), zones that hold card
 * instances (shared or per player), setup effects, the turn's phases, the
 * actions a player may take in each phase, per-card effects, and how the
 * game ends. Every reference is by id, so `checkTabletopRules` can name each
 * dangling one before the engine refuses to start. The zod shape lives in
 * `tabletopValidation.js`; this leaf imports only the pure templates leaf, so
 * the client re-exports it and the engine, checker and editor share one
 * definition.
 */

import { isTabletopCardBack } from './tabletopTemplates.js';

export const TABLETOP_RULES_VERSION = 1;

export const TABLETOP_RULES_LIMITS = Object.freeze({
  ID_MAX: 40,
  NAME_MAX: 80,
  RESOURCES_MAX: 20,
  ZONES_MAX: 30,
  PHASES_MAX: 12,
  ACTIONS_MAX: 40,
  CARDS_MAX: 600,
  EFFECTS_MAX: 40,
  CONDITIONS_MAX: 12,
  COUNT_MAX: 500,
  VALUE_MAX: 1_000_000,
  DICE_SIDES_MAX: 1000,
  DICE_COUNT_MAX: 20,
  MAX_ROUNDS_MAX: 1000,
  SPEC_CHARS_MAX: 200_000,
  // Object nesting the checker and engine will walk. Deeper specs are rejected
  // up front so a hand-edited document cannot recurse off the stack.
  NESTING_MAX: 32,
  // Card instances one match may create. A fill past this stops instead of
  // building an unbounded deck inside a single setup or phase.
  CARDS_IN_PLAY_MAX: 8000,
});

export const TABLETOP_ZONE_OWNERS = Object.freeze(['shared', 'player']);
// Who sees a zone's cards: everyone, only the owning player, or nobody (a face-down deck).
export const TABLETOP_ZONE_VISIBILITIES = Object.freeze(['public', 'owner', 'hidden']);
// Which player(s) an effect applies to, relative to the acting player.
export const TABLETOP_WHO = Object.freeze(['self', 'each', 'others', 'next', 'previous']);
export const TABLETOP_CMPS = Object.freeze(['==', '!=', '>', '>=', '<', '<=']);
export const TABLETOP_EFFECT_OPS = Object.freeze(['move', 'shuffle', 'fill', 'gain', 'set', 'roll', 'if', 'endTurn', 'endGame']);
// How an `endGame` or end trigger picks the winner: the acting player, or the score.
export const TABLETOP_WINNER_RULES = Object.freeze(['self', 'score']);

const PHASE_ACTION_PASS = 'pass';
export { PHASE_ACTION_PASS as TABLETOP_PASS_ACTION };

const ID_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const isTabletopRuleId = (v) => typeof v === 'string' && ID_RE.test(v);

const list = (v) => (Array.isArray(v) ? v : []);

/**
 * True when `value` nests objects or arrays deeper than `limit`.
 * Iterative, and cycles are skipped, so a hostile spec cannot blow the stack
 * inside the recursive checker or the zod schema's own depth cap.
 */
export function tabletopRulesTooDeep(value, limit = TABLETOP_RULES_LIMITS.NESTING_MAX) {
  const seen = new Set();
  const stack = [{ value, depth: 0 }];
  while (stack.length) {
    const { value: current, depth } = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (depth > limit) return true;
    for (const child of Object.values(current)) stack.push({ value: child, depth: depth + 1 });
  }
  return false;
}

/**
 * Reference and sanity issues in a structurally valid spec, as
 * `[{ path, message, severity }]`. `error` issues stop the engine; `warning`
 * issues are design smells the designer may accept.
 */
export function checkTabletopRules(rules, game) {
  const issues = [];
  const error = (path, message) => issues.push({ path, message, severity: 'error' });
  const warning = (path, message) => issues.push({ path, message, severity: 'warning' });
  if (!rules || typeof rules !== 'object') return [{ path: '', message: 'No rules yet', severity: 'error' }];
  if (tabletopRulesTooDeep(rules)) {
    return [{ path: '', message: `Rules nest deeper than ${TABLETOP_RULES_LIMITS.NESTING_MAX} levels`, severity: 'error' }];
  }

  const components = list(game?.components);
  const componentIds = new Set(components.map((c) => c.id));
  const componentById = new Map(components.map((c) => [c.id, c]));
  const isBack = (id) => isTabletopCardBack(componentById.get(id));
  const groups = new Set(components.map((c) => c.group).filter(Boolean));
  const ids = (key) => {
    const seen = new Set();
    list(rules[key]).forEach((entry, i) => {
      if (seen.has(entry?.id)) error(`${key}[${i}].id`, `Duplicate id "${entry.id}"`);
      seen.add(entry?.id);
    });
    return seen;
  };
  const resources = ids('resources');
  const zones = ids('zones');
  const actions = ids('actions');
  const zoneById = new Map(list(rules.zones).map((z) => [z.id, z]));

  const checkZone = (path, id) => { if (!zones.has(id)) error(path, `Unknown zone "${id}"`); };
  const checkResource = (path, id) => { if (!resources.has(id)) error(path, `Unknown resource "${id}"`); };

  const checkValue = (path, v) => {
    if (v && typeof v === 'object') {
      if ('resource' in v) checkResource(`${path}.resource`, v.resource);
      if ('count' in v) checkZone(`${path}.count`, v.count);
    }
  };
  const checkCondition = (path, c) => {
    if (!c || typeof c !== 'object') return;
    if (c.all) c.all.forEach((x, i) => checkCondition(`${path}.all[${i}]`, x));
    if (c.any) c.any.forEach((x, i) => checkCondition(`${path}.any[${i}]`, x));
    if (c.not) checkCondition(`${path}.not`, c.not);
    if ('left' in c) { checkValue(`${path}.left`, c.left); checkValue(`${path}.right`, c.right); }
  };
  const checkEffects = (path, effects) => list(effects).forEach((e, i) => {
    const p = `${path}[${i}]`;
    if (e.op === 'move') {
      checkZone(`${p}.from`, e.from);
      checkZone(`${p}.to`, e.to);
    }
    if (e.op === 'shuffle') checkZone(`${p}.zone`, e.zone);
    if (e.op === 'fill') {
      checkZone(`${p}.zone`, e.zone);
      if (e.group && !groups.has(e.group)) error(`${p}.group`, `No component is in the group "${e.group}"`);
      list(e.componentIds).forEach((id, j) => {
        if (!componentIds.has(id)) error(`${p}.componentIds[${j}]`, `Unknown component "${id}"`);
        else if (isBack(id)) warning(`${p}.componentIds[${j}]`, `Card back "${id}" is never dealt`);
      });
    }
    if (e.op === 'gain' || e.op === 'set') { checkResource(`${p}.resource`, e.resource); checkValue(`${p}.amount`, e.amount); }
    if (e.op === 'if') {
      checkCondition(`${p}.when`, e.when);
      checkEffects(`${p}.then`, e.then);
      checkEffects(`${p}.else`, e.else);
    }
  });
  const checkCost = (path, cost) => list(cost).forEach((c, i) => checkResource(`${path}[${i}].resource`, c.resource));

  list(rules.zones).forEach((z, i) => {
    if (z.refillFrom) {
      checkZone(`zones[${i}].refillFrom`, z.refillFrom);
      const source = zoneById.get(z.refillFrom);
      if (source && source.owner !== z.owner) error(`zones[${i}].refillFrom`, 'A zone can only refill from a zone with the same owner');
    }
  });
  list(rules.resources).forEach((r, i) => {
    if (r.min != null && r.max != null && r.min > r.max) error(`resources[${i}]`, 'min is above max');
  });
  checkEffects('setup', rules.setup);

  const phases = list(rules.turn?.phases);
  if (!phases.length) error('turn.phases', 'A turn needs at least one phase');
  const phaseIds = new Set();
  phases.forEach((phase, i) => {
    if (phase?.id && phaseIds.has(phase.id)) error(`turn.phases[${i}].id`, `Duplicate id "${phase.id}"`);
    phaseIds.add(phase?.id);
    checkEffects(`turn.phases[${i}].start`, phase.start);
    list(phase.actions).forEach((id, j) => {
      if (id !== PHASE_ACTION_PASS && !actions.has(id)) error(`turn.phases[${i}].actions[${j}]`, `Unknown action "${id}"`);
    });
  });

  const usedActions = new Set(phases.flatMap((p) => list(p.actions)));
  list(rules.actions).forEach((a, i) => {
    const p = `actions[${i}]`;
    if (a.id === PHASE_ACTION_PASS) error(`${p}.id`, '"pass" is reserved for ending a phase');
    if (a.play) {
      checkZone(`${p}.play.from`, a.play.from);
      checkZone(`${p}.play.to`, a.play.to);
    }
    checkCost(`${p}.cost`, a.cost);
    checkCondition(`${p}.requires`, a.requires);
    checkEffects(`${p}.effects`, a.effects);
    if (!usedActions.has(a.id)) warning(p, `Action "${a.name || a.id}" is not offered in any phase`);
    if (!a.play && !list(a.effects).length) warning(p, `Action "${a.name || a.id}" does nothing`);
  });

  const cardRules = new Set();
  list(rules.cards).forEach((c, i) => {
    const p = `cards[${i}]`;
    if (!componentIds.has(c.componentId)) error(`${p}.componentId`, `Unknown component "${c.componentId}"`);
    else if (isBack(c.componentId)) warning(`${p}.componentId`, `Card back "${c.componentId}" is never dealt, so this rule cannot run`);
    if (cardRules.has(c.componentId)) error(`${p}.componentId`, `Component "${c.componentId}" has two card rules`);
    cardRules.add(c.componentId);
    checkCost(`${p}.cost`, c.cost);
    checkCondition(`${p}.requires`, c.requires);
    checkEffects(`${p}.effects`, c.effects);
  });

  if (rules.end?.scoreResource) checkResource('end.scoreResource', rules.end.scoreResource);
  else warning('end.scoreResource', 'No score resource: a game that reaches the round limit ends in a draw');
  list(rules.end?.triggers).forEach((t, i) => checkCondition(`end.triggers[${i}].when`, t.when));
  return issues;
}

export const tabletopRulesErrors = (issues) => issues.filter((i) => i.severity === 'error');

/**
 * A minimal playable spec built from the game's own components: a draw deck
 * of every card, a hand, a discard pile that refills the deck, a victory
 * point track, draw-then-play turns and a round limit. A starting point to
 * edit, not a design.
 */
export function starterTabletopRules(game) {
  const cards = list(game?.components).filter((c) => c.kind === 'card' && !isTabletopCardBack(c));
  const deckFill = cards.length
    ? [{ op: 'fill', zone: 'deck', componentIds: cards.map((c) => c.id) }]
    : [];
  return {
    version: TABLETOP_RULES_VERSION,
    resources: [{ id: 'vp', name: 'Victory points', initial: 0, min: 0, max: null }],
    zones: [
      { id: 'deck', name: 'Draw deck', owner: 'shared', visibility: 'hidden', refillFrom: 'discard' },
      { id: 'discard', name: 'Discard pile', owner: 'shared', visibility: 'public', refillFrom: null },
      { id: 'hand', name: 'Hand', owner: 'player', visibility: 'owner', refillFrom: null },
    ],
    setup: [
      ...deckFill,
      { op: 'shuffle', zone: 'deck' },
      { op: 'move', from: 'deck', to: 'hand', count: 3, who: 'each' },
    ],
    turn: {
      phases: [
        { id: 'draw', name: 'Draw', start: [{ op: 'move', from: 'deck', to: 'hand', count: 1 }], actions: [], limit: null },
        { id: 'main', name: 'Main', start: [], actions: ['play-card', PHASE_ACTION_PASS], limit: 1 },
      ],
    },
    actions: [
      { id: 'play-card', name: 'Play a card', play: { from: 'hand', to: 'discard' }, cost: [], requires: null, effects: [{ op: 'gain', resource: 'vp', amount: 1 }], limitPerTurn: null },
    ],
    cards: [],
    end: { maxRounds: 10, scoreResource: 'vp', lowestWins: false, triggers: [] },
  };
}

/**
 * The rules grammar, in the words the AI writer is given. Kept beside the
 * engine so a grammar change and an engine change land together.
 */
export const TABLETOP_RULES_GRAMMAR = `RULES SPEC GRAMMAR (JSON). Ids are lowercase slugs (a-z, 0-9, "-", "_"), starting with a letter.
HARD LIMITS (a spec over any of them is rejected): at most ${TABLETOP_RULES_LIMITS.RESOURCES_MAX} resources, ${TABLETOP_RULES_LIMITS.ZONES_MAX} zones, ${TABLETOP_RULES_LIMITS.PHASES_MAX} phases, ${TABLETOP_RULES_LIMITS.ACTIONS_MAX} actions, ${TABLETOP_RULES_LIMITS.EFFECTS_MAX} effects in any one list, ${TABLETOP_RULES_LIMITS.CONDITIONS_MAX} conditions in an "all"/"any" and ${TABLETOP_RULES_LIMITS.CONDITIONS_MAX} end triggers. Model the core loop, not every token: merge minor counters into one resource rather than exceed a limit.
{
  "version": 1,
  "resources": [{"id","name","initial":number,"min":number|null,"max":number|null}],  // per-player counters: points, coins, health
  "zones": [{"id","name","owner":"shared"|"player","visibility":"public"|"owner"|"hidden","refillFrom":zoneId|null}],
      // zones hold cards. "player" zones exist once per player. refillFrom: when a draw finds this zone empty, that zone's cards are shuffled into it first (same owner only).
  "setup": [Effect],  // run once at the start, acting player = first player
  "turn": {"phases": [{"id","name","start":[Effect],"actions":[actionId | "pass"],"limit":number|null}]},
      // each turn walks the phases in order. "start" effects run on entering the phase. A phase with no actions ends at once.
      // "limit" is how many actions the player may take in the phase before it ends; "pass" lets the player end the phase early.
  "actions": [{"id","name","play":{"from":zoneId,"to":zoneId}|null,"cost":[{"resource","amount":number}],"requires":Condition|null,"effects":[Effect],"limitPerTurn":number|null}],
      // with "play", the player picks a card from "from" (their own zone if per-player), it moves to "to", then the card's own effects run, then the action's effects.
  "cards": [{"componentId", "cost":[{"resource","amount"}], "requires":Condition|null, "effects":[Effect]}],  // per-card behaviour, keyed by component id
  "end": {"maxRounds":number, "scoreResource":resourceId|null, "lowestWins":boolean, "triggers":[{"when":Condition,"winner":"self"|"score"}]}
      // triggers are checked for every player after every move. "self" = that player wins; "score" = highest (or lowest) scoreResource wins. At maxRounds the score decides.
}
Effect (every effect takes optional "who": "self"|"each"|"others"|"next"|"previous", default "self" — the player(s) it applies to):
  {"op":"move","from":zoneId,"to":zoneId,"count":Value,"toWho":who?}   // top cards; player zones resolve to that player's (toWho picks the receiving player)
  {"op":"shuffle","zone":zoneId}
  {"op":"fill","zone":zoneId,"group":"<component group>"} or {"op":"fill","zone":zoneId,"componentIds":[...]}   // adds each component × its quantity
  {"op":"gain","resource","amount":Value}   // negative to lose; clamped to min/max
  {"op":"set","resource","amount":Value}
  {"op":"roll","sides":number,"count":number}   // the sum is available as {"var":"roll"} to later effects in the same move
  {"op":"if","when":Condition,"then":[Effect],"else":[Effect]}
  {"op":"endTurn"}
  {"op":"endGame","winner":"self"|"score"}
Value: a number, or {"var":"roll"}, {"var":"round"}, {"resource":id,"who":who?}, {"count":zoneId,"who":who?}; an object Value may add "times":number to multiply it.
Condition: {"left":Value,"cmp":"=="|"!="|">"|">="|"<"|"<=","right":Value}, {"all":[Condition]}, {"any":[Condition]}, {"not":Condition}.`;
