import { DOMAINS, DRILL_TO_DOMAIN, EXECUTIVE_CONTROL_TYPES, isMemoryItemDue, isTopicEnabled, selectMemoryItemForDrill, resolveTopicForDrillType } from './constants';
import { QUICK_DURATION_TOLERANCE_SEC, SCHEDULED_RECOMMENDATION_KINDS, buildCognitiveDrillConfig, buildQuickDrillConfig, deriveQuickObservedDurations, composeQuickSession } from '../../../lib/postQuickSession.js';
import { orderByRecencyRotation } from '../../../lib/postRotation.js';

// Canonical domain visiting order for interleaved "Full POST" composition
// (issue #2100): alternate domains — math → cognitive → memory → learn → verbal — so a
// session is spaced/varied rather than blocked (all math, then all cognitive).
// Domains not listed here interleave after, in first-seen order.
export const INTERLEAVE_DOMAIN_ORDER = ['math', 'cognitive', 'memory', 'learn', 'verbal', 'wordplay', 'imagination'];

/**
 * Round-robin interleave drill configs by their `domain` tag: one drill from
 * each domain per round, in INTERLEAVE_DOMAIN_ORDER, until every drill is
 * placed. Preserves per-domain input order. Pure — exported for unit tests.
 */
export function interleaveByDomain(drills, order = INTERLEAVE_DOMAIN_ORDER) {
  const groups = new Map();
  for (const d of drills || []) {
    const key = d.domain || 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  const domainOrder = [
    ...order.filter(k => groups.has(k)),
    ...[...groups.keys()].filter(k => !order.includes(k)),
  ];
  const lengths = [...groups.values()].map(g => g.length);
  const maxLen = lengths.length ? Math.max(...lengths) : 0;
  const result = [];
  for (let round = 0; round < maxLen; round++) {
    for (const key of domainOrder) {
      const list = groups.get(key);
      if (round < list.length) result.push(list[round]);
    }
  }
  return result;
}

// Pure: sanitizes the optional conditions object before submit — drops unset
// enum fields and an empty/whitespace-only note, so a session with nothing
// filled in submits `{}` (server treats an empty object as "no conditions"),
// not a placeholder-filled record. `conditions` is passed explicitly (lifted
// from the component's `conditions` state).
export function buildCleanConditions(conditions) {
  const clean = {};
  if (conditions.sleepQuality) clean.sleepQuality = conditions.sleepQuality;
  if (conditions.caffeine) clean.caffeine = conditions.caffeine;
  if (conditions.stress) clean.stress = conditions.stress;
  if (conditions.note?.trim()) clean.note = conditions.note.trim();
  return clean;
}

const mathDrillConfig = (cfg) => ({
  steps: cfg.steps,
  count: cfg.count,
  maxDigits: cfg.maxDigits,
  subtrahend: cfg.subtrahend,
  startRange: cfg.startRange,
  bases: cfg.bases,
  maxExponent: cfg.maxExponent,
  tolerancePct: cfg.tolerancePct,
  difficulty: cfg.difficulty,
  family: cfg.family,
});

const memoryDrillConfig = (enabledMemoryItems, type, count, { dueOnly = false } = {}) => ({
  count,
  memoryItemId: selectMemoryItemForDrill(enabledMemoryItems, type)?.id,
  ...(dueOnly ? { dueOnly: true } : {}),
});


const SOURCE_TO_MODULE = { math: 'mental-math', llm: 'llm-drills', cognitive: 'cognitive', memory: 'memory', learn: 'learn' };

export function collectLauncherDrills(config, reviewReps, memoryItemsState, learnDecksState = { status: 'loading', deckCount: null, dueCount: 0, newAvailableToday: 0 }) {
  // Practice-topic gate (issue #3252). Applied at the SOURCE of every enabled-
  // drill list so a switched-off topic disappears from composed sessions, Quick
  // sessions, domain-focus practice, and the "Up next" actions alike — that's
  // what makes "only Wordplay" a single toggle instead of unchecking eight
  // individual LLM drill types. A drill type with no registry entry has no topic
  // and is never gated.
  const topicAllowed = (type) => isTopicEnabled(config, resolveTopicForDrillType(type)?.id);

  // Maintenance review reps are drills too, so they get the same topic gate —
  // otherwise switching Cognitive off still mixed an n-back rep into a Quick
  // session (and the launcher still advertised it below).
  const allowedReviewReps = reviewReps.filter(rep => topicAllowed(rep.type));

  // Math honors its module-level `enabled` flag like the llmDrills/cognitive
  // branches below — it used to ignore it, so a `mentalMath.enabled: false`
  // config still composed every math drill.
  const enabledMathDrills = config.mentalMath?.enabled !== false
    ? Object.entries(config.mentalMath?.drillTypes || {}).filter(([type, cfg]) => cfg.enabled && topicAllowed(type))
    : [];

  const enabledLlmDrills = config.llmDrills?.enabled !== false
    ? Object.entries(config.llmDrills?.drillTypes || {}).filter(([type, cfg]) => cfg.enabled !== false && topicAllowed(type))
    : [];

  const llmProviderId = config.llmDrills?.providerId || null;
  const llmModel = config.llmDrills?.model || null;

  // Deterministic cognitive drills (n-back / digit-span / stroop). No provider.
  const enabledCognitiveDrills = config.cognitive?.enabled !== false
    ? Object.entries(config.cognitive?.drillTypes || {}).filter(([type, cfg]) => cfg.enabled !== false && topicAllowed(type))
    : [];

  const enabledMemoryItems = memoryItemsState.status === 'ready'
    ? memoryItemsState.items.filter(item => config.memory?.items?.[item.id]?.enabled !== false)
    : [];
  const enabledMemoryDrills = config.memory?.enabled !== false && enabledMemoryItems.length > 0
    ? DOMAINS.memory.drillTypes
      .map(type => [type, config.memory?.drillTypes?.[type]])
      .filter(([type, cfg]) => cfg && cfg.enabled !== false && topicAllowed(type)
        && selectMemoryItemForDrill(enabledMemoryItems, type))
    : [];
  // Composed sessions only inject memory drills when at least one enabled item
  // is currently due (due-only guard, mirroring Learn's due-card guard).
  const dueMemoryItems = enabledMemoryItems.filter(item => isMemoryItemDue(item));
  const dueMemoryDrills = config.memory?.enabled !== false && dueMemoryItems.length > 0
    ? DOMAINS.memory.drillTypes
      .map(type => [type, config.memory?.drillTypes?.[type]])
      .filter(([type, cfg]) => cfg && cfg.enabled !== false && topicAllowed(type)
        && selectMemoryItemForDrill(dueMemoryItems, type))
    : [];

  const learnState = typeof learnDecksState === 'number'
    ? { status: 'unknown', deckCount: null, dueCount: learnDecksState, newAvailableToday: 0 }
    : (learnDecksState || { status: 'loading', deckCount: null, dueCount: 0, newAvailableToday: 0 });
  const learnDueCount = learnState.status === 'ready' || typeof learnDecksState === 'number'
    ? (learnState.dueCount || 0)
    : 0;
  const learnNewAvailableToday = learnState.status === 'ready'
    ? Math.max(0, Number(learnState.newAvailableToday) || 0)
    : 0;
  const learnAvailableCount = learnDueCount + learnNewAvailableToday;

  // Learn joins a session when cards are due or daily new-card slots remain,
  // clamping count to due + daily-capped new cards so extra unscheduled
  // repetitions are never served.
  const enabledLearnDrills = config.learn?.enabled !== false && learnAvailableCount > 0
    ? Object.entries(config.learn?.drillTypes || {})
      .filter(([type, cfg]) => cfg.enabled !== false && topicAllowed(type))
      .map(([type, cfg]) => [type, { ...cfg, count: Math.min(cfg.count || 10, learnAvailableCount) }])
    : [];

  // Composed sessions (Full POST / Quick) honor `sessionModules` (issue #2100):
  // a module's drills are only added when it's listed. The default
  // (mental-math + cognitive) excludes Memory and LLM drills, so both remain
  // deliberate opt-ins and wit/verbal work
  // is never auto-added to a default session — provider-cost consent stays
  // opt-in (AGENTS.md AI-provider policy). An absent list means "all
  // enabled" (back-compat). Focus-practice on a specific weak domain bypasses
  // this filter (it's an explicit user choice, not a default composition).
  // `null` = no sessionModules set (legacy/absent) → include all enabled
  // (back-compat). An explicit array — INCLUDING an empty one — is honored as-is:
  // unchecking every module in Config is a deliberate "no composed sessions"
  // choice, not the same as never having set it (issue #2100 review).
  const sessionModules = Array.isArray(config.sessionModules) ? config.sessionModules : null;
  const moduleAllowed = (source) => sessionModules === null || sessionModules.includes(SOURCE_TO_MODULE[source]);

  // Cold-start Learn setup prompt: only when Learn is enabled in session
  // composition and we have a confirmed zero-deck read (never on loading,
  // error, or caught-up with 1+ decks).
  const showLearnSetup = config.learn?.enabled !== false
    && config.learn?.drillTypes?.['learn-cards']?.enabled !== false
    && topicAllowed('learn-cards')
    && moduleAllowed('learn')
    && learnState.status === 'ready'
    && learnState.deckCount === 0;

  // Optional executive-control pack opt-in prompt: shown only when Cognitive is
  // enabled in session composition, the topic is enabled, and all three pack
  // drills are explicitly disabled.
  const showExecutiveControlOptIn = config.cognitive?.enabled !== false
    && moduleAllowed('cognitive')
    && topicAllowed('task-switching')
    && EXECUTIVE_CONTROL_TYPES.every(type => config.cognitive?.drillTypes?.[type]?.enabled === false);

  // Build domain → enabled drills map for quick session
  const allEnabledDrills = [
    ...enabledMathDrills.map(([type, cfg]) => ({ type, cfg, source: 'math' })),
    ...enabledLlmDrills.map(([type, cfg]) => ({ type, cfg, source: 'llm' })),
    ...enabledCognitiveDrills.map(([type, cfg]) => ({ type, cfg, source: 'cognitive' })),
    ...enabledMemoryDrills.map(([type, cfg]) => ({ type, cfg, source: 'memory' })),
    ...enabledLearnDrills.map(([type, cfg]) => ({ type, cfg, source: 'learn' })),
  ];

  const enabledDomains = {};
  for (const { type, cfg, source } of allEnabledDrills) {
    const domain = DRILL_TO_DOMAIN[type];
    if (!domain) continue;
    if (!enabledDomains[domain]) enabledDomains[domain] = [];
    enabledDomains[domain].push({ type, cfg, source });
  }

  // Domains eligible for a COMPOSED (Full/Quick) session, after the
  // sessionModules filter — so a default Quick session never silently pulls in
  // an opt-out module's drills (issue #2100). Memory drills also require at
  // least one due enabled item to join composed sessions.
  const dueMemoryTypes = new Set(dueMemoryDrills.map(([type]) => type));
  const sessionEnabledDomains = {};
  for (const [domainKey, drills] of Object.entries(enabledDomains)) {
    const allowed = drills.filter(d => (
      moduleAllowed(d.source)
      && (d.source !== 'memory' || dueMemoryTypes.has(d.type))
    ));
    if (allowed.length) sessionEnabledDomains[domainKey] = allowed;
  }

  const hasAnyDrills = allEnabledDrills.length > 0;
  // Quick-session domain count reflects the sessionModules-filtered set, so the
  // Quick button and preview match what the composer can actually run.
  const domainCount = Object.keys(sessionEnabledDomains).length;
  // A COMPOSED session (Full/Quick) only has drills to run if the
  // sessionModules-filtered set is non-empty — the buttons gate on this, not on
  // the unfiltered `hasAnyDrills`, so selecting only empty modules disables them
  // instead of failing with "No drills configured" (issue #2100 review).
  const hasSessionDrills = domainCount > 0;
  // Drills are configured/enabled but the Session Composition filter excludes
  // them all — surface why the start buttons are disabled.
  const compositionExcludesAll = hasAnyDrills && !hasSessionDrills;

  return {
    topicAllowed, allowedReviewReps, enabledMathDrills, enabledLlmDrills, enabledCognitiveDrills,
    enabledMemoryItems, enabledMemoryDrills, dueMemoryItems, dueMemoryDrills, enabledLearnDrills, learnDueCount, learnNewAvailableToday,
    llmProviderId, llmModel, moduleAllowed,
    allEnabledDrills, enabledDomains, sessionEnabledDomains, hasAnyDrills, domainCount,
    hasSessionDrills, compositionExcludesAll, showLearnSetup, showExecutiveControlOptIn,
  };
}

const MAX_FULL_SESSION_REVIEWS = 2;

function reviewRepSource(rep) {
  if (rep?.module === 'cognitive' || DRILL_TO_DOMAIN[rep?.type] === 'cognitive') return 'cognitive';
  if (rep?.module === 'llm-drills') return 'llm';
  if (rep?.module === 'memory') return 'memory';
  if (rep?.module === 'learn') return 'learn';
  return 'math';
}

function normalizeReviewConfig(rep) {
  const baseConfig = { ...(rep?.config || {}) };
  if (rep?.skillId && !baseConfig.reviewSkillId) {
    baseConfig.reviewSkillId = rep.skillId;
  }
  if (baseConfig.reviewSkillId) {
    baseConfig.review = true;
  }
  return baseConfig;
}

export function buildFullSessionDrills({
  moduleAllowed, enabledMathDrills, enabledLlmDrills, enabledCognitiveDrills,
  enabledMemoryDrills, dueMemoryDrills, enabledLearnDrills, enabledMemoryItems, dueMemoryItems,
  llmProviderId, llmModel, allowedReviewReps = [],
}) {
  const reviewConfigs = (allowedReviewReps || [])
    .filter(rep => rep?.type && (!moduleAllowed || moduleAllowed(reviewRepSource(rep))))
    .slice(0, MAX_FULL_SESSION_REVIEWS)
    .map(rep => {
      const domain = rep.domain || DRILL_TO_DOMAIN[rep.type];
      return {
        type: rep.type,
        domain,
        config: normalizeReviewConfig(rep),
        ...(domain !== 'cognitive' && DOMAINS[domain]?.timeBudgetSec ? { timeLimitSec: DOMAINS[domain].timeBudgetSec } : {}),
        isReview: true,
        reviewLabel: rep.label,
        ...(rep.providerId && { providerId: rep.providerId }),
        ...(rep.model && { model: rep.model }),
      };
    });

  const mathConfigs = (moduleAllowed('math') ? enabledMathDrills : []).map(([type, cfg]) => ({
    type,
    domain: DRILL_TO_DOMAIN[type],
    config: mathDrillConfig(cfg),
    timeLimitSec: cfg.timeLimitSec || 120
  }));

  const llmConfigs = (moduleAllowed('llm') ? enabledLlmDrills : []).map(([type, cfg]) => ({
    type,
    domain: DRILL_TO_DOMAIN[type],
    config: { count: cfg.count || 5 },
    timeLimitSec: cfg.timeLimitSec || 120,
    providerId: cfg.providerId || llmProviderId,
    model: cfg.model || llmModel
  }));

  const cognitiveConfigs = (moduleAllowed('cognitive') ? enabledCognitiveDrills : []).map(([type, cfg]) => ({
    type,
    domain: DRILL_TO_DOMAIN[type],
    config: buildCognitiveDrillConfig(cfg)
    // No timeLimitSec — cognitive drills are self-paced/stimulus-driven and
    // never enforce a countdown (see PostCognitiveDrillRunner.jsx).
  }));

  const sessionMemoryDrills = dueMemoryDrills ?? enabledMemoryDrills;
  const sessionMemoryItems = dueMemoryItems ?? enabledMemoryItems;
  const memoryConfigs = (moduleAllowed('memory') ? sessionMemoryDrills : []).map(([type, cfg]) => ({
    type,
    domain: 'memory',
    config: memoryDrillConfig(sessionMemoryItems, type, cfg.count, { dueOnly: true }),
    timeLimitSec: DOMAINS.memory.timeBudgetSec,
  }));

  // Self-paced, so no timeLimitSec.
  const learnConfigs = (moduleAllowed('learn') ? enabledLearnDrills : []).map(([type, cfg]) => ({
    type,
    domain: 'learn',
    config: { count: cfg.count },
  }));

  // Interleave across domains (math → cognitive → memory → verbal …) rather
  // than running each module blocked, so a full session spaces varied work
  // for better retention (issue #2100). Due maintenance review reps lead their
  // domain so formal re-verifications run alongside regular drills.
  return interleaveByDomain([...reviewConfigs, ...mathConfigs, ...llmConfigs, ...cognitiveConfigs, ...memoryConfigs, ...learnConfigs]);
}

export function buildLauncherQuickPlan({
  sessionEnabledDomains, enabledMemoryDrills, dueMemoryDrills, enabledMemoryItems, dueMemoryItems, allowedReviewReps, learnDueCount,
}, { recommendations, quickDurationMin, recentSessions, recentPractice }) {
  const sessionMemoryDrills = dueMemoryDrills ?? enabledMemoryDrills;
  const sessionMemoryItems = dueMemoryItems ?? enabledMemoryItems;
  const quickMemoryItemIds = {};
  for (const [type] of sessionMemoryDrills) {
    quickMemoryItemIds[type] = memoryDrillConfig(sessionMemoryItems, type, 3).memoryItemId;
  }
  return composeQuickSession({
    domainEntries: Object.entries(sessionEnabledDomains).map(([domain, drills]) => ({
      domain,
      drills,
      ...(domain === 'learn' && typeof learnDueCount === 'number'
        ? { due: learnDueCount > 0, dueCount: learnDueCount }
        : {}),
    })),
    recommendation: (recommendations || []).find(rec => rec?.kind !== 'benchmark-due') || null,
    reviewReps: allowedReviewReps.map(rep => ({ ...rep, domain: DRILL_TO_DOMAIN[rep.type] })),
    durationMinutes: quickDurationMin,
    toleranceSec: QUICK_DURATION_TOLERANCE_SEC,
    observedDurations: deriveQuickObservedDurations(recentSessions),
    memoryItemIds: quickMemoryItemIds,
    recentPractice,
  });
}

export function buildQuickSessionDrills(quickPlan, { llmProviderId, llmModel }) {
  return quickPlan.selected.map(candidate => {
    const domain = candidate.domain || DRILL_TO_DOMAIN[candidate.type];
    if (candidate.kind === 'review') {
      return {
        type: candidate.type,
        domain,
        config: candidate.config,
        timeLimitSec: DOMAINS[domain]?.timeBudgetSec,
        isReview: true,
        reviewLabel: candidate.reviewLabel,
        ...(candidate.providerId && { providerId: candidate.providerId }),
        ...(candidate.model && { model: candidate.model }),
      };
    }
    const drillConfig = {
      type: candidate.type,
      domain,
      config: candidate.quickConfig,
      timeLimitSec: DOMAINS[domain]?.timeBudgetSec,
    };
    if (candidate.source === 'llm') {
      drillConfig.providerId = candidate.cfg?.providerId || llmProviderId;
      drillConfig.model = candidate.cfg?.model || llmModel;
    }
    return drillConfig;
  });
}

/**
 * The single drill a one-tap start runs, in its short Quick form: a due review,
 * else a fresh recommended or unpracticed runnable drill rotated by recency and
 * local day across enabled domains. Provider drills are left out because they
 * cannot start at once. With no history to go on, a drill whose how-to card has
 * not been read (`needsHowTo`) waits behind the ones that can be answered cold.
 * Returns `{ drill, known }` (`known`: practiced before), or null when none can run.
 */
export function buildOneDrill(drillCatalog, { recentSessions, recommendations, recentPractice, needsHowTo = () => false } = {}) {
  const { sessionEnabledDomains, enabledMemoryItems, dueMemoryItems, allowedReviewReps } = drillCatalog;
  const sessionMemoryItems = dueMemoryItems ?? enabledMemoryItems;
  const [review] = allowedReviewReps || [];
  if (review) {
    const candidate = { ...review, config: normalizeReviewConfig(review), kind: 'review', reviewLabel: review.label };
    return { drill: buildQuickSessionDrills({ selected: [candidate] }, drillCatalog)[0], known: true };
  }

  const rawRunnable = Object.values(sessionEnabledDomains || {})
    .flat()
    .filter(entry => entry.source !== 'llm');
  if (!rawRunnable.length) return null;

  // Interleave across enabled domains before day-based rotation so consecutive
  // days step across domains instead of staying within one module's drills.
  const runnable = interleaveByDomain(
    rawRunnable.map(entry => ({ ...entry, domain: entry.domain || DRILL_TO_DOMAIN[entry.type] }))
  );

  const practicedTypes = new Set(recentPractice?.drillTypes || []);
  for (const session of recentSessions || []) {
    for (const task of session?.tasks || []) {
      if (task?.type) practicedTypes.add(task.type);
    }
  }
  const hasHistory = practicedTypes.size > 0;

  const recRank = new Map();
  const scheduledRecTypes = new Set();
  const scheduledMemoryItemIds = new Set();
  for (const rec of recommendations || []) {
    if (rec?.kind === 'benchmark-due') continue;
    if (rec?.drillType && !recRank.has(rec.drillType)) recRank.set(rec.drillType, recRank.size);
    if (SCHEDULED_RECOMMENDATION_KINDS.has(rec?.kind) && !rec?.practicedToday) {
      if (rec.memoryItemId) scheduledMemoryItemIds.add(rec.memoryItemId);
      else if (rec.drillType) scheduledRecTypes.add(rec.drillType);
    }
  }
  const fallbackRank = recRank.size;

  const recentTypes = new Set(recentPractice?.drillTypes || []);
  const recentMemoryItems = new Set(recentPractice?.memoryItemIds || []);
  const isRecent = (entry) => {
    if (entry.source === 'memory') {
      const memoryItemId = selectMemoryItemForDrill(sessionMemoryItems, entry.type)?.id;
      if (memoryItemId && scheduledMemoryItemIds.has(memoryItemId)) return false;
      if (scheduledRecTypes.has(entry.type)) return false;
      if (memoryItemId) return recentMemoryItems.has(memoryItemId);
    }
    if (scheduledRecTypes.has(entry.type)) return false;
    return recentTypes.has(entry.type);
  };

  const ordered = orderByRecencyRotation(runnable, {
    dayKey: recentPractice?.dayKey || null,
    isRecent,
    rank: (entry) => recRank.get(entry.type) ?? fallbackRank,
  });

  const pick = (!hasHistory ? ordered.find(entry => !needsHowTo(entry.type)) : null) || ordered[0];
  if (!pick) return null;
  const quickConfig = buildQuickDrillConfig({
    ...pick,
    memoryItemId: selectMemoryItemForDrill(sessionMemoryItems, pick.type)?.id,
    dueOnly: pick.source === 'memory',
  });
  return {
    drill: buildQuickSessionDrills({ selected: [{ ...pick, quickConfig }] }, drillCatalog)[0],
    known: practicedTypes.has(pick.type),
  };
}

// Build a full-length (non-abbreviated) drill config for a single enabled
// drill, shared by domain-focus and single-drill starts. `domainKey` overrides
// the drill's own domain only for consistency with the caller's grouping.
export function buildFocusDrillConfig({ type, cfg, source }, { enabledMemoryItems, llmProviderId, llmModel }, domainKey = DRILL_TO_DOMAIN[type]) {
  const domain = DOMAINS[domainKey];
  let focusConfig;
  if (source === 'math') {
    focusConfig = mathDrillConfig(cfg);
  } else if (source === 'cognitive') {
    focusConfig = buildCognitiveDrillConfig(cfg);
  } else {
    focusConfig = source === 'memory'
      ? memoryDrillConfig(enabledMemoryItems, type, cfg.count || 5)
      : { count: cfg.count || 5 };
  }
  const drillConfig = {
    type,
    domain: domainKey,
    config: focusConfig,
    timeLimitSec: cfg.timeLimitSec || domain?.timeBudgetSec || 120,
  };
  if (source === 'llm') {
    drillConfig.providerId = cfg.providerId || llmProviderId;
    drillConfig.model = cfg.model || llmModel;
  }
  return drillConfig;
}
