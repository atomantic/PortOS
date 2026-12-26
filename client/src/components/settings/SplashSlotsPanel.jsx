import { useState } from 'react';
import RuntimeInstance from './RuntimeInstance.jsx';
import RuntimeLogDisclosure from './RuntimeLogDisclosure.jsx';
import { Link } from '../../lib/router/index.js';
import { SPLASH_MODELS, SPLASH_CONTEXT_WINDOWS, SPLASH_CACHE_DISK_GIB_OPTIONS, isLocalSplashModelId, splashModelById } from '../../../../server/lib/splashRuntime.js';
import { saveSplashSlot, removeSplashSlot, controlSplashSlot, cancelSplashSlot } from '../../services/apiLocalLlm.js';
import { createProvider } from '../../services/apiProviders.js';
import { formatBytes, formatContextTokens } from '../../lib/formatters.js';
import { FormField } from '../ui/FormField.jsx';

const initial = { name: '', port: 8010, model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
const btn = 'port-btn port-btn-secondary min-h-9 pointer-coarse:min-h-11 px-3 text-xs';
const input = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-2 text-sm pointer-coarse:text-base';
const preset = (slot, kind) => {
  const cli = kind === 'claude';
  const opencode = kind === 'opencode';
  const origin = `http://127.0.0.1:${slot.port}`;
  return {
    id: `splash-${slot.port}-${kind}`,
    name: `${slot.name} · ${cli ? 'Claude Code' : opencode ? 'OpenCode' : 'Direct API'}`,
    type: cli || opencode ? 'cli' : 'api', ...(cli ? { command: 'claude', args: ['--print'] } : opencode ? { command: 'opencode', args: ['run'] } : {}),
    endpoint: `${origin}/v1`, splashBacked: true, enabled: true,
    models: [slot.model], defaultModel: slot.model, timeout: 900000,
    ...(cli ? {
      envVars: {
        ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: 'splash',
        ANTHROPIC_MODEL: slot.model, ANTHROPIC_DEFAULT_OPUS_MODEL: slot.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: slot.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: slot.model,
        ANTHROPIC_SMALL_FAST_MODEL: slot.model, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'], headlessArgs: ['--no-session-persistence', '--disable-slash-commands', '--tools', ''],
      harnessContext: { followRuntime: true },
    } : opencode ? {
      envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: 'allow', provider: { splash: { npm: '@ai-sdk/openai-compatible', name: slot.name, options: { baseURL: `${origin}/v1` } } } }) },
      harnessContext: { followRuntime: true },
    } : {}),
  };
};

export function LocalSplashOptions({ models, selected }) {
  return <>
    {models.length > 0 && (
      <optgroup label="Installed Ollama GGUF candidates">
        {models.map(model => <option key={model.id} value={model.id}>{model.label}{model.prepared ? ' · prepared' : ''}</option>)}
      </optgroup>
    )}
    {isLocalSplashModelId(selected) && !models.some(model => model.id === selected) && (
      <option value={selected} disabled>Local model unavailable</option>
    )}
  </>;
}

export function LocalSplashInfo({ model }) {
  return <>
    {model && <p className="text-xs text-port-text-muted">{formatBytes(model.size)} on disk · {model.vision ? 'Vision projector included' : 'Text weights only'} · No duplicate model download</p>}
    {model?.prepared
      ? <p className="text-xs text-port-success">Prepared for this Splash release</p>
      : <p className="text-xs text-port-warning">Prepare verifies local files and checks compatibility. Cache the matching family drafter first. Use only trusted weights because compatibility is not a security review.</p>}
  </>;
}

export default function SplashSlotsPanel({ resource, blocked }) {
  const { data, error: loadError, refetch: refresh } = resource;
  const [draft, setDraft] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [editingPort, setEditingPort] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const run = async (label, operation) => {
    setBusy(label);
    setError('');
    try { await operation(); await refresh(); }
    catch (err) { setError(err.message); }
    finally { setBusy(''); }
  };
  const change = (key, value) => setDraft(current => ({ ...current, [key]: value }));
  if (!data) return <div>{loadError ? <button className={btn} onClick={refresh}>Retry extra Splash instances</button> : 'Loading extra Splash instances…'}</div>;
  if (!data.supported) return null;
  const locked = blocked || !!busy || !data.installed || !!data.operation;
  const localModels = data.localModels ?? [];
  const localSelected = isLocalSplashModelId(draft.model);
  const selectedLocal = localModels.find(model => model.id === draft.model);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <h3 className="text-base font-semibold">Custom instances</h3>
        <div className="flex flex-wrap gap-2">
          <button className={btn} disabled={!!busy} onClick={refresh}>Refresh</button>
          <button className="port-btn port-btn-primary min-h-10 px-3 text-sm" disabled={locked || editing} onClick={() => { setDraft({ ...initial, port: Math.max(8010, ...data.slots.map(slot => slot.port + 1)) }); setEditingPort(null); setEditing(true); }}>Add instance</button>
        </div>
      </div>
      <p className="text-xs text-port-text-muted">Choose a separate loopback port and cache for each model. Leave enough memory for the host and other instances.</p>
      {data.localModels === null && <p className="text-xs text-port-warning">Could not read the local Ollama model store. Refresh to retry.</p>}
      {!data.installed && <p className="text-xs text-port-warning">Install or update primary Splash before configuring instances.</p>}
      {(busy || data.operation?.message) && <p role="status" className="text-sm text-port-text-muted">{busy || data.operation?.message || 'Splash operation in progress'}…</p>}
      {data.operation?.action === 'prepare' && <button className={btn} disabled={!!busy} onClick={() => run('Cancelling preparation', () => cancelSplashSlot(data.operation.id))}>Cancel preparation</button>}
      {data.lastError && !data.lastErrorPort && <p role="alert" className="text-xs text-port-error">{data.lastError}</p>}
      {(error || loadError) && <p role="alert" className="text-xs text-port-error">{error || loadError.message}</p>}
      {editing && (
        <form className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" onSubmit={event => {
          event.preventDefault();
          if (editingPort === null && data.slots.some(slot => slot.port === draft.port)) { setError('Choose a distinct port.'); return; }
          void run('Saving instance', async () => { await saveSplashSlot(draft); setEditing(false); });
        }}>
          <div className="grid gap-3 @min-[30rem]:grid-cols-2 @min-[52rem]:grid-cols-3">
            <FormField label="Name"><input className={input} required maxLength={80} value={draft.name} onChange={event => change('name', event.target.value)} /></FormField>
            <FormField label="Loopback port"><input className={input} required disabled={editingPort !== null} type="number" min={1024} max={65535} value={draft.port} onChange={event => change('port', Number(event.target.value))} /></FormField>
            <FormField label="Model"><select className={input} value={draft.model} onChange={event => change('model', event.target.value)}><optgroup label="Reviewed Splash models">{SPLASH_MODELS.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</optgroup>
              <LocalSplashOptions models={localModels} selected={draft.model} />
            </select></FormField>
            <FormField label="Maximum context"><select className={input} value={draft.contextWindow} onChange={event => change('contextWindow', Number(event.target.value))}>{SPLASH_CONTEXT_WINDOWS.map(context => <option key={context} value={context}>{formatContextTokens(context)}</option>)}</select></FormField>
            <FormField label="Metal memory budget (GiB)"><input className={input} required type="number" min={8} value={draft.maxMemoryGib} onChange={event => change('maxMemoryGib', Number(event.target.value))} /></FormField>
            <FormField label="SSD cache (GiB)"><select className={input} value={draft.cacheDiskGib} onChange={event => change('cacheDiskGib', event.target.value === 'auto' ? 'auto' : Number(event.target.value))}>{SPLASH_CACHE_DISK_GIB_OPTIONS.map(size => <option key={size} value={size}>{size}</option>)}</select></FormField>
          </div>
          {localSelected && <LocalSplashInfo model={selectedLocal} />}
          <div className="flex gap-2"><button className={btn} type="submit" disabled={locked || (localSelected && !selectedLocal)}>Save instance</button><button className={btn} type="button" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
      {data.slots.map(slot => (
        <RuntimeInstance
          key={slot.port}
          kind="Custom"
          label={slot.name}
          title={`${slot.name} · ${slot.modelLabel || splashModelById(slot.model)?.label || slot.model}`}
          state={slot.state}
          endpoint={slot.endpoint}
          summary={<span>{formatContextTokens(slot.contextWindow)} context · {slot.maxMemoryGib} GiB Metal limit · {slot.cacheDiskGib === 'auto' ? 'Automatic cache' : `${slot.cacheDiskGib} GiB cache`}</span>}
          actions={<>
            {!slot.active && slot.state === 'stopped' && (
              <>
                <button className={btn} disabled={locked || editing} onClick={() => { const { name, port, model, contextWindow, maxMemoryGib, cacheDiskGib } = slot; setEditingPort(port); setDraft({ name, port, model, contextWindow, maxMemoryGib, cacheDiskGib }); setEditing(true); }}>Edit</button>
                {!slot.prepared && <button className={btn} disabled={locked || slot.localModelAvailable === false} onClick={() => run('Preparing model', () => controlSplashSlot(slot.port, 'prepare'))}>Prepare model</button>}
                <button className={btn} disabled={locked || !slot.prepared || editingPort === slot.port} onClick={() => run('Starting instance', () => controlSplashSlot(slot.port, 'start'))}>Start</button>
                <button className="port-btn port-btn-danger px-3 text-xs" disabled={locked || editing} onClick={() => run('Removing stopped instance', () => removeSplashSlot(slot.port))}>Remove configuration</button>
              </>
            )}
            {slot.managed && slot.active && <button className={btn} disabled={locked} onClick={() => run('Stopping instance', () => controlSplashSlot(slot.port, 'stop'))}>Stop</button>}
            {slot.state === 'running' && slot.servedModel === slot.model && (
              <>
                <button className={btn} disabled={!!busy} onClick={() => run('Creating API preset', () => createProvider(preset(slot, 'api')))}>Create API preset</button>
                <button className={btn} disabled={!!busy} onClick={() => run('Creating Claude preset', () => createProvider(preset(slot, 'claude')))}>Create Claude preset</button>
                <button className={btn} disabled={!!busy} onClick={() => run('Creating OpenCode preset', () => createProvider(preset(slot, 'opencode')))}>Create OpenCode preset</button>
              </>
            )}
            <Link to="/ai" className={btn}>Providers</Link>
          </>}
        >
          {data.lastErrorPort === slot.port && data.lastError && <p role="alert" className="text-sm text-port-error">{data.lastError}</p>}
          <RuntimeLogDisclosure logs={slot.recentLogs} />
          {slot.localModelAvailable === false && <p className="text-xs text-port-warning">The original local GGUF is missing or has changed. Edit to select the installed replacement.</p>}
        </RuntimeInstance>
      ))}
    </section>
  );
}
