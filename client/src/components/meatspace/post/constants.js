// Every LLM-generated drill type. Re-exported from the server's zod-free leaf
// so the client and the server validation schemas share one definition.
export { LLM_DRILL_TYPES } from '../../../../../server/lib/post/postDrillTypes.js';
// All three memory drill types are now fully scored in a POST session (issue
// #2099/#2116): usePostSession.finishDrill uses this to tag the result's
// module as `memory` (not `mental-math`) and preserve memoryItemId so the
// server's schedule/mastery advancement fires. Re-exported from the server's
// POST_SUPPORTED_MEMORY_TYPES (server/lib/post/postDrillTypes.js) under its
// established client name.
export { POST_SUPPORTED_MEMORY_TYPES as MEMORY_DRILL_TYPES } from '../../../../../server/lib/post/postDrillTypes.js';
// Recall practice on the user's own Learn cards.
export { LEARN_DRILL_TYPES } from '../../../../../server/lib/post/postDrillTypes.js';
// Deterministic cognitive drills (no LLM), backed by generators in
// server/services/meatspace/meatspacePostCognitive.js.
export { COGNITIVE_DRILL_TYPES, EXECUTIVE_CONTROL_TYPES } from '../../../../../server/lib/post/postDrillTypes.js';

// Cognitive drills that have a progressive difficulty ladder — reaction-time is
// the one cognitive drill with no ladder, so its stored config always runs
// as-is. Re-exported from the COGNITIVE_LADDERS keys in
// server/lib/post/postProgression.js. (Imported, not re-exported directly, because
// cognitiveRungPending below reads it too.)
import { fillBlankLines, sequenceStarts } from '../../../../../server/lib/post/postMemoryText.js';
import { COGNITIVE_LADDER_TYPES } from '../../../../../server/lib/post/postProgression.js';
export { COGNITIVE_LADDER_TYPES };

/**
 * Whether this drill's effective config is still UNKNOWN: a laddered drill left
 * progressive (the default) whose rung has not been fetched yet. Anything that
 * DESCRIBES the drill must wait rather than fall back to the stored knobs —
 * rendering those first would state the wrong rule and then silently swap it
 * out from under the reader.
 *
 * `cognitiveProgress` is the whole `getPostCognitiveProgress()` map, using the
 * `null` = not fetched / `{}` = fetched-or-failed sentinel, so a failed fetch
 * degrades to the stored knobs instead of hanging on "resolving" forever.
 */
export function cognitiveRungPending(type, drillConfig, cognitiveProgress) {
  if (!COGNITIVE_LADDER_TYPES.includes(type)) return false;
  if (drillConfig?.progressive === false) return false;
  return cognitiveProgress == null;
}

/**
 * The config a cognitive drill will ACTUALLY run with — not necessarily the one
 * stored in POST config. Mirrors the server's override in `resolveDrillConfig`
 * (server/services/meatspace/meatspacePost.js): while a laddered drill is progressive
 * (the shipped default), the rung's config wins over the manual knobs.
 *
 * This matters for anything that DESCRIBES a drill to the user rather than just
 * labelling it: a default n-back at rung 4 runs 3-back while the stored `n` is
 * still 2, and digit-span flips to backward recall at rung 3 — so a how-to card
 * built from the stored config would teach the wrong rule.
 *
 * `progressInfo` is one type's entry from `getPostCognitiveProgress()`; pass
 * null/undefined when it hasn't loaded (or the type has no ladder) and the
 * stored config is returned unchanged.
 */
export function effectiveCognitiveDrillConfig(drillConfig, progressInfo) {
  const stored = drillConfig || {};
  if (stored.progressive === false) return stored;
  return progressInfo?.config ? { ...stored, ...progressInfo.config } : stored;
}

// Drill types valid elsewhere but not yet wired into the interactive POST
// session drill picker. Multi-blank fill-in-the-blank is now wired end to end,
// so this remains empty until a future generation-only type needs the guard.
export const POST_UNSUPPORTED_DRILL_TYPES = [];

// The server generators have item-shape requirements, shared through
// `postMemoryText.js`; Element Flash is backed by the built-in periodic-table
// item. Keep the launcher and Practice Plan preview from advertising a drill
// that would make generation return null.
function memoryItemSupportsDrill(item, drillType) {
  if (drillType === 'memory-sequence') return sequenceStarts(item?.content?.lines).length > 0;
  if (drillType === 'memory-fill-blank') return fillBlankLines(item?.content?.lines).length > 0;
  if (drillType === 'memory-element-flash') return item?.id === 'elements-song';
  return true;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SPOT_CHECK_MIN_DAYS = 30;
const SPOT_CHECK_MAX_INTERVAL_DAYS = 180;

function resolveSpotCheckIntervalDays(item) {
  const retention = item?.mastery?.retention;
  const scheduleInterval = Number.isFinite(item?.schedule?.intervalDays) && item.schedule.intervalDays > 0
    ? item.schedule.intervalDays
    : 0;
  const completedMs = Date.parse(retention?.spotCheckCompletedAt ?? '');
  const dueMs = Date.parse(retention?.spotCheckAt ?? '');
  const anchorMs = Number.isFinite(completedMs) && Number.isFinite(dueMs) && dueMs > completedMs
    ? completedMs
    : Date.parse(retention?.masteredAt || retention?.attestedAt || '');
  const derivedInterval = Number.isFinite(anchorMs) && Number.isFinite(dueMs) && dueMs > anchorMs
    ? Math.round((dueMs - anchorMs) / DAY_MS)
    : 0;
  return Math.max(SPOT_CHECK_MIN_DAYS, scheduleInterval || derivedInterval || SPOT_CHECK_MIN_DAYS);
}

/**
 * Effective timestamp (ms) when a mastered/attested item's next spot check is
 * due, mirroring server `effectiveSpotCheckAtMs`. Legacy one-time verified
 * items (`spotCheckAt <= spotCheckCompletedAt`) derive their next recurring
 * audit date from `spotCheckCompletedAt` while preserving completed evidence.
 */
export function effectiveSpotCheckAtMs(item) {
  const retention = item?.mastery?.retention;
  if (retention?.status !== 'attested' && retention?.status !== 'mastered') return null;
  const dueMs = Date.parse(retention.spotCheckAt ?? '');
  const completedMs = Date.parse(retention.spotCheckCompletedAt ?? '');
  if (Number.isFinite(dueMs) && (!Number.isFinite(completedMs) || dueMs > completedMs)) {
    return dueMs;
  }
  if (Number.isFinite(completedMs)) {
    const baseDays = resolveSpotCheckIntervalDays(item);
    const nextDays = Math.min(SPOT_CHECK_MAX_INTERVAL_DAYS, Math.round(baseDays * 2));
    return completedMs + nextDays * DAY_MS;
  }
  return null;
}

/** True when a mastered/attested memory item's scheduled spot check is due. */
export function isMemorySpotCheckDue(item, nowMs = Date.now()) {
  const dueMs = effectiveSpotCheckAtMs(item);
  return Number.isFinite(dueMs) && dueMs <= nowMs;
}

/** True when a memory item is due for routine review or a recurring spot check. */
export function isMemoryItemDue(item, nowMs = Date.now()) {
  const retention = item?.mastery?.retention;
  if (retention?.status === 'attested' || retention?.status === 'mastered') {
    return isMemorySpotCheckDue(item, nowMs);
  }
  const nextReview = item?.schedule?.nextReview;
  if (typeof nextReview !== 'string') return true;
  const dueAt = Date.parse(nextReview);
  return Number.isNaN(dueAt) || dueAt <= nowMs;
}

/** Lowest-mastery enabled item that can generate a specific memory drill. */
export function selectMemoryItemForDrill(items, drillType) {
  const compatible = (items || []).filter(item => memoryItemSupportsDrill(item, drillType));
  if (!compatible.length) return null;
  return compatible.reduce((lowest, item) =>
    (item?.mastery?.overallPct ?? 0) < (lowest?.mastery?.overallPct ?? 0) ? item : lowest
  );
}

// The four wordplay drill types with a dedicated standalone trainer
// (WordplayTrainer.jsx) that shares its render+scoring core (WordplayDrillUI.jsx)
// with the in-session runner (PostLlmDrillRunner.jsx) — see issue #2097.
export const WORDPLAY_LLM_DRILL_TYPES = ['compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist'];

// Score (0-100) at or above which an LLM-scored response counts as "correct"
// for training-log purposes. Matches the >=70 "success" color threshold
// already used across POST training UI (WordplayTrainer, PostLlmDrillRunner).
export const LLM_TRAINING_CORRECT_THRESHOLD = 70;

// Count how many scored LLM responses clear the correct threshold. Accepts
// either a `score` field (WordplayTrainer's per-response results array) or an
// `llmScore` field (scoreLlmDrill's server-returned `questions[]`) — the two
// entry points name the scored field differently.
export function countLlmCorrect(scoredResponses = []) {
  return scoredResponses.filter(r => (r?.llmScore ?? r?.score ?? 0) >= LLM_TRAINING_CORRECT_THRESHOLD).length;
}

// ---------------------------------------------------------------------------
// Practice topics (issue #3252)
// ---------------------------------------------------------------------------
// The practice-topic registry and its enablement predicates are the server's
// own (server/lib/post/postTopics.js); only the UI-only presentation lives here, in
// TOPIC_UI below, and `constants.test.js` checks it has a row for every topic.
import {
  POST_TOPICS,
  TOPIC_IDS,
  resolveTopicForDrillType,
  isTopicEnabled,
  isMemoryPracticeEnabled,
  isMemoryItemEnabled,
} from '../../../../../server/lib/post/postTopics.js';

export { POST_TOPICS, TOPIC_IDS, resolveTopicForDrillType, isTopicEnabled, isMemoryPracticeEnabled, isMemoryItemEnabled };

// Per-topic presentation. `timeBudgetSec` is only meaningful for topics that
// compose into a session (it sizes the drill's slice of a 5-minute Quick run);
// Morse carries none because it never composes.
export const TOPIC_UI = {
  math: { icon: 'Calculator', color: 'text-blue-400', bgColor: 'bg-blue-500/20', timeBudgetSec: 60 },
  memory: { icon: 'BookOpen', color: 'text-green-400', bgColor: 'bg-green-500/20', timeBudgetSec: 90 },
  learn: { icon: 'GraduationCap', color: 'text-teal-400', bgColor: 'bg-teal-500/20', timeBudgetSec: 60 },
  wordplay: { icon: 'MessageCircle', color: 'text-purple-400', bgColor: 'bg-purple-500/20', timeBudgetSec: 60 },
  verbal: { icon: 'Mic', color: 'text-amber-400', bgColor: 'bg-amber-500/20', timeBudgetSec: 60 },
  imagination: { icon: 'Sparkles', color: 'text-cyan-400', bgColor: 'bg-cyan-500/20', timeBudgetSec: 60 },
  cognitive: { icon: 'Brain', color: 'text-rose-400', bgColor: 'bg-rose-500/20', timeBudgetSec: 90 },
  morse: { icon: 'Radio', color: 'text-sky-400', bgColor: 'bg-sky-500/20' },
};

// Domain definitions for 5-minute balanced sessions — DERIVED from POST_TOPICS
// so the domain list has exactly one owner. A POST *domain* is a topic that
// reports a coarse module (i.e. can produce a scored POST task); Morse has a
// null module and is therefore not a domain. Generation-only types are filtered
// out here through POST_UNSUPPORTED_DRILL_TYPES.
export const DOMAINS = Object.fromEntries(
  POST_TOPICS
    .filter(t => t.module)
    .map(t => [t.id, {
      label: t.label,
      ...TOPIC_UI[t.id],
      drillTypes: t.drillTypes.filter(dt => !POST_UNSUPPORTED_DRILL_TYPES.includes(dt)),
    }])
);

// Map drill type → domain key
export const DRILL_TO_DOMAIN = {};
for (const [domainKey, domain] of Object.entries(DOMAINS)) {
  for (const dt of domain.drillTypes) {
    DRILL_TO_DOMAIN[dt] = domainKey;
  }
}
// Practice of a memorized text only, never a session drill.
DRILL_TO_DOMAIN['memory-spaced'] = 'memory';

// Coarse module → the config block that carries its per-drill `enabled` flags.
// Mirrors the server's MODULE_CONFIG_KEY (meatspacePost.js), extended with
// `memory` now that it has a real config block (issue #3252).
export const MODULE_CONFIG_KEY = {
  'mental-math': 'mentalMath',
  'llm-drills': 'llmDrills',
  cognitive: 'cognitive',
  memory: 'memory',
  learn: 'learn',
};

// Human label for a coarse module. Several topics share `llm-drills`, so no
// single topic label names it — hence an explicit map rather than deriving from
// the first topic. Shared by Config's Session Composition checkboxes and the
// Practice Plan's group headings so the same module can't be called two
// different things on two screens.
export const MODULE_LABELS = {
  'mental-math': 'Mental Math',
  'llm-drills': 'Wit & Memory (AI)',
  cognitive: 'Cognitive',
  memory: 'Memory',
  learn: 'Learn',
};

/** Whether a coarse module passes the `sessionModules` composition filter. */
function isModuleInSession(config, module) {
  const sm = Array.isArray(config?.sessionModules) ? config.sessionModules : null;
  // null = legacy/absent → all modules allowed; an explicit array (INCLUDING an
  // empty one) is honored as-is.
  return sm === null || sm.includes(module);
}

/**
 * The drill types a Full/Quick composed session would actually run right now,
 * grouped by topic id — the data behind the Practice Plan's "your daily POST
 * will include…" summary (issue #3252).
 *
 * MIRRORS PostSessionLauncher's filter chain, in the same order: topic enabled →
 * `sessionModules` → module `enabled` → per-drill `enabled`. It iterates the
 * SAVED config's `drillTypes` entries (not the registry's full list) for the
 * same reason the launcher does: a drill type absent from the config was never
 * offered by the launcher either, so the preview must not invent it. Math drills
 * are opt-IN (`enabled` truthy) while LLM/cognitive/memory are opt-OUT
 * (`enabled !== false`) — again matching the launcher exactly. When the loaded
 * memory item list is supplied, memory drills also require a compatible enabled
 * item, and drill types the session runner does not expose are always omitted.
 * Learn likewise needs a due card once `learnDueCount` is supplied.
 */
export function composedSessionDrillTypes(config, memoryItems = null, learnDueCount = null) {
  const out = {};
  for (const topic of POST_TOPICS) {
    if (topic.surface !== 'session' || !topic.module) continue;
    if (!isTopicEnabled(config, topic.id)) continue;
    if (!isModuleInSession(config, topic.module)) continue;
    const mod = config?.[MODULE_CONFIG_KEY[topic.module]];
    if (!mod || mod.enabled === false) continue;
    const types = topic.drillTypes.filter((t) => {
      if (POST_UNSUPPORTED_DRILL_TYPES.includes(t)) return false;
      const cfg = mod.drillTypes?.[t];
      if (!cfg) return false;
      const enabled = topic.module === 'mental-math' ? !!cfg.enabled : cfg.enabled !== false;
      if (!enabled) return false;
      if (topic.module === 'learn') return learnDueCount === null || learnDueCount > 0;
      if (topic.module !== 'memory' || !Array.isArray(memoryItems)) return true;
      return memoryItems.some(item => isMemoryItemEnabled(config, item.id) && memoryItemSupportsDrill(item, t));
    });
    if (types.length) out[topic.id] = types;
  }
  return out;
}

/** Cards due across Learn deck summaries. */
export const countDueCards = (decks) => (Array.isArray(decks) ? decks.reduce((sum, deck) => sum + (deck?.dueCount || 0), 0) : 0);

/** Unintroduced cards across Learn deck summaries. */
export const countNewCards = (decks) => (Array.isArray(decks) ? decks.reduce((sum, deck) => sum + (deck?.newCount || 0), 0) : 0);

// Human-readable labels for all drill types
export const DRILL_LABELS = {
  'doubling-chain': 'Doubling Chain',
  'serial-subtraction': 'Serial Subtraction',
  'multiplication': 'Multiplication',
  'powers': 'Powers',
  'estimation': 'Estimation',
  'applied-numeracy': 'Applied Numeracy',
  'word-association': 'Word Association',
  'story-recall': 'Story Recall',
  'verbal-fluency': 'Verbal Fluency',
  'wit-comeback': 'Wit & Comeback',
  'pun-wordplay': 'Pun & Wordplay',
  'compound-chain': 'Compound Chain',
  'bridge-word': 'Bridge Word',
  'double-meaning': 'Double Meaning',
  'idiom-twist': 'Idiom Twist',
  'memory-fill-blank': 'Memory Fill Blank',
  'memory-sequence': 'Memory Sequence',
  'memory-element-flash': 'Element Flash',
  // Standalone flash-card study mode (ElementsSong.jsx). Label only — NOT added
  // to MEMORY_DRILL_TYPES / DOMAINS.memory.drillTypes because it isn't a POST
  // session drill (the server has no memory-element-study generator).
  'memory-element-study': 'Element Study',
  'learn-cards': 'Learn Cards',
  'what-if': 'What If?',
  'alternative-uses': 'Alternative Uses',
  'story-prompt': 'Story Prompt',
  'invention-pitch': 'Invention Pitch',
  'reframe': 'Reframe',
  'n-back': 'N-Back',
  'digit-span': 'Digit Span',
  'stroop': 'Stroop',
  'schulte-table': 'Schulte Table',
  'mental-rotation': 'Mental Rotation',
  'reaction-time': 'Reaction Time',
  'task-switching': 'Task Switching',
  'go-no-go': 'Go / No-Go',
  'flanker': 'Flanker Control',
  // Morse types are owned by the `morse` topic and never compose into a POST
  // session, but they ARE drill types — the Practice Library and the Practice
  // Plan both name them, so they need a label like every other type.
  'morse-copy': 'Morse Copy',
  'morse-head-copy': 'Morse Head Copy',
  'morse-send': 'Morse Send',
};

// One-line "what is this test?" copy for every drill type POST offers — the
// single source shared by Drill Config's cards and the Practice Library
// (`/post/explore`). Before this existed the prose lived only inside
// PostDrillConfig's private meta registries, so a drill the user had never
// enabled had no description anywhere they could browse.
// `practiceCatalog.test.js` asserts one entry per DRILL_LABELS key (and no
// orphan the other way), so a new drill type can't ship label-only.
export const DRILL_DESCRIPTIONS = {
  'doubling-chain': 'Double a number repeatedly',
  'serial-subtraction': 'Subtract a number repeatedly',
  'multiplication': 'Multiply random numbers',
  'powers': 'Calculate base^exponent',
  'estimation': 'Approximate arithmetic results',
  'applied-numeracy': 'Everyday percentages, ratios, units, rates, and estimation',
  'word-association': 'Associate freely with given words — trains lateral thinking',
  'story-recall': 'Read a paragraph, then answer questions from memory',
  'verbal-fluency': 'Name as many items in a category as possible',
  'wit-comeback': 'Craft witty responses to scenarios — trains verbal agility',
  'pun-wordplay': 'Create puns and wordplay on given topics',
  'compound-chain': 'Chain compound words/phrases from a seed word',
  'bridge-word': 'Find a word that links two others',
  'double-meaning': 'Exploit words with two meanings',
  'idiom-twist': 'Twist familiar idioms into new phrases',
  'memory-fill-blank': 'Fill missing words in partially shown lines of a text you are memorizing',
  'memory-sequence': 'Given a line, type what comes next',
  'memory-element-flash': 'Name elements from symbols or vice versa',
  'memory-element-study': 'Study element name ↔ symbol pairings',
  'learn-cards': 'Recall the answers to your own cards on expanding intervals',
  'what-if': 'Explore creative hypothetical scenarios',
  'alternative-uses': 'List unconventional uses for everyday objects',
  'story-prompt': 'Spin a short story from a creative prompt',
  'invention-pitch': 'Pitch inventions that solve quirky problems',
  'reframe': 'Reframe a frustrating situation positively or humorously',
  'n-back': 'Signal when a letter matches the one N steps back — working memory',
  'digit-span': 'Recall a shown digit sequence forward or backward',
  'stroop': 'Name the ink color of a color-word — attention & inhibition',
  'schulte-table': 'Scan a shuffled grid and tap 1, 2, 3... in order — visual attention & speed',
  'mental-rotation': 'Pick the shape that’s the same, just rotated — spatial reasoning',
  'reaction-time': 'React the instant a stimulus appears — processing speed baseline',
  'task-switching': 'Apply the currently cued rule — focused practice for switching between explicit classifications',
  'go-no-go': 'Respond to go signals and withhold to lures — focused response-inhibition practice',
  'flanker': 'Report the center arrow while ignoring surrounding arrows — narrow interference-control practice',
  'morse-copy': 'Listen to Morse, type what you hear',
  'morse-head-copy': 'Audio-only — no on-screen code hints or cheat sheet',
  'morse-send': 'Hold spacebar (or tap) to key dits & dahs',
};

// Drill types that ALSO have a dedicated standalone trainer route, so the
// Practice Library can offer "practice this one now" instead of only telling
// the user which session it composes into. Keyed by drill type; the value is
// the same deep link the recommendation engine hands back for that drill.
export const DRILL_PRACTICE_LINKS = {
  'compound-chain': '/post/wordplay/compound-chain',
  'bridge-word': '/post/wordplay/bridge-word',
  'double-meaning': '/post/wordplay/double-meaning',
  'idiom-twist': '/post/wordplay/idiom-twist',
  'memory-element-flash': '/post/memory/elements/element-flash',
  'memory-element-study': '/post/memory/elements/element-study',
  'learn-cards': '/post/learn',
  'morse-copy': '/post/morse/copy',
  'morse-head-copy': '/post/morse/head-copy',
  'morse-send': '/post/morse/send',
};

const APPLIED_NUMERACY_ANSWER_PATTERN = /^(-?(?:\d+\s*\/\s*-?\d+|(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+))\s*([a-zA-Z]+)?$/;

function parseAppliedNumeracyInput(value, question) {
  const text = String(value ?? '').trim();
  const match = text.match(APPLIED_NUMERACY_ANSWER_PATTERN);
  if (!match) return null;
  const fraction = match[1].match(/^(-?\d+)\s*\/\s*(-?\d+)$/);
  const numeric = fraction
    ? Number(fraction[1]) / Number(fraction[2])
    : Number(match[1].replaceAll(',', ''));
  if (!Number.isFinite(numeric) || (fraction && Number(fraction[2]) === 0)) return null;
  const suppliedUnit = match[2]?.toLowerCase() || null;
  const unit = suppliedUnit ? (question.unitAliases?.[suppliedUnit] || suppliedUnit) : null;
  return { numeric, unit };
}

// The client provides immediate training feedback from public generated metadata;
// submitPostSession always reconstructs the seeded question server-side.
export function appliedNumeracyAnswerCorrect(value, question = {}) {
  const parsed = parseAppliedNumeracyInput(value, question);
  if (!parsed) return false;
  let expected = question.expected;
  let actual = parsed.numeric;
  // Mirrors correctAppliedAnswer in server/lib/post/postAppliedNumeracy.js: a bare
  // number is read as the unit the prompt asked for, a different compatible unit
  // converts, and a trailing noun on a unitless question is ignored.
  if (question.unit) {
    const suppliedFactor = question.unitOptions?.[parsed.unit ?? question.unit];
    const expectedFactor = question.unitOptions?.[question.unit];
    if (!suppliedFactor || !expectedFactor) return false;
    actual *= suppliedFactor;
    expected *= expectedFactor;
  }
  const tolerance = question.tolerance || {};
  const margin = Math.max(tolerance.absolute || 0, Math.abs(expected) * (tolerance.relative || 0));
  return Math.abs(actual - expected) <= margin + 1e-9;
}

// Human-readable label for a domain key. `other` collects drills whose type
// isn't mapped to a DOMAINS bucket (e.g. legacy/removed drill types).
export const domainLabel = (key) => (key === 'other' ? 'Other' : DOMAINS[key]?.label || key);

// Derive per-domain averages from getPostStats().byDrill, which is keyed
// `${task.module}:${task.type}`. task.module is COARSE (`mental-math`,
// `llm-drills`, `memory`) so the real fine-grained domain must come from the
// drill TYPE via DRILL_TO_DOMAIN — NOT the module segment. The per-domain score
// is the mean of that domain's per-drill averages. Returns an array of
// { key, label, score } sorted by score descending (strongest first).
export function computeDomainAverages(byDrill = {}) {
  const groups = {};
  for (const [key, score] of Object.entries(byDrill)) {
    const type = key.slice(key.indexOf(':') + 1);
    const domain = DRILL_TO_DOMAIN[type] || 'other';
    if (!groups[domain]) groups[domain] = [];
    groups[domain].push(score);
  }
  return Object.entries(groups)
    .map(([key, scores]) => ({
      key,
      label: domainLabel(key),
      score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
    }))
    .sort((a, b) => b.score - a.score);
}

// Practice goals (issue #2100). A goal is "set" only when its target is a
// positive number, so an absent/legacy `goals` object (or `{}`) yields no goal
// rows and the UI hides cleanly.
// `max` mirrors postGoalsSchema's bounds (server/lib/post/postValidation.js) so the
// number inputs can't submit an out-of-range value that would 400 on save.
export const GOAL_DEFS = [
  { key: 'dailyMinutes', label: 'Minutes today', unit: 'min', metric: 'todayMinutes', max: 1440 },
  { key: 'weeklySessions', label: 'Sessions this week', unit: '', metric: 'weekSessions', max: 100 },
  { key: 'streakTarget', label: 'Streak', unit: 'd', metric: 'currentStreak', max: 3650 },
  { key: 'morseWpmTarget', label: 'Morse WPM', unit: 'wpm', metric: 'morseWpm', max: 100 },
];

/**
 * Progress toward each set goal. `goals` is the config's `goals` block; `metrics`
 * supplies the current values (`todayMinutes`, `weekSessions`, `currentStreak`,
 * `morseWpm`). Returns one row per goal that's actually set AND whose current
 * metric is available (a goal whose metric is unknown — e.g. Morse WPM with no
 * Morse data — is skipped rather than shown as 0). Pure.
 */
export function computeGoalProgress(goals = {}, metrics = {}) {
  const rows = [];
  for (const def of GOAL_DEFS) {
    const target = goals?.[def.key];
    if (typeof target !== 'number' || !(target > 0)) continue;
    const current = metrics?.[def.metric];
    if (typeof current !== 'number' || Number.isNaN(current)) continue;
    const pct = Math.max(0, Math.min(100, Math.round((current / target) * 100)));
    rows.push({
      key: def.key,
      label: def.label,
      unit: def.unit,
      current: Math.round(current * 10) / 10,
      target,
      pct,
      met: current >= target,
    });
  }
  return rows;
}

// Difficulty badge color helper
export const getDifficultyColor = (difficulty) => {
  if (difficulty === 'hard') return 'bg-port-error/20 text-port-error';
  if (difficulty === 'medium') return 'bg-port-warning/20 text-port-warning';
  return 'bg-port-success/20 text-port-success';
};

// Balanced (signal-detection) accuracy for n-back questions (issue #2094).
// Re-exported from the leaf both server/services/meatspace/meatspacePost.js and this
// file used to carry separate copies of.
export { nBackBalancedAccuracy } from '../../../../../server/lib/post/postScoring.js';

/**
 * The resolved config of a drill result, under whichever name that result
 * carries it: a live in-session result keeps `config`, while a stored history
 * task persists the same map as `difficulty` (see `postSessionTaskSchema` in
 * `server/lib/post/postValidation.js`). Anything reading a drill's settings back out
 * of a result has to handle both, so it is named once here.
 */
export const drillResultConfig = (result) => result?.config || result?.difficulty || null;
