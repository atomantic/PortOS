import { useState } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { Link } from '../../lib/router/index.js';
import { SPLASH_MODELS, SPLASH_CONTEXT_WINDOWS, SPLASH_CACHE_DISK_GIB_OPTIONS, isLocalSplashModelId } from '../../../../server/lib/splashRuntime.js';
import { getSplashSlots, saveSplashSlot, removeSplashSlot, controlSplashSlot, cancelSplashSlot } from '../../services/apiLocalLlm.js';
import { createProvider } from '../../services/apiProviders.js';
import { formatBytes, formatContextTokens } from '../../lib/formatters.js';
import { FormField } from '../ui/FormField.jsx';

const initial = { name: '', port: 8010, model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
const SLOT_EVENTS = ['splash:slots:changed', 'software:changed'];
const readSlots = () => getSplashSlots({ silent: true });
const btn = 'port-btn port-btn-tint px-3 py-1.5 text-xs';
const input = 'w-full min-w-0 rounded border border-port-border bg-port-card px-2 py-1.5 text-sm';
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

export default function SplashSlotsPanel() {
  const { data, error: loadError, refetch: refresh } = useSocketResource(readSlots, { events: SLOT_EVENTS, coalesceMs: 1000 });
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
  const locked = !!busy || !data.installed || !!data.operation;
  const localModels = data.localModels ?? [];
  const localSelected = isLocalSplashModelId(draft.model);
  const selectedLocal = localModels.find(model => model.id === draft.model);
  const localAvailable = Boolean(selectedLocal);
  return (
    <section className="space-y-3 border-t border-port-border pt-3">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <h4 className="font-medium text-sm">Additional Splash instances</h4>
        <div className="flex flex-wrap gap-2">
          <button className={btn} disabled={!!busy} onClick={refresh}>Refresh</button>
          <button className={btn} disabled={locked} onClick={() => { setDraft({ ...initial, port: Math.max(8010, ...data.slots.map(slot => slot.port + 1)) }); setEditingPort(null); setEditing(true); }}>Add instance</button>
        </div>
      </div>
      <p className="text-xs text-port-text-muted">Each instance serves one supported model on its own loopback port and cache. Set a memory budget that leaves room for all other running models and the host. Existing primary and companion are unchanged.</p>
      {data.localModels === null && <p className="text-xs text-port-warning">Could not read the local Ollama model store. Refresh to retry.</p>}
      {!data.installed && <p className="text-xs text-port-warning">Install or update primary Splash before configuring instances.</p>}
      {(busy || data.operation) && <p role="status" className="text-sm text-port-text-muted">{busy || data.operation?.message || 'Splash operation in progress'}…</p>}
      {data.operation?.action === 'prepare' && <button className={btn} disabled={!!busy} onClick={() => run('Cancelling preparation', () => cancelSplashSlot(data.operation.id))}>Cancel preparation</button>}
      {data.lastError && <p role="alert" className="text-xs text-port-error">{data.lastError}</p>}
      {(error || loadError) && <p role="alert" className="text-xs text-port-error">{error || loadError.message}</p>}
      {editing && (
        <form className="space-y-2 rounded border border-port-border p-3" onSubmit={event => {
          event.preventDefault();
          if (editingPort === null && data.slots.some(slot => slot.port === draft.port)) { setError('Choose a distinct port.'); return; }
          void run('Saving instance', async () => { await saveSplashSlot(draft); setEditing(false); });
        }}>
          <div className="grid gap-2 sm:grid-cols-2">
            <FormField label="Name"><input className={input} required maxLength={80} value={draft.name} onChange={event => change('name', event.target.value)} /></FormField>
            <FormField label="Loopback port"><input className={input} required disabled={editingPort !== null} type="number" min={1024} max={65535} value={draft.port} onChange={event => change('port', Number(event.target.value))} /></FormField>
            <FormField label="Model"><select className={input} value={draft.model} onChange={event => change('model', event.target.value)}><optgroup label="Reviewed Splash models">{SPLASH_MODELS.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</optgroup>
              {localModels.length > 0 && <optgroup label="Installed Ollama GGUF candidates">{localModels.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</optgroup>}
              {localSelected && !localAvailable && <option value={draft.model}>Local model unavailable</option>}
            </select></FormField>
            <FormField label="Maximum context"><select className={input} value={draft.contextWindow} onChange={event => change('contextWindow', Number(event.target.value))}>{SPLASH_CONTEXT_WINDOWS.map(context => <option key={context} value={context}>{formatContextTokens(context)}</option>)}</select></FormField>
            <FormField label="Metal memory budget (GiB)"><input className={input} required type="number" min={8} value={draft.maxMemoryGib} onChange={event => change('maxMemoryGib', Number(event.target.value))} /></FormField>
            <FormField label="SSD cache (GiB)"><select className={input} value={draft.cacheDiskGib} onChange={event => change('cacheDiskGib', event.target.value === 'auto' ? 'auto' : Number(event.target.value))}>{SPLASH_CACHE_DISK_GIB_OPTIONS.map(size => <option key={size} value={size}>{size}</option>)}</select></FormField>
          </div>
          {selectedLocal && <p className="text-xs text-port-text-muted">{formatBytes(selectedLocal.size)} on disk · {selectedLocal.vision ? 'Vision projector included' : 'Text weights only'} · No duplicate model download</p>}
          {localSelected && <p className="text-xs text-port-warning">Prepare verifies the local weights and projector against their digests and checks compatibility. The matching Splash drafter must already be cached. Only use weights you independently trust; compatibility is not a security review.</p>}
          <div className="flex gap-2"><button className={btn} type="submit" disabled={locked || (localSelected && !localAvailable)}>Save instance</button><button className={btn} type="button" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
      {data.slots.map(slot => (
        <div key={slot.port} className="space-y-2 rounded border border-port-border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h5 className="text-sm font-medium">{slot.name} · {slot.modelLabel || slot.model}</h5>
            <span className="text-xs text-port-text-muted">{slot.state} · {slot.maxMemoryGib} GiB · {formatContextTokens(slot.contextWindow)}</span>
          </div>
          <p className="text-xs break-all text-port-text-muted">{slot.endpoint}</p>
          {slot.localModelAvailable === false && <p className="text-xs text-port-warning">The original local GGUF is missing or has changed. Edit to select the installed replacement.</p>}
          <div className="flex flex-wrap gap-2">
            {!slot.active && slot.state === 'stopped' && (
              <>
                <button className={btn} disabled={locked} onClick={() => { const { name, port, model, contextWindow, maxMemoryGib, cacheDiskGib } = slot; setEditingPort(port); setDraft({ name, port, model, contextWindow, maxMemoryGib, cacheDiskGib }); setEditing(true); }}>Edit</button>
                {!slot.prepared && <button className={btn} disabled={locked || slot.localModelAvailable === false} onClick={() => run('Preparing model', () => controlSplashSlot(slot.port, 'prepare'))}>Prepare model</button>}
                <button className={btn} disabled={locked || !slot.prepared} onClick={() => run('Starting instance', () => controlSplashSlot(slot.port, 'start'))}>Start</button>
                <button className={btn} disabled={locked} onClick={() => run('Removing stopped instance', () => removeSplashSlot(slot.port))}>Remove configuration</button>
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
          </div>
        </div>
      ))}
    </section>
  );
}
