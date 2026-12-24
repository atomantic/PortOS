/**
 * MeatSpace POST drill vocabularies, kept below validation and the POST services.
 *
 * MeatSpace POST drill vocabularies (`LLM_DRILL_TYPES`, `CACHEABLE_TYPES`, `COGNITIVE_DRILL_TYPES`, `POST_SUPPORTED_MEMORY_TYPES`), kept below validation and the POST services so a route schema can enumerate a drill type without importing service orchestration (#4901: `CACHEABLE_TYPES` lived in `services/meatspace/meatspacePostDrillCache.js`, which imports the LLM drill generator, so `lib/post/postValidation.js`, loaded on every POST route, pulled in the LLM path for four strings).
 * A leaf (no imports): service modules re-export the lists they used to own and the client's `meatspace/post/constants.js` re-exports them, so each vocabulary has one definition.
 */

// Canonical coarse POST module/domain vocabularies kept in this leaf so
// metrics and validation can strictly allowlist domain keys without pulling in
// service orchestration.
export const POST_MODULES = Object.freeze([
  'mental-math',
  'llm-drills',
  'cognitive',
  'memory',
  'learn',
]);

export const POST_TRAINING_DOMAINS = Object.freeze([
  'morse',
  'rhetoric',
]);

export const POST_BUILTIN_DOMAINS = Object.freeze([
  ...POST_MODULES,
  ...POST_TRAINING_DOMAINS,
]);

// Fixed domains covered by POST_BENCHMARK_PROTOCOL forms.
export const POST_BENCHMARK_DOMAINS = Object.freeze([
  'mental-math',
  'cognitive',
]);

// Mental math drill types.
export const MATH_DRILL_TYPES = Object.freeze([
  'doubling-chain',
  'serial-subtraction',
  'multiplication',
  'powers',
  'estimation',
  'applied-numeracy',
]);

// Standalone rhetoric training modes and drill types.
export const RHETORIC_MODE_IDS = Object.freeze([
  'meter',
  'diacope',
  'chiasmus',
  'progressia',
  'brainstorm',
]);

export const RHETORIC_DRILL_TYPES = Object.freeze(
  RHETORIC_MODE_IDS.map((mode) => `rhetoric-${mode}`),
);

// Every drill type the LLM drill generator (`services/meatspace/meatspacePostLlm.js`) can produce and score; also the enum behind the llm-drill config/task schemas in `lib/post/postValidation.js` and the client's "is this an LLM drill?" checks.
export const LLM_DRILL_TYPES = Object.freeze([
  'word-association',
  'story-recall',
  'verbal-fluency',
  'wit-comeback',
  'pun-wordplay',
  'compound-chain',
  'bridge-word',
  'double-meaning',
  'idiom-twist',
  'what-if',
  'alternative-uses',
  'story-prompt',
  'invention-pitch',
  'reframe',
]);

// Wordplay drills the cache can pre-generate and hold. A subset of the LLM
// drill types — the ones cheap and deterministic enough to prime ahead of use.
export const CACHEABLE_TYPES = Object.freeze([
  'compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist',
]);

// Non-LLM cognitive drills, each backed by a generator in
// `services/meatspace/meatspacePostCognitive.js`.
export const COGNITIVE_DRILL_TYPES = Object.freeze([
  'n-back',
  'digit-span',
  'stroop',
  'schulte-table',
  'mental-rotation',
  'reaction-time',
  'task-switching',
  'go-no-go',
  'flanker',
]);

// Opt-in executive-control subset of COGNITIVE_DRILL_TYPES (disabled by default
// so existing composed sessions keep their established length).
export const EXECUTIVE_CONTROL_TYPES = Object.freeze([
  'task-switching',
  'go-no-go',
  'flanker',
]);

// Recall practice on the user's own Learn cards (`services/meatspace/meatspacePostLearn.js`).
export const LEARN_DRILL_TYPES = Object.freeze(['learn-cards']);

export const MEMORY_DRILL_TYPES = ['memory-fill-blank', 'memory-sequence', 'memory-element-flash'];

// Standalone memory practice modes that log to the training log rather than
// scored POST sessions. Kept separate from MEMORY_DRILL_TYPES and
// POST_SUPPORTED_MEMORY_TYPES so standalone modes cannot enter scored session submits.
export const MEMORY_PRACTICE_DRILL_TYPES = Object.freeze(['memory-spaced']);

// Memory drills supported by the POST runner (client-side string-comparison scoring), trusted for score + schedule/mastery advancement on session submit (#2099). Currently identical to MEMORY_DRILL_TYPES but a separate list so a FUTURE memory drill can ship generation-only, ahead of scoring support, without trusting a client-supplied score.
export const POST_SUPPORTED_MEMORY_TYPES = ['memory-fill-blank', 'memory-sequence', 'memory-element-flash'];
