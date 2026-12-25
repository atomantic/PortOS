import { useState, useEffect, useRef } from 'react';
import { ArrowLeft, Save, Brain, Bell, Target, Layers, TrendingUp, TrendingDown, Minus } from '../../icons';
import {
  updatePostConfig,
  getPostAdaptivePreview,
  getPostMultiplicationProgress,
  getPostPowersProgress,
  getPostCognitiveProgress,
  getMemoryItems,
} from '../../../services/apiMeatspace.js';
import { getProviders } from '../../../services/apiProviders.js';
import toast from '../../ui/Toast';
import { FormField } from '../../ui/FormField';
import ProviderModelSelector from '../../ProviderModelSelector';
import ToggleSwitch from '../../ToggleSwitch';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import { filterSelectableModels } from '../../../lib/providers/providerModels';
import { enabledApiProviderFilter } from '../../../lib/providers/providerTypes';
import { GOAL_DEFS, POST_TOPICS, MODULE_LABELS, DRILL_LABELS, DRILL_DESCRIPTIONS, EXECUTIVE_CONTROL_TYPES, composedSessionDrillTypes } from './constants';
import { COGNITIVE_PAIR_CONSTRAINTS, validateCognitivePair, dependentMin } from '../../../../../server/lib/post/postCognitiveConfig.js';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { CognitiveDrillTutorialPreview, CognitiveDrillHowItWorksButton } from './CognitiveDrillTutorial';

// Modules a Full/Quick composed session can draw from (issue #2100), DERIVED
// from the shared topic registry so the list has one owner (issue #3252): a
// module is offered exactly when some topic composes into a session
// (`surface: 'session'`). Memory joins this list now that the launcher has a
// real composed-drill source (issue #3254); Morse remains standalone.
//
// One row per MODULE, not per topic — wordplay / verbal / imagination all share
// `llm-drills`, so the dedupe below keeps a single row named by MODULE_LABELS.
const SESSION_MODULE_OPTIONS = [...new Set(
  POST_TOPICS.filter(t => t.surface === 'session' && t.module).map(t => t.module)
)].map(module => ({ id: module, label: MODULE_LABELS[module] }));

// Human labels for the adaptive difficulty knob each math drill tunes.
const ADAPTIVE_FIELD_LABELS = {
  steps: 'steps', count: 'questions', maxDigits: 'max digits',
  maxExponent: 'max exponent', tolerancePct: 'tolerance %',
};

// Turn a server adaptive-preview result into a short, transparent status line
// so the effective difficulty is never a black box.
function describeAdaptive(info) {
  if (!info) return null;
  if (info.ladder) {
    return info.label ? { text: `Progressive: ${info.label}`, tone: 'hold' } : null;
  }
  const field = ADAPTIVE_FIELD_LABELS[info.field] || info.field;
  const pct = info.score != null ? ` · ${info.score}% recent` : '';
  if (info.applied) {
    const harder = info.reason === 'harder';
    return { text: `Adaptive: ${field} ${info.from} → ${info.to} (${harder ? 'harder' : 'easier'})${pct}`, tone: harder ? 'up' : 'down' };
  }
  if (info.reason === 'insufficient-samples') {
    return { text: `Adaptive: warming up — needs more scored sessions`, tone: 'hold' };
  }
  // Use difficulty-relative wording ("hardest"/"easiest"), not "max"/"min": for
  // estimation the hardest value is the MINIMUM tolerance, so "at max" would read
  // backwards. `from` is the effective (clamped) value at the boundary.
  if (info.reason === 'at-hardest') return { text: `Adaptive: hardest ${field} ${info.from}${pct}`, tone: 'up' };
  if (info.reason === 'at-easiest') return { text: `Adaptive: easiest ${field} ${info.from}${pct}`, tone: 'down' };
  return { text: `Adaptive: holding ${field} ${info.from}${pct}`, tone: 'hold' };
}

const DRILL_META = {
  'doubling-chain': {
    fields: [
      { key: 'steps', label: 'Steps', type: 'number', min: 3, max: 20 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 }
    ]
  },
  'serial-subtraction': {
    fields: [
      { key: 'steps', label: 'Steps', type: 'number', min: 3, max: 30 },
      { key: 'subtrahend', label: 'Subtract By', type: 'number', min: 1, max: 100 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 }
    ]
  },
  'multiplication': {
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 30 },
      { key: 'maxDigits', label: 'Max Digits', type: 'number', min: 1, max: 4 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 }
    ]
  },
  'powers': {
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 20 },
      { key: 'maxExponent', label: 'Max Exponent', type: 'number', min: 2, max: 20 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 300 }
    ]
  },
  'estimation': {
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 3, max: 20 },
      { key: 'tolerancePct', label: 'Tolerance %', type: 'number', min: 1, max: 50 },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 }
    ]
  },
  'applied-numeracy': {
    fields: [
      { key: 'count', label: 'Questions', type: 'number', min: 1, max: 20 },
      { key: 'difficulty', label: 'Complexity Level', type: 'number', min: 1, max: 3 },
      { key: 'family', label: 'Scenario Family', type: 'select', options: [
        { value: 'mixed', label: 'Mixed' },
        { value: 'percentage', label: 'Percentages' },
        { value: 'ratio', label: 'Ratios' },
        { value: 'unit', label: 'Units' },
        { value: 'rate', label: 'Rates' },
        { value: 'estimate', label: 'Estimation' },
      ] },
      { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 10, max: 600 }
    ]
  }
};

const MATH_TYPES = Object.keys(DRILL_META);
const MATH_STRING_FIELDS = new Set(['family']);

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
  { key: 'timeLimitSec', label: 'Time Limit (sec)', type: 'number', min: 30, max: 300 }
];

const LLM_DRILL_META = {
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
  'reframe': { fields: llmFields(), defaults: { enabled: false, count: 3, timeLimitSec: 180 } }
};

const LLM_TYPES = Object.keys(LLM_DRILL_META);

// Seed state for every LLM drill type so a card's toggle reflects real,
// persistable state. Without this, a type absent from the saved config renders
// as enabled (via the `enabled !== false` convention) but never enters
// `llmDrillTypes`, so Save would omit it and the launcher — which only
// enumerates persisted keys — would never surface it in a session.
//
// A type PRESENT in the saved config keeps the launcher's enabled-by-presence
// convention: an entry with no `enabled` field is active (`enabled !== false`),
// so we must NOT let the opt-in default silently flip it off on the next save —
// we overlay the count/timeLimit defaults only to fill empty inputs and resolve
// `enabled` to the same boolean the launcher would compute. A type ABSENT from
// the saved config uses its `defaults.enabled` (the 9 newly-exposed drills are
// opt-in / disabled; the 5 legacy drills, always present via the server's
// DEFAULT_CONFIG, are enabled).
function seedLlmDrillTypes(saved) {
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
// server/lib/post/postValidation.js. `defaults` mirror the server DEFAULT_CONFIG so
// the launcher and generators agree.
//
// No Time Limit field here (unlike the math/LLM drill meta above) — cognitive
// drills are self-paced/stimulus-driven and never enforce a countdown (see
// PostCognitiveDrillRunner.jsx). A `timeLimitSec` knob was previously
// surfaced/validated for these drills without ever being consumed, which
// promised behavior that didn't happen (issue #2008).
const pairBounds = (type, side) => ({ min: COGNITIVE_PAIR_CONSTRAINTS[type][side].min, max: COGNITIVE_PAIR_CONSTRAINTS[type][side].max });

const COGNITIVE_DRILL_META = {
  'n-back': {
    // `progressive: true` marks a laddered drill (ProgressiveBadge + toggle
    // render). `ladderFields` are the knobs the ladder actually drives per rung
    // (server/lib/post/postProgression.js COGNITIVE_LADDERS) — ONLY these are hidden
    // while progressive is on. Fields NOT in `ladderFields` (n-back `length`,
    // digit-span `showMs`) aren't ladder-managed, so they stay visible + editable
    // even under progressive and are honestly forwarded to the drill.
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
      { key: 'direction', label: 'Direction', type: 'select', options: [
        { value: 'forward', label: 'Forward' },
        { value: 'backward', label: 'Backward' },
      ] },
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
      { key: 'rotationComplexity', label: 'Rotation Range', type: 'select', options: [
        { value: 1, label: '90° only' },
        { value: 2, label: '90–180°' },
        { value: 3, label: 'Any rotation' },
      ] },
      { key: 'optionCount', label: 'Answer Options', type: 'number', min: 2, max: 4 },
    ],
    defaults: { enabled: true, progressive: true, count: 8, rotationComplexity: 3, optionCount: 4 },
  },
  'reaction-time': {
    fields: [
      { key: 'mode', label: 'Mode', type: 'select', options: [
        { value: 'simple', label: 'Simple' },
        { value: 'choice', label: 'Choice' },
      ] },
      { key: 'count', label: 'Trials', type: 'number', min: 5, max: 40 },
      { key: 'minDelayMs', label: 'Min Delay (ms)', type: 'number', ...pairBounds('reaction-time', 'low') },
      { key: 'maxDelayMs', label: 'Max Delay (ms)', type: 'number', ...pairBounds('reaction-time', 'high') },
      // Only meaningful in Choice mode (the generator ignores it for Simple),
      // but shown unconditionally — DrillCard has no per-field conditional
      // visibility and this mirrors how other fields already behave.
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
      { key: 'lureSimilarity', label: 'Lure Similarity', type: 'select', options: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
      ] },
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

const COGNITIVE_TYPES = Object.keys(COGNITIVE_DRILL_META);

// String-valued cognitive config keys must NOT be coerced to Number on edit.
const COGNITIVE_STRING_FIELDS = new Set(['direction', 'mode', 'lureSimilarity']);

// Seed every cognitive drill type so a card's toggle reflects real, persistable
// state — same enabled-by-presence convention as seedLlmDrillTypes.
function seedCognitiveDrillTypes(saved) {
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
const LLM_DRILL_GROUPS = [
  { key: 'wordplay', label: 'Wordplay', types: ['pun-wordplay', 'word-association', 'compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist'] },
  { key: 'verbal', label: 'Verbal Agility', types: ['story-recall', 'verbal-fluency', 'wit-comeback'] },
  { key: 'imagination', label: 'Imagination', types: ['what-if', 'alternative-uses', 'story-prompt', 'invention-pitch', 'reframe'] }
];

const CARD_GRID = 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4';

// Batch-set `enabled` across a domain's drill-type map, preserving every other
// per-type field (count, timeLimitSec, etc). Used by both presets and the
// per-group "Enable all / Disable all" buttons.
function setEnabledMap(current, allTypes, enabledTypes) {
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
const PRESETS = [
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

function AdaptiveBadge({ info }) {
  const status = describeAdaptive(info);
  if (!status) return null;
  const Icon = status.tone === 'up' ? TrendingUp : status.tone === 'down' ? TrendingDown : Minus;
  const color = status.tone === 'up' ? 'text-port-success' : status.tone === 'down' ? 'text-port-warning' : 'text-gray-500';
  return (
    <div className={`mt-3 flex items-center gap-1.5 text-xs ${color}`}>
      <Icon size={12} className="shrink-0" />
      <span>{status.text}</span>
    </div>
  );
}

// Compact ladder status for a progressive drill: current rung, mastery dots for
// every rung, and the accuracy (+ optional speed) gate that unlocks the next
// one. Shared by multiplication (speed-gated) and the cognitive ladders
// (accuracy-only); `managedLabel` names the manual knob(s) the ladder overrides.
function ProgressiveBadge({ info, speedGated = false, managedLabel = 'Manual knobs' }) {
  if (!info || !Array.isArray(info.levels)) return null;
  const pct = Math.round((info.thresholds?.targetAccuracy ?? 0.9) * 100);
  const current = info.levels.find(level => level.level === info.level) || {};
  const minSamples = info.thresholds?.minSamples ?? 0;
  const gateParts = [
    `${current.samples || 0}/${minSamples} qualifying runs`,
    `${Math.round((current.accuracy || 0) * 100)}%/${pct}% accuracy`,
  ];
  if (info.thresholds?.minCompletion != null) {
    gateParts.push(`${Math.round((current.completion || 0) * 100)}% avg completion`);
    if (current.incompleteSamples > 0) gateParts.push(`${current.incompleteSamples} incomplete excluded`);
  }
  if (current.targetMs != null) {
    gateParts.push(`${current.avgResponseMs > 0 ? (current.avgResponseMs / 1000).toFixed(1) + 's' : '—'}/${(current.targetMs / 1000).toFixed(1)}s speed`);
  }
  const hasSpeedGate = speedGated || current.targetMs != null;
  return (
    <div className="mt-3 space-y-1.5">
      <div className="flex items-center gap-1.5 text-xs text-port-accent">
        <TrendingUp size={12} className="shrink-0" />
        <span>
          Level {info.level + 1} of {info.levels.length} · {info.label}
          {info.atHardest && info.currentMastered ? ' (mastered)' : ''}
        </span>
      </div>
      <div className="flex items-center gap-1" aria-hidden="true">
        {info.levels.map(l => (
          <span
            key={l.level}
            title={`${l.label}${l.mastered ? ' — mastered' : l.level === info.level ? ' — current' : ''}`}
            className={`h-1.5 flex-1 rounded-full ${
              l.mastered ? 'bg-port-success' : l.level === info.level ? 'bg-port-accent' : 'bg-port-border'
            }`}
          />
        ))}
      </div>
      <p className="text-xs text-gray-500">
        {gateParts.join(' · ')}. Advances after {hasSpeedGate ? `≥${pct}% accuracy and the speed target` : `sustained ≥${pct}% accuracy`} at this exact rung. {managedLabel} {managedLabel.endsWith('s') ? 'are' : 'is'} ignored while progressive is on.
      </p>
    </div>
  );
}

// Per-group "Enable all / Disable all" — a lighter-weight bulk action than the
// top-level presets, scoped to one domain's own card grid.
function GroupBulkToggle({ groupLabel, onEnableAll, onDisableAll }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <button
        type="button"
        onClick={onEnableAll}
        className="text-port-accent hover:underline"
        aria-label={`Enable all ${groupLabel}`}
      >
        Enable all
      </button>
      <span className="text-gray-600">/</span>
      <button
        type="button"
        onClick={onDisableAll}
        className="text-gray-400 hover:underline"
        aria-label={`Disable all ${groupLabel}`}
      >
        Disable all
      </button>
    </div>
  );
}

function DrillCard({ type, meta, drillConfig, enabled, accent, onToggle, onUpdateField, adaptiveInfo, progressive, onToggleProgressive, progressInfo, managedFieldKeys = [], speedGated = false, managedLabel = 'Manual knobs', onPreviewHowItWorks, fieldErrors = [] }) {
  // Label and description both come from the shared registries in constants.js —
  // the per-module META objects carry only the knobs, so a drill rename is one edit.
  const label = DRILL_LABELS[type];
  const supportsProgressive = typeof progressive === 'boolean';
  // Fields the ladder drives (hidden while progressive is on; shown in manual
  // mode). Multiplication hides only Max Digits; a cognitive drill hides every
  // difficulty knob (incl. the newly-exposed stimulusMs/showMs).
  const managed = new Set(managedFieldKeys);
  const hideManaged = supportsProgressive && progressive;
  const activeBorder = accent === 'accent-2' ? 'border-port-accent-2/30' : 'border-port-border';
  const toggleBg = accent === 'accent-2' ? 'bg-port-accent-2' : 'bg-port-accent';
  return (
    <div className={`bg-port-card border rounded-lg p-4 transition-colors ${
      enabled ? activeBorder : 'border-port-border/50'
    }`}>
      <div className="flex items-center justify-between gap-3 mb-3">
        <div>
          <h3 className="text-white font-medium">{label}</h3>
          <p className="text-gray-500 text-xs">{DRILL_DESCRIPTIONS[type]}</p>
          {/* Outside the `enabled &&` blocks on purpose: previewing the rules is
              how you decide whether to switch a drill ON (issue #4732). */}
          {onPreviewHowItWorks && <CognitiveDrillHowItWorksButton type={type} onClick={onPreviewHowItWorks} />}
        </div>
        <ToggleSwitch size="sm" enabled={enabled} onChange={onToggle} ariaLabel={label} activeColor={toggleBg} />
      </div>

      {enabled && supportsProgressive && (
        <div className="flex items-center justify-between mb-3 py-2 px-3 bg-port-bg/50 rounded">
          <div>
            <span className="text-sm text-white">Progressive difficulty</span>
            <p className="text-xs text-gray-500">Difficulty rises only after exact-rung mastery.</p>
          </div>
          <ToggleSwitch size="sm" enabled={progressive} onChange={onToggleProgressive} ariaLabel={`Progressive difficulty — ${label}`} activeColor={toggleBg} />
        </div>
      )}

      {enabled && (
        <div className="grid grid-cols-2 gap-3">
          {meta.fields.filter(field => !(hideManaged && managed.has(field.key))).map(field => (
            <FormField key={field.key} label={field.label} labelClassName="text-xs text-gray-500 mb-1 block">
              {field.type === 'select' ? (
                <select
                  value={drillConfig[field.key] ?? field.options?.[0]?.value ?? ''}
                  onChange={e => onUpdateField(field.key, e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white focus:border-port-accent focus:outline-none"
                >
                  {(field.options || []).map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  min={COGNITIVE_PAIR_CONSTRAINTS[type]?.high.key === field.key ? dependentMin(type, drillConfig) : field.min}
                  max={field.max}
                  aria-invalid={fieldErrors.some(e => e.field === field.key) || undefined}
                  value={drillConfig[field.key] ?? ''}
                  onChange={e => onUpdateField(field.key, e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white focus:border-port-accent focus:outline-none"
                />
              )}
            </FormField>
          ))}
        </div>
      )}

      {fieldErrors.map(e => (
        <p key={e.field} role="alert" className="text-xs text-port-error mt-2">{e.message}</p>
      ))}

      {enabled && supportsProgressive && progressive && <ProgressiveBadge info={progressInfo} speedGated={speedGated} managedLabel={managedLabel} />}
      {enabled && !(supportsProgressive && progressive) && <AdaptiveBadge info={adaptiveInfo} />}
    </div>
  );
}

export default function PostDrillConfig({ config, onSaved, onBack }) {
  const [drillTypes, setDrillTypes] = useState(
    () => config?.mentalMath?.drillTypes || {}
  );
  const [llmDrillTypes, setLlmDrillTypes] = useState(
    () => seedLlmDrillTypes(config?.llmDrills?.drillTypes)
  );
  const [llmEnabled, setLlmEnabled] = useState(
    () => config?.llmDrills?.enabled !== false
  );
  const [llmProviderId, setLlmProviderId] = useState(
    () => config?.llmDrills?.providerId || ''
  );
  const [llmModel, setLlmModel] = useState(
    () => config?.llmDrills?.model || ''
  );
  const [cognitiveDrillTypes, setCognitiveDrillTypes] = useState(
    () => seedCognitiveDrillTypes(config?.cognitive?.drillTypes)
  );
  const [cognitiveEnabled, setCognitiveEnabled] = useState(
    () => config?.cognitive?.enabled !== false
  );
  const [adaptiveEnabled, setAdaptiveEnabled] = useState(
    () => config?.adaptive?.enabled === true
  );
  const [adaptivePreview, setAdaptivePreview] = useState(null);
  const [multiplicationProgress, setMultiplicationProgress] = useState(null);
  const [powersProgress, setPowersProgress] = useState(null);
  const [cognitiveProgress, setCognitiveProgress] = useState(null);
  // Drill type whose how-to card is open in the preview modal (issue #4732), or
  // null. Held as the type alone — the drill payload is rebuilt from the CURRENT
  // draft config on render, so editing `n` and reopening shows the new lag.
  const [howItWorksType, setHowItWorksType] = useState(null);
  // Opt-in daily reminder — off by default; see server/services/meatspace/meatspacePostReminder.js.
  const [reminderEnabled, setReminderEnabled] = useState(
    () => config?.reminder?.enabled === true
  );
  const [reminderTime, setReminderTime] = useState(
    () => config?.reminder?.time || '09:00'
  );
  // Practice goals (issue #2100) — all optional; clearing a field clears that
  // goal. Seeded from saved config; the launcher/widget render progress vs these.
  const [goals, setGoals] = useState(() => ({ ...(config?.goals || {}) }));
  // Which modules a Full/Quick COMPOSED session draws from (issue #2100). The
  // default (mental-math + cognitive + learn) excludes Memory and LLM drills. Memory is
  // a deliberate composition opt-in; AI drills are never auto-run without
  // provider-cost consent — check "Wit & Memory" to opt them in.
  const [sessionModules, setSessionModules] = useState(
    () => Array.isArray(config?.sessionModules) ? config.sessionModules : ['mental-math', 'cognitive', 'learn']
  );
  const [providers, setProviders] = useState([]);
  const [memoryItemsState, setMemoryItemsState] = useState({ status: 'loading', items: [] });
  const [saving, setSaving] = useState(false);

  const setGoalField = (key, raw) => setGoals(prev => {
    const next = { ...prev };
    let n = parseInt(raw, 10);
    if (raw === '' || Number.isNaN(n)) { delete next[key]; return next; }
    // Clamp into the schema's range so Save can't 400 on an out-of-bounds value.
    const def = GOAL_DEFS.find(d => d.key === key);
    n = Math.max(1, Math.min(def?.max ?? n, n));
    next[key] = n;
    return next;
  });
  const toggleModule = (m) => setSessionModules(prev => (
    prev.includes(m) ? prev.filter(x => x !== m) : [...prev, m]
  ));

  useEffect(() => {
    getProviders({ silent: true }).then(p => setProviders((p?.providers || []).filter(enabledApiProviderFilter))).catch(err => console.warn('⚠️ Failed to load providers: ' + err.message));
    getMemoryItems({ silent: true })
      .then(items => setMemoryItemsState({ status: 'ready', items: Array.isArray(items) ? items : [] }))
      .catch(() => setMemoryItemsState({ status: 'error', items: [] }));
  }, []);

  // Force Memory through the same topic/module/drill/item compatibility chain
  // as the launcher while ignoring its current Session Composition membership:
  // this predicate decides whether that membership may be added in the first place.
  const hasRunnableMemoryDrill = memoryItemsState.status === 'ready'
    && !!composedSessionDrillTypes(
      { ...config, sessionModules: ['memory'] },
      memoryItemsState.items,
    ).memory?.length;

  // Load the effective-difficulty preview when Adaptive is on, so each math card
  // can show what a session would actually use. Reflects saved config + recent
  // performance from the server (not the unsaved form values), so it may lag an
  // edit until Save — the badge is a transparency aid, not a live simulator.
  useEffect(() => {
    if (!adaptiveEnabled) { setAdaptivePreview(null); return; }
    let cancelled = false;
    getPostAdaptivePreview({ silent: true })
      .then(p => { if (!cancelled) setAdaptivePreview(p?.drills || null); })
      .catch(err => console.warn('⚠️ Failed to load adaptive preview: ' + err.message));
    return () => { cancelled = true; };
  }, [adaptiveEnabled]);

  // Progressive multiplication ladder status — mirrors the drill runner's badge
  // so the config page shows the current rung + mastery before a session.
  // Progressive defaults ON (undefined → true), matching the server default.
  const multiplicationProgressive = drillTypes.multiplication?.progressive !== false;
  const powersProgressive = drillTypes.powers?.progressive !== false;
  useEffect(() => {
    if (!multiplicationProgressive) { setMultiplicationProgress(null); return; }
    let cancelled = false;
    getPostMultiplicationProgress({ silent: true })
      .then(p => { if (!cancelled) setMultiplicationProgress(p); })
      .catch(err => console.warn('⚠️ Failed to load multiplication progress: ' + err.message));
    return () => { cancelled = true; };
  }, [multiplicationProgressive]);

  useEffect(() => {
    if (!powersProgressive) { setPowersProgress(null); return; }
    let cancelled = false;
    getPostPowersProgress({ silent: true })
      .then(p => { if (!cancelled) setPowersProgress(p); })
      .catch(err => console.warn('⚠️ Failed to load powers progress: ' + err.message));
    return () => { cancelled = true; };
  }, [powersProgressive]);

  // Progressive cognitive-ladder status (per drill type), same pattern as the
  // multiplication badge. Fetched whenever the cognitive section is on and any
  // cognitive drill is progressive — the badge is a transparency aid, so the
  // saved server state (not the unsaved form) drives it.
  const anyCognitiveProgressive = cognitiveEnabled && COGNITIVE_TYPES.some(
    type => COGNITIVE_DRILL_META[type].progressive && cognitiveDrillTypes[type]?.progressive !== false
  );
  useEffect(() => {
    if (!anyCognitiveProgressive) { setCognitiveProgress(null); return; }
    let cancelled = false;
    getPostCognitiveProgress({ silent: true })
      .then(p => { if (!cancelled) setCognitiveProgress(p || {}); })
      // `{}` on failure, not null: null means "not fetched yet", which would
      // leave the how-to preview waiting on a rung that is never coming.
      .catch(err => {
        console.warn('⚠️ Failed to load cognitive progress: ' + err.message);
        if (!cancelled) setCognitiveProgress({});
      });
    return () => { cancelled = true; };
  }, [anyCognitiveProgressive]);

  function toggleDrill(type) {
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) }
    }));
  }

  function toggleProgressive(type) {
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], progressive: !(prev[type]?.progressive !== false) }
    }));
  }

  function updateField(type, key, value) {
    const coerced = value === '' || value === null || value === undefined
      ? undefined
      : MATH_STRING_FIELDS.has(key) ? value : Number(value);
    setDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced }
    }));
  }

  function toggleLlmDrill(type) {
    setLlmDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) }
    }));
  }

  function updateLlmField(type, key, value) {
    const coerced = value === '' || value === null || value === undefined
      ? undefined
      : Number(value);
    setLlmDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced }
    }));
  }

  function toggleCognitiveDrill(type) {
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], enabled: !(prev[type]?.enabled !== false) }
    }));
  }

  function toggleCognitiveProgressive(type) {
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], progressive: !(prev[type]?.progressive !== false) }
    }));
  }

  function updateCognitiveField(type, key, value) {
    let coerced;
    if (COGNITIVE_STRING_FIELDS.has(key)) {
      coerced = value || undefined;
    } else {
      coerced = value === '' || value === null || value === undefined ? undefined : Number(value);
    }
    setCognitiveDrillTypes(prev => ({
      ...prev,
      [type]: { ...prev[type], [key]: coerced }
    }));
  }

  function applyPreset(id) {
    const preset = PRESETS.find(p => p.id === id);
    if (!preset) return;
    preset.apply({ setDrillTypes, setCognitiveDrillTypes, setCognitiveEnabled, setLlmEnabled });
    toast.success(`Preset "${preset.label}" applied — click Save to persist`);
  }

  function setAllMathEnabled(enabled) {
    setDrillTypes(prev => setEnabledMap(prev, MATH_TYPES, enabled ? new Set(MATH_TYPES) : new Set()));
  }

  function setAllCognitiveEnabled(enabled) {
    setCognitiveDrillTypes(prev => setEnabledMap(prev, COGNITIVE_TYPES, enabled ? new Set(COGNITIVE_TYPES) : new Set()));
    // Bulk-enabling drills in a domain whose section toggle is off (e.g.
    // right after the "Math focus" preset) must also turn the domain on —
    // otherwise the flags flip invisibly and Save persists
    // cognitive.enabled=false, so the launcher still ignores every drill the
    // user just enabled. Disabling all leaves the domain toggle alone (an
    // empty-but-on section is a valid state).
    if (enabled) setCognitiveEnabled(true);
  }

  const executiveControlEnabled = EXECUTIVE_CONTROL_TYPES.every(
    type => cognitiveDrillTypes[type]?.enabled !== false
  );

  function toggleExecutiveControlPack() {
    const nextEnabled = !executiveControlEnabled;
    setCognitiveDrillTypes(prev => {
      const out = { ...prev };
      for (const type of EXECUTIVE_CONTROL_TYPES) {
        out[type] = { ...out[type], enabled: nextEnabled };
      }
      return out;
    });
  }

  // Never bulk-enable LLM drills without a chosen provider — respects the
  // AI-provider consent posture (no silent expansion into a provider the
  // user hasn't picked; issue #2101 explicitly requires a non-empty provider
  // selection here, so the "System Default" sentinel does not satisfy the
  // gate). Disabling never calls a provider, so it's unguarded.
  function setAllLlmEnabled(enabled) {
    if (enabled && !llmProviderId) {
      // Reveal the section (without enabling any drills) so the AI Provider
      // picker the toast points at is actually on screen — it renders inside
      // the {llmEnabled && …} block and every preset turns llmEnabled off.
      setLlmEnabled(true);
      toast.error('Pick an AI provider above before enabling all LLM drills');
      return;
    }
    setLlmDrillTypes(prev => setEnabledMap(prev, LLM_TYPES, enabled ? new Set(LLM_TYPES) : new Set()));
    // Same domain-on rule as cognitive: enabling all LLM drills while the
    // LLM section toggle is off would otherwise persist
    // llmDrills.enabled=false and the launcher would never run them.
    if (enabled) setLlmEnabled(true);
  }

  // Baseline = the payload the form would save as first rendered (re-based after each successful save), so dirty means "Save would change something".
  const savedSnapshotRef = useRef(null);
  if (savedSnapshotRef.current === null) savedSnapshotRef.current = JSON.stringify(buildConfigPayload());
  const isDirty = JSON.stringify(buildConfigPayload()) !== savedSnapshotRef.current;
  const guard = useUnsavedChangesGuard(isDirty && !saving);
  const [confirmingBack, setConfirmingBack] = useState(false);
  const handleBack = () => (isDirty ? setConfirmingBack(true) : onBack());

  const selectedProvider = providers.find(p => p.id === llmProviderId);
  const availableModels = filterSelectableModels(selectedProvider?.models);

  function buildConfigPayload() {
    return {
      mentalMath: { drillTypes },
      adaptive: { enabled: adaptiveEnabled },
      reminder: { enabled: reminderEnabled, time: reminderTime },
      sessionModules,
      // Drop empty/invalid entries; `{}` is a valid patch that clears all goals.
      goals: Object.fromEntries(Object.entries(goals).filter(([, v]) => typeof v === 'number' && v > 0)),
      cognitive: {
        enabled: cognitiveEnabled,
        drillTypes: cognitiveDrillTypes
      },
      llmDrills: {
        enabled: llmEnabled,
        providerId: llmProviderId || null,
        model: llmModel || null,
        drillTypes: llmDrillTypes
      }
    };
  }

  async function handleSave() {
    const pairError = Object.entries(cognitiveDrillTypes).flatMap(([type, cfg]) => validateCognitivePair(type, cfg))[0];
    if (pairError) {
      toast.error(pairError.message);
      return;
    }
    setSaving(true);
    const payload = buildConfigPayload();
    const updated = await updatePostConfig(payload).catch(() => {
      setSaving(false);
      return null;
    });
    if (!updated) return;
    toast.success(`${WORKSPACES.brainTraining.label} config saved`);
    savedSnapshotRef.current = JSON.stringify(payload);
    setSaving(false);
    onSaved(updated);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button aria-label="Back" onClick={handleBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
            <ArrowLeft size={20} />
          </button>
          <h2 className="text-xl font-bold text-white">Drill Configuration</h2>
        </div>
        <div className="flex items-center gap-3">
          {isDirty && <span className="text-xs text-port-warning">Unsaved changes</span>}
          <button
            onClick={handleSave}
            disabled={saving}
            className="port-btn port-btn-primary flex gap-1.5"
          >
            <Save size={14} />
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>

      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved drill configuration changes?"
        label="Discard unsaved drill configuration changes"
        onDiscard={guard.proceed}
      />
      {confirmingBack && isDirty && (
        <InlineConfirmRow
          variant="separator"
          tone="warning"
          question="Discard your unsaved drill configuration changes?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={onBack}
          onCancel={() => setConfirmingBack(false)}
          aria-label="Discard unsaved drill configuration changes"
        />
      )}

      {/* Presets — batch-set flags across domains; a subsequent Save persists them */}
      <div className="flex flex-wrap items-center gap-2 p-3 bg-port-card border border-port-border rounded-lg">
        <span className="text-xs text-gray-500 uppercase tracking-wider mr-1">Presets</span>
        {PRESETS.map(preset => (
          <button
            key={preset.id}
            type="button"
            onClick={() => applyPreset(preset.id)}
            className="px-3 py-1.5 pointer-coarse:min-h-11 text-xs font-medium text-white bg-port-bg border border-port-border rounded-full hover:border-port-accent transition-colors"
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Daily Reminder Section — opt-in, off by default; no LLM calls */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell size={16} className="text-port-accent" />
            <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Daily Reminder</h3>
          </div>
          <ToggleSwitch size="sm" enabled={reminderEnabled} onChange={() => setReminderEnabled(v => !v)} ariaLabel="Daily reminder" activeColor={'bg-port-accent'} />
        </div>
        <p className="text-xs text-gray-500">
          Off by default. When enabled, you'll get an in-app nudge at the chosen time if today's {WORKSPACES.brainTraining.label} is still incomplete — nothing fires once you've done a session, and no AI calls are involved.
        </p>
        {reminderEnabled && (
          <div>
            <label htmlFor="postReminderTime" className="block text-xs text-gray-400 mb-1">
              Remind me at
            </label>
            <input
              id="postReminderTime"
              type="time"
              value={reminderTime}
              onChange={e => setReminderTime(e.target.value)}
              className="bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white focus:border-port-accent focus:outline-none"
            />
          </div>
        )}
      </div>

      {/* Goals Section — optional practice targets (issue #2100). Leave a field
          blank to leave that goal unset; the launcher/widget only show goals
          with a value. */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center gap-2">
          <Target size={16} className="text-port-accent" />
          <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Goals</h3>
        </div>
        <p className="text-xs text-gray-500">
          Optional. Set a target and the launcher and {WORKSPACES.brainTraining.widgetTitle} widget show your progress toward it. Leave blank to hide a goal.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {GOAL_DEFS.map(def => (
            <div key={def.key}>
              <label htmlFor={`goal-${def.key}`} className="block text-xs text-gray-400 mb-1">
                {def.label}{def.unit ? ` (${def.unit})` : ''}
              </label>
              <input
                id={`goal-${def.key}`}
                type="number"
                min="1"
                max={def.max}
                inputMode="numeric"
                value={goals[def.key] ?? ''}
                onChange={e => setGoalField(def.key, e.target.value)}
                placeholder="—"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white placeholder-gray-600 focus:border-port-accent focus:outline-none"
              />
            </div>
          ))}
        </div>
      </div>

      {/* Session Composition — which modules a Full/Quick composed session draws
          from (issue #2100). LLM drills are excluded by default so they never
          run without provider-cost consent; check "Wit & Memory (AI)" to opt in. */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center gap-2">
          <Layers size={16} className="text-port-accent" />
          <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Session Composition</h3>
        </div>
        <p className="text-xs text-gray-500">
          Which modules a Full {WORKSPACES.brainTraining.label} or Quick session mixes together. AI (LLM) drills are off by default so they never run without your say-so — enable them here to include them in composed sessions.
        </p>
        <div className="flex flex-wrap gap-2">
          {SESSION_MODULE_OPTIONS.map(opt => {
            const on = sessionModules.includes(opt.id);
            const memoryUnavailable = opt.id === 'memory' && !hasRunnableMemoryDrill;
            const unavailableReason = memoryItemsState.status === 'loading'
              ? 'Checking memory items…'
              : memoryItemsState.status === 'error'
                ? 'Memory items could not be loaded.'
                : 'Enable Memory, a runnable drill, and an item in Practice Plan first.';
            return (
              <div key={opt.id} className="flex flex-col gap-1">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={memoryUnavailable && !on}
                  onClick={() => toggleModule(opt.id)}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors ${
                    on
                      ? 'bg-port-accent/20 text-port-accent border-port-accent/50'
                      : 'bg-port-bg text-gray-400 border-port-border hover:text-white'
                  } disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-gray-400`}
                >
                  {opt.label}
                </button>
                {memoryUnavailable && <span className="max-w-48 text-xs text-gray-500">{unavailableReason}</span>}
              </div>
            );
          })}
        </div>
      </div>

      {/* Mental Math Section */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Mental Math</h3>
            <GroupBulkToggle
              groupLabel="Mental Math drills"
              onEnableAll={() => setAllMathEnabled(true)}
              onDisableAll={() => setAllMathEnabled(false)}
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">Adaptive difficulty</span>
            <ToggleSwitch size="sm" enabled={adaptiveEnabled} onChange={() => setAdaptiveEnabled(v => !v)} ariaLabel="Adaptive difficulty" activeColor={'bg-port-accent'} />
          </div>
        </div>
        {adaptiveEnabled && (
          <p className="text-xs text-gray-500">
            Math drills auto-adjust from your recent scores — high accuracy raises difficulty, repeated misses ease it, within safe bounds. Manual values below are the starting point.
          </p>
        )}
        <div className={CARD_GRID}>
          {Object.entries(DRILL_META).map(([type, meta]) => {
            const drillConfig = drillTypes[type] || {};
            const isMultiplication = type === 'multiplication';
            const isPowers = type === 'powers';
            const isProgressive = isMultiplication || isPowers;
            return (
              <DrillCard
                key={type}
                type={type}
                meta={meta}
                drillConfig={drillConfig}
                enabled={drillConfig.enabled !== false}
                accent="accent"
                onToggle={() => toggleDrill(type)}
                onUpdateField={(key, value) => updateField(type, key, value)}
                adaptiveInfo={adaptiveEnabled ? adaptivePreview?.[type] : null}
                progressive={isProgressive ? (isMultiplication ? multiplicationProgressive : powersProgressive) : undefined}
                onToggleProgressive={isProgressive ? () => toggleProgressive(type) : undefined}
                progressInfo={isMultiplication ? multiplicationProgress : (isPowers ? powersProgress : null)}
                managedFieldKeys={isMultiplication ? ['maxDigits'] : (isPowers ? ['maxExponent'] : [])}
                speedGated={isProgressive}
                managedLabel={isMultiplication ? 'Max Digits' : 'Max Exponent'}
              />
            );
          })}
        </div>
      </div>

      {/* Cognitive Drills Section (deterministic — no provider) */}
      <div className="flex items-center justify-between pt-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Brain size={16} className="text-rose-400" />
            <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Cognitive (deterministic)</h3>
          </div>
          <GroupBulkToggle
            groupLabel="Cognitive drills"
            onEnableAll={() => setAllCognitiveEnabled(true)}
            onDisableAll={() => setAllCognitiveEnabled(false)}
          />
        </div>
        <ToggleSwitch size="sm" enabled={cognitiveEnabled} onChange={() => setCognitiveEnabled(!cognitiveEnabled)} ariaLabel="Cognitive drills" activeColor="bg-port-error" />
      </div>

      {cognitiveEnabled && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 p-3 bg-port-card border border-port-border rounded-lg">
            <div>
              <span className="text-sm font-medium text-port-text">Executive-control pack (optional)</span>
              <p className="text-xs text-port-text-muted">
                Opt-in drills for Task Switching, Go/No-Go, and Flanker. Off by default so existing sessions stay the same length.
              </p>
            </div>
            <ToggleSwitch
              size="sm"
              enabled={executiveControlEnabled}
              onChange={toggleExecutiveControlPack}
              ariaLabel="Executive-control pack"
              activeColor="bg-port-error"
            />
          </div>
          <div className={CARD_GRID}>
            {Object.entries(COGNITIVE_DRILL_META).map(([type, meta]) => {
              const drillConfig = cognitiveDrillTypes[type] || {};
              // Laddered cognitive drills expose a Progressive toggle + rung badge
              // (reaction-time has no ladder). When on, every difficulty knob is
              // ladder-managed and hidden (issue #2095).
              const supportsProgressive = meta.progressive === true;
              const progressive = supportsProgressive ? drillConfig.progressive !== false : undefined;
              return (
                <DrillCard
                  key={type}
                  type={type}
                  meta={meta}
                  drillConfig={drillConfig}
                  enabled={drillConfig.enabled !== false}
                  accent="accent"
                  onToggle={() => toggleCognitiveDrill(type)}
                  onUpdateField={(key, value) => updateCognitiveField(type, key, value)}
                  progressive={progressive}
                  onToggleProgressive={supportsProgressive ? () => toggleCognitiveProgressive(type) : undefined}
                  progressInfo={supportsProgressive ? cognitiveProgress?.[type] : null}
                  managedFieldKeys={supportsProgressive ? (meta.ladderFields || []) : []}
                  speedGated={false}
                  managedLabel="The difficulty knobs"
                  onPreviewHowItWorks={() => setHowItWorksType(type)}
                  fieldErrors={validateCognitivePair(type, drillConfig)}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* The card must teach the rules of the drill that will ACTUALLY run: while
          a laddered drill is progressive (the default), the server overrides the
          manual knobs with the rung's config, so a stored `n: 2` would otherwise
          describe a 3-back run — and digit-span would say "in order" for a rung
          that is backward recall. Built at render, not at click, so editing a
          knob and reopening shows the new value. */}
      <CognitiveDrillTutorialPreview
        type={howItWorksType}
        drillConfig={howItWorksType ? cognitiveDrillTypes[howItWorksType] : null}
        cognitiveProgress={cognitiveProgress}
        onClose={() => setHowItWorksType(null)}
      />

      {/* LLM Drills Section */}
      <div className="flex items-center justify-between pt-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Brain size={16} className="text-port-accent-2" />
            <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider">Wit &amp; Memory (LLM)</h3>
          </div>
          <GroupBulkToggle
            groupLabel="LLM drills"
            onEnableAll={() => setAllLlmEnabled(true)}
            onDisableAll={() => setAllLlmEnabled(false)}
          />
        </div>
        <ToggleSwitch size="sm" enabled={llmEnabled} onChange={() => setLlmEnabled(!llmEnabled)} ariaLabel="Wit & Memory (LLM) drills" activeColor={'bg-port-accent-2'} />
      </div>

      {llmEnabled && (
        <div className="space-y-6">
          {/* Provider & Model Selection */}
          <div className="bg-port-card border border-port-accent-2/30 rounded-lg p-4">
            <h4 className="text-sm font-medium text-gray-400 mb-3">AI Provider</h4>
            <ProviderModelSelector
              label="Provider"
              providers={providers}
              composeMethods={['api']}
              selectedProviderId={llmProviderId}
              selectedModel={llmModel}
              availableModels={availableModels}
              onProviderChange={(id) => { setLlmProviderId(id); setLlmModel(''); }}
              onModelChange={setLlmModel}
              emptyProviderOption="System Default"
              emptyModelOption="Provider Default"
              alwaysShowModel
            />
          </div>

          {/* LLM Drill Cards grouped by domain */}
          {LLM_DRILL_GROUPS.map(group => (
            <div key={group.key} className="space-y-3">
              <h4 className="text-sm font-medium text-gray-500 uppercase tracking-wider">{group.label}</h4>
              <div className={CARD_GRID}>
                {group.types.map(type => {
                  const meta = LLM_DRILL_META[type];
                  const drillConfig = llmDrillTypes[type] || {};
                  return (
                    <DrillCard
                      key={type}
                      type={type}
                      meta={meta}
                      drillConfig={drillConfig}
                      enabled={drillConfig.enabled !== false}
                      accent="accent-2"
                      onToggle={() => toggleLlmDrill(type)}
                      onUpdateField={(key, value) => updateLlmField(type, key, value)}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
