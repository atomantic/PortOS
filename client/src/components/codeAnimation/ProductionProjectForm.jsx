import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useState } from 'react';
import useProviderModels from '../../hooks/useProviderModels';
import ProviderModelSelector from '../ProviderModelSelector';
import { LATEST_BLENDER_VERSION } from '../../../../server/lib/blenderVersion.js';
import { getCodeAnimationExecution } from '../../services/apiCodeAnimation';

const CONCEPT_LIMIT = 6000;
const STYLE_LIMIT = 16000;

const inputClass = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm';
const budgets = { iterations: 8, timeSeconds: 900, tokens: 128000, renderSeconds: 300, diskBytes: 512 * 1024 * 1024 };
const emptyManifest = {
  title: '', brief: { concept: '', cast: '', onScreenText: '' }, styleGuide: '',
  renderer: { kind: 'browser', version: 'code-animation-html-v1', engine: null },
  format: { width: 1920, height: 1080, fps: 30, durationSeconds: 20 }, seed: null,
  entrypoints: [{ role: 'preview', path: 'index.html' }], assets: [], shots: [], events: [],
  audio: { kind: 'silence' }, execution: { requested: null, effective: null },
};

export default function ProductionProjectForm({ project, onSave, busy, onDirtyChange }) {
  const [manifest, setManifest] = useState(() => project?.manifest || emptyManifest);
  const [limits, setLimits] = useState(() => project?.budgets || budgets);
  const { providers } = useProviderModels({ allowDefault: true, withEffort: true });
  const [localSettings, setLocalSettings] = useState(() => project?.localSettings || {});
  const [baseline, setBaseline] = useState(() => JSON.stringify({ manifest: project?.manifest || emptyManifest, budgets: project?.budgets || budgets, localSettings: project?.localSettings || {} }));
  const dirty = JSON.stringify({ manifest, budgets: limits, localSettings }) !== baseline;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  // A new Blender project targets the executable this server last checked, so its first
  // render matches; the latest release is only the fallback when nothing has passed yet.
  const chooseRenderer = (kind) => {
    setManifest(previous => ({ ...previous, renderer: { kind, version: kind === 'blender' ? LATEST_BLENDER_VERSION : 'code-animation-html-v1', engine: kind === 'blender' ? 'CYCLES' : null } }));
    if (kind !== 'blender') return;
    getCodeAnimationExecution({ silent: true }).then((execution) => {
      const checked = execution?.probe?.passed ? execution.probe.tools?.blender : null;
      if (!checked?.passed || !checked.version) return;
      setManifest(previous => (previous.renderer.kind === 'blender' && previous.renderer.version === LATEST_BLENDER_VERSION
        ? { ...previous, renderer: { ...previous.renderer, version: checked.version } } : previous));
    }, () => {});
  };
  const field = (name, label, value, change, type = 'text', props = {}) => (
    <div key={name} className="min-w-0">
      <label htmlFor={`cap-${name}`} className="mb-1 block text-xs text-gray-400">{label}</label>
      <input id={`cap-${name}`} type={type} value={value ?? ''} onChange={event => change(type === 'number' ? Number(event.target.value) : event.target.value)} className={inputClass} {...props} />
    </div>
  );
  const overLimit = isTextOverLimit(manifest.brief.concept, CONCEPT_LIMIT) || isTextOverLimit(manifest.styleGuide, STYLE_LIMIT);
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (overLimit) return;
    onSave({ manifest, budgets: limits, localSettings }).then(saved => {
      if (saved) {
        setManifest(saved.manifest);
        setLimits(saved.budgets);
        setLocalSettings(saved.localSettings || {});
        setBaseline(JSON.stringify({ manifest: saved.manifest, budgets: saved.budgets, localSettings: saved.localSettings || {} }));
      }
    });
  }}>
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <div className="space-y-3">
        {field('title', 'Title', manifest.title, title => setManifest(previous => ({ ...previous, title })), 'text', { maxLength: 200 })}
        <div>
          <label htmlFor="cap-concept" className="mb-1 block text-xs text-gray-400">Film brief</label>
          <LimitedTextarea id="cap-concept" rows={3} limit={CONCEPT_LIMIT} value={manifest.brief.concept} onChange={event => setManifest(previous => ({ ...previous, brief: { ...previous.brief, concept: event.target.value } }))} className={inputClass} />
        </div>
        <div>
          <label htmlFor="cap-style" className="mb-1 block text-xs text-gray-400">Style and reference intent</label>
          <LimitedTextarea id="cap-style" rows={2} limit={STYLE_LIMIT} value={manifest.styleGuide} onChange={event => setManifest(previous => ({ ...previous, styleGuide: event.target.value }))} className={inputClass} />
        </div>
      </div>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">Format</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="cap-renderer" className="mb-1 block text-xs text-gray-400">Renderer</label>
            <select id="cap-renderer" className={inputClass} value={manifest.renderer.kind} onChange={event => chooseRenderer(event.target.value)}>
              <option value="browser">Browser</option><option value="blender">Blender</option>
            </select>
          </div>
          <div>
            <label htmlFor="cap-audio" className="mb-1 block text-xs text-gray-400">Soundtrack policy</label>
            <select id="cap-audio" value={manifest.audio.kind} className={inputClass} onChange={event => setManifest(previous => ({ ...previous, audio: event.target.value === 'silence' ? { kind: 'silence' } : { kind: event.target.value, notes: '' } }))}>
              <option value="silence">Intentional silence</option><option value="procedural">Procedural sound</option><option value="external">External soundtrack</option>
              {manifest.audio.kind === 'file' && <option value="file">Packaged audio file</option>}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {Object.entries({ width: 'Width (px)', height: 'Height (px)', fps: 'Frames/sec', durationSeconds: 'Seconds' }).map(([name, label]) =>
            field(name, label, manifest.format[name], value => setManifest(previous => ({ ...previous, format: { ...previous.format, [name]: value } })), 'number', { required: true, min: name === 'width' || name === 'height' ? 2 : 1, step: name === 'width' || name === 'height' ? 2 : 1 }))}
        </div>
      </fieldset>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">Authoring agent</legend>
        <ProviderModelSelector providers={providers} selectedProviderId={localSettings.providerId || ''}
          selectedModel={localSettings.model || ''} effort={localSettings.effort || ''}
          emptyProviderOption="Select an authoring provider" emptyModelOption="Select a model"
          onProviderChange={providerId => setLocalSettings({ providerId: providerId || null, model: null, effort: null, mode: null, connectionId: null })}
          onModelChange={model => setLocalSettings(previous => ({ ...previous, model: model || null }))}
          onEffortChange={effort => setLocalSettings(previous => ({ ...previous, effort: effort || null }))} />
        <p className="text-xs text-gray-400">Saved on this machine.</p>
      </fieldset>
      <details className="min-w-0 rounded border border-port-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Advanced: renderer version, seed and budgets</summary>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {field('version', 'Renderer version', manifest.renderer.version, version => setManifest(previous => ({ ...previous, renderer: { ...previous.renderer, version } })), 'text', { required: true, maxLength: 128 })}
          {manifest.renderer.kind === 'blender' && <div>
            <label htmlFor="cap-project-engine" className="mb-1 block text-xs text-gray-400">Blender engine</label>
            <select id="cap-project-engine" className={inputClass} value={manifest.renderer.engine || 'CYCLES'} onChange={event => setManifest(previous => ({ ...previous, renderer: { ...previous.renderer, engine: event.target.value } }))}>
              <option value="CYCLES">Cycles CPU</option><option value="BLENDER_EEVEE_NEXT">EEVEE GPU</option>
            </select>
          </div>}
          <div>
            <label htmlFor="cap-seed" className="mb-1 block text-xs text-gray-400">Deterministic seed (optional)</label>
            <input id="cap-seed" type="number" min={0} max={4294967295} step={1} value={manifest.seed ?? ''} className={inputClass} onChange={event => setManifest(previous => ({ ...previous, seed: event.target.value === '' ? null : Number(event.target.value) }))} />
          </div>
          {Object.entries({ iterations: 'Iterations', timeSeconds: 'Elapsed time (seconds)', tokens: 'Tokens', renderSeconds: 'Render time (seconds)', diskBytes: 'Retained source and render disk (bytes)' }).map(([name, label]) =>
            field(name, label, limits[name], value => setLimits(previous => ({ ...previous, [name]: value })), 'number', { required: true, min: 1, step: 1 }))}
        </div>
        <p className="mt-2 text-xs text-gray-400">Each budget stops a run on its own. Reasoning effort is separate from these budgets.</p>
      </details>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={overLimit || (project && !dirty)} className="port-btn port-btn-primary min-h-[44px]">{busy ? 'Saving…' : project ? 'Save settings' : 'Create package project'}</button>
        {project && dirty && <span role="status" className="text-xs text-port-warning">Unsaved changes</span>}
      </div>
    </fieldset>
  </form>;
}
