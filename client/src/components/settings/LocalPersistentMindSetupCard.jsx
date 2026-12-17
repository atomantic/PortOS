import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  Download,
  Play,
  RefreshCw,
  Sparkles,
  Wand2,
} from '../icons';
import { LOCAL_RUNTIME_MANAGE_URLS } from '../../../../server/lib/modelPinMembership.js';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import Banner from '../ui/Banner';
import BrailleSpinner from '../BrailleSpinner';
import toast from '../ui/Toast';
import {
  applyLocalPersistentMindSetup,
  controlOllamaService,
  getLocalPersistentMindSetup,
  installLocalLlmBackend,
  installLocalLlmModel,
} from '../../services/apiLocalLlm.js';
import { isTerminalLocalLlmProgress } from '../../lib/localLlmBackends.js';
import useMounted from '../../hooks/useMounted';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useSocketResource } from '../../hooks/useSocketResource';

const STEP_ICON = {
  ready: CheckCircle2,
  todo: Cpu,
  blocked: AlertTriangle,
  skipped: CheckCircle2,
};

// The Ollama weights catalog, named by its own route rather than by a typed
// breadcrumb — this card sits on Models → Runtimes now, so the two pages have
// to stay distinguishable, and #7414 is the proof that a literal drifts.
const CATALOG_PAGE = {
  to: LOCAL_RUNTIME_MANAGE_URLS.ollama,
  label: getNavPageForPath(LOCAL_RUNTIME_MANAGE_URLS.ollama)?.breadcrumb || 'Model catalog',
};

// Installs and service starts run elsewhere too (Runtimes card, Software page),
// so re-read the checklist when one of them finishes.
const SETUP_EVENTS = ['localLlm:progress', 'software:changed'];
const SOFTWARE_EVENTS = ['software:changed'];
const readSetup = () => getLocalPersistentMindSetup({ silent: true });
const isSetupChange = (frame, event) => event !== 'localLlm:progress' || isTerminalLocalLlmProgress(frame);

export default function LocalPersistentMindSetupCard({
  className = '',
  compact = false,
  onApplied,
  // A host that already owns the `localLlm:progress` subscription passes a
  // counter it bumps on finished operations, so the card adds no second one.
  progressSignal,
}) {
  const { data: setup, loading, error: loadError, refetch } = useSocketResource(readSetup, {
    events: progressSignal === undefined ? SETUP_EVENTS : SOFTWARE_EVENTS,
    matchesEvent: isSetupChange,
  });
  const [busy, setBusy] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useMounted();

  useEffect(() => {
    if (progressSignal) refetch();
  }, [progressSignal, refetch]);

  // Refresh keeps the card and its buttons mounted so keyboard focus survives.
  const refresh = useSingleFlight(async () => {
    setRefreshing(true);
    await refetch();
    if (mounted.current) setRefreshing(false);
  });

  const run = useSingleFlight(async (key, fn, successMessage) => {
    setBusy(key);
    let result;
    let failed = false;
    try {
      result = await fn();
      if (result?.canceled) toast.info('Model download canceled');
      else if (successMessage) toast.success(successMessage);
    } catch (error) {
      failed = true;
      toast.error(error?.message || 'Setup step failed');
    }
    if (!mounted.current) return;
    await refetch();
    if (!mounted.current) return;
    if (!failed && !result?.canceled) onApplied?.(result);
    setBusy(null);
  });

  if (loading) {
    return (
      <div className={`bg-port-card border border-port-border rounded-xl p-4 text-xs text-gray-500 ${className}`}>
        Checking whether this host should use a free local Persistent Mind…
      </div>
    );
  }

  if (!setup && loadError) {
    return (
      <div className={`bg-port-card border border-port-border rounded-xl p-4 flex flex-wrap items-center justify-between gap-2 text-xs ${className}`}>
        <p role="alert" className="text-port-warning min-w-0 break-words">
          Could not check local Persistent Mind setup: {loadError.message}
        </p>
        <button
          type="button"
          onClick={refresh}
          aria-busy={refreshing}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-port-border text-gray-400 hover:text-white text-xs"
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          Retry
        </button>
      </div>
    );
  }

  if (!setup?.applicable || !setup.recommendation || (compact && setup.mindConfigured)) return null;

  const { recommendation, steps = [], ready, canConfigureMind } = setup;
  const isInkling = recommendation.audience === 'apple-silicon';
  const isSplash = recommendation.providerId === 'splash';
  const runtimeLabel = recommendation.providerLabel || 'Ollama';
  const modelStep = steps.find((s) => s.id === 'model-present');
  const installStep = steps.find((s) => s.id === 'ollama-installed');
  const runningStep = steps.find((s) => s.id === 'ollama-running');
  const canEnableProvider = steps.some((s) => s.action?.kind === 'enable-provider');

  return (
    <section
      className={`bg-port-accent/5 border border-port-accent/40 rounded-xl p-4 sm:p-5 space-y-3 ${className}`}
      aria-labelledby="local-persistent-mind-setup-title"
      data-testid="local-persistent-mind-setup"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-port-accent">
            <Sparkles size={16} />
            <h2 id="local-persistent-mind-setup-title" className="text-sm font-semibold">
              {isInkling ? `Recommended: ${runtimeLabel} + Inkling 2 Mini` : 'Free local Persistent Mind'}
            </h2>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            {isInkling ? recommendation.machine : `Default for Grok Bot boxes and other CPU-only / no-GPU hosts: ${recommendation.machine}`}
          </p>
        </div>
        <span className="text-[11px] px-2 py-1 rounded border border-port-accent/30 text-port-accent shrink-0">
          {recommendation.modelLabel}
        </span>
      </div>

      {!compact && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <div className="bg-port-bg/70 rounded-lg p-2.5 min-w-0">
            <span className="text-gray-500">Runtime</span>
            <p className="text-gray-200 mt-0.5 font-medium">{recommendation.runtime}</p>
          </div>
          <div className="bg-port-bg/70 rounded-lg p-2.5 min-w-0">
            <span className="text-gray-500">Mind</span>
            <p className="text-gray-200 mt-0.5 font-medium">{recommendation.mindRole}</p>
          </div>
          <div className="bg-port-bg/70 rounded-lg p-2.5 min-w-0">
            <span className="text-gray-500">Coding</span>
            <p className="text-gray-200 mt-0.5 font-medium">{recommendation.codingHarnesses}</p>
          </div>
        </div>
      )}

      <div className="text-xs text-gray-300 space-y-1.5 leading-relaxed">
        <p className="flex gap-2">
          <Bot size={14} className="text-port-success shrink-0 mt-0.5" />
          <span>
            <strong className="text-gray-200">Topology:</strong> {recommendation.topology}.{' '}
            {recommendation.note}
          </span>
        </p>
        {recommendation.alternatives && <p className="text-gray-500">{recommendation.alternatives}</p>}
      </div>

      {recommendation.warnings?.length > 0 && (
        <Banner tone="warning" size="sm" icon={AlertTriangle} title="CPU / RAM guardrails">
          <ul className="mt-1 space-y-1 list-disc pl-4">
            {recommendation.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Banner>
      )}

      <ul className="space-y-1.5 text-xs">
        {steps.filter((s) => s.id !== 'recommendation').map((s) => {
          const Icon = STEP_ICON[s.status] || Cpu;
          const tone = s.status === 'ready'
            ? 'text-port-success'
            : s.status === 'blocked'
              ? 'text-port-warning'
              : 'text-gray-400';
          return (
            <li key={s.id} className="flex items-start gap-2">
              <Icon size={14} className={`${tone} shrink-0 mt-0.5`} />
              <span className="text-gray-300 break-words">{s.detail}</span>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {installStep?.action?.kind === 'install-backend' && (
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => run('install', () => installLocalLlmBackend('ollama', { silent: true }), 'Ollama install started')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs font-medium disabled:opacity-50"
          >
            {busy === 'install' ? <BrailleSpinner /> : <Download size={12} />}
            Install Ollama
          </button>
        )}
        {runningStep?.action?.kind === 'start-ollama' && (
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => run('start', () => controlOllamaService('start', { silent: true }), 'Ollama start requested')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs font-medium disabled:opacity-50"
          >
            {busy === 'start' ? <BrailleSpinner /> : <Play size={12} />}
            Start Ollama
          </button>
        )}
        {modelStep?.action?.kind === 'pull-model' && (
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => run(
              'pull',
              () => installLocalLlmModel('ollama', modelStep.action.modelId, { silent: true }),
              `Pulling ${recommendation.modelLabel}`,
            )}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs font-medium disabled:opacity-50"
          >
            {busy === 'pull' ? <BrailleSpinner /> : <Download size={12} />}
            Pull {recommendation.modelLabel}
          </button>
        )}
        {canEnableProvider && <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => run(
            'enable',
            () => applyLocalPersistentMindSetup({ setMindProfile: false }, { silent: true }),
            'Ollama provider enabled',
          )}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs font-medium disabled:opacity-50"
        >
          {busy === 'enable' ? <BrailleSpinner /> : <Wand2 size={12} />}
          Enable Ollama provider
        </button>}
        {canConfigureMind && <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => run(
            'mind',
            () => applyLocalPersistentMindSetup({ setMindProfile: true, ...(isSplash ? { providerId: 'splash' } : {}) }, { silent: true }),
            `Persistent Mind profile pinned to ${runtimeLabel}`,
          )}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-port-accent text-white hover:bg-port-accent/80 text-xs font-medium disabled:opacity-50"
        >
          {busy === 'mind' ? <BrailleSpinner /> : <Bot size={12} />}
          {isSplash ? 'Use Splash for Persistent Mind' : setup.providerEnabled ? 'Use Ollama for Persistent Mind' : 'Enable provider + set Mind profile'}
        </button>}
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={refresh}
          aria-busy={refreshing}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-port-border text-gray-400 hover:text-white text-xs disabled:opacity-50"
          aria-label="Refresh local Persistent Mind setup"
        >
          <RefreshCw size={12} className={busy || refreshing ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {loadError && (
        <p role="alert" className="text-xs text-port-warning break-words">
          Could not refresh: {loadError.message}. Showing the last result; use Refresh to retry.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        {ready
          ? <span className="text-port-success inline-flex items-center gap-1"><CheckCircle2 size={12} /> Required setup steps are complete</span>
          : !isSplash && <span className="text-gray-500">Complete install / start / pull, then enable the provider.</span>}
        <Link to="/ai" className="text-port-accent hover:underline">AI Providers</Link>
        <Link to="/cos/mind" className="text-port-accent hover:underline">Persistent Mind</Link>
        <Link to={isSplash ? LOCAL_RUNTIME_MANAGE_URLS.splash : CATALOG_PAGE.to} className="text-port-accent hover:underline">{isSplash ? 'Splash runtime' : CATALOG_PAGE.label}</Link>
      </div>
    </section>
  );
}
