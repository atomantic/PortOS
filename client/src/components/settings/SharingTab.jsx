import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import DraftNumber from '../ui/DraftNumber';
import useSettingsForm from '../../hooks/useSettingsForm';
import { Save, Loader2, Users, ShieldCheck, Network } from 'lucide-react';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource';
import { getAuthStatus } from '../../services/apiAuth.js';
import { getMediaShareCandidates, getSettings, updateSettings } from '../../services/apiSystem.js';
import { listMusicEngines } from '../../services/apiMusic.js';
import { failureMessage } from '../messages/failureMessage';

// Engine health probes may spawn local Python checks on a cold cache, so this
// loads independently of the sharing controls.
const fetchMusicEngines = () => listMusicEngines({ silent: true })
  .then((music) => (Array.isArray(music?.engines) ? music.engines : []));

const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);
const modelKey = ({ engine, modelId }) => `${engine}\u0000${modelId}`;

// Image and video share one shape: a flat candidate list from the server, each
// entry already carrying the readiness projection the wire status reports. Audio
// is not in this table — its picker is driven by the music-engine catalog, which
// nests models under engines.
// A model the operator already shares must stay visible even after it leaves
// the local catalog (uninstalled, or newly reported broken), or there is no
// checkbox left to un-share it and the provider keeps advertising a stale
// `unknown-model` entry forever. Mirrors the peer panel's `not-advertised` rows.
function candidateRows(candidates, selected, unavailableReason) {
  const rows = [...candidates];
  const known = new Set(candidates.map(modelKey));
  for (const model of selected) {
    if (!model?.engine || !model.modelId || known.has(modelKey(model))) continue;
    rows.push({
      kind: null,
      engine: model.engine,
      modelId: model.modelId,
      modelName: model.modelId,
      ready: false,
      unavailableReason,
    });
  }
  return rows;
}

const VISUAL_KINDS = Object.freeze([
  { kind: 'image', label: 'image', field: 'imageModels' },
  { kind: 'video', label: 'video', field: 'videoModels' },
]);
const normalizeSelectedModels = (models) => Array.isArray(models)
  ? models.filter((model) => model && typeof model.engine === 'string' && typeof model.modelId === 'string')
    .map((model) => ({ ...model, engine: model.engine, modelId: model.modelId }))
  : [];
const stableModels = (models) => normalizeSelectedModels(models).map(modelKey).sort().join('\n');

function modelReady(engine, model) {
  if (!engine.runtimeReady || !engine.platformSupported) return false;
  if (engine.cudaRequired && engine.cudaState !== 'available') return false;
  if (engine.fixedModelInstall && engine.modelReadyById?.[model.id] !== true) return false;
  return true;
}

const PROFILE_INITIAL = { displayName: '', bio: '' };
const PROVIDER_INITIAL = { enabled: false, maxQueuedJobs: 2, models: [], visualModels: { image: [], video: [] } };
// Model selections are a set: order and duplicates are not a change.
const PROVIDER_COMPARATORS = {
  models: (a, b) => stableModels(a) === stableModels(b),
  visualModels: (a, b) => VISUAL_KINDS.every(({ kind }) => stableModels(a[kind]) === stableModels(b[kind])),
};

export function SharingTab() {
  const [loading, setLoading] = useState(true);
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const [loadError, setLoadError] = useState(null);
  const { values: profile, isDirty: dirty, set: setProfileField, load: loadProfile, markSaved: markProfileSaved } = useSettingsForm(PROFILE_INITIAL);
  const { displayName, bio } = profile;
  const setDisplayName = (value) => setProfileField('displayName', value);
  const setBio = (value) => setProfileField('bio', value);
  const [saving, setSaving] = useState(false);
  const [strictPull, setStrictPull] = useState(false);
  const [strictPullSaving, setStrictPullSaving] = useState(false);
  // No mount-time copy of the whole `federation` slice is kept: this tab owns
  // only `mediaProvider` and `strictPullAuthorization`, and patches those
  // sub-keys alone (the server merges the slice per sub-key, #4703).
  const [authEnabled, setAuthEnabled] = useState(false);
  const { items: musicEngines, state: musicEnginesState, error: musicEnginesError, retry: retryMusicEngines } = useListResource(fetchMusicEngines);
  const [providerSettings, setProviderSettings] = useState({});
  const { values: providerForm, isDirty: providerDirty, set: setProviderField, load: loadProvider, markSaved: markProviderSaved } = useSettingsForm(PROVIDER_INITIAL, { comparators: PROVIDER_COMPARATORS });
  const { enabled: providerEnabled, maxQueuedJobs: providerMaxQueuedJobs, models: providerModels, visualModels: providerVisualModels } = providerForm;
  const setProviderEnabled = (value) => setProviderField('enabled', value);
  const setProviderMaxQueuedJobs = (value) => setProviderField('maxQueuedJobs', value);
  const setProviderModels = (update) => setProviderField('models', update);
  const setProviderVisualModels = (update) => setProviderField('visualModels', update);
  // `undefined` per kind = still loading; `null` = the candidate list could not be fetched, which is NOT the
  // same as a genuinely empty local catalog — reporting "no models installed"
  // for a transient API failure would send the user hunting for a model they
  // already have.
  const [visualCandidates, setVisualCandidates] = useState({ image: undefined, video: undefined });
  const [visualAttempt, setVisualAttempt] = useState(0);
  const [retryingVisualCandidates, setRetryingVisualCandidates] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);

  // Readiness inspection can touch the model cache, so keep it off the
  // critical path for the other controls.
  useEffect(() => {
    let active = true;
    setRetryingVisualCandidates(true);
    getMediaShareCandidates({ silent: true })
      .catch(() => null)
      .then((candidates) => {
        if (!active) return;
        setVisualCandidates((previous) => ({
          image: Array.isArray(candidates?.image) ? candidates.image : previous.image ?? null,
          video: Array.isArray(candidates?.video) ? candidates.video : previous.video ?? null,
        }));
        setRetryingVisualCandidates(false);
      });
    return () => { active = false; };
  }, [visualAttempt]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    Promise.all([
      getSettings({ silent: true }),
      getAuthStatus({ silent: true }).catch(() => ({ enabled: false })),
    ])
      .then(([settings, auth]) => {
        if (!active) return;
        const display = settings?.sharingDisplayName || '';
        const b = settings?.sharingBio || '';
        loadProfile({ displayName: display, bio: b });
        const federation = isRecord(settings?.federation) ? settings.federation : {};
        setStrictPull(federation.strictPullAuthorization === true);
        setAuthEnabled(auth?.enabled === true);
        const provider = isRecord(federation.mediaProvider) ? federation.mediaProvider : {};
        const enabled = provider.enabled === true;
        const maxQueuedJobs = Number.isInteger(provider.maxQueuedJobs) ? provider.maxQueuedJobs : 2;
        const models = normalizeSelectedModels(provider.audioModels);
        const visual = Object.fromEntries(VISUAL_KINDS.map(({ kind, field }) =>
          [kind, normalizeSelectedModels(provider[field])]));
        setProviderSettings(provider);
        loadProvider({ enabled, maxQueuedJobs, models, visualModels: visual });
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err : new Error('Request failed'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [loadProfile, loadProvider, settingsAttempt]);

  const loadInitial = () => setSettingsAttempt((attempt) => attempt + 1);
  const loadVisualCandidates = () => setVisualAttempt((attempt) => attempt + 1);

  const handleSave = async () => {
    setSaving(true);
    const patch = {
      sharingDisplayName: displayName.trim(),
      sharingBio: bio.trim(),
    };
    const merged = await updateSettings(patch).catch(() => null);
    setSaving(false);
    if (!merged) return;
    markProfileSaved({ displayName: patch.sharingDisplayName, bio: patch.sharingBio }, profile);
    toast.success('Saved');
  };

  const handleStrictPullToggle = async (next) => {
    setStrictPullSaving(true);
    // Same reachability precheck as the provider save below.
    let readFailure = null;
    const fresh = await getSettings({ silent: true }).catch((err) => { readFailure = err; return null; });
    if (fresh === null) {
      setStrictPullSaving(false);
      toast.error(failureMessage('Could not read current settings — not saved', readFailure));
      return;
    }
    const merged = await updateSettings({ federation: { strictPullAuthorization: next } }).catch(() => null);
    setStrictPullSaving(false);
    if (!merged) return;
    setStrictPull(next);
    toast.success(next ? 'Strict pull authorization on' : 'Strict pull authorization off');
  };

  const toggleProviderModel = (engine, modelId, checked) => {
    const selected = { engine, modelId };
    const key = modelKey(selected);
    setProviderModels((current) => checked
      ? (current.some((model) => modelKey(model) === key) ? current : [...current, selected])
      : current.filter((model) => modelKey(model) !== key));
  };

  // Bulk toggle: "all" selects every ready model (not-ready ones can't be
  // newly shared), "none" clears every selection including not-ready ones.
  const setAllModels = (enable) => {
    setProviderModels(enable
      ? musicEngines.flatMap((engine) => (engine.models || [])
        .filter((model) => modelReady(engine, model))
        .map((model) => ({ engine: engine.id, modelId: model.id })))
      : []);
    setProviderVisualModels(Object.fromEntries(VISUAL_KINDS.map(({ kind }) => [kind, enable
      ? (visualCandidates[kind] || []).filter((candidate) => candidate.ready)
        .map((candidate) => ({ engine: candidate.engine, modelId: candidate.modelId }))
      : []])));
  };

  const toggleVisualModel = (kind, candidate, checked) => {
    const key = modelKey(candidate);
    setProviderVisualModels((current) => ({
      ...current,
      [kind]: checked
        ? (current[kind].some((model) => modelKey(model) === key)
          ? current[kind]
          : [...current[kind], { engine: candidate.engine, modelId: candidate.modelId }])
        : current[kind].filter((model) => modelKey(model) !== key),
    }));
  };

  const handleProviderSave = async () => {
    if (providerEnabled && !authEnabled) {
      toast.error('Enable an instance password before sharing media capacity');
      return;
    }
    const visualSelections = Object.fromEntries(VISUAL_KINDS.map(({ kind }) =>
      [kind, normalizeSelectedModels(providerVisualModels[kind])]));
    const totalSelected = providerModels.length
      + VISUAL_KINDS.reduce((sum, { kind }) => sum + visualSelections[kind].length, 0);
    if (providerEnabled && totalSelected === 0) {
      toast.error('Select at least one model to share');
      return;
    }
    const maxQueuedJobs = Math.max(1, Math.min(20, Number(providerMaxQueuedJobs) || 1));
    const mediaProvider = {
      ...providerSettings,
      enabled: providerEnabled,
      maxQueuedJobs,
      audioModels: normalizeSelectedModels(providerModels),
      ...Object.fromEntries(VISUAL_KINDS.map(({ kind, field }) => [field, visualSelections[kind]])),
    };
    setProviderSaving(true);
    // /api/settings merges the `federation` slice per sub-key (#4703), so this
    // write carries `mediaProvider` alone and can no longer clear the
    // `mediaRouting` the Instances page owns.
    //
    // The read stays as a reachability precheck: without it an unreachable
    // server would surface only as a generic save failure, and the user would
    // not know their earlier edits were never loaded. A failed read aborts.
    let readFailure = null;
    const fresh = await getSettings({ silent: true }).catch((err) => { readFailure = err; return null; });
    if (fresh === null) {
      setProviderSaving(false);
      toast.error(failureMessage('Could not read current settings — provider not saved', readFailure));
      return;
    }
    let failure = null;
    const merged = await updateSettings({ federation: { mediaProvider } }, { silent: true }).catch((err) => { failure = err; return null; });
    setProviderSaving(false);
    if (!merged) {
      toast.error(failureMessage('Could not save media provider settings', failure));
      return;
    }
    setProviderSettings(mediaProvider);
    markProviderSaved({
      enabled: providerEnabled,
      maxQueuedJobs,
      models: mediaProvider.audioModels,
      visualModels: visualSelections,
    }, providerForm);
    toast.success(providerEnabled ? 'Media provider enabled' : 'Media provider disabled');
  };

  if (loading) return <BrailleSpinner />;
  if (loadError) return <ListLoadError what="sharing settings" error={loadError} onRetry={loadInitial} />;

  return (
    <div className="space-y-6">
      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <Users size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">Sharing identity</h3>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          This display name is stamped as the <em>source</em> on every share you send through the Sharing page.
          Recipients see it as attribution. Each bucket can override this with its own display name + bio.
        </p>
        <div className="space-y-3">
          <div>
            <label htmlFor="sharing-display-name" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Display name</label>
            <input
              id="sharing-display-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Display name (e.g. atomantic)"
              maxLength={120}
              className="w-full sm:max-w-md px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
            />
          </div>
          <div>
            <label htmlFor="sharing-bio" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Bio (optional)</label>
            <textarea
              id="sharing-bio"
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              placeholder="Optional bio / contact note (visible to recipients)"
              maxLength={2000}
              rows={3}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm resize-y"
            />
          </div>
          <div>
            <button
              type="button"
              onClick={handleSave}
              disabled={!dirty || saving}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <ShieldCheck size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">Federation pull authorization</h3>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          Paired peers are identified by their verified peer credential (unpaired peers fall back
          to the instance id they send). Personal and sensitive categories (Brain, Memory, Digital
          Twin, MeatSpace, and Character) are always refused with 403 when disallowed. Turning this
          on also rejects disallowed pulls on legacy non-PII categories (such as Catalog and other
          older sync feeds) with a 403 instead of serving them with a once-per-peer-per-restart warning.
        </p>
        <label htmlFor="federation-strict-pull" className="flex items-start gap-3 cursor-pointer">
          <input
            id="federation-strict-pull"
            type="checkbox"
            checked={strictPull}
            disabled={strictPullSaving || providerSaving}
            onChange={(e) => handleStrictPullToggle(e.target.checked)}
            className="mt-1 h-4 w-4 accent-port-accent disabled:opacity-40"
          />
          <span className="text-sm text-white">
            Enforce per-peer sharing settings on pull requests
            {strictPullSaving && <Loader2 size={12} className="inline ml-2 animate-spin" />}
          </span>
        </label>
      </div>

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <Network size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">Federated media provider</h3>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          Let registered PortOS peers submit allowlisted audio, image, and video renders to this
          machine&apos;s durable media queue. Only models you allowlist below can be requested.
          Capability status never carries prompts or job details, and completed downloads include a
          SHA-256 integrity hash. An image or video peer sends its prompt; an audio peer sends a
          fixed musical profile (never a free-form style prompt) plus song lyrics when targeting a
          lyric-capable model.
        </p>

        {!authEnabled && (
          <div className="mb-4 rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
            An instance password is required for peer jobs. Configure one in the{' '}
            <Link to="/settings/security" className="underline hover:text-white">Security tab</Link> before enabling this provider.
          </div>
        )}

        <div className="space-y-4">
          <label htmlFor="federated-media-enabled" className="flex items-start gap-3 cursor-pointer">
            <input
              id="federated-media-enabled"
              type="checkbox"
              checked={providerEnabled}
              disabled={providerSaving || strictPullSaving || (!authEnabled && !providerEnabled)}
              onChange={(event) => setProviderEnabled(event.target.checked)}
              className="mt-1 h-4 w-4 accent-port-accent disabled:opacity-40"
            />
            <span className="text-sm text-white">Accept media generation jobs from authenticated registered peers</span>
          </label>

          <div>
            <label htmlFor="federated-media-max-queued" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
              Shared active-job limit
            </label>
            <DraftNumber value={providerMaxQueuedJobs} min={1} max={20} integer onCommit={setProviderMaxQueuedJobs}>
              {(field) => (
                <input
                  id="federated-media-max-queued"
                  type="number"
                  {...field}
                  disabled={providerSaving || strictPullSaving}
                  className="w-28 px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm disabled:opacity-40"
                />
              )}
            </DraftNumber>
            <p className="mt-1 text-xs text-gray-500">
              Remote admission stops when this many local and remote media jobs are already active.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setAllModels(true)}
              disabled={providerSaving || strictPullSaving}
              className="inline-flex items-center min-h-[40px] px-3 py-2 bg-port-card border border-port-border hover:bg-port-border text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
            >
              Enable all
            </button>
            <button
              type="button"
              onClick={() => setAllModels(false)}
              disabled={providerSaving || strictPullSaving}
              className="inline-flex items-center min-h-[40px] px-3 py-2 bg-port-card border border-port-border hover:bg-port-border text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
            >
              Disable all
            </button>
          </div>

          <fieldset>
            <legend className="block text-xs uppercase tracking-wider text-gray-500 mb-2">Allowed audio models</legend>
            {musicEnginesState === 'error' ? (
              <ListLoadError what="the local music engine catalog" error={musicEnginesError} onRetry={retryMusicEngines} />
            ) : musicEnginesState === 'loading' ? (
              <p className="text-sm text-gray-500">Loading the local music engine catalog…</p>
            ) : musicEngines.length === 0 ? (
              <p className="text-sm text-gray-500">The local music engine catalog is not available to configure.</p>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                {musicEngines.map((engine, engineIndex) => (
                  <div key={engine.id} className="rounded border border-port-border bg-port-bg/40 p-3">
                    <div className="text-sm font-medium text-white mb-2">{engine.name}</div>
                    <div className="space-y-2">
                      {(engine.models || []).map((model, modelIndex) => {
                        const selection = { engine: engine.id, modelId: model.id };
                        const checked = providerModels.some((candidate) => modelKey(candidate) === modelKey(selection));
                        const ready = modelReady(engine, model);
                        const inputId = `federated-media-model-${engineIndex}-${modelIndex}`;
                        return (
                          <label key={model.id} htmlFor={inputId} className="flex items-start gap-2 text-sm cursor-pointer">
                            <input
                              id={inputId}
                              type="checkbox"
                              checked={checked}
                              disabled={providerSaving || strictPullSaving || (!ready && !checked)}
                              onChange={(event) => toggleProviderModel(engine.id, model.id, event.target.checked)}
                              className="mt-0.5 h-4 w-4 accent-port-accent disabled:opacity-40"
                            />
                            <span className={ready ? 'text-gray-200' : 'text-gray-500'}>
                              {model.name}{!ready && ' (not ready)'}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </fieldset>

          {VISUAL_KINDS.map(({ kind, label, field }) => {
            const loadingModels = visualCandidates[kind] === undefined;
            const unavailable = visualCandidates[kind] === null;
            const rows = candidateRows(visualCandidates[kind] || [], providerVisualModels[kind],
              loadingModels || unavailable ? 'local model status unknown' : 'no longer installed');
            return (
            <fieldset key={field}>
              <legend className="block text-xs uppercase tracking-wider text-gray-500 mb-2">Allowed {label} models</legend>
              {unavailable && (
                <ListLoadError
                  what={`local ${label} models`}
                  onRetry={loadVisualCandidates}
                  retrying={retryingVisualCandidates}
                  className="mb-2"
                />
              )}
              {!unavailable && rows.length === 0 && (
                <p className="text-sm text-gray-500">
                  {loadingModels
                    ? <span className="inline-flex items-center gap-2"><Loader2 size={14} className="animate-spin" />{`Loading local ${label} models...`}</span>
                    : `No local ${label} models are installed to share.`}
                </p>
              )}
              {rows.length > 0 && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
                  {rows.map((candidate, index) => {
                    const checked = providerVisualModels[kind].some((model) => modelKey(model) === modelKey(candidate));
                    const inputId = `federated-media-${kind}-model-${index}`;
                    return (
                      <label key={modelKey(candidate)} htmlFor={inputId} className="flex items-start gap-2 text-sm cursor-pointer">
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={checked}
                          // An already-shared model stays togglable even when it
                          // reports not-ready, or a model that broke after being
                          // shared could never be un-shared.
                          disabled={providerSaving || strictPullSaving || (!candidate.ready && !checked)}
                          onChange={(event) => toggleVisualModel(kind, candidate, event.target.checked)}
                          className="mt-0.5 h-4 w-4 accent-port-accent disabled:opacity-40"
                        />
                        <span className={candidate.ready ? 'text-gray-200' : 'text-gray-500'}>
                          {candidate.modelName}
                          {!candidate.ready && ` (${candidate.unavailableReason || 'not ready'})`}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
            );
          })}

          <button
            type="button"
            onClick={handleProviderSave}
            disabled={!providerDirty || providerSaving || strictPullSaving
              || (providerEnabled && (!authEnabled || (providerModels.length === 0
                && VISUAL_KINDS.every(({ kind }) => providerVisualModels[kind].length === 0))))}
            className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {providerSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            {providerSaving ? 'Saving...' : 'Save provider'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default SharingTab;
