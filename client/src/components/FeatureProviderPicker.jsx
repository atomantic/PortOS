import { useEffect, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import toast from './ui/Toast';
import ProviderModelSelector from './ProviderModelSelector';
import ListLoadError from './ui/ListLoadError';
import { getProviders } from '../services/apiProviders.js';
import { getSettings, patchSettingsSlice } from '../services/apiSystem.js';
import { filterSelectableModels } from '../utils/providerModels';

/**
 * Reusable provider+model picker for per-feature AI assignment. Reads/writes
 * `settings[featureKey] = { providerId, model }` and restricts the provider
 * list to enabled CLI providers. The Autofixer also requires the server's
 * restricted-repair capability. Falls back to `fallbackId` (default
 * `claude-code`, the historical hardcoded behavior) when nothing is saved.
 *
 * Persists on every change (optimistic, rolls back on failure) so there's no
 * separate Save button — matches the inline-picker pattern in
 * StagePromptModelPicker.
 */
export default function FeatureProviderPicker({ featureKey, fallbackId = 'claude-code', hint = null }) {
  const autofixer = featureKey === 'autofixer';
  const [providers, setProviders] = useState([]);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [loaded, setLoaded] = useState(false);
  // A failed read must not resolve to "no providers" (and a fallback selection)
  // — the picker fails into an error row with Retry instead.
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setLoadError(null);
    Promise.all([
      getProviders({ silent: true }),
      getSettings({ silent: true }),
    ]).then(([p, settings]) => {
      if (cancelled) return;
      const cli = (p?.providers || []).filter((x) =>
        autofixer ? x.autofixerEligible === true : x.type === 'cli' && x.enabled !== false);
      setProviders(cli);

      const cfg = settings?.[featureKey] || {};
      // Leave an ineligible saved Autofixer pin unselected so the replacement
      // remains an explicit choice even when only one provider is available.
      const saved = cli.find((x) => x.id === cfg.providerId);
      const resolved = autofixer && cfg.providerId
        ? saved
        : saved || cli.find((x) => x.id === fallbackId) || cli[0];
      const offered = resolved ? filterSelectableModels(resolved.models || [resolved.defaultModel]) : [];
      setProviderId(resolved?.id || '');
      setModel(cfg.model && offered.includes(cfg.model) ? cfg.model : (resolved?.defaultModel || ''));
      setLoaded(true);
    }).catch((err) => {
      if (!cancelled) setLoadError(err instanceof Error ? err : new Error('Request failed'));
    });
    return () => { cancelled = true; };
  }, [featureKey, fallbackId, attempt, autofixer]);

  const availableModels = useMemo(() => {
    const p = providers.find((pr) => pr.id === providerId);
    return p ? filterSelectableModels(p.models || [p.defaultModel]) : [];
  }, [providers, providerId]);

  const persist = async (nextProviderId, nextModel) => {
    const prev = { providerId, model };
    setProviderId(nextProviderId);
    setModel(nextModel);
    setSaving(true);
    // patchSettingsSlice toasts its own error; pass a custom catch that just rolls
    // back local state (no second toast).
    const merged = await patchSettingsSlice(featureKey, { providerId: nextProviderId, model: nextModel }).catch(() => null);
    setSaving(false);
    if (!merged) {
      setProviderId(prev.providerId);
      setModel(prev.model);
      return;
    }
    toast.success('Saved');
  };

  if (loadError) {
    return <ListLoadError what="AI providers" error={loadError} onRetry={() => setAttempt((n) => n + 1)} />;
  }
  if (!loaded) return null;
  if (providers.length === 0) {
    return (
      <div className="text-sm text-port-warning">
        {autofixer ? 'No enabled Claude Code or Codex CLI providers configured.' : 'No enabled CLI providers configured.'}
        {' '}Add one under{' '}
        <Link className="text-port-accent underline" to="/ai/presets">AI Providers</Link>.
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
        {saving && <span className="text-xs text-gray-500">saving…</span>}
        {hint && <p className="text-xs text-gray-500">{hint}</p>}
      </div>
    </div>
  );
}
