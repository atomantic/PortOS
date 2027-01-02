import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSocketEvent } from '../hooks/useSocketEvent.js';
import { useSocketResource } from '../hooks/useSocketResource.js';
import useMounted from '../hooks/useMounted';
import { Link, useSearchParams } from '../lib/router/index.js';
import { ArrowLeft, ArrowRightLeft, MessageSquare, Play, RefreshCw, Send, X } from '../components/icons';
import PlaygroundModelSidebar from '../components/localLlm/PlaygroundModelSidebar';
import PlaygroundResults from '../components/localLlm/PlaygroundResults';
import PreferenceVotes from '../components/localLlm/PreferenceVotes';
import ToggleSwitch from '../components/ToggleSwitch';
import ModelsTabsHeader from '../components/models/ModelsTabsHeader';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import CollapsibleSection from '../components/ui/CollapsibleSection';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import toast from '../components/ui/Toast';
import { plural } from '../lib/formatters';
import { localLlmTargetKey } from '../lib/localLlmTargetKey';
import { shuffle } from '../../../server/lib/arrayUtils.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import { votableModels } from '../lib/votableModels';
import { filterHardwareCompatibleModels } from '../lib/systemCapabilities';
import {
  compareLocalLlmModels,
  deletePreferenceVote,
  getLoadedLlmModels,
  getLocalLlmCatalog,
  getLocalLlmStatus,
  getLocalRuntimeModels,
  recordPreferenceVote,
  streamLocalLlmTest,
} from '../services/apiLocalLlm.js';
import { getNavPageForPath } from '../../../server/lib/navManifest.js';
import { LOCAL_RUNTIME_LABELS } from '../../../server/lib/modelPinMembership.js';

const PLAYGROUND_MODES = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'compare', label: 'Compare', icon: ArrowRightLeft },
];
const LOADED_EVENTS = ['loaded-models:changed'];
const HIDE_NAMES_KEY = 'portos:playground:hide-model-names';

// Managed backends come from `/status`; every other runtime id and its label comes from `/runtime-models`.
const BACKEND_LABEL = { ollama: LOCAL_RUNTIME_LABELS.ollama, lmstudio: LOCAL_RUNTIME_LABELS.lmstudio };
const MANAGED_BACKENDS = ['ollama', 'lmstudio'];
const NO_RUNTIMES = Object.freeze([]);
// A saved `?targets=` link may name any runtime the server serves; the server's schema is the real gate, so the
// client only checks the id's shape and lets the picker drop a target no listed runtime serves.
const isBackendId = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
const DEFAULT_PROMPT = 'Write a short, vivid paragraph about a lighthouse computer waking up at dawn.';
// Single source for the timeout choices so the collapsed Advanced-options
// summary names the selected one without re-deriving the label from the ms.
const TIMEOUT_OPTIONS = [
  { value: 60000, label: '1 minute', short: '1 min' },
  { value: 180000, label: '3 minutes', short: '3 min' },
  { value: 300000, label: '5 minutes', short: '5 min' },
  { value: 600000, label: '10 minutes', short: '10 min' },
];
function normalizeCatalogId(backend, id) {
  const value = String(id || '').trim().toLowerCase();
  if (backend === 'ollama') return value.replace(/:latest$/, '');
  return value.split('/').pop().replace(/[-.]gguf$/i, '');
}

// Number inputs hold raw strings; an emptied field is '' and `Number('')` is 0,
// which would silently send temperature 0 or fail maxTokens' min(1) server-side.
// Fall back to the field's default when the value isn't a finite, non-empty number.
function numOr(value, fallback) {
  if (value === '' || value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseTargetsParam(rawTargets, backend, modelId) {
  if (rawTargets) {
    try {
      const parsed = JSON.parse(rawTargets);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((t) => t && isBackendId(t.backend) && typeof t.modelId === 'string' && t.modelId)
          .slice(0, 6);
      }
    } catch {
      return [];
    }
  }

  if (isBackendId(backend) && modelId) return [{ backend, modelId }];
  return [];
}

// `random` orders the answers of a blind comparison; tests pass their own.
export default function LocalLlmPlayground({ random = Math.random }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeMode = searchParams.get('mode') === 'compare' ? 'compare' : 'chat';
  const setActiveMode = (mode) => {
    if (mode === activeMode) return;
    setSearchParams((params) => {
      params.set('mode', mode);
      return params;
    });
  };
  const targetsParam = searchParams.get('targets');
  const backendParam = searchParams.get('backend');
  const modelParam = searchParams.get('model');
  const linkedTargets = useMemo(
    () => parseTargetsParam(targetsParam, backendParam, modelParam),
    [targetsParam, backendParam, modelParam],
  );
  const [status, setStatus] = useState(null);
  const [catalogByBackend, setCatalogByBackend] = useState({});
  // `null` until /runtime-models answers, so the stale-selection prune below waits for it.
  const [runtimeRows, setRuntimeRows] = useState(null);
  const [runtimeError, setRuntimeError] = useState('');
  const [loadingManaged, setLoadingManaged] = useState(true);
  const [loadingRuntimes, setLoadingRuntimes] = useState(true);
  const loadingStatus = loadingManaged || loadingRuntimes;
  const [modelLoadError, setModelLoadError] = useState('');
  // Ollama models currently resident in VRAM/unified memory (from `/api/ps`),
  // observed so the sidebar can flag which models are warm — and which one is
  // actively serving the in-flight run.

  const [selectedTargets, setSelectedTargets] = useState(linkedTargets);
  const [runMode, setRunMode] = useState('round-robin');
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [temperature, setTemperature] = useState(0.3);
  const [maxTokens, setMaxTokens] = useState(1000);
  const [timeoutMs, setTimeoutMs] = useState(300000);
  const [runningTargets, setRunningTargets] = useState(null);
  const busy = runningTargets !== null;
  const [chatResults, setChatResults] = useState([]);
  const [streamingChat, setStreamingChat] = useState(null);
  const [compareResult, setCompareResult] = useState(null);
  const [compareRun, setCompareRun] = useState(null);
  const [compareError, setCompareError] = useState('');
  const [hideNames, setHideNames] = useState(() => safeReadStorage(HIDE_NAMES_KEY) === 'true');
  const [voting, setVoting] = useState(false);
  const [undoingVote, setUndoingVote] = useState(false);
  const [votesOpen, setVotesOpen] = useState(false);
  const [knownTotalVotes, setKnownTotalVotes] = useState(null);
  // Set before any re-render, so a double click cannot send a second vote or undo.
  const votingRef = useRef(false);
  const undoingVoteRef = useRef(false);
  const blindRunRef = useRef(0);
  // The start and end of a run for a screen reader. Streamed text is never announced.
  const [runStatus, setRunStatus] = useState('');
  // Models sidebar is always shown on xl+; on smaller screens it is a
  // disclosure. It starts CLOSED so the prompt and the Run button are the first
  // things a narrow viewport shows — the whole inventory expanded ahead of them
  // pushed Run ~2,400px down a 375×812 screen (#7232). The effect below reopens
  // it whenever there is no selection, so the prerequisite is never hidden.

  const mountedRef = useMounted();
  const statusRequestRef = useRef(0);
  // Holds the AbortController for the in-flight run so the Cancel button can
  // abort the client fetch (which closes the server-side stream early). Cleared
  // in each run's .finally(). Abort the live request on unmount too.
  const runControllerRef = useRef(null);
  // Streaming tokens arrive faster than is worth re-rendering for (each render
  // re-parses the whole accumulated output). Accumulate into refs and flush to
  // state on a ~80ms timer so the live panel updates smoothly without an
  // O(n²) re-parse storm on long outputs. Content and reasoning stream on
  // separate channels so a reasoning model's chain-of-thought renders live in
  // its own block instead of polluting the answer text.
  const streamBufRef = useRef('');
  const reasoningBufRef = useRef('');
  const flushTimerRef = useRef(null);
  useEffect(() => () => {
    runControllerRef.current?.abort();
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
  }, []);

  const flushStream = () => {
    flushTimerRef.current = null;
    if (!mountedRef.current) return;
    const text = streamBufRef.current;
    const reasoning = reasoningBufRef.current;
    setStreamingChat((prev) => (prev ? { ...prev, text, reasoning } : prev));
  };

  const cancelRun = () => runControllerRef.current?.abort();

  // The managed pair (/status) and the endpoint runtimes (/runtime-models) load independently: a stopped runtime can
  // make its listing slow, and either request failing must not hide what the other already returned.
  const loadStatus = useCallback(() => {
    const requestId = ++statusRequestRef.current;
    const ownsStatus = () => mountedRef.current && statusRequestRef.current === requestId;
    setLoadingManaged(true);
    setLoadingRuntimes(true);
    setModelLoadError('');
    setRuntimeError('');
    getLocalRuntimeModels({ silent: true })
      .then((r) => {
        if (!ownsStatus()) return;
        setRuntimeRows(r?.runtimes ?? NO_RUNTIMES);
      })
      .catch((err) => {
        if (!ownsStatus()) return;
        // A failed listing keeps the last good rows (or none yet); it is never an empty inventory.
        setRuntimeRows((previous) => previous ?? NO_RUNTIMES);
        setRuntimeError(err?.message || 'Failed to list runtime models');
      })
      .finally(() => { if (ownsStatus()) setLoadingRuntimes(false); });
    return getLocalLlmStatus({ silent: true })
      .then(async (nextStatus) => {
        if (!ownsStatus()) return;
        setStatus(nextStatus);
        const backendsWithModels = MANAGED_BACKENDS.filter((backend) => (nextStatus?.[backend]?.models || []).length > 0);
        const catalogs = await Promise.all(backendsWithModels.map((backend) =>
          getLocalLlmCatalog(backend, undefined, { silent: true }).then((result) => [backend, result?.models || []]).catch(() => [backend, []])
        ));
        if (!ownsStatus()) return;
        setCatalogByBackend(Object.fromEntries(catalogs));
      })
      .catch((err) => {
        if (!ownsStatus()) return;
        setCatalogByBackend({});
        setModelLoadError(err?.message || 'Failed to load local models');
      })
      .finally(() => { if (ownsStatus()) setLoadingManaged(false); });
  }, [mountedRef]);

  useEffect(() => { loadStatus(); }, [loadStatus]);

  // A runtime starting, stopping or finishing an install changes which models answer. Both events are
  // pushed, so the sidebar follows without a reload; only the terminal progress frame matters (the
  // per-chunk download frames carry no new inventory).
  useSocketEvent('providers:changed', () => { loadStatus(); });
  useSocketEvent('localLlm:progress', (frame) => { if (frame?.event === 'complete') loadStatus(); });

  const loadedResource = useSocketResource(
    () => getLoadedLlmModels({ silent: true }),
    { namespace: 'loaded-models', events: LOADED_EVENTS },
  );
  const loadedModels = loadedResource.data?.ollama || [];
  const loadedUnknown = loadedResource.error || loadedResource.data?.sourceErrors?.includes('ollama');

  const installedTargets = useMemo(() => {
    const models = [];
    for (const backend of MANAGED_BACKENDS) {
      const catalogById = new Map((catalogByBackend[backend] || []).map((entry) => [normalizeCatalogId(backend, entry.id), entry]));
      for (const model of filterHardwareCompatibleModels(status?.[backend]?.models)) {
        models.push({
          backend,
          modelId: model.id,
          name: model.name || model.id,
          size: model.size,
          params: model.params,
          quantization: model.quantization,
          family: model.family,
          meta: model,
          catalog: catalogById.get(normalizeCatalogId(backend, model.id)) || null,
        });
      }
    }
    // A runtime that is not answering contributes no targets: its row renders as "not running" instead.
    for (const runtime of runtimeRows || []) {
      if (runtime.offline) continue;
      for (const model of runtime.models || []) {
        models.push({ backend: runtime.id, modelId: model.id, name: model.id });
      }
    }
    return models;
  }, [catalogByBackend, runtimeRows, status]);

  const runtimeLabels = useMemo(
    () => ({ ...BACKEND_LABEL, ...Object.fromEntries((runtimeRows || []).map((r) => [r.id, r.label])) }),
    [runtimeRows],
  );
  const backendLabel = (backend) => runtimeLabels[backend] || backend;
  const offlineRuntimes = useMemo(() => (runtimeRows || []).filter((r) => r.offline || (r.models || []).length === 0), [runtimeRows]);

  // Map each warm Ollama model to its installed-row key so the sidebar can
  // match it. `/api/ps` reports the same tagged name `/api/tags` does, so the
  // shared `normalizeCatalogId` reconciles `:latest` and casing on both sides.
  const loadedByKey = useMemo(() => {
    const map = new Map();
    for (const m of loadedUnknown ? [] : loadedModels) {
      const key = normalizeCatalogId('ollama', m.id || m.name);
      if (key) map.set(key, m);
    }
    return map;
  }, [loadedModels, loadedUnknown]);

  const managedListingErrors = MANAGED_BACKENDS.flatMap((backend) => {
    const message = status?.[backend]?.modelsError;
    return message ? [{ backend, message }] : [];
  });
  const inventoryIncomplete = Boolean(modelLoadError || runtimeError || managedListingErrors.length
    || offlineRuntimes.some((runtime) => runtime.error));

  // Mode changes preserve edits made in the picker. Only target parameters reset the selection.
  useEffect(() => { setSelectedTargets(linkedTargets); }, [linkedTargets]);

  useEffect(() => {
    if (loadingStatus || status == null || runtimeRows == null) return;
    const installedKeys = new Set(installedTargets.map(localLlmTargetKey));
    setSelectedTargets((previous) => {
      // Keep selections from failed listings so a temporary outage cannot swap backends.
      const inventoryUnknown = (backend) => MANAGED_BACKENDS.includes(backend)
        ? modelLoadError || status[backend]?.modelsError
        : runtimeError || runtimeRows.find((r) => r.id === backend)?.error;
      const next = previous.filter((target) => installedKeys.has(localLlmTargetKey(target)) || inventoryUnknown(target.backend));
      return next.length === previous.length ? previous : next;
    });
  }, [installedTargets, linkedTargets, loadingStatus, modelLoadError, runtimeError, runtimeRows, status]);

  useEffect(() => {
    if (selectedTargets.length > 0 || installedTargets.length === 0) return;
    const { backend, modelId } = installedTargets[0];
    setSelectedTargets((previous) => previous.length ? previous : [{ backend, modelId }]);
  }, [installedTargets, selectedTargets.length]);

  // `/api/ps` reports residency. Use the submitted targets for "Processing" badges across navigation and picker edits.
  const runningKeys = useMemo(() => new Set(runningTargets?.map(localLlmTargetKey)), [runningTargets]);
  const primaryTarget = selectedTargets[0] || null;
  const canRunChat = Boolean(primaryTarget && prompt.trim());
  const needsSecondModel = hideNames && selectedTargets.length === 1;
  const canCompare = selectedTargets.length > 0 && !needsSecondModel && prompt.trim();

  // Same idea for the collapsed Advanced options header — the tuning that is
  // out of sight still reports its current values, so a stale temperature or a
  // set system prompt can't silently shape a run.
  const advancedSummary = useMemo(() => {
    const parts = [];
    if (systemPrompt.trim()) parts.push('system prompt set');
    parts.push(`temp ${numOr(temperature, 0.3)}`);
    parts.push(`${numOr(maxTokens, 1000)} tokens`);
    const timeout = TIMEOUT_OPTIONS.find((option) => option.value === numOr(timeoutMs, 300000));
    if (timeout) parts.push(timeout.short);
    if (activeMode === 'compare') parts.push(runMode === 'parallel' ? 'parallel' : 'round robin');
    return parts.join(' · ');
  }, [activeMode, maxTokens, runMode, systemPrompt, temperature, timeoutMs]);

  const toggleTarget = (target) => {
    const key = localLlmTargetKey(target);
    setSelectedTargets((prev) => {
      if (prev.some((t) => localLlmTargetKey(t) === key)) return prev.filter((t) => localLlmTargetKey(t) !== key);
      if (prev.length >= 6) {
        toast.error('Compare up to 6 models at once');
        return prev;
      }
      return [...prev, { backend: target.backend, modelId: target.modelId }];
    });
  };

  const options = () => ({
    systemPrompt,
    temperature: numOr(temperature, 0.3),
    maxTokens: numOr(maxTokens, 1000),
    timeoutMs: numOr(timeoutMs, 300000),
  });

  const runChat = () => {
    if (runControllerRef.current || !canRunChat) return;
    const controller = new AbortController();
    runControllerRef.current = controller;
    const target = primaryTarget;
    setRunningTargets([target]);
    streamBufRef.current = '';
    reasoningBufRef.current = '';
    setStreamingChat({ backend: target.backend, modelId: target.modelId, text: '', reasoning: '' });
    setRunStatus(`Running ${target.modelId}`);
    // A failure stays empty: its toast and its result have their own alert.
    let endStatus = '';
    streamLocalLlmTest(
      { ...target, prompt: prompt.trim(), ...options() },
      {
        signal: controller.signal,
        onToken: (delta, kind) => {
          if (!mountedRef.current || !delta) return;
          if (kind === 'reasoning') reasoningBufRef.current += delta;
          else streamBufRef.current += delta;
          if (!flushTimerRef.current) flushTimerRef.current = setTimeout(flushStream, 80);
        },
      },
    )
      .then((result) => {
        if (!mountedRef.current || !result) return;
        setChatResults((prev) => [result, ...prev]);
        if (result.error) toast.error(result.error);
        else endStatus = `${target.modelId} finished`;
      })
      // A user-initiated cancel rejects the fetch with AbortError — don't surface
      // it as a failure; the request was stopped on purpose.
      .catch((err) => { if (mountedRef.current && !controller.signal.aborted) toast.error(err?.message || 'Model test failed'); })
      .finally(() => {
        if (runControllerRef.current === controller) runControllerRef.current = null;
        // Drop any pending flush — the final result replaces the live panel.
        if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
        if (mountedRef.current) {
          setRunningTargets(null);
          setStreamingChat(null);
          setRunStatus(controller.signal.aborted ? 'Run canceled' : endStatus);
        }
      });
  };

  useEffect(() => {
    if (activeMode !== 'compare') setCompareError('');
  }, [activeMode]);

  const runCompare = () => {
    if (runControllerRef.current || !canCompare) return;
    const controller = new AbortController();
    runControllerRef.current = controller;
    // Fixed at submit: flipping the switch or editing targets mid-run must not unmask or mutate this run.
    const targets = selectedTargets.map(({ backend, modelId }) => ({ backend, modelId }));
    const mode = runMode;
    const blind = hideNames;
    setRunningTargets(targets);
    setCompareResult(null);
    setCompareError('');
    setCompareRun({ targets, mode, blind });
    setRunStatus('Running comparison');
    let endStatus = '';
    compareLocalLlmModels({
      mode,
      prompt: prompt.trim(),
      targets,
      options: options(),
    }, { silent: true, signal: controller.signal })
      .then((result) => {
        if (!mountedRef.current) return;
        // Shuffled here, once per run, so the order survives re-renders.
        setCompareResult(blind
          ? { ...result, results: shuffle(result.results, random), blind: { key: ++blindRunRef.current, revealed: false } }
          : result);
        const failed = result.results.filter((r) => r.error).length;
        if (failed) toast.error('Some model runs failed');
        endStatus = `Comparison finished: ${plural(result.results.length, 'result')}${failed ? `, ${failed} failed` : ''}`;
      })
      .catch((err) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        const message = err?.message || 'Comparison failed';
        setCompareError(message);
        toast.error(message);
      })
      .finally(() => {
        if (runControllerRef.current === controller) runControllerRef.current = null;
        if (mountedRef.current) {
          setRunningTargets(null);
          setCompareRun(null);
          setRunStatus(controller.signal.aborted ? 'Comparison canceled' : endStatus);
        }
      });
  };

  const reveal = (key, notice, meta = {}) => setCompareResult((previous) => (previous?.blind?.key === key
    ? {
        ...previous,
        blind: {
          key,
          revealed: true,
          notice,
          voteId: meta.voteId ?? null,
          outcome: meta.outcome ?? null,
          winner: meta.winner ?? null,
          undone: Boolean(meta.undone),
        },
      }
    : previous));

  const syncTotalVotes = (summary) => setKnownTotalVotes(
    typeof summary?.totalVotes === 'number' ? summary.totalVotes : null,
  );

  const castVote = (outcome, winner, answer) => {
    if (votingRef.current) return;
    votingRef.current = true;
    setVoting(true);
    const { key } = compareResult.blind;
    const picked = winner && { backend: winner.backend, modelId: winner.modelId };
    const saved = outcome === 'winner' ? `${answer} was best` : outcome === 'tie' ? 'tie' : 'none are good';
    recordPreferenceVote({ outcome, models: votableModels(compareResult.results), winner: picked ?? null }, { silent: true })
      .then((summary) => {
        if (!mountedRef.current) return;
        syncTotalVotes(summary);
        reveal(key, `Vote saved: ${saved}.`, {
          voteId: summary?.latestId ?? null,
          outcome,
          winner: picked ?? null,
          undone: false,
        });
      })
      // The server's message is not shown: nothing may name a model before the vote.
      .catch((err) => {
        if (!mountedRef.current) return;
        if (err?.code === 'ALREADY_VOTED') {
          setKnownTotalVotes(null);
          reveal(key, 'This comparison already has a vote.');
        } else toast.error("Couldn't save your vote. Try again, or reveal without voting.");
      })
      .finally(() => {
        votingRef.current = false;
        if (mountedRef.current) setVoting(false);
      });
  };

  const undoCompareVote = () => {
    const blind = compareResult?.blind;
    if (!blind?.voteId || blind.undone || undoingVoteRef.current) return;
    const { key, voteId } = blind;
    undoingVoteRef.current = true;
    setUndoingVote(true);
    deletePreferenceVote(voteId, { silent: true })
      .then((summary) => {
        if (!mountedRef.current) return;
        syncTotalVotes(summary);
        setCompareResult((previous) => (previous?.blind?.key === key && previous.blind.voteId === voteId
          ? { ...previous, blind: { ...previous.blind, winner: null, undone: true, notice: 'Vote undone.' } }
          : previous));
        toast.success('Vote undone');
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        toast.error(err?.message || "Couldn't undo that vote");
      })
      .finally(() => {
        undoingVoteRef.current = false;
        if (mountedRef.current) setUndoingVote(false);
      });
  };

  const handleVoteDeleted = (deletedId) => {
    setCompareResult((previous) => {
      const blind = previous?.blind;
      if (!blind?.voteId || blind.undone) return previous;
      if (deletedId !== null && blind.voteId !== deletedId) return previous;
      return {
        ...previous,
        blind: {
          ...blind,
          winner: null,
          undone: true,
          notice: deletedId === null ? 'Vote cleared.' : 'Vote undone.',
        },
      };
    });
  };

  // Your votes lists model names and win rates, so it waits until no blind run is open.
  const awaitingVote = Boolean(compareResult?.blind && !compareResult.blind.revealed) || Boolean(compareRun?.blind) || (hideNames && busy);

  // Invalidate any cached vote total if votes change externally while PreferenceVotes is unmounted.
  useSocketEvent(
    'localLlm:preference-votes:changed',
    () => setKnownTotalVotes(null),
    { enabled: (activeMode !== 'compare' || awaitingVote) && knownTotalVotes !== null },
  );

  return (
    <PageLayout
      className="flex-1 overflow-hidden"
      header={(
        <PageHeader
          icon={MessageSquare}
          title="Local LLM Playground"
          subtitle={(
            <>
              {selectedTargets.length} model{selectedTargets.length === 1 ? '' : 's'} selected
              {loadedUnknown && <span className="text-port-warning"> · Memory status unavailable</span>}
              {!loadedUnknown && loadedModels.length > 0 && (
                <span className="text-port-success"> · {loadedModels.length} in memory</span>
              )}
            </>
          )}
          actions={(
            <>
              <Link
                to="/models/llms"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-port-card border border-port-border text-xs text-port-text-muted hover:text-port-text transition-colors"
                title={`Back to ${getNavPageForPath('/models/llms')?.breadcrumb || 'its management page'}`}
              >
                <ArrowLeft size={14} />
                <span>Model Library</span>
              </Link>
              <button type="button" onClick={() => { loadStatus(); loadedResource.refetch(); }} disabled={loadingStatus} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-port-text-muted hover:text-port-text transition-colors" title="Refresh models" aria-label="Refresh models">
                <RefreshCw size={16} className={loadingStatus ? 'animate-spin' : ''} />
              </button>
            </>
          )}
        />
      )}
      navigation={<ModelsTabsHeader activeTab="playground" />}
      bodyClassName="overflow-auto p-4 space-y-4"
    >
      {/* This page keeps its own `/local-llm/playground` path (it predates the
          Models section and lives in ⌘K history), so ModelsTabsHeader keeps it
          anchored inside the Models section. */}
        <div className="grid grid-cols-1 xl:grid-cols-[320px_1fr] gap-4">
          <PlaygroundModelSidebar
            backends={[...MANAGED_BACKENDS, ...(runtimeRows || []).map((runtime) => runtime.id)]}
            backendLabel={backendLabel}
            installedTargets={installedTargets}
            selectedTargets={selectedTargets}
            toggleTarget={toggleTarget}
            runningKeys={runningKeys}
            getLoadedOllamaModel={(modelId) => loadedByKey.get(normalizeCatalogId('ollama', modelId))}
            offlineRuntimes={offlineRuntimes}
            loadingStatus={loadingStatus}
            modelLoadError={modelLoadError}
            managedListingErrors={managedListingErrors}
            inventoryIncomplete={inventoryIncomplete}
            onRetry={loadStatus}
            runtimeError={runtimeError}
          />

          <section className="min-w-0 space-y-4">
            <TabPills
              tabs={PLAYGROUND_MODES}
              activeTab={activeMode}
              onChange={setActiveMode}
              variant="pills"
              size="sm"
              ariaLabel="Playground mode"
              controlsIdPrefix="playground-mode-panel"
            />
            <p role="status" className="sr-only">{runStatus}</p>
            <TabPanel prefix="playground-mode-panel" tabId={activeMode} isolate={false} className="space-y-4">
              <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
                {/* Prompt then Run, with nothing optional between them: the tuning
                    fields used to sit above the action, which put Run below the
                    fold even once the model list was collapsed (#7232). */}
                <div className="space-y-2">
                  <label htmlFor="local-llm-prompt" className="block text-xs text-port-text-muted">Prompt</label>
                  <textarea
                    id="local-llm-prompt"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    rows={7}
                    className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent resize-y"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  {busy ? (
                    <button
                      type="button"
                      onClick={cancelRun}
                      className="w-full sm:w-auto flex items-center justify-center gap-2 px-4 py-2 bg-port-error/15 hover:bg-port-error/25 text-port-error text-sm font-medium rounded-lg"
                    >
                      <X size={15} />
                      Cancel
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={activeMode === 'chat' ? runChat : runCompare}
                      disabled={activeMode === 'chat' ? !canRunChat : !canCompare}
                      className="port-btn port-btn-tint w-full sm:w-auto flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-lg disabled:opacity-50"
                    >
                      {activeMode === 'chat' ? <Send size={15} /> : <Play size={15} />}
                      {activeMode === 'chat' ? 'Run chat' : 'Run comparison'}
                    </button>
                  )}
                  {activeMode === 'compare' && selectedTargets.length > 0 && (
                    <span className="text-xs text-port-text-muted">
                      Runs against {selectedTargets.length} model{selectedTargets.length === 1 ? '' : 's'}
                    </span>
                  )}
                  {activeMode === 'compare' && (
                    <span className="flex items-center gap-2 text-xs text-port-text">
                      <ToggleSwitch
                        size="sm"
                        enabled={hideNames}
                        onChange={() => { setHideNames(!hideNames); safeWriteStorage(HIDE_NAMES_KEY, String(!hideNames)); }}
                        ariaLabel="Hide model names"
                      />
                      Hide model names
                    </span>
                  )}
                  {activeMode === 'compare' && needsSecondModel && (
                    <span className="text-xs text-port-warning">Select at least two models to hide names.</span>
                  )}
                  {/* The run's missing prerequisite is named beside the disabled
                      button rather than left for the user to infer from the
                      collapsed inventory; the effect above has also reopened the
                      picker when the inventory is empty. */}
                  {!loadingStatus && selectedTargets.length === 0 && (
                    <span className="text-xs text-port-warning">
                      {installedTargets.length === 0 && inventoryIncomplete ? (
                        'Model inventory is unavailable. Check Models for details.'
                      ) : installedTargets.length === 0 ? (
                        <>
                          No local models installed —{' '}
                          <Link to="/models/llms?source=recommended" className="text-port-accent hover:underline">install one</Link>
                          {' '}to run a prompt.
                        </>
                      ) : 'No model selected — pick one under Models.'}
                    </span>
                  )}
                </div>

                <CollapsibleSection
                  id="local-llm-advanced"
                  label="Advanced options"
                  summary={advancedSummary}
                  size="bar"
                  className="border-t border-port-border"
                  bodyClassName="pt-1 pb-1 space-y-3"
                >
                  <div className="space-y-1">
                    <label htmlFor="local-llm-system" className="block text-xs text-port-text-muted">System prompt</label>
                    <textarea
                      id="local-llm-system"
                      value={systemPrompt}
                      onChange={(e) => setSystemPrompt(e.target.value)}
                      rows={3}
                      className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent resize-y"
                      placeholder="Optional"
                    />
                  </div>
                  <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))]">
                    <div className="space-y-1">
                      <label className="block text-xs text-port-text-muted" htmlFor="local-llm-temperature">Temperature</label>
                      <input id="local-llm-temperature" type="number" min="0" max="2" step="0.1" value={temperature} onChange={(e) => setTemperature(e.target.value)} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text" />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-port-text-muted" htmlFor="local-llm-max-tokens">Max tokens</label>
                      <input id="local-llm-max-tokens" type="number" min="1" max="8192" step="64" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text" />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-port-text-muted" htmlFor="local-llm-timeout">Timeout</label>
                      <select id="local-llm-timeout" value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text">
                        {TIMEOUT_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    </div>
                    {activeMode === 'compare' && (
                      <div className="space-y-1">
                        <label className="block text-xs text-port-text-muted" htmlFor="local-llm-mode">Execution</label>
                        <select id="local-llm-mode" value={runMode} onChange={(e) => setRunMode(e.target.value)} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text">
                          <option value="round-robin">Round robin</option>
                          <option value="parallel">Parallel</option>
                        </select>
                      </div>
                    )}
                  </div>
                </CollapsibleSection>
              </section>

              <PlaygroundResults
                activeMode={activeMode}
                streamingChat={streamingChat}
                chatResults={chatResults}
                compareResult={compareResult}
                compareRun={compareRun}
                compareError={compareError}
                onRetryCompare={canCompare ? runCompare : undefined}
                backendLabel={backendLabel}
                voting={voting}
                undoingVote={undoingVote}
                onVote={castVote}
                onReveal={() => reveal(compareResult.blind.key, 'Revealed without a vote.')}
                onUndoVote={undoCompareVote}
              />
              {activeMode === 'compare' && !awaitingVote && (
                <PreferenceVotes
                  open={votesOpen}
                  onOpenChange={setVotesOpen}
                  totalVotes={knownTotalVotes}
                  onTotalVotesChange={setKnownTotalVotes}
                  onVoteDeleted={handleVoteDeleted}
                />
              )}
            </TabPanel>
          </section>
        </div>
    </PageLayout>
  );
}
