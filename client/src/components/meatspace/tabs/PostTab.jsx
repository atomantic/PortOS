import { Suspense, startTransition, useCallback, useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from '../../../lib/router/index.js';
import { Loader } from '../../icons';
import {
  getPostConfig,
  getPostRecommendations,
  getPostSessions,
  getPostStats,
} from '../../../services/apiMeatspace.js';
import { usePostSession } from '../post/usePostSession';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';
import { POST_PROMPT_SURFACES } from '../../../../../server/lib/post/postFunnel.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import PostSessionLauncher from '../post/PostSessionLauncher';
// usePostSession starts scoring before the basic drill renderer mounts.
import PostDrillRunner from '../post/PostDrillRunner';
import { LLM_DRILL_TYPES, COGNITIVE_DRILL_TYPES, LEARN_DRILL_TYPES, DRILL_TO_DOMAIN } from '../post/constants';
import { ELEMENTS_MODE_IDS, MEMORY_PRACTICE_MODE_IDS, MORSE_MODE_IDS } from '../post/trainerModes';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { appendReturnPath, readReturnPath } from '../../../lib/returnPath.js';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';

const PostSessionResults = lazyWithReload(() => import('../post/PostSessionResults'));
const PostSessionDetail = lazyWithReload(() => import('../post/PostSessionDetail'));
const PostDrillConfig = lazyWithReload(() => import('../post/PostDrillConfig'));
const PracticePlan = lazyWithReload(() => import('../post/PracticePlan'));
const PracticeLibrary = lazyWithReload(() => import('../post/PracticeLibrary'));
const MemoryBuilder = lazyWithReload(() => import('../post/MemoryBuilder'));
const LearnCards = lazyWithReload(() => import('../post/LearnCards'));
const DrillTransition = lazyWithReload(() => import('../post/DrillTransition'));
const WordplayTrainer = lazyWithReload(() => import('../post/WordplayTrainer'));

// The largest trainers, runners and chart views load the first time their drill opens,
// so the launcher, config and progress views never download them. Each starts
// its clock in its own mount effect, so the time a chunk takes to arrive is
// never counted against a timed drill: the Suspense fallback stays on screen
// until the component mounts.
const PostLlmDrillRunner = lazyWithReload(() => import('../post/PostLlmDrillRunner'));
const PostCognitiveDrillRunner = lazyWithReload(() => import('../post/PostCognitiveDrillRunner'));
const MemoryPractice = lazyWithReload(() => import('../post/MemoryPractice'));
const ElementsSong = lazyWithReload(() => import('../post/ElementsSong'));
const MorseTrainer = lazyWithReload(() => import('../post/MorseTrainer'));
const RhetoricTrainer = lazyWithReload(() => import('../post/RhetoricTrainer'));
// History and Progress draw charts the launcher never needs.
const PostHistory = lazyWithReload(() => import('../post/PostHistory'));
const PostProgress = lazyWithReload(() => import('../post/PostProgress'));

// The live in-progress run lives at /post/session/run; every OTHER `:subtab`
// under the `session` tab is a saved session id served at /post/session/:id.
// (The `session` tab is intentionally NOT a nav-manifest destination: the run
// is transient and the results view is a param route — both are reached via the
// launcher and History, mirroring how other `:id` detail routes aren't
// individually registered.)
const RUN_SUBROUTE = 'run';
const isRunSubroute = (subtab) => subtab === RUN_SUBROUTE;

// RESERVED memory sub-routes (`/post/memory/:subtab`) — segments that name a
// dedicated study surface rather than a memory item id. `elements` is the only
// one today; kept as a const so the guard below and the nav-manifest contract
// test (server/lib/navManifest.test.js) share one source of truth. Any OTHER
// `:subtab` is a memory ITEM id, mirroring how the session tab reserves `run`
// and treats every other subtab as a saved session id (issue #3249).
export const MEMORY_SUBROUTES = [
  { id: 'elements', label: 'Elements' },
];
const MEMORY_SUBROUTE_IDS = MEMORY_SUBROUTES.map((s) => s.id);

// A recommendation's deepLink may carry its own query string / hash; only the
// PATH decides whether it points at a different surface than the one in view.
const deepLinkPath = (deepLink) => String(deepLink || '').split(/[?#]/)[0];

// Query param carrying the restart nonce (see `restartInPlace` below).
const RUN_PARAM = 'run';

// `?mode=train&drill=<type>` launches one untimed drill once; the launcher consumes
// and clears `drill` (plus any conflicting `start`/`continue` launch intents) before
// starting so reload/Back never restarts it or falls through to scored work.
function readStartTrainingDrill(search) {
  const params = new URLSearchParams(search);
  if (params.get('mode') !== 'train') return null;
  const drill = params.get('drill')?.trim();
  return drill || null;
}
// `?start=one` runs one short drill straight away and saves it by itself
// (lapsed runs with recorded answers auto-save as lapsed; zero-answer lapsed
// runs stay manual). The run keeps the params in its URL, so a reload still
// saves and still knows `?returnTo=`. Yields to `?mode=train&drill=<type>` so
// conflicting deep links never accidentally launch scored work.
const isOneDrillRun = (search) => !readStartTrainingDrill(search) && new URLSearchParams(search).get('start') === 'one';
// `?start=benchmark` launches the next alternating fixed benchmark form once;
// the launcher consumes and clears the param before starting so reload/Back never restarts it.
const isBenchmarkRun = (search) => !readStartTrainingDrill(search) && new URLSearchParams(search).get('start') === 'benchmark';
// Optional fixed benchmark recommendations are deliberate opt-ins and must never
// be launched automatically by routine continuation.
const isOptionalBenchmarkRec = (rec) => rec?.kind === 'benchmark-due' || rec?.id === 'benchmark:foundation';

// States that carry an in-progress, saving, or unsaved run in localStorage (`post.activeRun`).
// `saving` is restored to `complete` by `loadRunSnapshot()`, and `loading` during `nextDrill`
// retains completed results (`drillResults.length > 0`) and the prior between-drills snapshot.
const RESTORABLE_RUN_STATES = new Set(['drilling', 'between-drills', 'complete', 'saving']);

function findMatchingLiveDrill(sessionDrills, sessionDrillResults, weakDrill) {
  const drills = Array.isArray(sessionDrills) ? sessionDrills : [];
  if (!drills.length || !weakDrill?.type) return null;

  const targetMemoryItemId = weakDrill.memoryItemId
    ?? weakDrill.config?.memoryItemId
    ?? weakDrill.difficulty?.memoryItemId
    ?? null;
  const matchesMetadata = (drill) => {
    if (!drill || drill.type !== weakDrill.type) return false;
    const drillMemoryItemId = drill.config?.memoryItemId ?? drill.memoryItemId ?? null;
    if (targetMemoryItemId && drillMemoryItemId && drillMemoryItemId !== targetMemoryItemId) {
      return false;
    }
    if (weakDrill.providerId && drill.providerId && drill.providerId !== weakDrill.providerId) {
      return false;
    }
    if (weakDrill.model && drill.model && drill.model !== weakDrill.model) {
      return false;
    }
    return true;
  };

  const results = Array.isArray(sessionDrillResults) ? sessionDrillResults : [];
  let resultIndex = results.indexOf(weakDrill);
  if (resultIndex === -1 && weakDrill.id) {
    resultIndex = results.findIndex((r) => r?.id && r.id === weakDrill.id);
  }
  if (resultIndex >= 0 && matchesMetadata(drills[resultIndex])) {
    return drills[resultIndex];
  }

  // Fallback only when a single live drill unambiguously matches the weak result.
  const candidates = drills.filter(matchesMetadata);
  return candidates.length === 1 ? candidates[0] : null;
}

function buildReturnToQuery(search) {
  const returnTo = readReturnPath(search);
  if (!returnTo) return '';
  const params = new URLSearchParams();
  params.set('returnTo', returnTo);
  return `?${params.toString()}`;
}

export default function PostTab({ tab = 'launcher', subtab, mode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [config, setConfig] = useState(null);
  // Distinct from `config === null` (still loading): a rejected read must show a
  // retryable error, never the loading sentence.
  const [configError, setConfigError] = useState(null);
  const [recentSessions, setRecentSessions] = useState([]);
  const [sessionsError, setSessionsError] = useState(null);
  const [stats, setStats] = useState(null);
  const [statsWeek, setStatsWeek] = useState(null);
  const session = usePostSession();
  // The page on screen, null once POST is left. A slow start, save, or routine
  // continuation compares it with the page it began on, so its answer never
  // pulls back someone who has moved on.
  const hereRef = useRef(null);
  useEffect(() => {
    hereRef.current = location.pathname;
    return () => { hereRef.current = null; };
  }, [location.pathname]);
  // Seed items handed to the routed practice surfaces so a click from the list
  // skips the refetch. The URL is still the source of truth — a seed is only
  // used when its id matches the route, and a cold deep link has none.
  const [elementsItem, setElementsItem] = useState(null);
  const [memoryItem, setMemoryItem] = useState(null);
  const [pendingStart, setPendingStart] = useState(null);

  useEffect(() => { loadData(); }, []);

  // Background saves persist while the user stays on the results screen;
  // refresh launcher stats/history immediately so leaving without clicking
  // Done still reflects the completed session.
  useEffect(() => {
    if (session.state === 'saved') loadData();
  }, [session.state]);

  // A live/restored run is the source of truth for /post/session/run; if we land
  // there with nothing to run (direct nav, or after reset), bounce to launcher.
  useEffect(() => {
    if (tab === 'session' && isRunSubroute(subtab) && session.state === 'idle') {
      navigate('/post/launcher', { replace: true });
    }
  }, [tab, subtab, session.state, navigate]);

  // A prompt link names its surface in `?from=`. Capture it in a ref and count
  // the open, then drop the param so a reload or bookmark is not counted as
  // another prompted visit while starts during this visit still attribute cleanly.
  const promptSurfaceRef = useRef(null);
  const urlFrom = tab === 'launcher' ? new URLSearchParams(location.search).get('from') : null;
  const validatedFrom = POST_PROMPT_SURFACES.includes(urlFrom) ? urlFrom : null;
  useEffect(() => {
    if (!validatedFrom) return;
    promptSurfaceRef.current = validatedFrom;
    reportPostFunnelStep('opened', validatedFrom);
    const params = new URLSearchParams(location.search);
    params.delete('from');
    const rest = params.toString();
    navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
  }, [validatedFrom, location.pathname, location.search, navigate]);

  async function loadData() {
    let sessionsFailure = null;
    let configFailure = null;
    const [cfg, sessions, st, stWeek] = await Promise.all([
      getPostConfig({ silent: true }).catch(err => { configFailure = err; return null; }),
      getPostSessions(undefined, undefined, { silent: true, summary: true }).catch(err => { sessionsFailure = err; return null; }),
      getPostStats(30, { silent: true }).catch(() => null),
      getPostStats(7, { silent: true }).catch(() => null)
    ]);
    // Keep a previously loaded config on a failed retry-read; only a first load
    // with no config falls to the error state.
    setConfigError(configFailure);
    if (!configFailure) setConfig(cfg);
    // A failed sessions read keeps the last list and raises a notice, so it never
    // reads as "no sessions today".
    setSessionsError(sessionsFailure);
    if (!sessionsFailure) setRecentSessions(sessions || []);
    setStats(st);
    setStatsWeek(stWeek);
  }

  const configLoadError = (
    <ListLoadError what={`${WORKSPACES.brainTraining.label} configuration`} error={configError} onRetry={loadData} />
  );

  // `started` is the generated first drill, `left` that nobody is waiting for it any more.
  async function startRun(options, { overwrite = false } = {}) {
    const started = await session.startSession(overwrite ? { ...options, overwrite: true } : options);
    if (started) reportedRunKeyRef.current = null;
    if (hereRef.current === location.pathname) return { started };
    if (hereRef.current && started) session.reset();
    return { left: true };
  }

  const reportStarted = useCallback(() => {
    const surface = promptSurfaceRef.current || validatedFrom;
    if (surface) reportPostFunnelStep('started', surface);
    else reportPostFunnelStep('started');
  }, [validatedFrom]);

  const reportedRunKeyRef = useRef(null);
  useEffect(() => {
    if (session.state === 'idle') reportedRunKeyRef.current = null;
  }, [session.state]);

  const reportRunStarted = useCallback(() => {
    const runKey = session.runId || 'active-run';
    if (reportedRunKeyRef.current === runKey) return;
    reportedRunKeyRef.current = runKey;
    reportStarted();
  }, [session.runId, reportStarted]);

  const hasRestorableRun = RESTORABLE_RUN_STATES.has(session.state)
    || (session.state === 'loading' && (session.drillResults?.length ?? 0) > 0);
  useEffect(() => {
    if (!hasRestorableRun) setPendingStart(null);
  }, [hasRestorableRun]);
  const activeRun = hasRestorableRun ? {
    state: session.state,
    completedCount: session.drillResults?.length ?? 0,
    totalCount: Math.max(session.drillCount ?? session.drills?.length ?? 0, session.drillResults?.length ?? 0),
    runType: session.benchmark ? 'Benchmark' : (session.isTraining ? 'Training' : 'Scored'),
  } : null;

  async function handleStart(options, { confirmedOverwrite = false, replaceCompleted = false } = {}) {
    if (!confirmedOverwrite && (session.syncFromStorage?.() || (!replaceCompleted && hasRestorableRun))) {
      setPendingStart(options ? { kind: 'session', options } : null);
      if (location.pathname !== '/post/launcher') {
        navigate(`/post/launcher${buildReturnToQuery(location.search)}`);
      }
      return;
    }
    setPendingStart(null);
    const { started } = await startRun(options, { overwrite: confirmedOverwrite });
    if (!started) return;
    navigate(`/post/session/run${buildReturnToQuery(location.search)}`);
  }

  // Replaces the start link in history, so Back leaves POST instead of starting another drill.
  async function handleStartOne(drill, { confirmedOverwrite = false } = {}) {
    if (!confirmedOverwrite && (session.syncFromStorage?.() || hasRestorableRun)) {
      setPendingStart(drill ? { kind: 'one', pick: { drill } } : null);
      if (location.pathname !== '/post/launcher') {
        navigate(`/post/launcher${buildReturnToQuery(location.search)}`, { replace: true });
      }
      return;
    }
    setPendingStart(null);
    const { started, left } = drill ? await startRun({ drills: [drill] }, { overwrite: confirmedOverwrite }) : {};
    if (left) return;
    if (!started) {
      navigate(`/post/launcher${buildReturnToQuery(location.search)}`, { replace: true });
      return;
    }
    navigate(`/post/session/run${location.search}`, { replace: true });
  }

  // The top recommendation deep-links to the page already in view — which a
  // sub-50% run legitimately produces, since the drill just missed is the very
  // item the scheduler resurfaces first. `navigate()` to the current URL is a
  // no-op, so bump a `run` nonce instead: it flows into each practice surface's
  // key below and remounts the drill for a fresh run. Unrelated params survive
  // (Morse threads its `?ref=` reference tab through the URL).
  function restartInPlace() {
    const params = new URLSearchParams(location.search);
    const current = Number(params.get(RUN_PARAM));
    params.set(RUN_PARAM, String(Number.isFinite(current) ? current + 1 : 1));
    navigate(`${location.pathname}?${params}`);
  }

  // Find and route to the next unpracticed item in the daily routine.
  async function continueDailyRoutine(options) {
    const beforeNavigate = typeof options?.beforeNavigate === 'function' ? options.beforeNavigate : null;
    const origin = location.pathname;
    const returnTo = readReturnPath(location.search);
    // Fetch 2 so an optional benchmark-due entry at #0 cannot hide the next daily routine item.
    const result = await getPostRecommendations(2).catch(() => null);
    if (hereRef.current !== origin) {
      if (hereRef.current) beforeNavigate?.();
      return;
    }
    beforeNavigate?.();
    const recommendations = result?.recommendations || [];
    const benchmarkDue = Boolean(
      recommendations.some(rec => isOptionalBenchmarkRec(rec) && !rec.practicedToday)
      || (result?.benchmark?.due && !result?.benchmark?.ranToday),
    );
    const recommendation = recommendations.find(rec => !isOptionalBenchmarkRec(rec));
    // The server sinks anything already practiced today to the bottom, so a top
    // rec still flagged means nothing NEW is left in the rotation — end at the
    // launcher rather than handing back the drill just finished (issue #3563).
    if (!recommendation || recommendation.practicedToday) {
      if (recommendation) {
        toast.success(
          benchmarkDue
            ? "That's everything in today's routine — an optional Foundation Benchmark is due on the launcher"
            : "That's everything in today's routine — nice work",
        );
      }
      navigate(appendReturnPath('/post/launcher', returnTo));
      return;
    }
    const target = deepLinkPath(recommendation.deepLink);
    if (target && target !== '/post/launcher') {
      if (target === origin) restartInPlace();
      else navigate(appendReturnPath(recommendation.deepLink, returnTo));
      return;
    }
    const params = new URLSearchParams();
    params.set('continue', recommendation.id);
    if (returnTo) params.set('returnTo', returnTo);
    navigate(`/post/launcher?${params.toString()}`);
  }

  // Save success either continues the daily recommendation chain or opens a
  // deep-linkable SCORED result. Training runs have durable ids too, but the
  // scored-session detail endpoint deliberately excludes them, so they return
  // to the launcher instead of navigating to a guaranteed not-found route.
  async function handleSaved(savedSession, { continueDaily = false } = {}) {
    const savedGeneration = session.runGeneration;
    const isStale = () => (
      savedGeneration !== undefined
      && typeof session.isCurrentRun === 'function'
      && !session.isCurrentRun(savedGeneration)
    );
    await loadData();
    if (isStale()) return;
    // The router moves in a transition. Clearing the run in one too lands both at once;
    // on its own it would first show an idle run, which bounces to the launcher.
    const left = hereRef.current !== location.pathname;
    const resetRun = () => startTransition(() => {
      if (savedGeneration !== undefined) session.reset(savedGeneration);
      else session.reset();
    });
    if (left) {
      if (hereRef.current) resetRun();
      return;
    }
    if (continueDaily) {
      await continueDailyRoutine({ beforeNavigate: resetRun });
      return;
    }
    const returnTo = readReturnPath(location.search);
    const isLearnCardsRun = Boolean(
      savedSession?.attempts?.some((attempt) => LEARN_DRILL_TYPES.includes(attempt?.drillType))
      || session.drillResults?.some((result) => LEARN_DRILL_TYPES.includes(result?.type))
      || session.drills?.some((drill) => LEARN_DRILL_TYPES.includes(drill?.type))
    );
    resetRun();
    if (savedSession?.id && !savedSession.training) {
      const oneDrill = isOneDrillRun(location.search);
      const params = new URLSearchParams();
      if (oneDrill) params.set('completed', '1');
      if (returnTo) params.set('returnTo', returnTo);
      const query = params.toString();
      navigate(`/post/session/${savedSession.id}${query ? `?${query}` : ''}`, { replace: oneDrill });
    } else if (returnTo) {
      navigate(returnTo);
    } else if (isLearnCardsRun) {
      navigate('/post/learn');
    } else {
      navigate('/post/launcher');
    }
  }

  async function handlePracticeWeakDrill(weakDrill, { origin = 'live' } = {}) {
    if (!weakDrill?.type) return;
    const isLiveOrigin = origin === 'live';
    const matchingDrill = isLiveOrigin
      ? findMatchingLiveDrill(session.drills, session.drillResults, weakDrill)
      : null;
    const rawConfig = isLiveOrigin
      ? (matchingDrill?.config || weakDrill.config || weakDrill.difficulty)
      : (weakDrill.config || weakDrill.difficulty);
    const baseConfig = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
      ? { ...rawConfig }
      : {};
    if (weakDrill.memoryItemId && !baseConfig.memoryItemId) {
      baseConfig.memoryItemId = weakDrill.memoryItemId;
    }
    delete baseConfig.review;
    delete baseConfig.reviewSkillId;
    const domain = matchingDrill?.domain || weakDrill.domain || DRILL_TO_DOMAIN[weakDrill.type];
    const timeLimitSec = matchingDrill?.timeLimitSec ?? weakDrill.timeLimitSec;
    const providerId = matchingDrill?.providerId ?? weakDrill.providerId;
    const model = matchingDrill?.model ?? weakDrill.model;
    const drillConfig = {
      type: weakDrill.type,
      ...(domain ? { domain } : {}),
      config: baseConfig,
      ...(timeLimitSec ? { timeLimitSec } : {}),
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
    };
    void loadData();
    // Live results already saved the finished run before invoking this handler,
    // so it may replace that finished run (while still guarding against a
    // different live run in another tab via syncFromStorage). Saved/historical
    // session views must never silently replace an active or restorable run.
    await handleStart(
      { drills: [drillConfig], training: true },
      { replaceCompleted: isLiveOrigin && (session.state === 'complete' || session.state === 'saved') },
    );
  }

  function handleConfigSaved(newConfig) {
    setConfig(newConfig);
    navigate('/post/launcher');
  }

  function handleBack() {
    if (session.state === 'idle' || session.state === 'saved') {
      session.reset();
      navigate('/post/launcher');
    }
  }

  // Restart nonce set by `restartInPlace`. Folded into the key of every surface
  // `continueDailyRoutine` can target, so a same-page "continue" remounts the
  // drill instead of leaving its completion screen on screen.
  const runNonce = new URLSearchParams(location.search).get(RUN_PARAM) || '';

  const currentDrillConfig = session.drills[session.currentDrillIndex];
  const activeType = currentDrillConfig?.type || session.currentDrill?.type;
  const isLlmDrill = activeType ? LLM_DRILL_TYPES.includes(activeType) : false;
  const isCognitiveDrill = activeType ? COGNITIVE_DRILL_TYPES.includes(activeType) : false;

  function renderView() {
    // Active run / saved-session results live at their own URLs: /post/session/run
    // (the live run) and /post/session/:id (any saved session — shareable).
    // Handled before the tab `switch` so `session` isn't a nav-manifest tab.
    if (tab === 'session') {
      if (!isRunSubroute(subtab)) {
        // Any non-`run` subtab is a saved session id.
        const returnPath = readReturnPath(location.search);
        const justCompleted = new URLSearchParams(location.search).get('completed') === '1';
        return (
          <PostSessionDetail
            id={subtab}
            onBack={() => navigate('/post/history')}
            returnPath={returnPath}
            justCompleted={justCompleted}
            onContinue={continueDailyRoutine}
            onOpenLauncher={() => navigate('/post/launcher')}
            onPracticeDrill={(weakDrill) => handlePracticeWeakDrill(weakDrill, { origin: 'saved' })}
          />
        );
      }
      // Completed, saving, or background-saved → live results screen with completion actions.
      if (session.state === 'complete' || session.state === 'saving' || session.state === 'saved') {
        return (
          <PostSessionResults
            key={session.runId || 'results'}
            session={session}
            conditions={{}}
            autoNavigate={isOneDrillRun(location.search)}
            returnPath={readReturnPath(location.search)}
            onSaved={handleSaved}
            onPracticeDrill={(weakDrill) => handlePracticeWeakDrill(weakDrill, { origin: 'live' })}
            onBack={handleBack}
          />
        );
      }

      if (session.state === 'between-drills') {
        const nextIndex = session.currentDrillIndex + 1;
        const nextDrill = session.drills[nextIndex];
        if (nextDrill) {
          return (
            <DrillTransition
              nextDrillType={nextDrill.type}
              drillIndex={nextIndex}
              drillCount={session.drillCount}
              completedResults={session.drillResults}
              onContinue={session.nextDrill}
              onFinishEarly={session.finishEarly}
              isBenchmark={Boolean(session.benchmark)}
              error={session.drillError}
            />
          );
        }
      }

      const hasCompletedDrills = session.drillResults.length > 0;
      if (session.state === 'loading') {
        const label = (isLlmDrill || isCognitiveDrill)
          ? `Processing ${currentDrillConfig?.type ? currentDrillConfig.type.replace(/-/g, ' ') : 'drill'}...`
          : 'Loading next drill...';
        const canFinishEarlyWhileLoading = !session.benchmark && hasCompletedDrills;
        return (
          <div className="flex flex-col items-center justify-center h-64 gap-3">
            <Loader size={32} className="text-port-accent-2 animate-spin" />
            <div className="text-gray-400">{label}</div>
            {canFinishEarlyWhileLoading && (
              <button
                type="button"
                onClick={() => session.finishEarly()}
                className="port-btn port-btn-secondary px-4 py-2 text-sm mt-2"
              >
                Finish &amp; save completed drills
              </button>
            )}
          </div>
        );
      }
      if (session.currentDrill && isLlmDrill) {
        return (
          <PostLlmDrillRunner
            drill={session.currentDrill}
            timeLimitSec={session.currentDrill.timeLimitSec}
            drillIndex={session.currentDrillIndex}
            drillCount={session.drillCount}
            onComplete={session.completeLlmDrill}
            onFinishEarly={session.finishEarly}
            onPracticeStart={reportRunStarted}
            hasCompletedDrills={hasCompletedDrills}
            benchmark={session.benchmark}
            isTraining={session.isTraining}
            providerId={currentDrillConfig?.providerId}
            model={currentDrillConfig?.model}
          />
        );
      }
      if (session.currentDrill && isCognitiveDrill) {
        return (
          <PostCognitiveDrillRunner
            drill={session.currentDrill}
            drillIndex={session.currentDrillIndex}
            drillCount={session.drillCount}
            onComplete={session.completeCognitiveDrill}
            onFinishEarly={session.finishEarly}
            onPracticeStart={reportRunStarted}
            hasCompletedDrills={hasCompletedDrills}
            benchmark={session.benchmark}
            isTraining={session.isTraining}
          />
        );
      }
      if (session.currentDrill) return <PostDrillRunner session={session} onPracticeStart={reportRunStarted} />;

      // idle/saved (or a stale loading with no drill): the redirect effect above
      // sends us to the launcher; render a spinner in the meantime.
      return (
        <div className="flex flex-col items-center justify-center h-64 gap-3">
          <Loader size={32} className="text-port-accent animate-spin" />
        </div>
      );
    }

    switch (tab) {
      case 'history':
        return <PostHistory onBack={() => navigate('/post/launcher')} />;
      case 'progress':
        return <PostProgress subtab={subtab} onBack={() => navigate('/post/launcher')} />;
      case 'config':
        // Wait for the async config load before mounting the editor: its state is
        // seeded once from the `config` prop, so mounting on a null/loading config
        // would seed drill defaults and a subsequent Save would overwrite the
        // user's saved settings. Mirrors PostSessionLauncher's null guard.
        return config ? (
          <PostDrillConfig
            config={config}
            onSaved={handleConfigSaved}
            onBack={() => navigate('/post/launcher')}
          />
        ) : configError ? configLoadError : (
          <StackedCardsSkeleton label="Loading configuration" cards={2} />
        );
      case 'explore':
        // The browsable catalog of every test type and study surface. Renders
        // without waiting on `config` — an unloaded config just means no "In your
        // plan" badges, and the catalog itself is static.
        return <PracticeLibrary config={config} onBack={() => navigate('/post/launcher')} />;
      case 'plan':
        // Practice Plan owns "what am I studying" (issue #3252). Same null guard
        // as `config`: the editor seeds its draft state once from the loaded
        // config, so mounting before it resolves would save defaults over the
        // user's settings.
        return config ? (
          <PracticePlan
            config={config}
            onSaved={handleConfigSaved}
            onBack={() => navigate('/post/launcher')}
          />
        ) : configError ? configLoadError : (
          <StackedCardsSkeleton label="Loading practice plan" cards={2} />
        );
      case 'learn':
        // `/post/learn` lists the decks; `:subtab` is a deck id.
        return (
          <LearnCards
            key={subtab || 'decks'}
            deckId={subtab}
            onOpenDeck={(id) => navigate(`/post/learn/${encodeURIComponent(id)}`)}
            onExitDeck={() => navigate('/post/learn')}
            onBack={() => navigate('/post/launcher')}
            onPractice={handleStart}
          />
        );
      case 'wordplay':
        if (!config && configError) return configLoadError;
        // Selected game mode is the `:mode` sub-route (URL is source of truth),
        // mirroring the Morse trainer's `:mode` routing.
        return (
          <WordplayTrainer
            key={`run:${runNonce}`}
            config={config}
            onConfigUpdate={setConfig}
            mode={subtab}
            onSelectMode={(id) => navigate(`/post/wordplay/${id}`)}
            onExitMode={() => navigate('/post/wordplay')}
            onBack={() => navigate('/post/launcher')}
            onContinue={continueDailyRoutine}
            onPracticeStart={reportStarted}
          />
        );
      case 'rhetoric':
        if (!config && configError) return configLoadError;
        return (
          <RhetoricTrainer
            key={`run:${runNonce}`}
            config={config}
            onConfigUpdate={setConfig}
            mode={subtab}
            onSelectMode={(id) => navigate(`/post/rhetoric/${id}`)}
            onExitMode={() => navigate('/post/rhetoric')}
            onBack={() => navigate('/post/launcher')}
            onContinue={continueDailyRoutine}
            onPracticeStart={reportStarted}
          />
        );
      case 'morse': {
        // The `:mode` sub-route (copy/send) is the source of truth; an unknown
        // segment degrades to the mode grid instead of a blank panel.
        const morseMode = MORSE_MODE_IDS.includes(subtab) ? subtab : null;
        // Preserve the current `?ref=` search param across mode transitions so the
        // selected reference tab (tree/length/list) survives entering/exiting a
        // mode — both mode and reference view are deep-linkable, so switching one
        // must not silently reset the other back to its default.
        return (
          <MorseTrainer
            key={`run:${runNonce}`}
            mode={morseMode}
            onSelectMode={(id) => navigate(`/post/morse/${id}${location.search}`)}
            onExitMode={() => navigate(`/post/morse${location.search}`)}
            onBack={() => navigate('/post/launcher')}
            onContinue={continueDailyRoutine}
            onPracticeStart={reportStarted}
          />
        );
      }
      case 'memory': {
        // `/post/memory` → the item list. Any other `:subtab` selects an item:
        // `elements` is the reserved Elements Song surface, everything else is a
        // memory item id. The optional third segment is the practice mode, so a
        // drill is directly linkable (issue #3249). An unrecognized mode degrades
        // to the mode picker, mirroring the MORSE_MODE_IDS guard.
        if (!subtab) {
          return (
            <MemoryBuilder
              onBack={() => navigate('/post/launcher')}
              onSelectItem={(item) => {
                if (item.id === 'elements-song') { setElementsItem(item); navigate('/post/memory/elements'); }
                else { setMemoryItem(item); navigate(`/post/memory/${item.id}`); }
              }}
              onReviewItem={(item) => {
                if (item.id === 'elements-song') navigate('/post/memory/elements/element-flash');
                else navigate(`/post/memory/${item.id}/spaced`);
              }}
            />
          );
        }
        if (MEMORY_SUBROUTE_IDS.includes(subtab)) {
          const elementsMode = ELEMENTS_MODE_IDS.includes(mode) ? mode : null;
          return (
            <ElementsSong
              key={`run:${runNonce}`}
              item={elementsItem}
              mode={elementsMode}
              onSelectMode={(id) => navigate(`/post/memory/elements/${id}`)}
              onExitMode={() => navigate('/post/memory/elements')}
              onBack={() => { setElementsItem(null); navigate('/post/memory'); }}
              onContinue={continueDailyRoutine}
              onPracticeStart={reportStarted}
              loadItemOnMount={!elementsItem}
            />
          );
        }
        const practiceMode = MEMORY_PRACTICE_MODE_IDS.includes(mode) ? mode : null;
        // Only pass the cached item when it actually matches the URL — a stale
        // one from a previous selection would render the wrong item's practice.
        // Keying on the mode remounts the runner per entry, so each run starts
        // from clean state without a manual reset.
        return (
          <MemoryPractice
            key={`${subtab}:${practiceMode || 'picker'}:${runNonce}`}
            itemId={subtab}
            item={memoryItem?.id === subtab ? memoryItem : null}
            mode={practiceMode}
            onSelectMode={(id) => navigate(`/post/memory/${subtab}/${id}`)}
            onExitMode={() => navigate(`/post/memory/${subtab}`)}
            onBack={() => { setMemoryItem(null); navigate('/post/memory'); }}
            onContinue={continueDailyRoutine}
            onPracticeStart={reportStarted}
          />
        );
      }
      default:
        if (!config && configError) return configLoadError;
        return (
          <>
            {sessionsError && (
              <ListLoadError className="mb-4" what="recent sessions" error={sessionsError} onRetry={loadData} />
            )}
            <PostSessionLauncher
              config={config}
              onConfigChange={setConfig}
              recentSessions={recentSessions}
              stats={stats}
              statsWeek={statsWeek}
              activeRun={activeRun}
              externalPendingStart={pendingStart}
              onClearExternalPendingStart={() => setPendingStart(null)}
              onResumeRun={() => {
                setPendingStart(null);
                navigate(`/post/session/run${buildReturnToQuery(location.search)}`);
              }}
              onDiscardRun={() => {
                setPendingStart(null);
                session.reset();
              }}
              onStart={handleStart}
              startOne={isOneDrillRun(location.search)}
              onStartOne={handleStartOne}
              startBenchmark={isBenchmarkRun(location.search)}
              onBenchmarkStartConsumed={() => {
                const params = new URLSearchParams(location.search);
                params.delete('start');
                const rest = params.toString();
                navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
              }}
              startDrill={readStartTrainingDrill(location.search)}
              onDrillStartConsumed={() => {
                const params = new URLSearchParams(location.search);
                params.delete('drill');
                params.delete('start');
                params.delete('continue');
                const rest = params.toString();
                navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
              }}
              autoStartRecommendationId={readStartTrainingDrill(location.search) ? null : new URLSearchParams(location.search).get('continue')}
              onAutoStartConsumed={() => {
                const params = new URLSearchParams(location.search);
                params.delete('continue');
                const rest = params.toString();
                navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
              }}
              onNavigate={navigate}
            />
          </>
        );
    }
  }

  return (
    <Suspense fallback={<StackedCardsSkeleton label="Loading drill" cards={2} />}>
      {renderView()}
    </Suspense>
  );
}
