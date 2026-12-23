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

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { isSocketViewVisible, useSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { applyRecommendedLocalSetup, getRecommendedLocalSetup } from '../../services/apiProviders.js';
import {
  downloadSpecDecodeModel,
  installLocalLlmModel,
  startLlamaServer,
} from '../../services/apiLocalLlm.js';
import RuntimeInstallModal from '../install/RuntimeInstallModal';
import BrailleSpinner from '../BrailleSpinner';
import GuidedSteps from '../setup/GuidedSteps.jsx';
import SetupDownloadProgress from './SetupDownloadProgress.jsx';
import { buildSetupSteps } from './recommendedLocalSteps.js';
import ConfirmModal from '../ui/ConfirmModal';
import Banner from '../ui/Banner';
import toast from '../ui/Toast';

const SETUP_EVENTS = ['providers:changed', 'provider-readiness:changed'];
const readSetup = ({ signal }) => getRecommendedLocalSetup({ silent: true, signal });

const ACTION_ICONS = { download: Download, play: Play, terminal: TerminalSquare, wand: Wand2 };
const PRIMARY_ACTION_CLASS = 'port-studio-btn port-studio-btn-primary min-h-[36px] pointer-coarse:min-h-11 gap-1.5';
const SETUP_ACTION_CLASS = 'inline-flex min-h-[36px] pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-port-accent/50 bg-port-accent/20 px-3 py-1.5 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/30';

function SetupActionButton({ icon: Icon, busy, disabled, onClick, variant, children }) {
  const style = variant === 'primary' ? PRIMARY_ACTION_CLASS : SETUP_ACTION_CLASS;
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={`${style} disabled:opacity-50`}>
      {busy ? <BrailleSpinner /> : <Icon size={13} />}
      {children}
    </button>
  );
}

function SetupStepAction({ action, busyAction, runStepAction }) {
  const Icon = ACTION_ICONS[action.icon];
  if (action.kind === 'link') {
    return (
      <Link to={action.to} className={action.variant === 'primary' ? PRIMARY_ACTION_CLASS : 'text-port-accent underline'}>
        {Icon && <Icon size={13} />}
        {action.label}
      </Link>
    );
  }
  return (
    <SetupActionButton
      icon={Icon}
      busy={busyAction === action.kind}
      disabled={Boolean(busyAction)}
      onClick={() => runStepAction(action)}
      variant={action.variant}
    >
      {action.label}
    </SetupActionButton>
  );
}

function HarnessSelector({ options, selectedId, runtimes, harnesses, onSelect }) {
  if (options.length <= 1) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Choose provider harness">
      <span className="text-xs text-port-text-muted">Choose how to use it:</span>
      {options.map((opt) => {
        const active = opt.id === selectedId;
        const optStatus = opt.command ? (runtimes?.[opt.command] || harnesses?.[opt.command]) : null;
        const optInstalled = opt.command && optStatus?.installed === true;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(opt.id)}
            className={`inline-flex min-h-[34px] pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              active
                ? 'border-port-accent bg-port-accent/20 text-port-text'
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
  );
}

function SetupStepsList({ steps, embedded, defaultCheckboxId, setDefault, setSetDefault, busyAction, runStepAction }) {
  const rows = steps.map(step => ({
    ...step,
    detail: <>
      {step.detail}
      {!embedded && step.action?.kind === 'apply-preset' && (
        <label htmlFor={defaultCheckboxId} className="mt-2 flex cursor-pointer items-center gap-2">
          <input id={defaultCheckboxId} type="checkbox" checked={setDefault}
            onChange={(event) => setSetDefault(event.target.checked)} />
          Also set as default provider
        </label>
      )}
    </>,
  }));
  return <GuidedSteps steps={rows} focusNext label="Prepare your local model"
    renderAction={step => step.action && <SetupStepAction action={step.action} busyAction={busyAction} runStepAction={runStepAction} />} />;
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

  useSocketEvent('fleet-host:changed', () => {
    if (isSocketViewVisible()) refetch();
  }, { namespace: 'fleet-host' });

  if (status?.configured?.isConfigured && !status.checkUnavailable && !loadError) return null;
  return <RecommendedLocalSteps {...{ status, loadError, refetch, runtimes, onInstallRuntime, onApplied }} />;
}

function SetupVerification({ verification, refetch }) {
  const { model, runtime, running, verified } = verification;
  return <div className="space-y-2 text-sm">
    <p>{model} · {runtime} · {verified ? 'Exact preset and served model verified' : running ? 'Check the selected model and harness' : 'Runtime stopped'}</p>
    <button type="button" className="pointer-coarse:min-h-11 rounded border border-port-border px-3 py-2" onClick={refetch}>Verify preset</button>
    <Link className="ml-3 text-port-accent underline" to="/ai/presets">Open Providers</Link>
  </div>;
}

function SetupCardLinks({ runtime, runtimeLabel }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-port-border/50 pt-2.5 text-xs text-gray-400">
      <Link to="/ai/fleet?fleetStep=host" className="inline-flex items-center gap-1 text-port-accent hover:underline">
        <Server size={12} />
        {runtime.canHostFleet ? 'Host for federated instances' : 'Federated model host options'}
      </Link>
      {runtime.manageUrl && runtime.manageUrl !== '/ai/fleet?fleetStep=host' && (
        <Link to={runtime.manageUrl} className="text-port-accent hover:underline">
          Manage {runtimeLabel} in Runtimes →
        </Link>
      )}
      <Link to="/models/performance" className="text-port-accent hover:underline">
        Compare local models
      </Link>
    </div>
  );
}

function useHarnessSelection(recommendation) {
  const [selectedHarnessId, setSelectedHarnessId] = useState(null);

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

  return { selectedOption, setSelectedHarnessId };
}

export function RecommendedLocalSteps({ status, loadError, refetch, runtimes, onInstallRuntime, onApplied, embedded = false, configured = false }) {
  const [confirmation, setConfirmation] = useState(null);
  const confirmAction = (description, action, label) => {
    if (embedded) setConfirmation({ description, action, label });
    else action();
  };
  const recommendation = status?.recommendation || null;
  const { selectedOption, setSelectedHarnessId } = useHarnessSelection(recommendation);
  const [setDefault, setSetDefault] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const busyActionRef = useRef(false);
  const [streamModal, setStreamModal] = useState(null);
  const defaultCheckboxId = useId();

  const handleStreamComplete = useCallback(() => {
    const label = streamModal?.label || recommendation?.runtime?.label || 'Runtime';
    toast.success(`${label} setup finished`);
    refetch();
    onApplied?.();
  }, [streamModal, recommendation, refetch, onApplied]);

  const runDirectAction = (key, fn, successMessage, description, label) => confirmAction(description || key, async () => {
    if (busyActionRef.current) return;
    busyActionRef.current = true;
    setBusyAction(key);
    try {
      const result = await fn();
      if (result?.success === false) {
        throw new Error(result?.message || result?.error || 'Setup step failed');
      }
      if (result?.canceled) toast.info('Model download canceled');
      else if (successMessage) toast.success(successMessage);
      await refetch();
      if (!result?.canceled) onApplied?.(result);
    } catch (err) {
      if (!err?.toasted) toast.error(err?.message || 'Setup step failed');
      await refetch();
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  }, label);

  const activeInstall = streamModal && (
    <RuntimeInstallModal
      key="active-runtime-install"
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
  );

  if (embedded && configured && status?.verification && !loadError && !status.checkUnavailable) {
    return <>
      <SetupVerification verification={status.verification} refetch={refetch} />
      {activeInstall}
    </>;
  }

  if (loadError || status?.checkUnavailable) {
    return (
      <>
        <Banner
          tone="warning"
          size="sm"
          icon={AlertTriangle}
          actions={(
            <button
              type="button"
              onClick={() => refetch()}
              className="min-h-[36px] pointer-coarse:min-h-11 rounded-lg border border-port-border px-3 py-1 text-xs text-white hover:bg-port-border/60"
            >
              Retry
            </button>
          )}
        >
          Could not check recommended local model setup for this machine.
        </Banner>
        {activeInstall}
      </>
    );
  }

  if (!status || !recommendation || !selectedOption) return <>{activeInstall}</>;

  const runtime = status.runtime || {};
  const model = recommendation.model;
  const presetMeta = status.configured?.presetByHarness?.[selectedOption.id] || null;
  // Prefer the fresher CLI runtime probe from AIProviders if present (updates immediately after CLI install).
  const harnessStatus = selectedOption.command
    ? (runtimes?.[selectedOption.command] || status.harnesses?.[selectedOption.command] || null)
    : null;

  const openRuntimeSetupModal = ({ action, title, description, urlBase = '/api/providers/recommended-local/setup-runtime', params }) => {
    confirmAction(description || title, () => setStreamModal({
      runtime: runtime.kind,
      label: runtime.label,
      title,
      description,
      urlBase,
      params: params ?? { runtime: runtime.kind, ...(action ? { action } : {}) },
    }), action?.label || title);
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

  const steps = buildSetupSteps({ status, recommendation, selectedOption, harnessStatus, presetMeta, embedded });

  function runStepAction(action) {
    const { kind, description, successMessage, label } = action;
    switch (kind) {
      case 'runtime-setup':
        return openRuntimeSetupModal(action);
      case 'pull-ollama':
        return runDirectAction(kind, () => installLocalLlmModel('ollama', action.modelId, { silent: true }), successMessage, description, label);
      case 'download-llama':
        return runDirectAction(kind, () => downloadSpecDecodeModel(action.presetId, 'model', { silent: true }), successMessage, description, label);
      case 'start-llama':
        return runDirectAction(kind, () => startLlamaServer(action.params, { silent: true }), successMessage, description, label);
      case 'install-harness':
        return confirmAction(description, openHarnessInstall, label);
      case 'apply-preset':
        return runDirectAction(kind, () => applyRecommendedLocalSetup({ ...action.params, setDefault }, { silent: true }), successMessage, description, label);
      default:
        return undefined;
    }
  }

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
              className="inline-flex min-h-[36px] pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-port-accent/50 hover:text-white"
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

        <HarnessSelector
          options={recommendation.harnessOptions}
          selectedId={selectedOption.id}
          runtimes={runtimes}
          harnesses={status.harnesses}
          onSelect={setSelectedHarnessId}
        />

        <p className="text-xs text-port-text-muted">
          {selectedOption.command ? 'A harness is for interactive coding. Use Direct API for a custom app or a compatible Mind route.'
            : 'Direct API connects compatible apps and automations without a terminal harness.'}
        </p>
        {embedded && ['ollama', 'llama'].includes(runtime.kind) &&
          <SetupDownloadProgress kind={runtime.kind} model={model} onComplete={refetch} />}
        <SetupStepsList {...{ steps, embedded, defaultCheckboxId, setDefault, setSetDefault, busyAction, runStepAction }} />

        <SetupCardLinks runtime={recommendation.runtime} runtimeLabel={runtime.label} />
      </section>

      <ConfirmModal open={Boolean(confirmation)} onClose={() => setConfirmation(null)}
        titleId={`${defaultCheckboxId}-confirm`} title={confirmation?.label || 'Confirm setup change'} confirmLabel={confirmation?.label || 'Apply setup step'}
        onConfirm={() => { setConfirmation(null); confirmation.action(); }}>
        <p className="break-words">{confirmation?.description}</p>
      </ConfirmModal>
      {activeInstall}
    </>
  );
}
