import { useState, useEffect, useRef } from 'react';
import { Link, useLocation } from '../../../lib/router/index.js';
import { AlertTriangle, ArrowRight, GraduationCap, Play, Target, Trash2 } from '../../icons';
import { getPostReviewReps, getPostBenchmarkProtocol, updatePostConfig } from '../../../services/apiMeatspace.js';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonCard, SkeletonRegion } from '../../ui/Skeleton';
import toast from '../../ui/Toast';
import {
  DOMAINS, DRILL_LABELS, DRILL_TO_DOMAIN, EXECUTIVE_CONTROL_TYPES,
  resolveTopicForDrillType, selectMemoryItemForDrill,
} from './constants';
import useMounted from '../../../hooks/useMounted.js';
import {
  CognitiveDrillTutorialPreview, hasDrillTutorial, hasSeenDrillTutorial, markDrillTutorialSeen,
} from './CognitiveDrillTutorial';
import useUserTimezone from '../../../hooks/useUserTimezone.js';
import { todayKeyInTimezone } from '../../../lib/timezone.js';
import { normalizeQuickDurationMinutes } from '../../../lib/postQuickSession.js';
import { appendReturnPath, readReturnPath } from '../../../lib/returnPath.js';
import PostStartCard from './PostStartCard';
import PostAnalyticsSection from './PostAnalyticsSection';
import PostDrillsSidebar from './PostDrillsSidebar';
import usePostLauncherData from './usePostLauncherData';
import {
  buildCleanConditions, collectLauncherDrills, buildFullSessionDrills,
  buildLauncherQuickPlan, buildQuickSessionDrills, buildFocusDrillConfig, buildOneDrill,
} from './postLauncherBuilders';

export { INTERLEAVE_DOMAIN_ORDER, interleaveByDomain, buildCleanConditions } from './postLauncherBuilders';
export { cognitiveSummary } from './postLauncherScores';
export { SLEEP_QUALITY_OPTIONS, CAFFEINE_OPTIONS, STRESS_OPTIONS } from './postLauncherConditions';

function AutoStartRecommendation({ action, onConsumed, onNavigate }) {
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    onConsumed();
    if (action?.to) onNavigate(action.to);
    else action?.onClick?.();
  }, [action, onConsumed, onNavigate]);

  return (
    <SkeletonRegion label="Starting your next lesson" className="max-w-2xl mx-auto space-y-4 py-6">
      <SkeletonCard titleWidthClass="w-1/2" lineWidths={['w-3/4', 'w-1/2']} />
    </SkeletonRegion>
  );
}

function AutoStartBenchmark({ onConsumed, onStart }) {
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    onConsumed?.();
    onStart();
  }, [onConsumed, onStart]);

  return <div role="status" className="text-center text-port-text-muted py-12">Starting fixed benchmark...</div>;
}

const STARTING_ONE = <div role="status" className="text-center text-port-text-muted py-12">Starting one drill…</div>;
const STARTING_UNTIMED_DRILL = <div role="status" className="text-center text-port-text-muted py-12">Starting untimed drill…</div>;

function AutoStartDrill({ onConsumed, onStart }) {
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    onConsumed?.();
    onStart();
  }, [onConsumed, onStart]);

  return STARTING_UNTIMED_DRILL;
}

const UNAVAILABLE_DRILL_REASON_META = {
  'no-llm-provider': {
    message: (label) => `Cannot start ${label}: no AI provider is configured.`,
    actionLabel: 'Configure AI provider',
    actionTo: '/post/config?tab=ai-drills',
  },
  'providers-load-failed': {
    message: (label) => `Cannot start ${label}: your AI providers could not be loaded.`,
    actionLabel: 'Configure AI provider',
    actionTo: '/post/config?tab=ai-drills',
  },
  'memory-load-failed': {
    message: (label) => `Cannot start ${label}: your memory items could not be loaded.`,
    actionLabel: 'Open Memory',
    actionTo: '/post/memory',
  },
  'no-memory-items': {
    message: (label) => `Cannot start ${label}: no compatible memory items are enabled.`,
    actionLabel: 'Open Memory',
    actionTo: '/post/memory',
  },
  'learn-load-failed': {
    message: (label) => `Cannot start ${label}: your Learn cards could not be loaded.`,
    actionLabel: 'Open Learn',
    actionTo: '/post/learn',
  },
  'no-learn-cards': {
    message: (label) => `Cannot start ${label}: no Learn cards are due or available today.`,
    actionLabel: 'Open Learn',
    actionTo: '/post/learn',
  },
  'unknown-drill': {
    message: (label) => `Cannot start ${label}: this drill is not available as a launcher session.`,
    actionLabel: 'Browse Practice Library',
    actionTo: '/post/explore',
  },
};

function ConsumeStartDrill({ onConsumed, onRecordUnavailable }) {
  const consumedRef = useRef(false);

  useEffect(() => {
    if (consumedRef.current) return;
    consumedRef.current = true;
    onRecordUnavailable?.();
    onConsumed?.();
  }, [onConsumed, onRecordUnavailable]);

  return null;
}

function resolveRequestedTrainingDrill(
  type,
  config,
  drillCatalog,
  { hasLlmProvider, providersLoading, providersError, memoryItemsState, learnDecksState },
) {
  const enabledEntry = drillCatalog.allEnabledDrills.find(d => d.type === type);
  if (enabledEntry) {
    if (enabledEntry.source === 'llm') {
      if (!drillCatalog.llmProviderId && providersLoading) return { status: 'loading' };
      if (!hasLlmProvider) {
        return {
          status: 'unavailable',
          reason: providersError ? 'providers-load-failed' : 'no-llm-provider',
        };
      }
    }
    return { status: 'ready', drillConfig: buildFocusDrillConfig(enabledEntry, drillCatalog) };
  }

  const topic = resolveTopicForDrillType(type);
  if (!topic || topic.surface !== 'session' || !topic.module) {
    return { status: 'unavailable', reason: 'unknown-drill' };
  }

  if (topic.module === 'mental-math') {
    const cfg = config.mentalMath?.drillTypes?.[type] || {};
    return { status: 'ready', drillConfig: buildFocusDrillConfig({ type, cfg, source: 'math' }, drillCatalog) };
  }
  if (topic.module === 'cognitive') {
    const cfg = config.cognitive?.drillTypes?.[type] || {};
    return { status: 'ready', drillConfig: buildFocusDrillConfig({ type, cfg, source: 'cognitive' }, drillCatalog) };
  }
  if (topic.module === 'llm-drills') {
    if (!drillCatalog.llmProviderId && providersLoading) return { status: 'loading' };
    if (!hasLlmProvider) {
      return {
        status: 'unavailable',
        reason: providersError ? 'providers-load-failed' : 'no-llm-provider',
      };
    }
    const cfg = config.llmDrills?.drillTypes?.[type] || {};
    return { status: 'ready', drillConfig: buildFocusDrillConfig({ type, cfg, source: 'llm' }, drillCatalog) };
  }
  if (topic.module === 'memory') {
    if (memoryItemsState.status === 'loading') return { status: 'loading' };
    if (memoryItemsState.status !== 'ready') return { status: 'unavailable', reason: 'memory-load-failed' };
    if (!selectMemoryItemForDrill(drillCatalog.enabledMemoryItems, type)) {
      return { status: 'unavailable', reason: 'no-memory-items' };
    }
    const cfg = config.memory?.drillTypes?.[type] || {};
    return { status: 'ready', drillConfig: buildFocusDrillConfig({ type, cfg, source: 'memory' }, drillCatalog) };
  }
  if (topic.module === 'learn') {
    if (learnDecksState.status === 'loading') return { status: 'loading' };
    if (learnDecksState.status !== 'ready') return { status: 'unavailable', reason: 'learn-load-failed' };
    const available = (drillCatalog.learnDueCount || 0) + (drillCatalog.learnNewAvailableToday || 0);
    if (available <= 0) return { status: 'unavailable', reason: 'no-learn-cards' };
    const stored = config.learn?.drillTypes?.[type] || {};
    const cfg = { ...stored, count: Math.min(stored.count || 10, available) };
    return { status: 'ready', drillConfig: buildFocusDrillConfig({ type, cfg, source: 'learn' }, drillCatalog) };
  }
  return { status: 'unavailable', reason: 'unknown-drill' };
}

/** Hands the picked drill (null when none can run) to `onReady` once; the page stays on the starting line until the run opens. */
function StartOneDrill({ pick, onReady }) {
  const startedRef = useRef(false);
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    // A drill practiced before needs no how-to card, even on a browser that never showed it.
    if (pick?.known) markDrillTutorialSeen(pick.drill.type);
    onReady(pick?.drill ?? null);
  }, [pick, onReady]);
  return STARTING_ONE;
}

export default function PostSessionLauncher({
  config,
  onConfigChange,
  recentSessions,
  stats,
  statsWeek,
  activeRun = null,
  externalPendingStart = null,
  onClearExternalPendingStart = null,
  onResumeRun = null,
  onDiscardRun = null,
  onStart,
  startOne = false,
  onStartOne,
  startBenchmark = false,
  onBenchmarkStartConsumed,
  startDrill = null,
  onDrillStartConsumed,
  autoStartRecommendationId,
  onAutoStartConsumed,
  onNavigate,
}) {
  // Resolve "today" in the user's CONFIGURED timezone so client-side day matching
  // (completed-today, today's minutes) agrees with the server, which stamps and
  // windows POST records on the configured local day (issue #2681). Deriving it
  // from `new Date().toISOString()` (UTC) would disagree near local/UTC midnight.
  const location = useLocation();
  const urlMode = new URLSearchParams(location.search).get('mode');
  const timezone = useUserTimezone();
  const [conditions, setConditions] = useState({ sleepQuality: '', caffeine: '', stress: '', note: '' });
  // Conditions is optional metadata, so it starts collapsed and the start
  // buttons stay above the fold (issue #3249). Purely presentational —
  // `conditions` lives above it, so collapsing never discards typed values.
  const [showConditions, setShowConditions] = useState(false);
  const [mode, setMode] = useState(() => (urlMode === 'train' ? 'train' : 'test')); // 'test' | 'train'
  const mountedRef = useMounted();
  const [quickDurationSaveState, setQuickDurationSaveState] = useState('idle');
  const [enablingExecutiveControl, setEnablingExecutiveControl] = useState(false);
  const [benchmarkState, setBenchmarkState] = useState('idle');
  const [benchmarkError, setBenchmarkError] = useState(null);
  const benchmarkLoadingRef = useRef(false);
  const launchIntentRef = useRef(0);
  // Drill TYPE whose how-to card is open, or null (issue #4732) — same shape as
  // PostDrillConfig, with the payload derived at render so the card can never
  // show a config snapshot that has since moved. Nothing mounts a runner, so no
  // drill timer is affected.
  const [howItWorksType, setHowItWorksType] = useState(null);
  // Holds a pending start request when a restorable run is active so the user
  // confirms inline before overwriting `post.activeRun`.
  const [pendingStart, setPendingStart] = useState(null);
  const [dismissedStartOne, setDismissedStartOne] = useState(false);
  const [dismissedStartBenchmark, setDismissedStartBenchmark] = useState(false);
  const [dismissedStartDrill, setDismissedStartDrill] = useState(false);
  const [unavailableDrillNotice, setUnavailableDrillNotice] = useState(null);
  const oneDrillDispatchedRef = useRef(false);
  const drillDispatchedRef = useRef(false);
  const {
    quickDurationMin, setQuickDurationMin, providers, providersLoading, providersError, reviewReps, reviewRepsError, loadReviewReps,
    recommendations, recommendationsLoaded, loadRecommendations, benchmarkStatus, recentPractice, morseWpm, todayMinutesTotal,
    memoryItemsState, learnDecksState, cognitiveProgress, drillSourcesSettled,
  } = usePostLauncherData(config, timezone);

  function invalidatePendingBenchmark() {
    launchIntentRef.current += 1;
    benchmarkLoadingRef.current = false;
    setBenchmarkState((prev) => (prev === 'idle' ? prev : 'idle'));
  }

  useEffect(() => () => {
    launchIntentRef.current += 1;
    benchmarkLoadingRef.current = false;
  }, []);

  const hasStartDrill = Boolean(startDrill);
  const effectiveStartOne = !hasStartDrill && startOne;
  const effectiveStartBenchmark = !hasStartDrill && startBenchmark;
  const effectiveAutoStartRecommendationId = hasStartDrill ? null : autoStartRecommendationId;

  useEffect(() => {
    if (urlMode === 'train') setMode('train');
    else if (urlMode === 'test') setMode('test');
  }, [urlMode]);

  useEffect(() => {
    if (effectiveStartOne || startDrill || effectiveAutoStartRecommendationId) {
      invalidatePendingBenchmark();
    }
  }, [effectiveStartOne, startDrill, effectiveAutoStartRecommendationId]);

  useEffect(() => {
    if (!effectiveStartOne) oneDrillDispatchedRef.current = false;
  }, [effectiveStartOne]);

  useEffect(() => {
    if (!startDrill) drillDispatchedRef.current = false;
  }, [startDrill]);

  useEffect(() => {
    if (!activeRun) {
      setPendingStart(null);
      setDismissedStartOne(false);
      setDismissedStartBenchmark(false);
      setDismissedStartDrill(false);
    } else {
      if (!effectiveStartOne) setDismissedStartOne(false);
      if (!effectiveStartBenchmark) setDismissedStartBenchmark(false);
      if (!startDrill) setDismissedStartDrill(false);
    }
  }, [activeRun, effectiveStartOne, effectiveStartBenchmark, startDrill]);

  if (effectiveStartOne && !(config && drillSourcesSettled)) return STARTING_ONE;
  if (!config) {
    return (
      <SkeletonRegion label="Loading Brain Training configuration" className="space-y-4">
        <SkeletonCard titleWidthClass="w-1/3" lineWidths={['w-2/3', 'w-1/2']} />
        <SkeletonCard titleWidthClass="w-1/2" lineWidths={['w-3/4', 'w-2/5']} />
      </SkeletonRegion>
    );
  }

  const today = todayKeyInTimezone(timezone);

  const drillCatalog = collectLauncherDrills(config, reviewReps, memoryItemsState, learnDecksState);
  const {
    topicAllowed, allowedReviewReps, allEnabledDrills, enabledDomains, sessionEnabledDomains,
    domainCount, hasSessionDrills, compositionExcludesAll, showLearnSetup,
  } = drillCatalog;
  const needsHowTo = (type) => hasDrillTutorial(type) && !hasSeenDrillTutorial(type);
  const oneDrillPick = effectiveStartOne
    ? buildOneDrill(drillCatalog, { recentSessions, recommendations, recentPractice, needsHowTo })
    : null;
  if (effectiveStartOne && !activeRun) {
    if (oneDrillDispatchedRef.current) return STARTING_ONE;
    return (
      <StartOneDrill
        pick={oneDrillPick}
        onReady={(drill) => {
          setUnavailableDrillNotice(null);
          invalidatePendingBenchmark();
          onStartOne?.(drill);
        }}
      />
    );
  }
  const quickPlan = buildLauncherQuickPlan(drillCatalog, { recommendations, quickDurationMin, recentSessions, recentPractice });
  const hasLlmProvider = Boolean(drillCatalog.llmProviderId || providers.length > 0);
  const requestedDrill = startDrill
    ? resolveRequestedTrainingDrill(startDrill, config, drillCatalog, {
      hasLlmProvider,
      providersLoading,
      providersError,
      memoryItemsState,
      learnDecksState,
    })
    : null;

  function requestStart(options) {
    setUnavailableDrillNotice(null);
    if (activeRun) {
      onClearExternalPendingStart?.();
      setPendingStart({ kind: 'session', options });
      return;
    }
    onStart(options);
  }

  const effectivePendingStart = pendingStart || (
    activeRun && externalPendingStart
      ? externalPendingStart
      : (effectiveStartOne && activeRun && !dismissedStartOne && oneDrillPick?.drill
        ? { kind: 'one', pick: oneDrillPick }
        : (effectiveStartBenchmark && activeRun && !dismissedStartBenchmark
          ? { kind: 'benchmark' }
          : (startDrill && activeRun && !dismissedStartDrill && requestedDrill?.status === 'ready'
            ? { kind: 'drill', drillConfig: requestedDrill.drillConfig }
            : null)))
  );

  function handleConfirmOverwrite() {
    if (!effectivePendingStart) return;
    setUnavailableDrillNotice(null);
    const toStart = effectivePendingStart;
    setPendingStart(null);
    onClearExternalPendingStart?.();
    setDismissedStartOne(true);
    setDismissedStartBenchmark(true);
    setDismissedStartDrill(true);
    if (toStart.kind === 'one') {
      oneDrillDispatchedRef.current = true;
      invalidatePendingBenchmark();
      if (toStart.pick?.known) markDrillTutorialSeen(toStart.pick.drill.type);
      onStartOne?.(toStart.pick.drill, { confirmedOverwrite: true });
      return;
    }
    if (toStart.kind === 'benchmark') {
      onBenchmarkStartConsumed?.();
      launchBenchmarkSession({ confirmedOverwrite: true });
      return;
    }
    if (toStart.kind === 'drill') {
      drillDispatchedRef.current = true;
      onDrillStartConsumed?.();
      invalidatePendingBenchmark();
      onStart(
        { drills: [toStart.drillConfig], conditions: buildCleanConditions(conditions), training: true },
        { confirmedOverwrite: true },
      );
      return;
    }
    invalidatePendingBenchmark();
    onStart(toStart.options, { confirmedOverwrite: true });
  }

  function handleCancelOverwrite() {
    if (effectivePendingStart?.kind === 'one') {
      setDismissedStartOne(true);
      const returnTo = readReturnPath(location.search);
      const query = returnTo ? `?${new URLSearchParams({ returnTo }).toString()}` : '';
      onNavigate?.(`/post/launcher${query}`, { replace: true });
    } else if (effectivePendingStart?.kind === 'benchmark') {
      setDismissedStartBenchmark(true);
      onBenchmarkStartConsumed?.();
    } else if (effectivePendingStart?.kind === 'drill') {
      setUnavailableDrillNotice(null);
      setDismissedStartDrill(true);
      onDrillStartConsumed?.();
    }
    setPendingStart(null);
    onClearExternalPendingStart?.();
  }

  function handleStart() {
    invalidatePendingBenchmark();
    const drillConfigs = buildFullSessionDrills({ ...drillCatalog, allowedReviewReps });
    requestStart({ drills: drillConfigs, conditions: buildCleanConditions(conditions), training: mode === 'train' });
  }

  function handleEnableExecutiveControlPack() {
    if (enablingExecutiveControl) return;
    setEnablingExecutiveControl(true);
    const drillTypes = Object.fromEntries(EXECUTIVE_CONTROL_TYPES.map(type => [type, { enabled: true }]));
    updatePostConfig({ cognitive: { drillTypes } }, { silent: true })
      .then((updated) => {
        if (!mountedRef.current) return;
        if (updated) onConfigChange?.(updated);
        loadRecommendations();
      })
      .catch((error) => {
        if (!mountedRef.current) return;
        toast.error(`Could not enable executive-control drills: ${error.message || 'Unknown error'}`);
      })
      .finally(() => {
        if (mountedRef.current) setEnablingExecutiveControl(false);
      });
  }

  function handleQuickDurationChange(event) {
    const next = normalizeQuickDurationMinutes(event.target.value);
    const previous = quickDurationMin;
    setQuickDurationMin(next);
    setQuickDurationSaveState('saving');
    updatePostConfig({ quickDurationMin: next }, { silent: true })
      .then(() => setQuickDurationSaveState('saved'))
      .catch(() => {
        setQuickDurationMin(previous);
        setQuickDurationSaveState('error');
      });
  }

  function handleQuickSession() {
    const drillConfigs = buildQuickSessionDrills(quickPlan, drillCatalog);
    if (!drillConfigs.length) return;
    invalidatePendingBenchmark();
    requestStart({
      drills: drillConfigs,
      conditions: buildCleanConditions(conditions),
      training: mode === 'train',
      plan: {
        targetDurationSec: quickPlan.targetDurationSec,
        estimatedDurationSec: quickPlan.estimatedDurationSec,
        toleranceSec: quickPlan.toleranceSec,
        omittedDomains: quickPlan.omittedDomains,
        omittedReviews: quickPlan.omittedReviews,
        selectedTypes: quickPlan.selected.map(candidate => candidate.type),
      },
    });
  }

  function launchBenchmarkSession({ confirmedOverwrite = false } = {}) {
    if (benchmarkLoadingRef.current) return;
    setUnavailableDrillNotice(null);
    const intent = launchIntentRef.current + 1;
    launchIntentRef.current = intent;
    benchmarkLoadingRef.current = true;
    setBenchmarkState('loading');
    setBenchmarkError(null);
    getPostBenchmarkProtocol({ silent: true })
      .then((protocol) => {
        if (!mountedRef.current || launchIntentRef.current !== intent) return;
        const form = protocol?.forms?.find(candidate => candidate.formId === protocol.nextFormId);
        if (!form) throw new Error('No benchmark form is available');
        const drillConfigs = form.tasks.map(task => ({
          type: task.type,
          domain: task.domain,
          config: { ...task.config },
          timeLimitSec: task.timeLimitSec,
        }));
        const startPayload = {
          drills: drillConfigs,
          conditions: buildCleanConditions(conditions),
          benchmark: {
            protocolId: protocol.protocolId,
            protocolVersion: protocol.protocolVersion,
            scorerVersion: protocol.scorerVersion,
            formId: form.formId,
          },
        };
        if (confirmedOverwrite) onStart(startPayload, { confirmedOverwrite: true });
        else requestStart(startPayload);
      })
      .catch((error) => {
        if (!mountedRef.current || launchIntentRef.current !== intent) return;
        setBenchmarkError(error.message || 'Benchmark could not be loaded');
      })
      .finally(() => {
        if (!mountedRef.current || launchIntentRef.current !== intent) return;
        benchmarkLoadingRef.current = false;
        setBenchmarkState('idle');
      });
  }

  function handleBenchmarkSession() {
    launchBenchmarkSession();
  }

  // Focused practice on a single domain: run every enabled drill in that domain
  // (not one random pick, unlike the balanced quick session) so the weakest
  // domain gets a substantive workout.
  function handleFocusDomain(domainKey) {
    const drills = enabledDomains[domainKey];
    if (!drills || drills.length === 0) return;
    invalidatePendingBenchmark();
    requestStart({ drills: drills.map(d => buildFocusDrillConfig(d, drillCatalog, domainKey)), conditions: buildCleanConditions(conditions), training: mode === 'train' });
  }

  // Start a session with exactly ONE recommended drill (issue #2100): an Up next
  // rec that names a specific drill takes the user into THAT drill, not every
  // drill in its domain. No-op if the drill isn't currently enabled.
  function startDrillByType(type, { training = mode === 'train' } = {}) {
    const entry = allEnabledDrills.find(d => d.type === type);
    if (!entry) return;
    if (entry.source === 'llm' && !hasLlmProvider) return;
    invalidatePendingBenchmark();
    requestStart({ drills: [buildFocusDrillConfig(entry, drillCatalog)], conditions: buildCleanConditions(conditions), training });
  }

  function startUntimedDrillByType(type) {
    startDrillByType(type, { training: true });
  }

  // Launch a single due maintenance-review rep from an "Up next" skill-review
  // recommendation (issue #2100). The rep carries the `review`/`reviewSkillId`
  // markers the server needs to record the re-verification — a plain focus/Full
  // session would NOT resolve the scheduled review, so we NEVER fall back to one.
  // If the matching rep isn't in the preloaded set (still pending, or beyond the
  // first page), fetch fresh on demand; if it still can't be found there's no
  // runnable rep, so do nothing rather than start an unrelated session.
  async function startReviewRep(rec) {
    invalidatePendingBenchmark();
    const skillId = rec.id.replace(/^skill-review:/, '');
    let rep = allowedReviewReps.find(r => r.skillId === skillId);
    if (!rep) {
      const fresh = await getPostReviewReps(5, { silent: true }).then(r => r?.reps || []).catch(err => {
        toast.error(`Could not load the review rep: ${err.message}`);
        return null;
      });
      if (!fresh) return;
      rep = fresh.filter(r => topicAllowed(r.type)).find(r => r.skillId === skillId);
    }
    if (!rep) return;
    const drillConfig = {
      type: rep.type,
      domain: DRILL_TO_DOMAIN[rep.type],
      config: rep.config,
      timeLimitSec: DOMAINS[DRILL_TO_DOMAIN[rep.type]]?.timeBudgetSec,
      isReview: true,
      reviewLabel: rep.label,
      ...(rep.providerId && { providerId: rep.providerId }),
    };
    requestStart({ drills: [drillConfig], conditions: buildCleanConditions(conditions), training: mode === 'train' });
  }

  // How the launcher acts on a recommendation: either an in-page session start
  // (`onClick`) or a navigation (`to`). A rec that targets the launcher should DO
  // the practice, not navigate to the page the user is already on (issue #2100
  // review); routed recs (/post/memory/…, /post/morse/copy) stay links. Shared by
  // the primary Start CTA and the "Up next" rows so the two can never diverge
  // (issue #3249). Returns null when the rec isn't actionable right now.
  function recAction(rec) {
    if (!rec) return null;
    if (rec.kind === 'benchmark-due') return { onClick: handleBenchmarkSession };
    // Launch due Learn cards directly into practice instead of the deck list;
    // fall back to /post/learn only when no due cards are runnable right now.
    if (rec.kind === 'learn-due') {
      const learnRunnable = allEnabledDrills.some(d => d.type === 'learn-cards');
      if (learnRunnable) return { onClick: () => startDrillByType('learn-cards') };
      return { to: '/post/learn' };
    }
    if (rec.deepLink && rec.deepLink !== '/post/launcher') return { to: rec.deepLink };
    // Launch the actual review rep (with its markers), not plain practice.
    if (rec.kind === 'skill-review') return { onClick: () => startReviewRep(rec) };
    // Start the EXACT recommended drill when it's enabled and in an allowed
    // module; else (no specific drill) start a Full POST.
    const domainKey = rec.drillType ? DRILL_TO_DOMAIN[rec.drillType] : null;
    const drillRunnable = domainKey && sessionEnabledDomains[domainKey]
      && sessionEnabledDomains[domainKey].some(d => d.type === rec.drillType);
    if (drillRunnable) return { onClick: () => startDrillByType(rec.drillType) };
    return hasSessionDrills ? { onClick: handleStart } : null;
  }

  // The Start card's primary CTA. Normally the top recommendation; when the
  // recommendations fetch failed (the panel is empty) it degrades to a plain
  // Full POST so the card always leads with a runnable action.
  // The label is prefixed rather than echoing the rec title verbatim: the same
  // title also renders in the "Up next" row below, and two identical labels on
  // one screen read as a duplicate rather than as "this is the recommended one."
  const topRec = recommendations[0] || null;
  const topRecAction = recAction(topRec);
  const benchmarkRec = recommendations.find(rec => rec?.kind === 'benchmark-due' && !rec.practicedToday) || null;
  const benchmarkDue = Boolean(benchmarkRec || (benchmarkStatus?.due && !benchmarkStatus?.ranToday));
  const primaryAction = topRecAction
    // Once everything in the rotation has been practiced today the top rec is
    // one of those (they're demoted, not dropped) — say so on the CTA, matching
    // the "Done today" badge the same rec carries in Up next (#3563).
    ? {
      ...topRecAction,
      label: `Start: ${topRec.title}`,
      detail: [topRec.detail, topRec.practicedToday ? 'Already done today' : null].filter(Boolean).join(' · ') || null,
    }
    : (hasSessionDrills
      ? { onClick: handleStart, label: `Start: ${mode === 'train' ? 'Full Training' : 'Full Test'}`, detail: null }
      : null);

  if (effectiveStartBenchmark && !activeRun) {
    return (
      <AutoStartBenchmark
        onConsumed={onBenchmarkStartConsumed}
        onStart={handleBenchmarkSession}
      />
    );
  }

  if (startDrill && !activeRun) {
    if (drillDispatchedRef.current || requestedDrill?.status === 'loading') return STARTING_UNTIMED_DRILL;
    if (requestedDrill?.status === 'ready') {
      return (
        <AutoStartDrill
          key={startDrill}
          onConsumed={onDrillStartConsumed}
          onStart={() => {
            drillDispatchedRef.current = true;
            invalidatePendingBenchmark();
            requestStart({
              drills: [requestedDrill.drillConfig],
              conditions: buildCleanConditions(conditions),
              training: true,
            });
          }}
        />
      );
    }
  }

  // A default/full recommendation may include memory drills, so wait until the
  // item pool is known before deciding whether its session is runnable.
  // Optional benchmark recommendations are deliberate opt-ins and never auto-start
  // via routine continuation (`?continue=`).
  if (effectiveAutoStartRecommendationId && !activeRun && recommendationsLoaded && memoryItemsState.status !== 'loading' && learnDecksState.status !== 'loading') {
    const recommendation = recommendations.find(rec => rec.id === effectiveAutoStartRecommendationId);
    const autoAction = recommendation?.kind === 'benchmark-due' ? null : recAction(recommendation);
    return (
      <AutoStartRecommendation
        action={autoAction}
        onConsumed={() => {
          invalidatePendingBenchmark();
          onAutoStartConsumed?.();
        }}
        onNavigate={onNavigate}
      />
    );
  }

  const isSavingRun = activeRun?.state === 'saving';
  const isLoadingNextDrill = activeRun?.state === 'loading';
  const activeRunStateLabel = isSavingRun
    ? 'Save in progress'
    : isLoadingNextDrill
      ? 'Loading next drill…'
      : activeRun?.state === 'complete'
        ? 'Ready to review & save'
        : activeRun?.state === 'between-drills'
          ? 'Between drills'
          : 'In progress';
  const activeRunHeading = activeRun
    ? (isSavingRun ? `Saving ${activeRun.runType} run` : `Saved ${activeRun.runType} run`)
    : '';
  const activeRunDrillWord = activeRun?.totalCount === 1 ? 'drill' : 'drills';

  const validatedReturnTo = readReturnPath(location.search);
  const activeUnavailableNotice = unavailableDrillNotice && !(startDrill && requestedDrill?.status === 'ready')
    ? unavailableDrillNotice
    : null;
  const unavailableNoticeMeta = activeUnavailableNotice
    ? (UNAVAILABLE_DRILL_REASON_META[activeUnavailableNotice.reason] || UNAVAILABLE_DRILL_REASON_META['unknown-drill'])
    : null;
  const unavailableActionTo = unavailableNoticeMeta
    ? appendReturnPath(unavailableNoticeMeta.actionTo, validatedReturnTo ?? activeUnavailableNotice?.returnTo)
    : null;

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {startDrill && requestedDrill?.status === 'unavailable' && (
        <ConsumeStartDrill
          key={startDrill}
          onRecordUnavailable={() => setUnavailableDrillNotice({
            type: startDrill,
            label: DRILL_LABELS[startDrill] || startDrill,
            reason: requestedDrill.reason,
            returnTo: validatedReturnTo,
          })}
          onConsumed={onDrillStartConsumed}
        />
      )}
      {activeUnavailableNotice && unavailableNoticeMeta && (
        <div
          role="alert"
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 px-4 py-3 text-sm"
        >
          <div className="flex items-start gap-2 text-port-warning min-w-0">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{unavailableNoticeMeta.message(activeUnavailableNotice.label)}</span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <Link
              to={unavailableActionTo}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-port-accent hover:underline"
            >
              {unavailableNoticeMeta.actionLabel}
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
            <button
              type="button"
              onClick={() => setUnavailableDrillNotice(null)}
              className="port-btn port-btn-secondary px-3 py-1.5 text-xs"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {activeRun && (
        <section
          aria-label="In-progress session"
          className="bg-port-card border border-port-accent/40 rounded-lg p-4 space-y-3"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-port-accent/15 text-port-accent">
                  {activeRun.runType}
                </span>
                <span className="text-sm font-medium text-port-text">
                  {activeRunHeading}
                </span>
                <span className="text-xs text-port-text-muted">
                  · {activeRunStateLabel}
                </span>
              </div>
              <p className="text-xs text-port-text-muted">
                {activeRun.completedCount} of {activeRun.totalCount} {activeRunDrillWord} completed
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  invalidatePendingBenchmark();
                  setPendingStart(null);
                  onClearExternalPendingStart?.();
                  onResumeRun?.();
                }}
                className="port-btn port-btn-primary px-4 py-2 text-sm"
              >
                <Play size={15} />
                Resume
              </button>
              <button
                type="button"
                onClick={() => {
                  invalidatePendingBenchmark();
                  setPendingStart(null);
                  onClearExternalPendingStart?.();
                  onDiscardRun?.();
                }}
                className="port-btn port-btn-danger px-3 py-2 text-sm"
              >
                <Trash2 size={15} />
                Discard
              </button>
            </div>
          </div>

          {effectivePendingStart && (
            <div
              role="alert"
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 px-3 py-2.5 text-sm"
            >
              <div className="flex items-start gap-2 text-port-warning min-w-0">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                <span>
                  {isSavingRun
                    ? `A ${activeRun.runType} run is currently saving (${activeRun.completedCount} of ${activeRun.totalCount} ${activeRunDrillWord} completed). Starting a new session now will detach from that pending save.`
                    : `Starting a new session will replace your saved ${activeRun.runType} run (${activeRun.completedCount} of ${activeRun.totalCount} ${activeRunDrillWord} completed).`}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleCancelOverwrite}
                  className="port-btn port-btn-secondary px-3 py-1.5 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmOverwrite}
                  className="port-btn port-btn-danger px-3 py-1.5 text-xs"
                >
                  Replace &amp; start
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {reviewRepsError && (
        <ListLoadError what="due skill reviews" error={reviewRepsError} onRetry={loadReviewReps} />
      )}

      {/* Main + sidebar: primary session flow on the left, drill summaries + history on the right */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_22rem] gap-6 items-start">
        {/* Primary flow — kept above the fold */}
        <div className="space-y-6 min-w-0">
          {/* Start — the first thing on the page, so a daily-habit user never has
              to scroll past status/goals/analytics to begin (issue #3249). Holds
              the recommended next action, both session starts, and the mode
              toggle; the optional Conditions form is collapsed behind a
              disclosure so it can't push the buttons below the fold. */}
          <PostStartCard
            primaryAction={primaryAction}
            compositionExcludesAll={compositionExcludesAll}
            domainCount={domainCount}
            quickPlan={quickPlan}
            quickDurationMin={quickDurationMin}
            quickDurationSaveState={quickDurationSaveState}
            handleQuickDurationChange={handleQuickDurationChange}
            handleQuickSession={handleQuickSession}
            hasSessionDrills={hasSessionDrills}
            handleStart={handleStart}
            mode={mode}
            setMode={setMode}
            benchmarkDue={benchmarkDue}
            benchmarkRecommendation={benchmarkRec}
            benchmarkState={benchmarkState}
            benchmarkError={benchmarkError}
            handleBenchmarkSession={handleBenchmarkSession}
            conditions={conditions}
            setConditions={setConditions}
            showConditions={showConditions}
            setShowConditions={setShowConditions}
          />
          {/* Learn Cards cold-start setup strip — shown directly below Start
              when Learn is enabled in session composition and zero decks are
              confirmed, keeping starter-deck onboarding above the fold. */}
          {showLearnSetup && (
            <section
              aria-label="Learn Cards setup"
              className="bg-port-card border border-port-border rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <GraduationCap size={16} className="text-teal-400 shrink-0" aria-hidden="true" />
                  <h3 className="text-sm font-medium text-port-text">Learn Cards</h3>
                </div>
                <p className="text-xs text-port-text-muted">
                  No decks yet. Pick a starter deck or add custom cards to start spaced recall.
                </p>
              </div>
              <Link
                to="/post/learn"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-port-accent hover:underline shrink-0"
              >
                Set up Learn Cards
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
            </section>
          )}
          <PostAnalyticsSection
            today={today}
            recentSessions={recentSessions}
            stats={stats}
            statsWeek={statsWeek}
            goals={config.goals}
            morseWpm={morseWpm}
            todayMinutesTotal={todayMinutesTotal}
            enabledDomains={enabledDomains}
            handleFocusDomain={handleFocusDomain}
            recommendations={recommendations}
            recAction={recAction}
          />

          {/* Maintenance-review nudge (issue #2096) — mastered skills due for a
              refresh, mixed into the next Quick or Full POST session as labeled review reps. */}
          {allowedReviewReps.length > 0 && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-port-warning/10 border border-port-warning/30 text-sm text-port-warning">
              <Target size={16} className="mt-0.5 shrink-0" />
              <span>
                {allowedReviewReps.length} skill{allowedReviewReps.length > 1 ? 's' : ''} due for a maintenance rep
                {' '}— a quick or full session will mix {allowedReviewReps.length > 1 ? 'them' : 'it'} in: {allowedReviewReps.slice(0, 2).map(r => r.label).join(', ')}
              </span>
            </div>
          )}
        </div>

        {/* Sidebar — drill summaries + recent sessions flow alongside on desktop */}
        <PostDrillsSidebar
          drillCatalog={drillCatalog}
          providers={providers}
          recentSessions={recentSessions}
          setHowItWorksType={setHowItWorksType}
          onEnableExecutiveControlPack={handleEnableExecutiveControlPack}
          enablingExecutiveControl={enablingExecutiveControl}
          onTrainDrill={startUntimedDrillByType}
        />
      </div>

      <CognitiveDrillTutorialPreview
        type={howItWorksType}
        drillConfig={howItWorksType ? config.cognitive?.drillTypes?.[howItWorksType] : null}
        cognitiveProgress={cognitiveProgress}
        onClose={() => setHowItWorksType(null)}
      />
    </div>
  );
}
