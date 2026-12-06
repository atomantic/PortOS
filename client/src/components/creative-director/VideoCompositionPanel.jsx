import { useState } from 'react';
import { FILM_LOOK_PRESETS, filmLookPreset } from '../../../../server/lib/filmLook.js';
import useProviderModels from '../../hooks/useProviderModels.js';
import { supportsToolFreeOneShot, toolFreeOneShotSelectionPolicy } from '../../lib/providers/providerSelection.js';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import {
  acceptCreativeDirectorComposition, creativeDirectorCompositionPreviewUrl, generateCreativeDirectorComposition,
} from '../../services/apiCreativeDirector.js';

const button = 'rounded border border-port-border px-3 py-2 text-sm hover:border-port-accent focus-visible:border-port-accent disabled:opacity-50';

function LookSelect({ label, value, onChange, fallback, disabled }) {
  return <label className="space-y-1 text-sm">
    <span className="block">{label}</span>
    <select value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
      className="w-full rounded border border-port-border bg-port-bg px-2 py-1">
      <option value="">{fallback}</option>
      {FILM_LOOK_PRESETS.map(({ id, label: name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}

export default function VideoCompositionPanel({ project, onUpdated }) {
  const state = project.videoComposition;
  const version = state?.candidate || state?.accepted;
  const [look, setLook] = useState(version?.filmLook?.preset || '');
  const [shots, setShots] = useState(() => Object.fromEntries(Object.entries(version?.shotLooks || {}).map(([id, value]) => [id, value.preset])));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const { providers, selectedProviderId, selectedModel, availableModels, selectedProvider, setSelectedProviderId, setSelectedModel } =
    useProviderModels({ preselectDefaults: true, silent: true });
  const model = selectedModel || selectedProvider?.defaultModel || '';
  const authoringAvailable = Boolean(model && supportsToolFreeOneShot(selectedProvider));
  const ready = project.status === 'stitching' && state?.readyBasis && !project.videoReplica && !state.accepted;
  const busy = pending || Boolean(ready && state.running);
  const run = async action => {
    setPending(true);
    setError(null);
    try { onUpdated(await action()); }
    catch (failure) { setError(failure.message); }
    finally { setPending(false); }
  };
  const generate = () => run(() => generateCreativeDirectorComposition(project.id, {
    providerId: selectedProviderId, model,
    filmLook: look ? filmLookPreset(look) : null,
    shotLooks: Object.fromEntries(Object.entries(shots).filter(([, value]) => value).map(([id, value]) => [id, filmLookPreset(value)])),
  }, { silent: true }));
  return <section className="space-y-4">
    <h2 className="text-lg font-medium">Composition</h2>
    {!ready && !state?.accepted && <p className="text-sm text-port-text-muted">
      {project.videoReplica ? 'Open this production on the owning install.' : 'Composition opens after all shots are accepted and production is active.'}
    </p>}
    {ready && <>
      <ProviderModelSelector providers={providers} label="Composition authoring provider" selectedProviderId={selectedProviderId}
        selectedModel={selectedModel} availableModels={availableModels} onProviderChange={setSelectedProviderId}
        onModelChange={setSelectedModel} selectionPolicy={toolFreeOneShotSelectionPolicy} disabled={busy} compact alwaysShowModel />
      {!authoringAvailable && <p className="text-sm text-port-warning">Choose a model from an API or tool-free CLI provider to generate a composition.</p>}
      <div className="max-w-sm space-y-2">
        <LookSelect label="Project film look" value={look} onChange={setLook} fallback="Neutral" disabled={busy} />
        {(project.treatment?.scenes || []).length > 0 && <details>
          <summary className="cursor-pointer text-sm">Shot film looks</summary>
          <div className="mt-2 space-y-2">
            {[...project.treatment.scenes].sort((a, b) => a.order - b.order).map((scene, index) => <LookSelect
              key={scene.sceneId} label={`Shot ${index + 1}${scene.intent ? ` · ${scene.intent}` : ''}`}
              value={shots[scene.sceneId] || ''} onChange={value => setShots(previous => ({ ...previous, [scene.sceneId]: value }))}
              fallback="Use project look" disabled={busy} />)}
          </div>
        </details>}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={generate} disabled={busy || !authoringAvailable}>
          {busy ? 'Preparing composition…' : state.candidate ? 'Regenerate composition' : 'Generate composition'}
        </button>
        {state.candidate && <button type="button" className={button} disabled={busy}
          onClick={() => run(() => acceptCreativeDirectorComposition(project.id, state.candidate.version, { silent: true }))}>Accept composition</button>}
      </div>
    </>}
    {(error || (ready && state.error)) && <p role="alert" className="text-sm text-port-error">{error || state.error}</p>}
    {state?.accepted && <p className="text-sm text-port-text-muted">Composition accepted.</p>}
    {version && !project.videoReplica && <video key={version.version} className="max-h-[70vh] max-w-full rounded" controls preload="metadata"
      src={creativeDirectorCompositionPreviewUrl(project.id, version.version)} aria-label="Composition preview" />}
  </section>;
}
