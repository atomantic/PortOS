// Controlled provider and model picker for a feature.

import { useEffect, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import ProviderModelSelector from './ProviderModelSelector';
import ListLoadError from './ui/ListLoadError';
import { getProviders } from '../services/apiProviders.js';
import { filterSelectableModels } from '../lib/providers/providerModels';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../server/lib/navManifest.js';

// The saved provider pin resolved against the offered providers. The Autofixer
// never shows a provider it will not run: an ineligible pin stays unselected, and
// with no pin only its runtime default (`fallbackId`) is shown, so any other
// eligible provider remains an explicit choice even when it is the only one.
function resolveSelection(providers, cfg, { autofixer, fallbackId }) {
  const saved = providers.find((x) => x.id === cfg.providerId);
  const fallback = providers.find((x) => x.id === fallbackId);
  const resolved = autofixer && cfg.providerId
    ? saved
    : saved || fallback || (autofixer ? undefined : providers[0]);
  return {
    providerId: resolved?.id || '',
    model: cfg.model || '',
  };
}

/**
 * Reusable provider+model picker for per-feature AI assignment. Restricts the provider
 * list to enabled CLI providers. The Autofixer also requires the server's
 * restricted-repair capability. Falls back to `fallbackId` (default
 * `claude-code`, the historical hardcoded behavior) when nothing is saved.
 *
 * The parent owns persistence, so changes are returned through onChange.
 */
export default function FeatureProviderPicker({ featureKey, fallbackId = 'claude-code', hint = null, value, onChange }) {
  const autofixer = featureKey === 'autofixer';
  const [providers, setProviders] = useState([]);
  const [loaded, setLoaded] = useState(false);
  // A failed read must not resolve to "no providers" (and a fallback selection)
  // — the picker fails into an error row with Retry instead.
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setLoadError(null);
    getProviders({ silent: true }).then((p) => {
      if (cancelled) return;
      const cli = (p?.providers || []).filter((x) =>
        autofixer ? x.autofixerEligible === true : x.type === 'cli' && x.enabled !== false);
      setProviders(cli);
      setLoaded(true);
    }).catch((err) => {
      if (!cancelled) setLoadError(err instanceof Error ? err : new Error('Request failed'));
    });
    return () => { cancelled = true; };
  }, [attempt, autofixer]);

  const valueProviderId = value?.providerId || '';
  const valueModel = value?.model || '';
  const { providerId, model } = useMemo(
    () => resolveSelection(providers, { providerId: valueProviderId, model: valueModel }, { autofixer, fallbackId }),
    [providers, valueProviderId, valueModel, autofixer, fallbackId],
  );

  const availableModels = useMemo(() => {
    const p = providers.find((pr) => pr.id === providerId);
    return p ? filterSelectableModels(p.models || [p.defaultModel]) : [];
  }, [providers, providerId]);

  const persist = (nextProviderId, nextModel) => onChange({ providerId: nextProviderId, model: nextModel });

  if (loadError) {
    return <ListLoadError what="AI providers" error={loadError} onRetry={() => setAttempt((n) => n + 1)} />;
  }
  if (!loaded) return null;
  if (providers.length === 0) {
    return (
      <div className="text-sm text-port-warning">
        {autofixer ? 'No enabled Claude Code or Codex CLI providers configured.' : 'No enabled CLI providers configured.'}
        {' '}Add one under{' '}
        <Link className="text-port-accent underline" to="/ai/presets">{PROVIDERS_PAGE_BREADCRUMB}</Link>.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <ProviderModelSelector
        providers={providers}
        compose={false}
        emptyProviderOption={autofixer && !providerId ? 'Choose an Autofixer provider' : undefined}
        selectedProviderId={providerId}
        selectedModel={model}
        availableModels={availableModels}
        onProviderChange={(id) => {
          const p = providers.find((pr) => pr.id === id);
          if (p) persist(id, p.defaultModel || filterSelectableModels(p.models)[0] || '');
        }}
        onModelChange={(m) => persist(providerId, m)}
      />
      <div className="flex items-center gap-2 min-h-[16px]">
        {hint && <p className="text-xs text-gray-500">{hint}</p>}
      </div>
    </div>
  );
}
