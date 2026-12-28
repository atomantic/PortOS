import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import RuntimeInstance from './RuntimeInstance.jsx';
import RuntimeLogDisclosure from './RuntimeLogDisclosure.jsx';
import { SPLASH_MODELS, SPLASH_CONTEXT_WINDOWS, SPLASH_CACHE_DISK_GIB_OPTIONS, isLocalSplashModelId, splashModelById } from '../../../../server/lib/splashRuntime.js';
import { saveSplashSlot, removeSplashSlot, controlSplashSlot, cancelSplashSlot } from '../../services/apiLocalLlm.js';
import { invalidateProviderCatalog } from '../../hooks/useProviderCatalog.js';
import SplashPresetAction, { SplashLinkedPresets } from './SplashPresetAction.jsx';
import { formatBytes, formatContextTokens } from '../../lib/formatters.js';
import { FormField } from '../ui/FormField.jsx';
import BrailleSpinner from '../BrailleSpinner.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import { useConfirmDelete } from '../../hooks/useConfirmDelete.js';

const initial = { name: '', port: 8010, model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
const btn = 'port-btn port-btn-secondary min-h-9 pointer-coarse:min-h-11 px-3 text-xs';
const input = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-2 text-sm pointer-coarse:text-base';

function fallbackDetail(slot) {
  if (slot.state === 'port-in-use') {
    return slot.canEdit === true
      ? `Another HTTP service is using port ${slot.port}. PortOS will not stop it. Edit this instance to choose a free port (linked Splash presets move automatically), or remove the saved configuration.`
      : `Port ${slot.port} is occupied, but PortOS could not verify whether the listener is a stalled Splash server or another process. PortOS keeps this configuration to protect served model files. Stop the listener or wait for it to respond, then refresh.`;
  }
  if (slot.state === 'not-ready') {
    return `A server on port ${slot.port} is not ready or its model list could not be verified. PortOS keeps this configuration while it recovers to protect served model files. Wait for it to finish starting or stop it, then refresh.`;
  }
  if (slot.state === 'external') {
    return `An unmanaged Splash server is running on port ${slot.port}. PortOS does not control it and keeps this configuration while it runs to protect served model files. Stop the external Splash server, then refresh to edit, move, or remove this instance.`;
  }
  if (slot.state === 'unknown') {
    return 'PortOS could not read background process status for this instance. Refresh to retry once the process manager is available.';
  }
  return null;
}

function startDisabledReasonFor(slot, { editingPort, installed, locked }) {
  if (editingPort === slot.port) return 'Finish or cancel editing before starting this instance.';
  if (slot.localModelAvailable === false) return 'The selected local GGUF is unavailable. Edit this instance to choose an installed model.';
  if (!slot.prepared) return slot.startBlockedReason || 'Prepare this instance model first before starting.';
  if (!installed) return 'Install or update primary Splash before starting this instance.';
  if (locked) return 'Wait for the current Splash operation to finish.';
  return null;
}

function presetDisabledReasonFor(slot, { editingPort, installed, locked }) {
  if (editingPort === slot.port) return 'Finish or cancel editing before saving a preset.';
  if (slot.localModelAvailable === false) return 'Select an installed local GGUF before saving a preset.';
  if (slot.state === 'running' && slot.servedModel !== slot.model) return 'This instance is currently serving a different model than configured.';
  if (slot.state === 'port-in-use') {
    return slot.canEdit === true
      ? 'Free or reassign the conflicting port before saving a preset.'
      : 'Stop the unverified listener on this port or refresh once it responds before saving a preset.';
  }
  if (slot.state === 'not-ready') return 'Wait for the server on this port to become ready or stop it before saving a preset.';
  if (slot.state === 'external') return 'PortOS does not manage the external server on this port.';
  if (slot.state === 'unknown') return 'Refresh once background process status is available before saving a preset.';
  if (slot.state === 'starting') return 'Wait for this instance to finish starting before saving a preset.';
  if (!installed) return 'Install or update primary Splash before saving a preset.';
  if (locked) return 'Wait for the current Splash operation to finish.';
  return null;
}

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
  const [moveNotice, setMoveNotice] = useState(null);
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const run = async (label, operation) => {
    setBusy(label);
    setError('');
    setMoveNotice(null);
    try { await operation(); await refresh(); }
    catch (err) { setError(err.message); }
    finally { setBusy(''); }
  };
  const change = (key, value) => setDraft(current => ({ ...current, [key]: value }));
  if (!data) {
    return loadError
      ? <ListLoadError what="custom Splash instances" error={loadError} onRetry={refresh} />
      : <div className="py-2"><BrailleSpinner text="Loading custom Splash instances…" /></div>;
  }
  if (!data.supported) return null;
  const operations = data.operations ?? (data.operation?.port ? { [data.operation.port]: data.operation } : {});
  const errors = data.errors ?? (data.lastErrorPort && data.lastError ? { [data.lastErrorPort]: data.lastError } : {});
  const bundleOperation = data.bundleOperation ?? (data.operation && !data.operation.port ? data.operation : null);
  const bundleLocked = Boolean(blocked || !data.installed || bundleOperation);
  const formLocked = bundleLocked || !!busy || (editingPort !== null && Boolean(operations[editingPort])) || Boolean(operations[draft.port]);
  const localModels = data.localModels ?? [];
  const localSelected = isLocalSplashModelId(draft.model);
  const selectedLocal = localModels.find(model => model.id === draft.model);
  const editingSlot = editingPort !== null ? data.slots.find(slot => slot.port === editingPort) : null;
  const portLocked = Boolean(editingSlot?.managed && editingSlot?.active);
  const closeForm = () => {
    setEditing(false);
    setEditingPort(null);
  };
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <h3 className="text-base font-semibold">Custom Splash instances</h3>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={!!busy} onClick={refresh}>Refresh</button>
          <button type="button" className="port-btn port-btn-primary min-h-10 px-3 text-sm" disabled={bundleLocked || !!busy || editing} onClick={() => { cancelDelete(); setDraft({ ...initial, port: Math.max(8010, ...data.slots.map(slot => slot.port + 1)) }); setEditingPort(null); setEditing(true); }}>Add instance</button>
        </div>
      </div>
      <p className="text-xs text-port-text-muted">Choose a separate loopback port and cache for each model. Leave enough memory for the host and other instances.</p>
      {data.localModels === null && <p className="text-xs text-port-warning">Could not read the local Ollama model store. Refresh to retry.</p>}
      {!data.installed && <p className="text-xs text-port-warning">Install or update primary Splash before configuring instances.</p>}
      {(busy || bundleOperation) && <p role="status" className="text-sm text-port-text-muted">{busy || bundleOperation?.message || 'Splash operation in progress'}…</p>}
      {moveNotice && (() => {
        const hasIssue = moveNotice.skippedPresetIds.length > 0
          || moveNotice.migrationStatus === 'failed'
          || moveNotice.migrationStatus === 'partial'
          || Boolean(moveNotice.migrationError);
        return (
          <p
            role="status"
            className={`rounded-lg border px-3 py-2 text-xs ${hasIssue ? 'border-port-warning/30 bg-port-warning/10 text-port-warning' : 'border-port-success/30 bg-port-success/10 text-port-success'}`}
          >
            {moveNotice.skippedPresetIds.length > 0 ? (
              <>
                Moved instance from port {moveNotice.fromPort} to port {moveNotice.toPort}.{' '}
                {moveNotice.migratedPresets > 0
                  ? `Migrated ${moveNotice.migratedPresets} linked Splash ${moveNotice.migratedPresets === 1 ? 'preset' : 'presets'}, but ${moveNotice.skippedPresetIds.length} could not be updated automatically (${moveNotice.skippedPresetIds.join(', ')}).`
                  : `${moveNotice.skippedPresetIds.length} linked Splash ${moveNotice.skippedPresetIds.length === 1 ? 'preset' : 'presets'} could not be updated automatically (${moveNotice.skippedPresetIds.join(', ')}).`}
                {moveNotice.migrationError ? ` ${moveNotice.migrationError}` : ''}{' '}
                <Link className="text-port-accent underline" to="/ai">Review in Providers</Link>
              </>
            ) : hasIssue ? (
              <>
                Moved instance from port {moveNotice.fromPort} to port {moveNotice.toPort}, but linked Splash preset migration failed
                {moveNotice.migrationError ? `: ${moveNotice.migrationError}` : '.'}{' '}
                <Link className="text-port-accent underline" to="/ai">Review in Providers</Link>
              </>
            ) : moveNotice.migratedPresets > 0 ? (
              <>Moved instance from port {moveNotice.fromPort} to port {moveNotice.toPort} and migrated {moveNotice.migratedPresets} linked Splash {moveNotice.migratedPresets === 1 ? 'preset' : 'presets'}.</>
            ) : (
              <>Moved instance from port {moveNotice.fromPort} to port {moveNotice.toPort}. No linked Splash presets needed migration.</>
            )}
          </p>
        );
      })()}
      {data.lastError && !data.lastErrorPort && <p role="alert" className="text-xs text-port-error">{data.lastError}</p>}
      {(error || loadError) && <p role="alert" className="text-xs text-port-error">{error || loadError.message}</p>}
      {editing && (
        <form className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" onSubmit={event => {
          event.preventDefault();
          if (data.slots.some(slot => slot.port === draft.port && slot.port !== editingPort)) { setError('Choose a distinct port.'); return; }
          const moving = editingPort !== null && editingPort !== draft.port;
          const payload = moving ? { ...draft, previousPort: editingPort } : draft;
          void run('Saving instance', async () => {
            const result = await saveSplashSlot(payload);
            closeForm();
            if (moving) {
              invalidateProviderCatalog();
              const skippedPresetIds = Array.isArray(result?.skippedPresetIds) ? result.skippedPresetIds : [];
              const migratedPresets = Number.isInteger(result?.migratedPresets)
                ? result.migratedPresets
                : (Array.isArray(result?.migratedPresetIds) ? result.migratedPresetIds.length : 0);
              const migrationStatus = typeof result?.migrationStatus === 'string' ? result.migrationStatus : 'ok';
              const migrationError = typeof result?.migrationError === 'string' && result.migrationError.trim() ? result.migrationError.trim() : null;
              setMoveNotice({ fromPort: editingPort, toPort: draft.port, migratedPresets, skippedPresetIds, migrationStatus, migrationError });
            }
          });
        }}>
          <div className="grid gap-3 @min-[30rem]:grid-cols-2 @min-[52rem]:grid-cols-3">
            <FormField label="Name"><input className={input} required maxLength={80} value={draft.name} onChange={event => change('name', event.target.value)} /></FormField>
            <FormField label="Loopback port"><input className={input} required disabled={portLocked} type="number" min={1024} max={65535} value={draft.port} onChange={event => change('port', Number(event.target.value))} /></FormField>
            <FormField label="Model"><select className={input} value={draft.model} onChange={event => change('model', event.target.value)}><optgroup label="Reviewed Splash models">{SPLASH_MODELS.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</optgroup>
              <LocalSplashOptions models={localModels} selected={draft.model} />
            </select></FormField>
            <FormField label="Maximum context"><select className={input} value={draft.contextWindow} onChange={event => change('contextWindow', Number(event.target.value))}>{SPLASH_CONTEXT_WINDOWS.map(context => <option key={context} value={context}>{formatContextTokens(context)}</option>)}</select></FormField>
            <FormField label="Metal memory budget (GiB)"><input className={input} required type="number" min={8} value={draft.maxMemoryGib} onChange={event => change('maxMemoryGib', Number(event.target.value))} /></FormField>
            <FormField label="SSD cache quota"><select className={input} value={draft.cacheDiskGib} onChange={event => change('cacheDiskGib', event.target.value === 'auto' ? 'auto' : Number(event.target.value))}>{SPLASH_CACHE_DISK_GIB_OPTIONS.map(size => <option key={size} value={size}>{size === 'auto' ? 'Automatic (runtime default)' : `${size} GiB`}</option>)}</select></FormField>
          </div>
          {editingSlot?.state === 'port-in-use' && (
            <p className="text-xs text-port-warning">Port {editingSlot.port} is currently occupied by another process. Enter a free port to move this configuration without affecting the external process. Linked Splash presets will move to the new port automatically.</p>
          )}
          {editingPort !== null && draft.port !== editingPort && (
            <p className="text-xs text-port-text-muted">Moving this instance from port {editingPort} to port {draft.port} will automatically move linked Splash presets to port {draft.port}.</p>
          )}
          {localSelected && <LocalSplashInfo model={selectedLocal} />}
          <div className="flex gap-2"><button className={btn} type="submit" disabled={formLocked || (localSelected && !selectedLocal)}>Save instance</button><button className={btn} type="button" onClick={closeForm}>Cancel</button></div>
        </form>
      )}
      {!editing && data.slots.length === 0 && (
        <div className="rounded-xl border border-dashed border-port-border bg-port-card/50 p-4 text-sm text-port-text-muted">
          <p className="font-medium text-port-text">No custom Splash instances configured</p>
          <p className="mt-1 text-xs">
            Add a custom instance when you want to run an additional model on its own loopback port with dedicated memory and SSD cache settings.
          </p>
        </div>
      )}
      {data.slots.map(slot => {
        const slotOp = operations[slot.port] ?? null;
        const slotError = errors[slot.port] ?? null;
        const slotLocked = bundleLocked || !!busy || Boolean(slotOp);
        const managedActive = Boolean(slot.managed && slot.active);
        const canEdit = slot.canEdit ?? (!managedActive && slot.state === 'stopped');
        const canRemove = slot.canRemove ?? (!managedActive && slot.state === 'stopped');
        const showRefresh = ['port-in-use', 'not-ready', 'external', 'unknown'].includes(slot.state);
        const detail = slot.detail || fallbackDetail(slot);
        const showStoppedControls = !slot.active && slot.state === 'stopped';
        const startDisabled = slotLocked || !slot.prepared || slot.localModelAvailable === false || editingPort === slot.port;
        const startReason = showStoppedControls && startDisabled
          ? startDisabledReasonFor(slot, { editingPort, installed: data.installed, locked: slotLocked })
          : null;
        const presetDisabled = slotLocked || editingPort === slot.port || slot.localModelAvailable === false ||
          !(slot.state === 'stopped' || (slot.state === 'running' && slot.servedModel === slot.model));
        const presetReason = presetDisabled
          ? presetDisabledReasonFor(slot, { editingPort, installed: data.installed, locked: slotLocked })
          : null;
        const startReasonId = startReason ? `splash-slot-start-reason-${slot.port}` : undefined;
        const presetReasonId = presetReason ? `splash-slot-preset-reason-${slot.port}` : undefined;
        return (
          <RuntimeInstance
            key={slot.port}
            kind="Custom"
            label={slot.name}
            title={`${slot.name} · ${slot.modelLabel || splashModelById(slot.model)?.label || slot.model}`}
            state={slot.state}
            endpoint={slot.endpoint}
            summary={<span>{formatContextTokens(slot.contextWindow)} context · {slot.maxMemoryGib} GiB Metal limit · {slot.cacheDiskGib === 'auto' ? 'Automatic cache' : `${slot.cacheDiskGib} GiB cache`}</span>}
            actions={<>
              {canEdit && (
                <button
                  type="button"
                  className={btn}
                  disabled={slotLocked || editing}
                  onClick={() => {
                    cancelDelete();
                    const { name, port, model, contextWindow, maxMemoryGib, cacheDiskGib } = slot;
                    setEditingPort(port);
                    setDraft({ name, port, model, contextWindow, maxMemoryGib, cacheDiskGib });
                    setEditing(true);
                  }}
                >
                  Edit
                </button>
              )}
              {showStoppedControls && !slot.prepared && (
                <button type="button" className={btn} disabled={slotLocked || slot.localModelAvailable === false} onClick={() => run('Preparing model', () => controlSplashSlot(slot.port, 'prepare'))}>Prepare model</button>
              )}
              {showStoppedControls && (
                <button
                  type="button"
                  className={btn}
                  disabled={startDisabled}
                  title={startReason || undefined}
                  aria-describedby={startReasonId}
                  onClick={() => run('Starting instance', () => controlSplashSlot(slot.port, 'start'))}
                >
                  Start
                </button>
              )}
              {canRemove && (isConfirmingDelete(slot.port) ? (
                <ConfirmButtonPair
                  prompt="Remove configuration?"
                  confirmText="Remove"
                  busy={!!busy}
                  onConfirm={() => confirmDelete(() => run('Removing configuration', () => removeSplashSlot(slot.port)))}
                  onCancel={cancelDelete}
                />
              ) : (
                <button
                  type="button"
                  className="port-btn port-btn-danger min-h-9 pointer-coarse:min-h-11 px-3 text-xs"
                  disabled={slotLocked || editing}
                  onClick={() => requestDelete(slot.port)}
                >
                  Remove configuration
                </button>
              ))}
              {showRefresh && (
                <button type="button" className={btn} disabled={!!busy} onClick={refresh}>Refresh</button>
              )}
              {managedActive && (
                <button type="button" className={btn} disabled={slotLocked} onClick={() => run('Stopping instance', () => controlSplashSlot(slot.port, 'stop'))}>Stop</button>
              )}
              <SplashPresetAction
                key={slot.model}
                port={slot.port}
                model={slot.model}
                disabled={presetDisabled}
                disabledReason={presetReason}
                describedById={presetReasonId}
              />
            </>}
          >
            <SplashLinkedPresets port={slot.port} />
            {slotOp?.message && <p role="status" className="text-sm text-port-text-muted">{slotOp.message}…</p>}
            {slotOp?.action === 'prepare' && <button type="button" className={btn} disabled={!!busy} onClick={() => run('Cancelling preparation', () => cancelSplashSlot(slotOp.id))}>Cancel preparation</button>}
            {detail && (
              <p
                role="note"
                className={`rounded-lg border px-3 py-2 text-xs ${slot.state === 'unknown' ? 'border-port-border bg-port-bg text-port-text-muted' : 'border-port-warning/30 bg-port-warning/10 text-port-warning'}`}
              >
                {detail}
              </p>
            )}
            {startReason && (
              <p id={startReasonId} className="text-xs text-port-text-muted">Start unavailable: {startReason}</p>
            )}
            {presetReason && (
              <p id={presetReasonId} className="text-xs text-port-text-muted">Save as preset unavailable: {presetReason}</p>
            )}
            {slotError && <p role="alert" className="text-sm text-port-error">{slotError}</p>}
            <RuntimeLogDisclosure logs={slot.recentLogs} />
            {slot.localModelAvailable === false && <p className="text-xs text-port-warning">The original local GGUF is missing or has changed. Edit to select the installed replacement.</p>}
          </RuntimeInstance>
        );
      })}
    </section>
  );
}
