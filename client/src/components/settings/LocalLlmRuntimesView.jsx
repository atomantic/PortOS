import { isLocalSplashModelId } from '../../../../server/lib/splashRuntime.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useLocation, useNavigate } from '../../lib/router/index.js';
import { ArrowLeft, Copy } from '../icons';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import { formatBytes } from '../../lib/formatters';
import useAsyncAction from '../../hooks/useAsyncAction';
import useDownloadPreflightConfirm from '../../hooks/useDownloadPreflightConfirm';
import useLocalLlmStatus from '../../hooks/useLocalLlmStatus';
import {
  migrateLocalLlmBackend,
  upgradeLocalLlmBackend,
  controlOllamaService,
  previewLocalLlmDownload,
  controlLmStudioService,
  searchMtplxModels,
  pullMtplxModel,
  cancelMtplxModelPull,
  removeMtplxModel,
  saveSplashContextWindow,
  saveSplashCacheDisk,
  saveSplashModel,
  getSplashSlots,
  downloadSlotstreamModel,
  cancelSlotstreamModelDownload,
  removeSlotstreamModel,
  downloadOmlxModel,
  cancelOmlxModelDownload,
  removeOmlxModel,
  saveRuntimeStartupList,
} from '../../services/apiLocalLlm.js';
import { patchSettingsSlice } from '../../services/apiSystem.js';
import { getFleetLlmHost, stopFleetLlmHost } from '../../services/apiProviders';
import { subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import SplashSlotsPanel from './SplashSlotsPanel.jsx';
import RuntimeServersCard, { ManagedBundleRuntimeCard } from './RuntimeServersCard.jsx';
import { LOCAL_RUNTIME_DESCRIPTORS, RUNTIME_CHANGE_LABELS } from './localRuntimeDescriptors.js';
import useRuntimeDownloadProgress from './useRuntimeDownloadProgress.js';
import Modal from '../ui/Modal';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import LlamaServerCard from './LlamaServerCard.jsx';
import MtplxServerCard from './MtplxServerCard.jsx';
import SlotstreamServerCard from './SlotstreamServerCard.jsx';
import OmlxModels from './OmlxModels.jsx';
import HardwareLlmRecommendation from './HardwareLlmRecommendation.jsx';
import LocalPersistentMindSetupCard from './LocalPersistentMindSetupCard.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import { JobStage } from '../ui/JobProgress.jsx';
import LocalLlmBackendCard from './LocalLlmBackendCard.jsx';
import DownloadPreflightConfirm from '../models/DownloadPreflightConfirm.jsx';
import { LOCAL_LLM_BACKENDS as BACKENDS, localLlmBackendLabel as labelFor, isTerminalLocalLlmProgress } from '../../lib/localLlmBackends.js';

// Summarize a migrate result for the success toast (per-model statuses → counts).
function summarizeMigrate(r) {
  const c = { linked: 0, copied: 0, installed: 0, started: 0, failed: 0, skipped: 0 };
  for (const x of r?.results || []) {
    if (x.status === 'imported') c[x.linked ? 'linked' : 'copied']++;
    else if (c[x.status] != null) c[x.status]++;
  }
  const parts = [
    c.linked && `${c.linked} linked`,
    c.copied && `${c.copied} copied`,
    c.installed && `${c.installed} downloaded`,
    c.started && `${c.started} downloading`,
    c.failed && `${c.failed} failed`,
    c.skipped && `${c.skipped} skipped`
  ].filter(Boolean);
  return `${labelFor(r.from)} → ${labelFor(r.to)}: ${parts.join(', ') || 'nothing to move'}`;
}

const descriptors = Object.values(LOCAL_RUNTIME_DESCRIPTORS);
const destinations = [...BACKENDS, ...descriptors.filter(({ parentId }) => !parentId), { id: 'fleet-host', label: 'Dedicated Qwen host' }];
const SLOT_EVENTS = ['splash:slots:changed', 'software:changed'];
const companion = LOCAL_RUNTIME_DESCRIPTORS['splash-companion'];
const FLEET_HOST_EVENTS = ['fleet-host:changed'];

// Install, start, stop and configure the local servers that run language models.
// Status and progress subscriptions belong to the Runtimes tab.
export default function LocalLlmRuntimesView({ view } = {}) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const parentId = LOCAL_RUNTIME_DESCRIPTORS[view]?.parentId;
  const selectedRuntime = destinations.find(({ id }) => id === (parentId ?? view))?.id ?? null;
  useEffect(() => {
    if (parentId) navigate(`/models/llms-runtimes/${parentId}${search}`, { replace: true });
  }, [parentId, search, navigate]);
  const selectedDescriptor = LOCAL_RUNTIME_DESCRIPTORS[selectedRuntime];
  const selectRuntime = (id) => navigate(`/models/llms-runtimes${id ? '/' + id : ''}${search}`);
  const detailHeading = useRef(null);
  const rosterRef = useRef(null);
  const previousRuntime = useRef(null);
  useEffect(() => {
    if (view) detailHeading.current?.focus();
    else if (previousRuntime.current) {
      rosterRef.current?.querySelector(`[data-runtime-id="${previousRuntime.current}"] button[aria-pressed]`)?.focus();
    }
    previousRuntime.current = selectedRuntime;
  }, [view, selectedRuntime]);
  const [statuses, setStatuses] = useState({});
  const { llama: llamaStatus, mtplx: mtplxStatus, slotstream: slotstreamStatus } = statuses;
  const statusRequests = useRef({});
  const bundleProgress = useRef({});
  const [runtimeConfirm, setRuntimeConfirm] = useState(null);
  const preparingLocal = runtimeConfirm?.descriptor.id === 'splash' && runtimeConfirm.action === 'install'
    && isLocalSplashModelId(statuses.splash?.selectedModel);
  const confirmationCopy = preparingLocal
    ? 'Verify and prepare the installed GGUF with the cached family drafter. Only the Splash runtime may need a download. The model files stay in Ollama.'
    : runtimeConfirm?.action === 'uninstall'
      ? runtimeConfirm.descriptor.copy.uninstallDetail
      : runtimeConfirm?.action === 'repair'
        ? runtimeConfirm.descriptor.copy.repair
        : runtimeConfirm?.action === 'upgrade' && runtimeConfirm.descriptor.id === 'splash' && (statuses.splash?.managed || statuses[companion.id]?.managed)
          ? 'Stops the running Splash server or Glimmer companion, updates the shared installation and restarts Splash automatically when ready. Only previously running managed instances restart.'
          : null;
  // The dedicated Qwen host is a docker container rather than a PM2 process, so
  // it is not part of the shared local-LLM status payload — but it IS a local
  // model server, and this is the page an operator comes to when they want to
  // stop one (#7414 moved every other lifecycle control here).
  const { data: fleetHostStatus, refetch: loadFleetHostStatus, updateData: updateFleetHostStatus } = useSocketResource(
    ({ signal }) => getFleetLlmHost({ silent: true, signal }),
    { namespace: 'fleet-host', events: FLEET_HOST_EVENTS, immediate: false },
  );
  const { confirm: downloadConfirm, request: requestWeightDownload, cancel: cancelDownloadConfirm, confirmRun: runDownloadConfirm } = useDownloadPreflightConfirm();
  const [llamaDownloading, setLlamaDownloading] = useState(false);
  const loadRuntime = useCallback(async (id) => {
    const { api } = LOCAL_RUNTIME_DESCRIPTORS[id];
    const requestId = Symbol(id);
    const progressAtRequest = bundleProgress.current[id];
    statusRequests.current[id] = requestId;
    const result = await api.status({ silent: true }).catch(() => null);
    if (statusRequests.current[id] !== requestId) return result;
    // A failed probe settles an unloaded runtime to `null` (unknown) but never wipes a live card.
    setStatuses((previous) => {
      if (bundleProgress.current[id] === progressAtRequest) return { ...previous, [id]: result ?? previous[id] ?? null };
      const { operation, lastError } = previous[id] ?? {};
      return { ...previous, [id]: { ...(result ?? previous[id]), operation, lastError } };
    });
    // Keep version/package-manager probing off the lifecycle status critical path.
    if (result?.installed && api.updateStatus) {
      api.updateStatus({ silent: true }).then((update) => {
        if (update && statusRequests.current[id] === requestId) {
          setStatuses((previous) => ({ ...previous, [id]: { ...previous[id], ...update } }));
        }
      }).catch(() => null);
    }
    return result;
  }, []);

  const showSlots = Boolean(statuses.splash?.supported || statuses[companion.id]?.supported);
  const slots = useSocketResource(
    async ({ signal, events }) => {
      // Preparing a custom instance can also satisfy the built-in models.
      const result = await getSplashSlots({ silent: true, hostControlOptional: true, signal });
      if (!signal.aborted && !result.operation && events.some(({ event }) => event === 'splash:slots:changed')) {
        loadRuntime('splash');
        loadRuntime(companion.id);
      }
      return result;
    },
    { events: SLOT_EVENTS, enabled: showSlots, coalesceMs: 1000 },
  );
  const refreshSlots = slots.refetch;
  const refreshLlama = useCallback(() => loadRuntime('llama'), [loadRuntime]);

  const mergeRuntimeStatus = (id, result) => {
    // An older read may have captured the state before the mutation was accepted.
    delete statusRequests.current[id];
    setStatuses((previous) => ({ ...previous, [id]: { ...previous[id], ...result } }));
  };

  const applyBundleProgress = useCallback(({ runtime: id, event, message, operation, lastError }) => {
    if (LOCAL_RUNTIME_DESCRIPTORS[id]?.kind !== 'bundle') return;
    bundleProgress.current[id] = Symbol(id);
    setStatuses((previous) => {
      const current = previous[id];
      if (operation === undefined && event === 'progress') {
        if (!current?.operation) return previous;
        return { ...previous, [id]: { ...current, operation: { ...current.operation, message } } };
      }
      return {
        ...previous,
        [id]: { ...current, operation: operation ?? null, lastError: lastError ?? null },
      };
    });
  }, []);

  const [mtplxDownload, clearMtplxDownload] = useRuntimeDownloadProgress('mtplx:download', () => loadRuntime('mtplx'));
  const [slotstreamDownload, clearSlotstreamDownload] = useRuntimeDownloadProgress('slotstream:download', () => loadRuntime('slotstream'));

  const [omlxDownload, clearOmlxDownload] = useRuntimeDownloadProgress('omlx:download', () => loadRuntime('omlx'));

  const refreshRuntimes = useCallback(() => {
    for (const { id } of descriptors) loadRuntime(id);
    loadFleetHostStatus();
    refreshSlots();
  }, [loadRuntime, loadFleetHostStatus, refreshSlots]);
  useEffect(() => {
    // Recover terminal bundle operation state after a dropped connection.
    const recover = () => {
      for (const { id, kind } of descriptors) {
        if (kind === 'bundle') loadRuntime(id);
      }
    };
    const stopReconcile = subscribeSocketReconcile(recover);
    return () => stopReconcile();
  }, [loadRuntime]);
  const [setupSignal, setSetupSignal] = useState(0);
  const handleProgress = useCallback((frame) => {
    applyBundleProgress(frame);
    if (isTerminalLocalLlmProgress(frame)) setSetupSignal((signal) => signal + 1);
  }, [applyBundleProgress]);
  const {
    status, loading, loadStatus, runAction, installBackend: installRuntimeBackend,
    actionInProgress, busy, progressMsg, confirmAction, setConfirmAction,
  } = useLocalLlmStatus({ onRefresh: refreshRuntimes, onProgress: handleProgress });
  const confirmOpenerRef = useRef(null);
  const openConfirmation = (action, opener) => {
    confirmOpenerRef.current = opener;
    setConfirmAction(action);
  };
  useEffect(() => {
    setConfirmAction(null);
  }, [selectedRuntime, setConfirmAction]);
  const llamaBusy = actionInProgress?.endsWith('-llama');
  // The primary probe also reports the shared lock held by a child. Only
  // the child has the real operation id, progress and cancel endpoint.
  const activeBundles = descriptors.filter(({ id, kind }) => {
    const operation = statuses[id]?.operation;
    return kind === 'bundle' && operation && !(id === 'splash' && /^(companion|slot)-/.test(operation.action));
  });
  const slotOperation = slots.data?.operation?.port ? slots.data.operation : null;
  // The tap that leaves the idle window can press the next control, so that save does not switch the card
  // off. A runtime action waits for it instead: a start reads the stored window.
  const idleSave = useRef(null);
  const afterIdleSave = (action) => (idleSave.current ? idleSave.current.then(action) : action());
  const runRuntimeAction = (id, action, payload) => {
    if (busy) return;
    const { api, kind, copy } = LOCAL_RUNTIME_DESCRIPTORS[id];
    const key = `runtime-${action}-${id}`;
    if (id === 'llama' && action !== 'upgrade') {
      const failureMessage = `Failed to ${action} ${action === 'install' ? 'llama.cpp' : 'llama-server'}`;
      const options = { silent: true };
      return runAction(key, () => afterIdleSave(async () => {
        const result = await (action === 'start' ? api.start(payload, options) : api[action](options));
        if (!result?.success) throw new Error(result?.message || result?.error || failureMessage);
        return result;
      }), action === 'start'
        ? (result) => `llama-server started (PID ${result.pid}) on port ${payload.port}`
        : copy[action], {
        onError: (err) => {
          if (!err?.toasted) toast.error(err?.message || failureMessage);
          loadRuntime('llama');
        },
      });
    }
    if (kind === 'bundle') {
      return runAction(key, async () => {
        const progressAtRequest = bundleProgress.current[id];
        const result = await (action === 'cancel' ? api.cancel(payload) : api[action]());
        // A socket frame may arrive before the HTTP response for the same action.
        if (result?.operation && bundleProgress.current[id] === progressAtRequest) {
          mergeRuntimeStatus(id, { operation: result.operation, lastError: null });
        }
        return result;
      });
    }
    const invoke = () => afterIdleSave(() => (action === 'start' ? api.start(payload ?? {}) : api[action]()));
    return runAction(key, invoke, copy?.[action]).then(() => loadRuntime(id));
  };
  const runtimeAction = (id, action, payload) => {
    const descriptor = LOCAL_RUNTIME_DESCRIPTORS[id];
    if (action === 'uninstall' || (descriptor.capabilities.confirmInstall && Object.hasOwn(RUNTIME_CHANGE_LABELS, action))) {
      setRuntimeConfirm({ descriptor, action });
    } else {
      runRuntimeAction(id, action, payload);
    }
  };
  const confirmRuntimeAction = () => {
    const { descriptor, action } = runtimeConfirm;
    setRuntimeConfirm(null);
    runRuntimeAction(descriptor.id, action);
  };
  const updateSplashContext = (contextWindow) => runAction(
    'runtime-context-splash',
    async () => {
      const result = await saveSplashContextWindow(contextWindow);
      mergeRuntimeStatus('splash', result);
      return result;
    },
    'Saved Splash context for its next start',
  );
  const updateSplashCacheDisk = (cacheDiskGib) => runAction(
    'runtime-cache-disk-splash',
    async () => {
      const result = await saveSplashCacheDisk(cacheDiskGib);
      mergeRuntimeStatus('splash', result);
      return result;
    },
    'Saved Splash SSD cache quota for its next start',
  );
  const updateSplashModel = (model) => runAction(
    'runtime-model-splash',
    async () => {
      const result = await saveSplashModel(model);
      mergeRuntimeStatus('splash', result);
      return result;
    },
    'Saved Splash model for its next start',
  );

  // === Unified runtime-server controls ======================================
  // Every handler routes through `runAction` so one busy/spinner/refresh path
  // covers every runtime. The `runtime-<verb>-<id>` keys are what
  // `RuntimeServersCard` matches to place its spinner.
  const controlOllama = (action) => runAction(
    action === 'enable' || action === 'disable' ? 'runtime-startup-ollama' : `runtime-${action}-ollama`,
    () => controlOllamaService(action),
    { start: 'Ollama is running', stop: 'Ollama stopped', enable: 'Ollama will run at login', disable: 'Ollama background service disabled' }[action],
    { ollamaService: true }
  );
  const stopFleetHost = () => runAction(
    'runtime-stop-fleet-host',
    async () => {
      const result = await stopFleetLlmHost();
      if (result?.status) updateFleetHostStatus(result.status);
      if (result?.error) toast.error(result.error);
      else toast.success(result?.containerStopped
        ? 'Dedicated Qwen host stopped and its container removed'
        : 'Dedicated Qwen host disabled');
      return result;
    },
  );
  const runtimeUpgradeOllama = () => runAction(
    'runtime-upgrade-ollama',
    () => upgradeLocalLlmBackend('ollama'),
  );
  const controlLmStudio = (action) => runAction(
    `runtime-${action}-lmstudio`,
    () => controlLmStudioService(action),
    action === 'start' ? 'LM Studio server is running' : 'LM Studio server stopped'
  );
  const saveRuntimeLaunch = (id, launch) => runAction(
    `runtime-save-${id}-launch`,
    () => patchSettingsSlice(`localLlm.${id}`, { launch }),
    `Saved — ${LOCAL_RUNTIME_DESCRIPTORS[id].label} will start on these options when a request needs it`
  ).then(() => loadRuntime(id));

  // The idle window is a plain settings write for the PM2-managed daemons;
  // only what happens when it elapses differs (llama.cpp unloads in place on
  // its next start; MTPLX and Slotstream are stopped and lazily restarted).
  const saveIdleWindow = (runtime, minutes) => {
    const { label } = LOCAL_RUNTIME_DESCRIPTORS[runtime];
    const save = afterIdleSave(() => patchSettingsSlice(`localLlm.${runtime}`, { idleMinutes: minutes })).then(() => {
      mergeRuntimeStatus(runtime, { idleMinutes: minutes });
      toast.success(minutes === 0
        ? `${label} will stay loaded while idle`
        : `${label} releases its model after ${minutes} idle minute${minutes === 1 ? '' : 's'}`);
      loadRuntime(runtime);
    }, () => {}); // the request has shown its error, and the field goes back to the stored window
    idleSave.current = save;
    save.then(() => { if (idleSave.current === save) idleSave.current = null; });
    return save;
  };
  const toggleKeepLoaded = (runtime, nextPinned) => runAction(
    `runtime-keep-loaded-${runtime}`,
    () => afterIdleSave(() => patchSettingsSlice(`localLlm.${runtime}`, { keepLoaded: nextPinned })),
    nextPinned
      ? `${LOCAL_RUNTIME_DESCRIPTORS[runtime].label} is pinned and will stay loaded`
      : `${LOCAL_RUNTIME_DESCRIPTORS[runtime].label} will follow idle and pressure release policies`
  ).then(() => loadRuntime(runtime));
  // The route awaits the whole transfer, so this request runs for as long as the
  // download does; the bar is driven by `slotstream:download` (subscribed above)
  // rather than by the spinner, and the terminal frame clears it first. The
  // clear below is the belt for a socket that dropped mid-transfer.
  const startSlotstreamDownload = (model) => runAction(
    'slotstream-download',
    () => downloadSlotstreamModel(model, { silent: true }).then((r) => {
      if (r?.canceled === true || r?.cancelled === true) return r;
      if (r?.success === false) throw new Error(r.error || 'Download failed');
      toast.success(`${r?.repo || 'Checkpoint'} downloaded`);
      return r;
    }),
    null,
    { onError: (err) => {
      // A 409 means another transfer owns the bar; leave it alone.
      if (err?.code !== 'SLOTSTREAM_DOWNLOAD_IN_FLIGHT') clearSlotstreamDownload();
      toast.error(`Slotstream download failed: ${err.message}`);
    } },
  ).then((result) => {
    if (result) clearSlotstreamDownload();
    return loadRuntime('slotstream');
  });
  const slotstreamDownloadModel = (model) => requestWeightDownload({
    title: 'Download Slotstream checkpoint',
    preview: () => previewLocalLlmDownload({ kind: 'slotstream', model }, { silent: true }),
    run: () => startSlotstreamDownload(model),
  });
  // A 100 GB+ transfer that is merely SLOW never trips the idle watchdog, so
  // without this the only way out was to wait it out. The bar comes down on the
  // terminal 'canceled' frame from the transfer.
  const [cancelSlotstreamDownload, cancellingSlotstreamDownload] = useAsyncAction(async (model) => {
    const result = await cancelSlotstreamModelDownload(model, { silent: true });
    if (result?.cancelled) {
      toast.info('Cancelling checkpoint download…');
      return;
    }
    // Nothing is running server-side, so any remaining bar is stale.
    toast.info('No checkpoint download is running');
    clearSlotstreamDownload();
    loadRuntime('slotstream');
  }, { errorMessage: 'Could not cancel the checkpoint download' });
  const slotstreamRemove = (model, onRemoved) => runAction(
    'slotstream-remove',
    async () => {
      const result = await removeSlotstreamModel(model, { silent: true });
      onRemoved();
      delete statusRequests.current.slotstream;
      setStatuses((previous) => {
        const current = previous.slotstream;
        if (!current) return previous;
        return {
          ...previous,
          slotstream: {
            ...current,
            cachedModels: current.cachedModels?.filter((id) => id !== model),
            cachedModelRows: current.cachedModelRows?.filter((row) => row.id !== model),
          },
        };
      });
      return result;
    },
    `${model} removed from the Slotstream cache`,
    { onError: (err) => toast.error(err.message) },
  );
  const startOmlxDownload = (model) => runAction(
    'omlx-download',
    () => downloadOmlxModel(model, { silent: true }).then((result) => {
      if (!result?.canceled) toast.success('oMLX model downloaded');
      return result;
    }),
    null,
    { onError: (err) => {
      // A 409 means another transfer owns the bar; leave it alone.
      if (err?.code !== 'OMLX_DOWNLOAD_IN_FLIGHT') clearOmlxDownload();
      toast.error(`oMLX download failed: ${err.message}`);
    } },
  ).then((result) => {
    if (result) clearOmlxDownload();
    return loadRuntime('omlx');
  });
  const omlxDownloadModel = (model) => requestWeightDownload({
    title: 'Download oMLX model',
    preview: () => previewLocalLlmDownload({ kind: 'omlx', model }, { silent: true }),
    run: () => startOmlxDownload(model),
  });
  const [cancelOmlxDownload, cancellingOmlxDownload] = useAsyncAction(async (model) => {
    const result = await cancelOmlxModelDownload(model, { silent: true });
    if (result?.cancelled) {
      toast.info('Cancelling model download…');
      return;
    }
    toast.info('No model download is running');
    clearOmlxDownload();
    loadRuntime('omlx');
  }, { errorMessage: 'Could not cancel the model download' });
  const omlxRemove = (model) => runAction('omlx-remove', () => removeOmlxModel(model, { silent: true }), 'oMLX model removed',
    { onError: (err) => toast.error(err.message) }).then(() => loadRuntime('omlx'));
  // Checkpoint management (search / download / remove), owned by the MTPLX card.
  //
  // `mtplxSearch` keeps a stable identity because the checkpoint panel keys its
  // one-time initial load on it, and progress and status updates re-render this component. It resolves its own failures into the `{models, error}`
  // shape the panel renders inline, so it is `silent` — no toast.
  const mtplxSearch = useCallback((params) => searchMtplxModels(params, { silent: true })
    .catch((err) => ({ models: [], error: err?.message || 'Search failed' })), []);
  // The pull resolves only when the weights are on disk; byte progress arrives
  // on `mtplx:download` (subscribed above), so the button spinner is not the
  // only sign of life during a multi-gigabyte transfer.
  const startMtplxPull = (model) => runAction(
    model ? `mtplx-pull-${model}` : 'mtplx-pull',
    () => pullMtplxModel(model, { silent: true }).then((r) => {
      if (r?.cancelled) return r;
      if (r?.success === false) throw new Error(r.error || 'Download failed');
      toast.success(`${r?.model || 'Default checkpoint'} downloaded`);
      return r;
    }),
    null,
    { onError: (err) => {
      // BUSY means another pull owns the bar; every other failure leaves none running.
      if (err?.code !== 'MTPLX_PULL_BUSY') clearMtplxDownload();
      toast.error(`MTPLX download failed: ${err.message}`);
    } },
  ).then((result) => {
    if (result) clearMtplxDownload();
    return loadRuntime('mtplx');
  });
  const [cancelMtplxPull, cancellingMtplxPull] = useAsyncAction(async () => {
    const result = await cancelMtplxModelPull({ silent: true });
    if (result?.cancelled) {
      toast.info('Cancelling checkpoint download…');
      return;
    }
    toast.info('No checkpoint download is running');
    clearMtplxDownload();
    loadRuntime('mtplx');
  });
  const mtplxPull = (model) => requestWeightDownload({
    title: 'Download MTPLX checkpoint',
    preview: () => previewLocalLlmDownload({ kind: 'mtplx', model: model || null }, { silent: true }),
    run: () => startMtplxPull(model),
  });
  const mtplxRemove = (model) => runAction(
    `mtplx-remove-${model}`,
    () => removeMtplxModel(model),
    (r) => `${r?.model || model} removed${r?.bytesFreed ? ` — ${formatBytes(r.bytesFreed)} freed` : ''}`,
  ).then(() => loadRuntime('mtplx'));
  const saveRuntimeStartup = () => runAction(
    'runtime-save-startup',
    () => saveRuntimeStartupList(),
    'Saved — the PM2 processes running now will come back after a reboot'
  ).then(() => {
    for (const { id, kind } of descriptors) {
      if (kind === 'pm2') loadRuntime(id);
    }
  });
  const splashBundleBusy = Boolean(
    slots.data?.bundleOperation
    || (statuses.splash?.operation && ['upgrade', 'uninstall'].includes(statuses.splash.operation.action))
    || (statuses.splash?.operation?.action === 'install' && (!statuses.splash?.installed || statuses.splash?.updateAvailable))
  );
  const splashBusy = splashBundleBusy;
  const showBackendRoster = BACKENDS.some((backend) => backend.id === selectedRuntime);

  return (
    <section aria-labelledby="llm-runtimes-heading" className="@container mx-auto min-w-0 max-w-6xl space-y-4">
      {runtimeConfirm && (
        <Modal open onClose={() => setRuntimeConfirm(null)} size="sm" usePortal
          ariaLabel={`${RUNTIME_CHANGE_LABELS[runtimeConfirm.action]} ${runtimeConfirm.descriptor.label}`}>
          <div className="rounded-xl border border-port-border bg-port-card p-5 space-y-4">
            <p className="text-sm text-port-text">{confirmationCopy || runtimeConfirm.descriptor.copy.download}</p>
            {!confirmationCopy && <p className="text-xs text-port-text-muted">This stages the PortOS-supported version. Existing providers and other runtimes are not changed.</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setRuntimeConfirm(null)} className="min-h-[44px] rounded border border-port-border px-3 text-sm text-port-text-muted">Cancel</button>
              <button type="button" onClick={confirmRuntimeAction} disabled={busy} className="port-btn port-btn-primary min-h-[44px]">
                {preparingLocal ? 'Verify and prepare' : runtimeConfirm.action === 'install' ? 'Install and download' : RUNTIME_CHANGE_LABELS[runtimeConfirm.action]}
              </button>
            </div>
          </div>
        </Modal>
      )}
      <h2 id="llm-runtimes-heading" className="sr-only">Runtimes</h2>
      {/* One start/stop/install surface for every local server PortOS can run */}
      {(progressMsg || busy || mtplxDownload || slotstreamDownload || omlxDownload || activeBundles.length > 0 || slotOperation || llamaDownloading) && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-port-accent/30 p-3 text-sm text-port-accent">
          <span aria-hidden="true"><BrailleSpinner /></span>
          <JobStage icon={null} label={progressMsg || statuses[activeBundles[0]?.id]?.operation?.message || slotOperation?.message || 'Runtime work in progress'} />
          {(llamaBusy || llamaDownloading) && <Link className="underline" to={`/models/llms-runtimes/llama${search}`}>llama.cpp progress</Link>}
          {mtplxDownload && <Link className="underline" to={`/models/llms-runtimes/mtplx${search}`}>MTPLX progress</Link>}
          {slotstreamDownload && <Link className="underline" to={`/models/llms-runtimes/slotstream${search}`}>Slotstream progress</Link>}
          {omlxDownload && <Link className="underline" to={`/models/llms-runtimes/omlx${search}`}>oMLX download progress</Link>}
          {slotOperation && <Link className="underline" to={`/models/llms-runtimes/splash${search}`}>Splash instance on port {slotOperation.port}</Link>}
          {activeBundles.map(({ id, label, parentId }) => (
            <Link key={id} className="underline" to={`/models/llms-runtimes/${parentId ?? id}${search}`}>{label} progress</Link>
          ))}
        </div>
      )}
      <div className="space-y-4">
        {view && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-port-border pb-2">
            <Link to={`/models/llms-runtimes${search}`} className="inline-flex min-h-11 items-center gap-1.5 text-sm text-port-accent hover:underline"><ArrowLeft size={15} />All runtimes</Link>
            <h2 ref={detailHeading} tabIndex={-1} className="mr-auto text-sm text-port-text-muted focus:outline-hidden">Runtime configuration</h2>
            {selectedRuntime && (
              <select aria-label="Switch runtime" value={selectedRuntime} onChange={event => selectRuntime(event.target.value)}
                className="min-h-11 max-w-full rounded-lg border border-port-border bg-port-card px-3 text-base font-medium text-port-text">
                {destinations.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </select>
            )}
          </div>
        )}
        {(!view || (selectedRuntime && selectedDescriptor?.kind !== 'bundle')) && (
          <div ref={rosterRef}>
            <RuntimeServersCard
              selectedRuntime={selectedRuntime}
              slots={slots}
              splashBusy={splashBusy}
              onSelectRuntime={selectRuntime}
              status={status}
              runtimes={descriptors.map((descriptor) => ({ descriptor, status: statuses[descriptor.id] }))}
              onAction={runtimeAction}
              loading={loading}
              busy={busy}
              actionInProgress={actionInProgress}
              onRefresh={loadStatus}
              onControlOllama={controlOllama}
              onUpgradeOllama={runtimeUpgradeOllama}
              onControlLmStudio={controlLmStudio}
              onInstallBackend={installRuntimeBackend}
              onSaveStartup={saveRuntimeStartup}
              onSaveIdleWindow={saveIdleWindow}
              onToggleKeepLoaded={toggleKeepLoaded}
              fleetHostStatus={fleetHostStatus}
              onStopFleetHost={stopFleetHost}
            />
          </div>
        )}
      <div hidden={!view} className="min-w-0 space-y-4">
        {view && !selectedRuntime && <p role="status" className="text-sm text-port-warning">Runtime not found. Return to All runtimes to select an available runtime.</p>}
        {selectedRuntime === 'fleet-host' && <p className="text-sm text-port-text-muted">The dedicated host's configuration, logs and usage live in <Link to="/ai/fleet?fleetStep=host" className="text-port-accent hover:underline">Host setup &amp; usage</Link>.</p>}
        {/* Keep the existing form owners mounted: selection never discards drafts,
            checkpoint searches, progress subscriptions or explicit cancellation. */}

      {/* Backends — model catalog, default marker, cross-backend import */}
      <div hidden={!showBackendRoster} className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
        <p className="text-sm text-port-text-muted">
          The default backend handles local LLM runs. Import models between Ollama and LM Studio without downloading them again.
          {' '}Set shared <Link to="/ai" className="text-port-accent hover:underline">temperature, top-p and thinking defaults in {PROVIDERS_PAGE_BREADCRUMB}</Link>.
        </p>

        {loading && !status ? (
          <BrailleSpinner text="Loading local LLM status" />
        ) : status ? (
          <>
            <div className="space-y-3">
              {BACKENDS.map((b) => (
                <div key={b.id} hidden={selectedRuntime !== b.id}>
                <LocalLlmBackendCard
                  backend={b} status={status} isDefault={status.backend === b.id}
                  busy={busy} actionInProgress={actionInProgress}
                  runAction={runAction} setConfirmAction={openConfirmation}
                />
                </div>
              ))}
            </div>

            {confirmAction?.to === selectedRuntime && (
              <InlineConfirmRow
                question={confirmAction.label}
                description={confirmAction.detail}
                tone="warning"
                stacked
                autoFocus
                dismissOnEscape
                returnFocusRef={confirmOpenerRef}
                confirmText="Link (share disk)"
                confirmTitle="Hardlink each GGUF so both backends share one file on disk (no extra space; falls back to a copy across filesystems)"
                confirmDisabled={busy}
                onConfirm={() => runAction(`migrate-${confirmAction.to}-link`, () => migrateLocalLlmBackend(confirmAction.to, 'link'), summarizeMigrate)}
                onCancel={() => setConfirmAction(null)}
                alternateAction={(
                  <button
                    type="button"
                    onClick={() => runAction(`migrate-${confirmAction.to}-copy`, () => migrateLocalLlmBackend(confirmAction.to, 'copy'), summarizeMigrate)}
                    disabled={busy}
                    className="flex min-h-9 pointer-coarse:min-h-11 items-center justify-center gap-2 rounded bg-port-border px-2 py-1 text-xs text-port-text hover:bg-port-border/70 disabled:opacity-50"
                    title="Make an independent duplicate on the target (uses extra disk; survives deleting the source backend's copy)"
                  >
                    <Copy size={14} aria-hidden="true" />
                    Copy (independent)
                  </button>
                )}
              />
            )}
          </>
        ) : (
          <ListLoadError what="local LLM status" onRetry={loadStatus} />
        )}
      </div>

      {selectedDescriptor?.kind === 'bundle' && (
        <ManagedBundleRuntimeCard
          key={selectedRuntime}
          descriptor={selectedDescriptor}
          status={statuses[selectedRuntime]}
          busy={busy || (selectedRuntime === 'splash' && splashBusy && !statuses.splash?.operation)}
          actionInProgress={actionInProgress}
          onRefresh={() => loadRuntime(selectedRuntime)}
          onAction={runtimeAction}
          onSaveContext={updateSplashContext}
          onSaveCacheDisk={updateSplashCacheDisk}
          onSaveModel={updateSplashModel}
          localModels={slots.data?.localModels ?? []}
        >
          {selectedRuntime === 'omlx' && (
            <OmlxModels status={statuses.omlx} busy={busy} download={omlxDownload} cancelling={cancellingOmlxDownload}
              onDownload={omlxDownloadModel} onCancel={cancelOmlxDownload} onRemove={omlxRemove} />
          )}
        </ManagedBundleRuntimeCard>
      )}

      {selectedRuntime === 'splash' && (
        <ManagedBundleRuntimeCard
          descriptor={companion}
          status={statuses[companion.id]}
          busy={busy || (splashBusy && !statuses[companion.id]?.operation)}
          actionInProgress={actionInProgress}
          onRefresh={() => loadRuntime(companion.id)}
          onAction={runtimeAction}
        />
      )}
      {showSlots && (
        <div hidden={selectedRuntime !== 'splash'}>
          <SplashSlotsPanel resource={slots} blocked={busy || splashBusy} />
        </div>
      )}

      {/* Slotstream — PM2-managed SSD-streaming MoE runtime (Apple Silicon) */}
      <div hidden={selectedRuntime !== 'slotstream'}>
        <SlotstreamServerCard
          status={slotstreamStatus}
          loading={loading}
          busy={busy}
          actionInProgress={actionInProgress}
          onRefresh={() => loadRuntime('slotstream')}
          onSaveLaunch={(launch) => saveRuntimeLaunch('slotstream', launch)}
          onStart={(launch) => runRuntimeAction('slotstream', 'start', launch)}
          onStop={() => runRuntimeAction('slotstream', 'stop')}
          onInstall={() => runRuntimeAction('slotstream', 'install')}
          onUninstall={() => runtimeAction('slotstream', 'uninstall')}
          onDownloadModel={slotstreamDownloadModel}
          onRemoveModel={slotstreamRemove}
          onCancelDownload={cancelSlotstreamDownload}
          cancelling={cancellingSlotstreamDownload}
          download={slotstreamDownload}
        />
      </div>

      {/* MTPLX — PM2-managed native-MTP runtime (Apple Silicon) */}
      <div hidden={selectedRuntime !== 'mtplx'}>
        <MtplxServerCard
          visible={selectedRuntime === 'mtplx'}
          status={mtplxStatus}
          loading={loading}
          busy={busy}
          actionInProgress={actionInProgress}
          onRefresh={() => loadRuntime('mtplx')}
          onSaveLaunch={(launch) => saveRuntimeLaunch('mtplx', launch)}
          onStart={(launch) => runRuntimeAction('mtplx', 'start', launch)}
          onStop={() => runRuntimeAction('mtplx', 'stop')}
          onInstall={() => runRuntimeAction('mtplx', 'install')}
          onUninstall={() => runtimeAction('mtplx', 'uninstall')}
          onSearchModels={mtplxSearch}
          onPullModel={mtplxPull}
          onCancelPull={cancelMtplxPull}
          cancellingPull={cancellingMtplxPull}
          onRemoveModel={mtplxRemove}
          download={mtplxDownload}
        />
      </div>

      <div hidden={selectedRuntime !== 'llama'}>
        <LlamaServerCard
          status={llamaStatus}
          busy={busy}
          actionInProgress={actionInProgress}
          onRefresh={refreshLlama}
          onStart={(launch) => runRuntimeAction('llama', 'start', launch)}
          onStop={() => runRuntimeAction('llama', 'stop')}
          onInstall={() => runRuntimeAction('llama', 'install')}
          requestWeightDownload={requestWeightDownload}
          onDownloadActivityChange={setLlamaDownloading}
        />
      </div>
      </div>
      </div>
      <details className="bg-port-card border border-port-border rounded-xl p-4">
        <summary className="cursor-pointer text-sm font-medium text-port-text-muted">Setup guidance and recommendations</summary>
        <div className="mt-4 space-y-4">
          <LocalPersistentMindSetupCard progressSignal={setupSignal} />
          <HardwareLlmRecommendation />
        </div>
      </details>
      <DownloadPreflightConfirm
        open={Boolean(downloadConfirm)}
        title={downloadConfirm?.title}
        loading={Boolean(downloadConfirm?.loading)}
        error={downloadConfirm?.error}
        assessment={downloadConfirm?.assessment}
        confirmLabel="Start download"
        onCancel={cancelDownloadConfirm}
        onConfirm={runDownloadConfirm}
      />
    </section>
  );
}
