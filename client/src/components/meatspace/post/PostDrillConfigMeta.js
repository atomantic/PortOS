import { POST_TOPICS, MODULE_LABELS } from './constants';
import { COGNITIVE_PAIR_CONSTRAINTS } from '../../../../../server/lib/post/postCognitiveConfig.js';

// Modules a Full/Quick composed session can draw from (issue #2100), DERIVED
// from the shared topic registry so the list has one owner (issue #3252): a
// module is offered exactly when some topic composes into a session
// (`surface: 'session'`). Memory joins this list now that the launcher has a
// real composed-drill source (issue #3254); Morse remains standalone.
//
// One row per MODULE, not per topic — wordplay / verbal / imagination all share
// `llm-drills`, so the dedupe below keeps a single row named by MODULE_LABELS.
export const SESSION_MODULE_OPTIONS = [...new Set(
  POST_TOPICS.filter(t => t.surface === 'session' && t.module).map(t => t.module)
)].map(module => ({ id: module, label: MODULE_LABELS[module] }));

// Human labels for the adaptive difficulty knob each math drill tunes.
const ADAPTIVE_FIELD_LABELS = {
  steps: 'steps', count: 'questions', maxDigits: 'max digits',
  maxExponent: 'max exponent', tolerancePct: 'tolerance %',
};

// Turn a server adaptive-preview result into a short, transparent status line
// so the effective difficulty is never a black box.
export function describeAdaptive(info) {
  if (!info) return null;
  if (info.ladder) {
    return info.label ? { text: `Progressive: ${info.label}`, tone: 'hold' } : null;
  }
  if (info.reason === 'unsupported' || info.field == null || info.from == null) return null;
  const field = ADAPTIVE_FIELD_LABELS[info.field] || info.field;
  const pct = info.score != null ? ` · ${info.score}% recent` : '';
  if (info.applied) {
    const harder = info.reason === 'harder';
    return { text: `Adaptive: ${field} ${info.from} → ${info.to} (${harder ? 'harder' : 'easier'})${pct}`, tone: harder ? 'up' : 'down' };
  }
  if (info.reason === 'insufficient-samples') {
    return { text: 'Adaptive: warming up — needs more scored sessions', tone: 'hold' };
  }
  // Use difficulty-relative wording ("hardest"/"easiest"), not "max"/"min": for
  // estimation the hardest value is the MINIMUM tolerance, so "at max" would read
  // backwards. `from` is the effective (clamped) value at the boundary.
  if (info.reason === 'at-hardest') return { text: `Adaptive: hardest ${field} ${info.from}${pct}`, tone: 'up' };
  if (info.reason === 'at-easiest') return { text: `Adaptive: easiest ${field} ${info.from}${pct}`, tone: 'down' };
  return { text: `Adaptive: holding ${field} ${info.from}${pct}`, tone: 'hold' };
}

export function isValidProgressInfo(info) {
  return Boolean(
    info
    && typeof info === 'object'
    && !Array.isArray(info)
    && Number.isInteger(info.level)
    && Array.isArray(info.levels)
  );
}

export const DRILL_META = {
  'doubling-chain': {
    progressive: true,
    managedFieldKeys: ['steps'],
    managedLabel: 'Steps',
    speedGated: false,
    fields: [
      { key: 'steps', label: 'Steps', type: 'number', min: 3, max: 20 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 },
    ],
  },
  'serial-subtraction': {
    progressive: true,
    managedFieldKeys: ['steps', 'subtrahend'],
    managedLabel: 'Steps and Subtract By',
    speedGated: false,
    fields: [
      { key: 'steps', label: 'Steps', type: 'number', min: 3, max: 30 },
      { key: 'subtrahend', label: 'Subtract By', type: 'number', min: 1, max: 100 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 },
    ],
  },
  'multiplication': {
    progressive: true,
    managedFieldKeys: ['maxDigits'],
    managedLabel: 'Max Digits',
    speedGated: true,
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 30 },
      { key: 'maxDigits', label: 'Max Digits', type: 'number', min: 1, max: 4 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 },
    ],
  },
  'powers': {
    progressive: true,
    managedFieldKeys: ['maxExponent'],
    managedLabel: 'Max Exponent',
    speedGated: true,
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 20 },
      { key: 'maxExponent', label: 'Max Exponent', type: 'number', min: 2, max: 20 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 },
    ],
  },
  'estimation': {
    progressive: true,
    managedFieldKeys: ['tolerancePct'],
    managedLabel: 'Tolerance %',
    speedGated: false,
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 20 },
      { key: 'tolerancePct', label: 'Tolerance %', type: 'number', min: 1, max: 50 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 },
    ],
  },
  'applied-numeracy': {
    progressive: true,
    managedFieldKeys: ['difficulty'],
    managedLabel: 'Complexity Level',
    speedGated: false,
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 1, max: 20 },
      { key: 'difficulty', label: 'Complexity Level', type: 'number', min: 1, max: 3 },
      {
        key: 'family',
        label: 'Scenario Family',
        type: 'select',
        options: [
          { value: 'mixed', label: 'Mixed' },
          { value: 'percentage', label: 'Percentages' },
          { value: 'ratio', label: 'Ratios' },
          { value: 'unit', label: 'Units' },
          { value: 'rate', label: 'Rates' },
          { value: 'estimate', label: 'Estimation' },
        ],
      },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 },
    ],
  },
};

export const MATH_TYPES = Object.keys(DRILL_META);
export const MATH_STRING_FIELDS = new Set(['family']);

// LLM drill config meta for all 14 generatable types.
// `defaults.count` mirrors the server (`server/services/meatspace/meatspacePostLlm.js`,
// `config.count || N`); `defaults.timeLimitSec` follows the DEFAULT_CONFIG
// pattern in `server/services/meatspace/meatspacePost.js`.
// `defaults.enabled` is `true` only for the 5 drills the server's DEFAULT_CONFIG
// already ships enabled — the 9 newly-exposed drills default to `false` so they
// are opt-in (enabling one and saving is what pulls it into POST sessions),
// matching the pre-existing session behavior rather than silently activating 9
// extra LLM drills on first save.
const llmFields = () => [
  { key: 'count', label: 'Prompts', type: 'number', min: 1, max: 10 },
  { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 30, max: 300 },
];

export const LLM_DRILL_META = {
  // --- Wordplay ---
  'pun-wordplay': { fields: llmFields(), defaults: { enabled: true, count: 5, timeLimitSec: 120 } },
  'word-association': { fields: llmFields(), defaults: { enabled: true, count: 5, timeLimitSec: 120 } },
  'compound-chain': { fields: llmFields(), defaults: { enabled: false, count: 5, timeLimitSec: 120 } },
  'bridge-word': { fields: llmFields(), defaults: { enabled: false, count: 5, timeLimitSec: 120 } },
  'double-meaning': { fields: llmFields(), defaults: { enabled: false, count: 5, timeLimitSec: 120 } },
  'idiom-twist': { fields: llmFields(), defaults: { enabled: false, count: 5, timeLimitSec: 120 } },
  // --- Verbal Agility ---
  'story-recall': { fields: llmFields(), defaults: { enabled: true, count: 3, timeLimitSec: 180 } },
  'verbal-fluency': { fields: llmFields(), defaults: { enabled: true, count: 3, timeLimitSec: 60 } },
  'wit-comeback': { fields: llmFields(), defaults: { enabled: true, count: 5, timeLimitSec: 120 } },
  // --- Imagination ---
  'what-if': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } },
  'alternative-uses': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } },
  'story-prompt': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } },
  'invention-pitch': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } },
  'reframe': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } },
};

export const LLM_TYPES = Object.keys(LLM_DRILL_META);

// Seed state for every LLM drill type so a card's toggle reflects real,
// persistable state.
export function seedLlmDrillTypes(saved) {
  const out = {};
  for (const [type, meta] of Object.entries(LLM_DRILL_META)) {
    const savedEntry = saved?.[type];
    out[type] = savedEntry
      ? { ...meta.defaults, ...savedEntry, enabled: savedEntry.enabled !== false }
      : { ...meta.defaults };
  }
  return out;
}

// Deterministic cognitive drills (no LLM). Field ranges mirror the server
// clamps in server/services/meatspace/meatspacePostCognitive.js and the Zod bounds in
// server/lib/post/postValidation.js.
const pairBounds = (type, side) => ({
  min: COGNITIVE_PAIR_CONSTRAINTS[type][side].min,
  max: COGNITIVE_PAIR_CONSTRAINTS[type][side].max,
});

export const COGNITIVE_DRILL_META = {
  'n-back': {
    progressive: true,
    ladderFields: ['n', 'stimulusMs'],
    fields: [
      { key: 'n', label: 'N (steps back)', type: 'number', min: 1, max: 3 },
      { key: 'length', label: 'Sequence Length', type: 'number', min: 6, max: 60 },
      { key: 'stimulusMs', label: 'Stimulus (ms)', type: 'number', min: 1000, max: 5000 },
    ],
    defaults: { enabled: true, progressive: true, n: 2, length: 20, stimulusMs: 2500 },
  },
  'digit-span': {
    progressive: true,
    ladderFields: ['direction', 'startLength', 'maxLength'],
    fields: [
      {
        key: 'direction',
        label: 'Direction',
        type: 'select',
        options: [
          { value: 'forward', label: 'Forward' },
          { value: 'backward', label: 'Backward' },
        ],
      },
      { key: 'startLength', label: 'Start Length', type: 'number', ...pairBounds('digit-span', 'low') },
      { key: 'maxLength', label: 'Max Length', type: 'number', ...pairBounds('digit-span', 'high') },
      { key: 'showMs', label: 'Show Time (ms)', type: 'number', min: 400, max: 4000 },
    ],
    defaults: { enabled: true, progressive: true, direction: 'forward', startLength: 3, maxLength: 8, showMs: 1000 },
  },
  'stroop': {
    progressive: true,
    ladderFields: ['count', 'incongruentPct'],
    fields: [
      { key: 'count', label: 'Trials', type: 'number', min: 5, max: 40 },
      { key: 'incongruentPct', label: 'Conflicting Trials (%)', type: 'number', min: 0, max: 100 },
    ],
    defaults: { enabled: true, progressive: true, count: 15, incongruentPct: 75 },
  },
  'schulte-table': {
    progressive: true,
    ladderFields: ['size'],
    fields: [
      { key: 'size', label: 'Grid Size (NxN)', type: 'number', min: 3, max: 7 },
    ],
    defaults: { enabled: true, progressive: true, size: 5 },
  },
  'mental-rotation': {
    progressive: true,
    ladderFields: ['count', 'rotationComplexity', 'optionCount'],
    fields: [
      { key: 'count', label: 'Trials', type: 'number', min: 4, max: 20 },
      {
        key: 'rotationComplexity',
        label: 'Rotation Range',
        type: 'select',
        options: [
          { value: 1, label: '90° only' },
          { value: 2, label: '90–180°' },
          { value: 3, label: 'Any rotation' },
        ],
      },
      { key: 'optionCount', label: 'Answer Options', type: 'number', min: 2, max: 4 },
    ],
    defaults: { enabled: true, progressive: true, count: 8, rotationComplexity: 3, optionCount: 4 },
  },
  'reaction-time': {
    fields: [
      {
        key: 'mode',
        label: 'Mode',
        type: 'select',
        options: [
          { value: 'simple', label: 'Simple' },
          { value: 'choice', label: 'Choice' },
        ],
      },
      { key: 'count', label: 'Trials', type: 'number', min: 5, max: 40 },
      { key: 'minDelayMs', label: 'Min Delay (ms)', type: 'number', ...pairBounds('reaction-time', 'low') },
      { key: 'maxDelayMs', label: 'Max Delay (ms)', type: 'number', ...pairBounds('reaction-time', 'high') },
      { key: 'choices', label: 'Choices (Choice mode)', type: 'number', min: 2, max: 4 },
    ],
    defaults: { enabled: true, mode: 'simple', count: 15, minDelayMs: 1000, maxDelayMs: 3000, choices: 3 },
  },
  'task-switching': {
    progressive: true,
    ladderFields: ['ruleCount', 'switchRatePct', 'cueStimulusIntervalMs', 'incongruentPct', 'responseDeadlineMs'],
    fields: [
      { key: 'count', label: 'Trials', type: 'number', min: 6, max: 50 },
      { key: 'ruleCount', label: 'Rules', type: 'number', min: 2, max: 3 },
      { key: 'switchRatePct', label: 'Switch Trials (%)', type: 'number', min: 0, max: 100 },
      { key: 'cueStimulusIntervalMs', label: 'Cue Lead (ms)', type: 'number', min: 100, max: 2000 },
      { key: 'incongruentPct', label: 'Conflicting Stimuli (%)', type: 'number', min: 0, max: 100 },
      { key: 'responseDeadlineMs', label: 'Response Deadline (ms)', type: 'number', min: 500, max: 5000 },
    ],
    defaults: { enabled: false, progressive: true, count: 18, ruleCount: 2, switchRatePct: 50, cueStimulusIntervalMs: 700, incongruentPct: 50, responseDeadlineMs: 2200 },
  },
  'go-no-go': {
    progressive: true,
    ladderFields: ['noGoPct', 'stimulusMs', 'lureSimilarity', 'responseDeadlineMs'],
    fields: [
      { key: 'count', label: 'Trials', type: 'number', min: 6, max: 60 },
      { key: 'noGoPct', label: 'No-Go Trials (%)', type: 'number', min: 5, max: 80 },
      { key: 'stimulusMs', label: 'Stimulus (ms)', type: 'number', ...pairBounds('go-no-go', 'low') },
      {
        key: 'lureSimilarity',
        label: 'Lure Similarity',
        type: 'select',
        options: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' },
        ],
      },
      { key: 'responseDeadlineMs', label: 'Response Deadline (ms)', type: 'number', ...pairBounds('go-no-go', 'high') },
    ],
    defaults: { enabled: false, progressive: true, count: 20, noGoPct: 25, stimulusMs: 600, lureSimilarity: 'low', responseDeadlineMs: 1400 },
  },
  'flanker': {
    progressive: true,
    ladderFields: ['congruentPct', 'flankerDistance', 'flankerStrength', 'responseDeadlineMs'],
    fields: [
      { key: 'count', label: 'Trials', type: 'number', min: 6, max: 60 },
      { key: 'congruentPct', label: 'Congruent Trials (%)', type: 'number', min: 0, max: 100 },
      { key: 'flankerDistance', label: 'Flanker Distance', type: 'number', min: 1, max: 4 },
      { key: 'flankerStrength', label: 'Flanker Strength', type: 'number', min: 1, max: 3 },
      { key: 'responseDeadlineMs', label: 'Response Deadline (ms)', type: 'number', min: 500, max: 5000 },
    ],
    defaults: { enabled: false, progressive: true, count: 20, congruentPct: 60, flankerDistance: 2, flankerStrength: 2, responseDeadlineMs: 1600 },
  },
};

export const COGNITIVE_TYPES = Object.keys(COGNITIVE_DRILL_META);

// String-valued cognitive config keys must NOT be coerced to Number on edit.
export const COGNITIVE_STRING_FIELDS = new Set(['direction', 'mode', 'lureSimilarity']);

// Seed every cognitive drill type so a card's toggle reflects real, persistable
// state — same enabled-by-presence convention as seedLlmDrillTypes.
export function seedCognitiveDrillTypes(saved) {
  const out = {};
  for (const [type, meta] of Object.entries(COGNITIVE_DRILL_META)) {
    const savedEntry = saved?.[type];
    out[type] = savedEntry
      ? { ...meta.defaults, ...savedEntry, enabled: savedEntry.enabled !== false }
      : { ...meta.defaults };
  }
  return out;
}

// LLM drills grouped by their DOMAINS key for section-headered rendering.
export const LLM_DRILL_GROUPS = [
  { key: 'wordplay', label: 'Wordplay', types: ['pun-wordplay', 'word-association', 'compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist'] },
  { key: 'verbal', label: 'Verbal Agility', types: ['story-recall', 'verbal-fluency', 'wit-comeback'] },
  { key: 'imagination', label: 'Imagination', types: ['what-if', 'alternative-uses', 'story-prompt', 'invention-pitch', 'reframe'] },
];

export const CARD_GRID = 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4';

// Batch-set `enabled` across a domain's drill-type map, preserving every other
// per-type field (count, timeLimitSec, etc). Used by both presets and the
// per-group "Enable all / Disable all" buttons.
export function setEnabledMap(current, allTypes, enabledTypes) {
  const out = { ...current };
  for (const type of allTypes) {
    out[type] = { ...out[type], enabled: enabledTypes.has(type) };
  }
  return out;
}

// Config presets — batch-set the enabled flags across domains so a first
// session doesn't require clicking through ~25 individual cards. None of
// these presets touch LLM drills (the "Everything" preset is explicitly
// local-only) — enabling LLM drills in bulk is handled separately by the
// LLM group's "Enable all" button, which is gated on a provider being chosen.
export const PRESETS = [
  {
    id: 'balanced',
    label: 'Balanced daily',
    apply: ({ setDrillTypes, setCognitiveDrillTypes, setCognitiveEnabled, setLlmEnabled }) => {
      setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, new Set(['multiplication', 'estimation'])));
      setCognitiveDrillTypes(prev => setEnabledMap(prev, COGNITIVE_TYPES, new Set(['n-back', 'stroop'])));
      setCognitiveEnabled(true);
      setLlmEnabled(false);
    },
  },
  {
    id: 'math-focus',
    label: 'Math focus',
    apply: ({ setDrillTypes, setCognitiveEnabled, setLlmEnabled }) => {
      setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, new Set(MATH_TYPES)));
      setCognitiveEnabled(false);
      setLlmEnabled(false);
    },
  },
  {
    id: 'cognitive-focus',
    label: 'Cognitive focus',
    apply: ({ setDrillTypes, setCognitiveDrillTypes, setCognitiveEnabled, setLlmEnabled }) => {
      setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, new Set()));
      setCognitiveDrillTypes(prev => setEnabledMap(prev, COGNITIVE_TYPES, new Set(COGNITIVE_TYPES)));
      setCognitiveEnabled(true);
      setLlmEnabled(false);
    },
  },
  {
    id: 'everything',
    label: 'Everything (local-only)',
    apply: ({ setDrillTypes, setCognitiveDrillTypes, setCognitiveEnabled, setLlmEnabled }) => {
      setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, new Set(MATH_TYPES)));
      setCognitiveDrillTypes(prev => setEnabledMap(prev, COGNITIVE_TYPES, new Set(COGNITIVE_TYPES)));
      setCognitiveEnabled(true);
      setLlmEnabled(false);
    },
  },
];
