/**
 * Hardware-aware local model setup action card for Models → Providers.
 *
 * Detects this machine's OS, accelerator, and memory (via `GET /api/providers/recommended-local`)
 * and — whenever the recommended local configuration (or a federated peer host) is NOT yet set up
 * as an enabled provider — walks the user step-by-step through:
 *   1. Installing and starting the recommended local runtime + downloading the recommended model
 *   2. Installing the chosen coding harness CLI (when not using Direct API)
 *   3. Adding or enabling & configuring the provider preset
 *
 * Also surfaces the federated alternative ("Connect to another instance") right on the card so
 * users can either run this machine as a local/federated host or point a preset at another host.
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Network,
  Play,
  RefreshCw,
  Server,
  Sparkles,
  TerminalSquare,
  Wand2,
} from '../icons';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { applyRecommendedLocalSetup, getRecommendedLocalSetup } from '../../services/apiProviders.js';
import {
  downloadSpecDecodeModel,
  installLocalLlmModel,
  startLlamaServer,
} from '../../services/apiLocalLlm.js';
import RuntimeInstallModal from '../install/RuntimeInstallModal';
import BrailleSpinner from '../BrailleSpinner';
import SetupDownloadProgress from './SetupDownloadProgress.jsx';
import ConfirmModal from '../ui/ConfirmModal';
import Banner from '../ui/Banner';
import toast from '../ui/Toast';

const SETUP_EVENTS = ['providers:changed', 'provider-readiness:changed', 'fleet-host:changed'];
const readSetup = ({ signal }) => getRecommendedLocalSetup({ silent: true, signal });

const STEP_TONE = {
  ready: 'text-port-success',
  todo: 'text-port-accent',
  blocked: 'text-gray-500',
};

function StepBadge({ index, status }) {
  if (status === 'ready') {
    return <CheckCircle2 size={16} className="text-port-success shrink-0 mt-0.5" aria-hidden="true" />;
  }
  if (status === 'blocked') {
    return <AlertTriangle size={16} className="text-gray-500 shrink-0 mt-0.5" aria-hidden="true" />;
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-4 w-4 shrink-0 mt-0.5 items-center justify-center rounded-full border border-port-accent/60 bg-port-accent/15 text-[10px] font-semibold text-port-accent"
    >
      {index}
    </span>
  );
}

export default function RecommendedLocalModelCard({
  runtimes = {},
  onInstallRuntime,
  onApplied,
}) {
  const { data: status, error: loadError, refetch } = useSocketResource(readSetup, {
    namespace: 'provider-readiness',
    events: SETUP_EVENTS,
  });

  if (status?.configured?.isConfigured) return null;
  return <RecommendedLocalSteps {...{ status, loadError, refetch, runtimes, onInstallRuntime, onApplied }} />;
}

export function RecommendedLocalSteps({ status, loadError, refetch, runtimes, onInstallRuntime, onApplied, embedded = false, configured = false }) {
  const [confirmation, setConfirmation] = useState(null);
  const confirmAction = (description, action) => {
    if (embedded) setConfirmation({ description, action });
    else action();
  };
  const recommendation = status?.recommendation || null;
  const [selectedHarnessId, setSelectedHarnessId] = useState(null);
  const [setDefault, setSetDefault] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const [streamModal, setStreamModal] = useState(null);
  const defaultCheckboxId = useId();

  useEffect(() => {
    if (!recommendation?.id) return;
    setSelectedHarnessId((current) => {
      if (current && recommendation.harnessOptions?.some((opt) => opt.id === current)) return current;
      return recommendation.recommendedHarness;
    });
  }, [recommendation]);

  const selectedOption = useMemo(() => {
    if (!recommendation?.harnessOptions?.length) return null;
    return recommendation.harnessOptions.find((opt) => opt.id === selectedHarnessId)
      || recommendation.harnessOptions.find((opt) => opt.id === recommendation.recommendedHarness)
      || recommendation.harnessOptions[0];
  }, [recommendation, selectedHarnessId]);

  const handleStreamComplete = useCallback(() => {
    const label = streamModal?.label || recommendation?.runtime?.label || 'Runtime';
    toast.success(`${label} setup finished`);
    refetch();
    onApplied?.();
  }, [streamModal, recommendation, refetch, onApplied]);

  const runDirectAction = (key, fn, successMessage, description) => confirmAction(description || key, async () => {
    setBusyAction(key);
    try {
      const result = await fn();
      if (result?.canceled) toast.info('Model download canceled');
      else if (successMessage) toast.success(successMessage);
      await refetch();
      if (!result?.canceled) onApplied?.(result);
    } catch (err) {
      toast.error(err?.message || 'Setup step failed');
      await refetch();
    } finally {
      setBusyAction(null);
    }
  });

  if (embedded && configured && status?.verification) {
    const { model, runtime, running, verified } = status.verification;
    return <div className="space-y-2 text-sm">
      <p>{model} · {runtime} · {verified ? 'Exact preset and served model verified' : running ? 'Check the selected model and harness' : 'Runtime stopped'}</p>
      <button type="button" className="rounded border border-port-border px-3 py-2" onClick={refetch}>Verify preset</button>
      <Link className="ml-3 text-port-accent underline" to="/ai/presets">Open Providers</Link>
    </div>;
  }

  if (!status && loadError) {
    return (
      <Banner
        tone="warning"
        size="sm"
        icon={AlertTriangle}
        actions={(
          <button
            type="button"
            onClick={() => refetch()}
            className="min-h-[36px] rounded-lg border border-port-border px-3 py-1 text-xs text-white hover:bg-port-border/60"
          >
            Retry
          </button>
        )}
      >
        Could not check recommended local model setup for this machine.
      </Banner>
    );
  }

  if (!status || !recommendation || !selectedOption) return null;

  const runtime = status.runtime || {};
  const model = recommendation.model;
  const presetMeta = status.configured?.presetByHarness?.[selectedOption.id] || null;
  // Prefer the fresher CLI runtime probe from AIProviders if present (updates immediately after CLI install).
  const harnessStatus = selectedOption.command
    ? (runtimes?.[selectedOption.command] || status.harnesses?.[selectedOption.command] || null)
    : null;
  const harnessReady = !selectedOption.command || harnessStatus?.installed === true;

  const openRuntimeSetupModal = ({ action, title, description, urlBase = '/api/providers/recommended-local/setup-runtime', params }) => {
    confirmAction(description || title, () => setStreamModal({
      runtime: runtime.kind,
      label: runtime.label,
      title,
      description,
      urlBase,
      params: params ?? { runtime: runtime.kind, ...(action ? { action } : {}) },
    }));
  };

  const openHarnessInstall = () => {
    if (!harnessStatus) return;
    if (onInstallRuntime) {
      onInstallRuntime(harnessStatus);
      return;
    }
    setStreamModal({
      runtime: harnessStatus.id,
      label: harnessStatus.label,
      title: `Install ${harnessStatus.label}`,
      description: `Installing ${harnessStatus.label}…`,
      urlBase: '/api/providers/runtimes/install',
      params: { runtime: harnessStatus.id },
    });
  };

  // Build ordered walkthrough steps tailored to this machine's runtime.
  const steps = [];
  const runtimeSetup = runtime.setup || null;

  if (recommendation.runtime.bundlesModel) {
    const stepReady = runtime.kind === 'vllm'
      ? Boolean(runtime.serving)
      : Boolean(runtime.running && runtime.modelPresent);

    let detail;
    if (stepReady) {
      detail = `${runtime.label} is running and serving ${runtime.servedModelId || model.servedId}.`;
    } else if (runtimeSetup?.blockedReason) {
      detail = runtimeSetup.blockedReason;
    } else if (runtime.kind === 'vllm') {
      detail = runtime.installed
        ? `Set up the dedicated ${model.label} host (${model.downloadSize} on a fresh install) to serve this machine and federated peers.`
        : 'Start Docker with NVIDIA GPU support, then run dedicated host setup.';
    } else if (runtime.installed && !runtime.running) {
      detail = `${runtime.label} and ${model.label} are installed — start the local server${recommendation.contextLabel ? ` (${recommendation.contextLabel})` : ''}.`;
    } else {
      detail = `Install ${runtime.label} with ${model.label} (${model.downloadSize})${recommendation.contextLabel ? ` at ${recommendation.contextLabel}` : ''} and start the local server.`;
    }

    let actionEl = null;
    if (!stepReady && !runtimeSetup?.blockedReason) {
      if (runtime.kind === 'vllm') {
        actionEl = (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => openRuntimeSetupModal({
              title: 'Set up dedicated model host',
              description: `Prepare ${model.label} (${model.downloadSize} on a fresh install), reserve the GPU, and start the shared queue.`,
              urlBase: '/api/providers/fleet-host/setup',
              params: {},
            })}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
          >
            <Download size={13} />
            {runtimeSetup?.actionLabel || 'Set up dedicated host'}
          </button>
        );
      } else if (runtimeSetup?.action) {
        actionEl = (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => openRuntimeSetupModal({
              action: runtimeSetup.action,
              title: runtimeSetup.actionLabel,
              description: runtimeSetup.provisions
                ? `${runtimeSetup.actionLabel} — downloads ${model.label} (${model.downloadSize}) and starts the local server.`
                : `Starting ${runtime.label} with cached ${model.label} weights.`,
            })}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
          >
            {runtime.installed ? <Play size={13} /> : <Download size={13} />}
            {runtimeSetup.actionLabel}
          </button>
        );
      }
    }

    steps.push({
      id: 'runtime-model',
      title: `${runtime.label} + ${model.label}`,
      status: stepReady ? 'ready' : runtimeSetup?.blockedReason ? 'blocked' : 'todo',
      detail,
      action: actionEl,
    });
  } else {
    // Separate runtime install vs model download/start (Ollama, MTPLX, llama.cpp).
    const runtimeStepReady = runtime.kind === 'ollama'
      ? Boolean(runtime.installed && runtime.running)
      : Boolean(runtime.installed);

    let runtimeDetail;
    if (runtimeStepReady) {
      runtimeDetail = runtime.running
        ? `${runtime.label} is installed and running.`
        : `${runtime.label} is installed.`;
    } else if (runtimeSetup?.blockedReason) {
      runtimeDetail = runtimeSetup.blockedReason;
    } else if (runtime.installed && !runtime.running) {
      runtimeDetail = `${runtime.label} is installed — start the daemon.`;
    } else {
      runtimeDetail = `Install ${runtime.label} on this machine.`;
    }

    let runtimeAction = null;
    if (!runtimeStepReady && !runtimeSetup?.blockedReason && runtimeSetup?.action) {
      const action = runtime.kind === 'ollama' ? runtimeSetup.action : 'install';
      const label = runtime.kind === 'ollama' ? runtimeSetup.actionLabel : `Install ${runtime.label}`;
      runtimeAction = (
        <button
          type="button"
          disabled={Boolean(busyAction)}
          onClick={() => openRuntimeSetupModal({
            action,
            title: label,
            description: `Setting up ${runtime.label} on this machine…`,
          })}
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
        >
          {runtime.installed ? <Play size={13} /> : <Download size={13} />}
          {label}
        </button>
      );
    }

    steps.push({
      id: 'runtime',
      title: `${runtime.label} runtime`,
      status: runtimeStepReady ? 'ready' : runtimeSetup?.blockedReason ? 'blocked' : 'todo',
      detail: runtimeDetail,
      action: runtimeAction,
    });

    // Step 2: Recommended model weights + serving.
    const modelStepReady = Boolean(runtime.running && runtime.modelPresent);
    let modelStatus = modelStepReady ? 'ready' : (runtimeStepReady ? 'todo' : 'blocked');
    let modelDetail;
    let modelAction = null;

    if (modelStepReady) {
      modelDetail = `${model.label} is ready (${runtime.servedModelId || model.servedId}).`;
    } else if (!runtimeStepReady) {
      modelDetail = `Install${runtime.kind === 'ollama' ? ' and start' : ''} ${runtime.label} first, then download ${model.label} (${model.downloadSize}).`;
    } else if (runtime.kind === 'ollama') {
      modelDetail = `Pull ${model.label} (${model.downloadSize}) into Ollama.`;
      modelAction = (
        <button
          type="button"
          disabled={Boolean(busyAction)}
          onClick={() => runDirectAction(
            'pull-ollama',
            () => installLocalLlmModel('ollama', model.ollamaPullId, { silent: true }),
            `Pulled ${model.label}`,
            `Download ${model.label} (${model.downloadSize}) to Ollama?`,
          )}
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
        >
          {busyAction === 'pull-ollama' ? <BrailleSpinner /> : <Download size={13} />}
          Pull {model.label} ({model.downloadSize})
        </button>
      );
    } else if (runtime.kind === 'llama') {
      if (!runtime.modelPresent && model.specPresetId) {
        modelDetail = `Download ${model.label} GGUF (${model.downloadSize}) for llama-server.`;
        modelAction = (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => runDirectAction(
              'download-llama',
              () => downloadSpecDecodeModel(model.specPresetId, 'model', { silent: true }),
              `Downloaded ${model.label}`,
              `Download ${model.label} (${model.downloadSize})?`,
            )}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
          >
            {busyAction === 'download-llama' ? <BrailleSpinner /> : <Download size={13} />}
            Download {model.label} ({model.downloadSize})
          </button>
        );
      } else {
        modelDetail = `${model.label} GGUF is on disk — start llama-server.`;
        modelAction = (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => runDirectAction(
              'start-llama',
              () => startLlamaServer({
                model: model.modelPath,
                specType: 'none',
                alias: model.servedId,
                ctxSize: recommendation.contextTarget,
              }),
              `Started llama-server with ${model.label}`,
              `Start the local server with ${model.label}?`,
            )}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
          >
            {busyAction === 'start-llama' ? <BrailleSpinner /> : <Play size={13} />}
            Start llama-server
          </button>
        );
      }
    } else if (runtime.kind === 'mtplx') {
      const mtplxPage = getNavPageForPath(recommendation.runtime.manageUrl)?.breadcrumb || 'Runtimes';
      modelDetail = runtime.weights === 'ready'
        ? `Start MTPLX to serve ${model.label}, or download the Inkling 2 Mini checkpoint on ${mtplxPage}.`
        : `Download a checkpoint (${model.downloadSize}) and start MTPLX.`;
      if (runtimeSetup?.action) {
        modelAction = (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => openRuntimeSetupModal({
              action: runtimeSetup.action,
              title: runtimeSetup.actionLabel,
              description: runtimeSetup.provisions
                ? `${runtimeSetup.actionLabel} — multi-gigabyte download on first run.`
                : 'Starting MTPLX with cached checkpoint…',
            })}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
          >
            {runtimeSetup.provisions ? <Download size={13} /> : <Play size={13} />}
            {runtimeSetup.actionLabel}
          </button>
        );
      }
    }

    steps.push({
      id: 'model',
      title: `${model.label} model & server`,
      status: modelStatus,
      detail: modelDetail,
      action: modelAction,
    });
  }

  // Harness step (skipped cleanly when Direct API is selected).
  if (selectedOption.command) {
    let harnessDetail;
    let harnessAction = null;
    if (harnessReady) {
      harnessDetail = `${harnessStatus?.label || selectedOption.label}${harnessStatus?.version ? ` v${harnessStatus.version}` : ''} is installed.`;
    } else if (harnessStatus?.installable) {
      harnessDetail = `${harnessStatus.label} is not installed yet.`;
      harnessAction = (
        <button
          type="button"
          disabled={Boolean(busyAction)}
          onClick={() => confirmAction(`Install ${harnessStatus.label} on this machine?`, openHarnessInstall)}
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30 disabled:opacity-50"
        >
          <TerminalSquare size={13} />
          Install {harnessStatus.label}
        </button>
      );
    } else {
      harnessDetail = harnessStatus?.blockedReason
        || `Install ${selectedOption.shortLabel} CLI on this machine, then refresh.`;
    }

    steps.push({
      id: 'harness',
      title: `${selectedOption.shortLabel} harness`,
      status: harnessReady ? 'ready' : (harnessStatus?.installable ? 'todo' : 'blocked'),
      detail: harnessDetail,
      action: harnessAction,
    });
  }

  // Final step: Add or enable & configure provider preset.
  const vllmAutoApiWaiting = runtime.kind === 'vllm' && !selectedOption.fleetClientSelfHost && !presetMeta?.exists;
  const presetActionLabel = presetMeta?.exists ? 'Enable & configure preset' : 'Add & configure preset';
  const presetDetail = selectedOption.fleetClientSelfHost
    ? `Wire ${selectedOption.shortLabel} to this machine’s shared queue once the host is running.`
    : vllmAutoApiWaiting
      ? 'Dedicated host setup creates and wires this Direct API provider automatically with the host API key.'
      : `${presetMeta?.exists ? 'Enable' : 'Create'} ${presetMeta?.providerName || selectedOption.label} configured for ${runtime.servedModelId || model.servedId}.`;

  const presetAction = selectedOption.fleetClientSelfHost ? (
    <Link
      to={`/ai/fleet?fleetStep=client&selfHost=1&harness=${encodeURIComponent(selectedOption.id)}`}
      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent bg-port-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-port-accent/85"
    >
      <Wand2 size={13} />
      Configure {selectedOption.shortLabel} preset
    </Link>
  ) : embedded && presetMeta?.manualRepair ? (
    <Link className="text-port-accent underline" to="/ai/presets">Inspect customized preset in Providers</Link>
  ) : vllmAutoApiWaiting ? null : (
    <button
      type="button"
      disabled={Boolean(busyAction)}
      onClick={() => runDirectAction(
        'apply-preset',
        () => applyRecommendedLocalSetup({ harnessId: selectedOption.id, setDefault, ...(embedded ? { expectedRevision: presetMeta?.revision ?? null } : {}) }, { silent: true }),
        `${presetMeta?.providerName || selectedOption.label} configured for ${model.label}`,
        `${presetMeta?.exists ? 'Update' : 'Add'} ${presetMeta?.providerName || selectedOption.label}: ${presetMeta?.enabled ? 'enabled' : 'disabled or absent'} → enabled, model ${presetMeta?.currentModel || 'unset'} → ${runtime.servedModelId || model.servedId}. Endpoint: ${runtime.endpoint}. ${presetMeta?.affectedIds?.length > 1 ? 'Shared model settings also apply to the linked CLI/TUI pair.' : ''}`,
      )}
      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-accent bg-port-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-port-accent/85 disabled:opacity-50"
    >
      {busyAction === 'apply-preset' ? <BrailleSpinner /> : <Wand2 size={13} />}
      {presetActionLabel}
    </button>
  );

  steps.push({
    id: 'preset',
    title: 'Provider preset',
    status: presetMeta?.configured ? 'ready' : vllmAutoApiWaiting ? 'blocked' : 'todo',
    detail: presetDetail,
    action: presetAction,
    extra: !embedded && !selectedOption.fleetClientSelfHost && !vllmAutoApiWaiting && (
      <label htmlFor={defaultCheckboxId} className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-gray-400">
        <input
          id={defaultCheckboxId}
          type="checkbox"
          checked={setDefault}
          onChange={(e) => setSetDefault(e.target.checked)}
          className="h-3.5 w-3.5 rounded border-port-border bg-port-bg accent-port-accent"
        />
        Also set as default provider
      </label>
    ),
  });

  return (
    <>
      <section
        className="rounded-xl border border-port-accent/40 bg-port-accent/5 p-4 sm:p-5 space-y-4"
        aria-labelledby="recommended-local-model-title"
        data-testid="recommended-local-model-card"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles size={16} className="text-port-accent shrink-0" aria-hidden="true" />
              <h2 id="recommended-local-model-title" className="text-sm font-semibold text-white">
                Set up recommended local model: {model.label}
              </h2>
              <span className="rounded border border-port-accent/30 bg-port-accent/10 px-2 py-0.5 text-[11px] font-medium text-port-accent">
                {runtime.label} · {model.downloadSize}
              </span>
              {recommendation.contextLabel && (
                <span className="rounded border border-port-border bg-port-bg/70 px-2 py-0.5 text-[11px] text-gray-300">
                  {recommendation.contextLabel}
                </span>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-gray-400">
              <Cpu size={13} className="shrink-0 text-gray-500" aria-hidden="true" />
              <span>Detected: <strong className="text-gray-200">{recommendation.machine}</strong></span>
            </p>
            <p className="text-xs leading-relaxed text-gray-300">{recommendation.reason}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Link
              to="/ai/fleet?fleetStep=client"
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-port-accent/50 hover:text-white"
            >
              <Network size={13} />
              Connect to another instance
            </Link>
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => refetch()}
              aria-label="Refresh recommended local model status"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-port-border bg-port-card px-2.5 py-1.5 text-xs text-gray-400 transition-colors hover:text-white disabled:opacity-50"
            >
              <RefreshCw size={13} className={busyAction ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        {/* Harness / preset selector */}
        {recommendation.harnessOptions.length > 1 && (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Choose provider harness">
            <span className="text-xs text-gray-400">Configure for:</span>
            {recommendation.harnessOptions.map((opt) => {
              const active = opt.id === selectedOption.id;
              const optStatus = opt.command ? (runtimes?.[opt.command] || status.harnesses?.[opt.command]) : null;
              const optInstalled = opt.command && optStatus?.installed === true;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedHarnessId(opt.id)}
                  className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'border-port-accent bg-port-accent/20 text-white'
                      : 'border-port-border bg-port-bg/60 text-gray-400 hover:border-gray-500 hover:text-gray-200'
                  }`}
                >
                  {optInstalled && <CheckCircle2 size={12} className="text-port-success shrink-0" aria-hidden="true" />}
                  {opt.label}
                  {opt.recommended && !opt.label.includes('recommended') && (
                    <span className="text-[10px] text-port-accent">recommended</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {embedded && ['ollama', 'llama'].includes(runtime.kind) &&
          <SetupDownloadProgress kind={runtime.kind} model={model} onComplete={refetch} />}
        {/* Ordered walkthrough checklist */}
        <ol className="space-y-2.5">
          {steps.map((step, index) => (
            <li
              key={step.id}
              className="flex flex-col gap-2 rounded-lg border border-port-border/70 bg-port-bg/60 p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <StepBadge index={index + 1} status={step.status} />
                <div className="min-w-0">
                  <p className={`text-xs font-semibold ${step.status === 'ready' ? 'text-gray-200' : 'text-white'}`}>
                    {step.title}
                    <span className={`ml-2 text-[11px] font-normal ${STEP_TONE[step.status]}`}>
                      {step.status === 'ready' ? 'Ready' : step.status === 'blocked' ? 'Waiting' : 'Action needed'}
                    </span>
                  </p>
                  <p className="mt-0.5 break-words text-xs text-gray-400">{step.detail}</p>
                  {step.extra}
                </div>
              </div>
              {step.action && <div className="shrink-0">{step.action}</div>}
            </li>
          ))}
        </ol>

        {/* Secondary links: runtime management and federated hosting */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-port-border/50 pt-2.5 text-xs text-gray-400">
          <Link to="/ai/fleet?fleetStep=host" className="inline-flex items-center gap-1 text-port-accent hover:underline">
            <Server size={12} />
            {recommendation.runtime.canHostFleet ? 'Host for federated instances' : 'Federated model host options'}
          </Link>
          {recommendation.runtime.manageUrl && recommendation.runtime.manageUrl !== '/ai/fleet?fleetStep=host' && (
            <Link to={recommendation.runtime.manageUrl} className="text-port-accent hover:underline">
              Manage {runtime.label} in Runtimes →
            </Link>
          )}
          <Link to="/models/performance" className="text-port-accent hover:underline">
            Compare local models
          </Link>
        </div>
      </section>

      <ConfirmModal open={Boolean(confirmation)} onClose={() => setConfirmation(null)}
        titleId={`${defaultCheckboxId}-confirm`} title="Confirm setup change" confirmLabel="Confirm"
        onConfirm={() => { setConfirmation(null); confirmation.action(); }}>
        <p className="break-words">{confirmation?.description}</p>
      </ConfirmModal>
      {Boolean(streamModal) && (
        <RuntimeInstallModal
          open
          runtime={streamModal.runtime}
          label={streamModal.label}
          title={streamModal.title}
          params={streamModal.params}
          onClose={() => setStreamModal(null)}
          onComplete={handleStreamComplete}
          installUrlBase={streamModal.urlBase}
          streamMethod="POST"
          flushMs={250}
          description={streamModal.description}
        />
      )}
    </>
  );
}
