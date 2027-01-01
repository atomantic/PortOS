/**
 * POST practice-topic registry (issue #3252).
 *
 * Pure POST practice-topic registry — `POST_TOPICS` (`{ id, label, module, surface, drillTypes }`) is
 * the single source of truth for "what am I studying?", plus `resolveTopicForDrillType` /
 * `isTopicEnabled` / `isMemoryItemEnabled`. Gates session composition and recommendations, including
 * Memory's composed and dedicated practice routes plus standalone Morse. A pure leaf: the client's
 * post `constants.js` re-exports it and layers the UI-only `TOPIC_UI` on top.
 *
 * The single, enumerable answer to "what am I actually studying?" — one entry
 * per practice area, each owning the drill types that belong to it. Every
 * composition/recommendation path gates on this registry, so adding the next
 * study area is a registry entry plus a toggle rather than a new bespoke gate.
 *
 * Shape: `{ id, label, module, surface, drillTypes[] }`
 *   - `id`        — stable topic key; what the user's `config.topics` map is keyed by.
 *   - `module`    — the coarse POST module this topic's scored tasks report as
 *                   (`mental-math` / `llm-drills` / `cognitive` / `memory` / `learn`), or
 *                   `null` for a topic that never posts a scored POST task (Morse,
 *                   which logs through the separate training-entry path). Topics
 *                   with a non-null module are exactly the POST *domains* the
 *                   client's `DOMAINS` map renders.
 *   - `surface`   — `'session'` when the launcher can compose the topic's drills
 *                   into a Full/Quick session, `'standalone'` when it is practiced
 *                   from its own tab (Memory items, Elements, Morse).
 *   - `drillTypes`— every drill type owned by the topic, including ones not yet
 *                   offered by the session picker (see the client's
 *                   `POST_UNSUPPORTED_DRILL_TYPES`).
 *
 * A pure leaf: `client/src/components/meatspace/post/constants.js` re-exports
 * the registry and the enablement predicates, and layers the UI-only fields —
 * icon, color, time budget — on top in its `TOPIC_UI`. Import no Node built-in
 * here.
 *
 * Enablement convention — **absent = enabled**, matching the existing per-drill
 * `drillTypes` convention: only an explicit `false` disables. That is what keeps
 * this change additive with no migration — a config saved before `topics`
 * existed behaves exactly as it did.
 */

import { MORSE_DRILL_TYPES } from '../morseModes.js';
import { LEARN_DRILL_TYPES } from './postDrillTypes.js';

export const POST_TOPICS = [
  {
    id: 'math',
    label: 'Mental Math',
    module: 'mental-math',
    surface: 'session',
    drillTypes: ['doubling-chain', 'serial-subtraction', 'multiplication', 'powers', 'estimation', 'applied-numeracy'],
  },
  {
    id: 'memory',
    label: 'Memory',
    module: 'memory',
    surface: 'session',
    drillTypes: ['memory-fill-blank', 'memory-sequence', 'memory-element-flash'],
  },
  {
    id: 'learn',
    label: 'Learn',
    module: 'learn',
    surface: 'session',
    drillTypes: LEARN_DRILL_TYPES,
  },
  {
    id: 'wordplay',
    label: 'Wordplay',
    module: 'llm-drills',
    surface: 'session',
    drillTypes: ['pun-wordplay', 'word-association', 'compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist'],
  },
  {
    id: 'verbal',
    label: 'Verbal Agility',
    module: 'llm-drills',
    surface: 'session',
    drillTypes: ['story-recall', 'verbal-fluency', 'wit-comeback'],
  },
  {
    id: 'imagination',
    label: 'Imagination',
    module: 'llm-drills',
    surface: 'session',
    drillTypes: ['what-if', 'alternative-uses', 'story-prompt', 'invention-pitch', 'reframe'],
  },
  {
    id: 'cognitive',
    label: 'Cognitive',
    module: 'cognitive',
    surface: 'session',
    drillTypes: ['n-back', 'digit-span', 'stroop', 'schulte-table', 'mental-rotation', 'reaction-time', 'task-switching', 'go-no-go', 'flanker'],
  },
  {
    // Morse is deliberately outside POST_MODULES (it posts through the separate,
    // unrestricted training-entry path, never a scored POST task) — hence a null
    // module. It still needs a topic so a user who isn't learning CW can switch
    // off its "Up next" recommendations (issue #3252).
    id: 'morse',
    label: 'Morse',
    module: null,
    surface: 'standalone',
    drillTypes: MORSE_DRILL_TYPES,
  },
];

export const TOPIC_IDS = POST_TOPICS.map(t => t.id);

// drill type → topic, built once at module load.
const TOPIC_BY_DRILL_TYPE = {};
for (const topic of POST_TOPICS) {
  for (const type of topic.drillTypes) TOPIC_BY_DRILL_TYPE[type] = topic;
}

/**
 * The topic that owns a drill type, or `null` for an unmapped/legacy type.
 * Callers treat `null` as "not topic-gated" rather than "disabled", so a drill
 * type added ahead of its registry entry is never silently suppressed.
 */
export function resolveTopicForDrillType(type) {
  return TOPIC_BY_DRILL_TYPE[type] || null;
}

/** The topic entry for an id, or `null`. */
export function getTopic(topicId) {
  return POST_TOPICS.find(t => t.id === topicId) || null;
}

/**
 * Whether a topic participates in composition/recommendations under `config`.
 * Absent entry = enabled (see the module header) — only an explicit `false`
 * disables, so a legacy config with no `topics` key enables everything.
 * An unknown topic id is treated as enabled for the same forward-compat reason.
 */
export function isTopicEnabled(config, topicId) {
  if (!topicId) return true;
  return config?.topics?.[topicId]?.enabled !== false;
}

const MODULE_CONFIG_KEY_BY_MODULE = {
  'mental-math': 'mentalMath',
  cognitive: 'cognitive',
  memory: 'memory',
  learn: 'learn',
  'llm-drills': 'llmDrills',
};

const LEGACY_SKILL_KIND_TO_TOPIC = {
  'math-ladder': { topicId: 'math', moduleKey: 'mentalMath' },
  'mental-math': { topicId: 'math', moduleKey: 'mentalMath' },
  math: { topicId: 'math', moduleKey: 'mentalMath' },
  cognitive: { topicId: 'cognitive', moduleKey: 'cognitive' },
};

/** Whether Mental Math participates under `config` (topic + module flags, absent = enabled). */
export function isMentalMathEnabled(config) {
  return isTopicEnabled(config, 'math') && config?.mentalMath?.enabled !== false;
}

/** Whether Cognitive participates under `config` (topic + module flags, absent = enabled). */
export function isCognitiveEnabled(config) {
  return isTopicEnabled(config, 'cognitive') && config?.cognitive?.enabled !== false;
}

/**
 * Whether the fixed-form POST benchmark battery is eligible under `config`.
 * The foundation battery exercises both Mental Math and Cognitive tasks, so
 * disabling either topic or module disables benchmarks (absent = enabled).
 */
export function isBenchmarkEnabled(config) {
  return isMentalMathEnabled(config) && isCognitiveEnabled(config);
}

/**
 * Whether a skill-review entry participates under `config`.
 * Maps `entry.drillType` (or legacy `entry.kind` fallback) to its topic,
 * module flag (`mentalMath` or `cognitive`), and per-drill `drillTypes` flag.
 * Preserves absent = enabled and fails open for unmapped or unknown drill types.
 */
export function isSkillReviewEnabled(config, entry) {
  if (!config || typeof config !== 'object' || !entry || typeof entry !== 'object') return true;
  const rawDrillType = typeof entry.drillType === 'string' && entry.drillType ? entry.drillType : null;
  let topicId = null;
  let moduleKey = null;
  let drillType = null;

  if (rawDrillType) {
    const topic = resolveTopicForDrillType(rawDrillType);
    if (!topic) return true;
    topicId = topic.id;
    moduleKey = topic.module ? MODULE_CONFIG_KEY_BY_MODULE[topic.module] || null : null;
    drillType = rawDrillType;
  } else {
    const rawKind = typeof entry.kind === 'string' && entry.kind ? entry.kind : null;
    if (!rawKind) return true;
    const topic = resolveTopicForDrillType(rawKind);
    if (topic) {
      topicId = topic.id;
      moduleKey = topic.module ? MODULE_CONFIG_KEY_BY_MODULE[topic.module] || null : null;
      drillType = rawKind;
    } else {
      const legacy = LEGACY_SKILL_KIND_TO_TOPIC[rawKind];
      if (!legacy) return true;
      topicId = legacy.topicId;
      moduleKey = legacy.moduleKey;
    }
  }

  if (!isTopicEnabled(config, topicId)) return false;
  if (moduleKey && config?.[moduleKey]?.enabled === false) return false;
  if (moduleKey && drillType && config?.[moduleKey]?.drillTypes?.[drillType]?.enabled === false) return false;
  return true;
}

/**
 * Whether memory practice participates AT ALL — the topic entry and the module
 * block, WITHOUT consulting any drill type.
 *
 * The drill-type exclusion is load-bearing: a due-memory recommendation links
 * into a practice MODE (`/post/memory/<id>/spaced`, `/post/memory/elements/
 * element-flash`), not into a specific POST drill type. Gating those recs on one
 * arbitrary type would mean switching off e.g. Memory Sequence silently killed
 * the whole spaced-repetition reminder feed, including items whose recs never
 * run that type.
 */
export function isMemoryPracticeEnabled(config) {
  return isTopicEnabled(config, 'memory') && config?.memory?.enabled !== false;
}

/**
 * Whether an individual memory item participates in recommendations and in
 * `generateMemoryDrill`'s lowest-mastery candidate pool. Same absent = enabled
 * convention. A disabled item keeps its full mastery/schedule history and stays
 * practiceable on demand from its own page — this only scopes the *automatic*
 * paths (issue #3252). A null/absent id means "no specific item", which is never
 * filtered on its own — but memory practice still has to be on.
 */
export function isMemoryItemEnabled(config, itemId) {
  if (!isMemoryPracticeEnabled(config)) return false;
  if (!itemId) return true;
  return config?.memory?.items?.[itemId]?.enabled !== false;
}
