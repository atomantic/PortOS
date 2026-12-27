// Guided inline 3D avatar setup with live CoS task tracking and a collapsed Advanced drawer.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ingredientPath } from '../../lib/ingredientPath.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { useSocketEvent } from '../../hooks/useSocketEvent.js';
import { useCosTaskUpdates } from '../../hooks/useCosTaskUpdates.js';
import useProviderModels from '../../hooks/useProviderModels.js';
import { enabledProcessProviderFilter } from '../../lib/providers/providerTypes.js';
import { providerModeSelectionPolicy } from '../../lib/providers/providerSelection.js';
import { addCosTask, getCosTask } from '../../services/apiAgents.js';
import {
  attachCatalogIngredientGeneratedImage, attachCatalogExistingSurfaceMap, createCatalogIngredient, generateCatalogSurfaceMap,
  getCatalogImageHolders, getCatalogIngredientDetails,
} from '../../services/apiCatalog.js';
import { isRigMediaKey } from '../../../../server/lib/voice/riggedAvatar.js';
import { LOCAL_SURFACE_MAP_MODE, modelMedia } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';
import CatalogPickerPane from '../media/CatalogPickerPane.jsx';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import toast from '../ui/Toast';
import { uploadGalleryImage } from '../../services/apiImageVideo.js';
import { makeApproximateNormalsFile } from './riggedAvatarNormals.js';
import {
  buildRiggedAvatarTask,
  describeRigValidationError,
  formatModelLabel,
  formatSurfaceMapLabel,
  normalizeModelingTaskState,
} from './riggedAvatarAuthoring.js';

const CATALOG_EVENTS = ['catalog:primitive-changed', 'media-jobs:changed'];
const AGENT_POLICY = providerModeSelectionPolicy('agent-harness');
const field = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-port-text';
const label = 'block text-xs text-port-text-muted mb-1';
const btn = 'port-btn port-btn-secondary text-xs';
const imageUrl = (key) => `/data/images/${encodeURIComponent(key)}`;
const IDLE_TASK = Object.freeze({ status: null, error: '' });
const LOCAL_DEPTH_TIMEOUT_MS = 180_000;

function ModelingTaskTracker({ taskId, onUpdate }) {
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const sawLiveEventRef = useRef(false);

  useCosTaskUpdates((task) => {
    if (task?.id !== taskId) return;
    sawLiveEventRef.current = true;
    onUpdateRef.current(task);
  });

  useEffect(() => {
    let active = true;
    sawLiveEventRef.current = false;
    getCosTask(taskId, { silent: true })
      .then((found) => {
        if (!active || sawLiveEventRef.current) return;
        const resolved = found?.task || found;
        if (resolved?.id === taskId || resolved?.status) onUpdateRef.current(resolved);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [taskId]);

  return null;
}

function MapChoice({ maps, value, onChange, type, disabled, allowEmpty = false }) {
  const candidates = maps.filter((m) => m.type === type && m.check?.ok === true);
  const name = type === 'depth' ? 'Depth map' : 'Normal map';
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <label className={label}>
        {name}
        <select className={field} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
          <option value="">{allowEmpty ? 'Generate approximate normals automatically' : 'Choose a passing depth map'}</option>
          {candidates.map((m, index) => (
            <option key={m.mediaKey} value={m.mediaKey}>{formatSurfaceMapLabel(m, index)}</option>
          ))}
        </select>
      </label>
      {candidates.some((m) => m.mediaKey === value) && (
        <div className="space-y-1">
          <img loading="lazy" src={imageUrl(value)} alt={name} className="w-20 aspect-square object-contain rounded border border-port-border" />
          <p className="break-all font-mono text-[11px] text-port-text-muted">{value}</p>
        </div>
      )}
      {maps.some((m) => m.type === type && m.check?.ok === false) && (
        <p className="text-xs text-port-warning">Some maps did not pass quality checks and are hidden. Review them in Creative Catalog.</p>
      )}
    </div>
  );
}

function BuildStatusBanner({ status, error, onRetry, onCancel, disabled }) {
  if (!status) return null;
  if (status === 'failed') {
    return (
      <div role="alert" className="space-y-2 rounded-lg border border-port-error bg-port-card p-2.5 text-xs">
        <p className="font-medium text-port-error-text">{error || 'The 3D avatar build could not be completed.'}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btn} disabled={disabled} onClick={onRetry}>Retry build</button>
          <span className="text-port-text-muted">Open Advanced to inspect the full task details.</span>
        </div>
      </div>
    );
  }
  const message = status === 'preparing'
    ? 'Preparing 3D shape locally…'
    : status === 'queued'
      ? '3D avatar build queued — waiting for modeling agent…'
      : status === 'running'
        ? 'Building 3D avatar…'
        : '3D avatar build complete — ready for compatibility check.';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-border bg-port-card p-2.5 text-xs text-port-text">
      <span role="status">{message}</span>
      {status === 'preparing' && onCancel && (
        <button type="button" className={btn} disabled={disabled} onClick={onCancel}>Cancel</button>
      )}
    </div>
  );
}

function Authoring({ avatarFilename, currentRig = null, defaultOpen = false, disabled, onSelectRig }) {
  const [opened, setOpened] = useState(defaultOpen);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [recordId, setRecordId] = useState('');
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [depthKey, setDepthKey] = useState('');
  const [normalKey, setNormalKey] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [highlightedModelKey, setHighlightedModelKey] = useState('');
  const [selectionError, setSelectionError] = useState('');
  const [effort, setEffort] = useState('');
  const [executionOptions, setExecutionOptions] = useState(undefined);
  const [taskId, setTaskId] = useState(null);
  const [taskState, setTaskState] = useState(IDLE_TASK);
  const [depthPrep, setDepthPrep] = useState(null);
  const [awaitingRefreshedModels, setAwaitingRefreshedModels] = useState(false);
  const [busy, setBusy] = useState(null);
  const pending = useRef(false);
  const depthPrepRef = useRef(null);
  const prepRunIdRef = useRef(0);
  const preBuildModelKeysRef = useRef(new Set());
  const refetchedTaskIdRef = useRef(null);
  const autoSelectedTaskIdRef = useRef(null);
  const autoSelectedNewModelRef = useRef(null);

  const holders = useSocketResource(({ signal }) => getCatalogImageHolders(avatarFilename, { signal, silent: true }),
    { events: CATALOG_EVENTS, enabled: opened && Boolean(avatarFilename), resourceKey: avatarFilename });
  const records = (holders.data?.records || []).filter((r) => r.type === 'character');
  const character = records.find((r) => r.ingredientId === recordId) || records[0] || null;
  const media = useSocketResource(({ signal }) => getCatalogIngredientDetails(character?.ingredientId, { view: 'media', signal, silent: true }),
    { events: CATALOG_EVENTS, enabled: opened && Boolean(character), resourceKey: character?.ingredientId });
  const providers = useProviderModels({ filter: enabledProcessProviderFilter, allowDefault: true, withEffort: true, enabled: opened });

  const run = async (key, action) => {
    if (disabled || pending.current) return;
    pending.current = true;
    setBusy(key);
    try { await action(); }
    catch (error) { toast.error(error.message || '3D avatar step failed'); }
    finally { pending.current = false; setBusy(null); }
  };

  const clearDepthPrep = useCallback(() => {
    prepRunIdRef.current += 1;
    depthPrepRef.current = null;
    setDepthPrep(null);
  }, []);

  const cancelPreparing = useCallback(() => {
    clearDepthPrep();
    setTaskState(IDLE_TASK);
  }, [clearDepthPrep]);

  const resetBuildTracking = () => {
    clearDepthPrep();
    setTaskId(null);
    setTaskState(IDLE_TASK);
    setAwaitingRefreshedModels(false);
    setHighlightedModelKey('');
    setSelectionError('');
    refetchedTaskIdRef.current = null;
    autoSelectedTaskIdRef.current = null;
    autoSelectedNewModelRef.current = null;
  };

  const clearSelection = (id) => {
    setRecordId(id);
    setDepthKey('');
    setNormalKey('');
    setSelectedModel('');
    resetBuildTracking();
  };

  const attach = async (item) => {
    if (item.type !== 'character') throw new Error('Choose a character, not another item type.');
    await attachCatalogIngredientGeneratedImage(item.id, { mediaKey: avatarFilename }, { silent: true });
    clearSelection(item.id);
    setAdding(false);
    await holders.refetch();
  };

  const characterMaps = character?.maps || [];
  const passingDepthMaps = characterMaps.filter((m) => m.type === 'depth' && m.check?.ok === true);
  const failedDepthCount = characterMaps.filter((m) => m.type === 'depth' && m.check?.ok === false).length;
  const selectedDepth = passingDepthMaps.find((m) => m.mediaKey === depthKey) || passingDepthMaps[0] || null;
  const effectiveDepthKey = selectedDepth?.mediaKey || '';
  const selectedNormal = characterMaps.find((m) => m.mediaKey === normalKey && m.type === 'normals' && m.check?.ok === true) || null;
  const effectiveNormalKey = selectedNormal?.mediaKey || '';

  const missing = new Set((media.data?.missingMedia || []).map((m) => m.mediaKey));
  const models = modelMedia(Array.isArray(media.data?.media) ? media.data.media : [])
    .filter((m) => !missing.has(m.mediaKey) && isRigMediaKey(m.mediaKey));
  const activeSelectedModel = models.some((m) => m.mediaKey === selectedModel) ? selectedModel : '';
  const hasEnabledProvider = !providers.loading && !providers.error
    && providers.providers.some((p) => p.id === providers.selectedProviderId && p.enabled);

  const task = character && !holders.loading && !holders.error && selectedDepth && (!normalKey || selectedNormal) && hasEnabledProvider
    ? buildRiggedAvatarTask({
      characterId: character.ingredientId, avatarFilename, depthKey: effectiveDepthKey, normalKey: effectiveNormalKey,
      provider: providers.selectedProviderId, model: providers.selectedModel, effort, executionOptions,
    }) : null;

  const queueTaskForConfig = useCallback(async (config, chosenDepthKey) => {
    if (!config?.characterId || !config.provider || !chosenDepthKey) return;
    const nextTask = buildRiggedAvatarTask({
      characterId: config.characterId,
      avatarFilename: config.avatarFilename,
      depthKey: chosenDepthKey,
      normalKey: config.normalKey,
      provider: config.provider,
      model: config.model,
      effort: config.effort,
      executionOptions: config.executionOptions,
    });
    const result = await addCosTask(nextTask, { silent: true });
    if (prepRunIdRef.current !== config.runId) return;
    const id = result?.task?.id || result?.id;
    if (!id) throw new Error('Modeling queue did not return a task ID.');
    refetchedTaskIdRef.current = null;
    autoSelectedTaskIdRef.current = null;
    autoSelectedNewModelRef.current = null;
    setTaskId(id);
    setTaskState({ status: 'queued', error: '' });
    toast.success('3D avatar build queued.');
  }, []);

  const handleTaskUpdate = useCallback((incoming) => {
    const normalized = normalizeModelingTaskState(incoming);
    if (!normalized) return;
    setTaskState((prev) => {
      if (prev.status === normalized.status && prev.error === normalized.error) return prev;
      return normalized;
    });
  }, []);

  // Track correlated local depth completion/failure events so inference errors never hang in Preparing.
  useSocketEvent('catalog:local-depth', (payload) => {
    const activePrep = depthPrepRef.current;
    if (!activePrep || !payload) return;
    if (payload.ingredientId !== activePrep.characterId || payload.mediaKey !== activePrep.avatarFilename) return;
    if (payload.status === 'failed') {
      clearDepthPrep();
      setTaskState({
        status: 'failed',
        error: payload.error || 'Local 3D shape preparation failed. Check your local depth setup or try again.',
      });
      return;
    }
    if (payload.status === 'completed') {
      if (payload.check?.ok === false) {
        clearDepthPrep();
        const reason = Array.isArray(payload.check.reasons) && payload.check.reasons.length
          ? ` (${payload.check.reasons.join(' ')})`
          : '';
        setTaskState({
          status: 'failed',
          error: `Local 3D shape preparation did not pass the quality check${reason}. Try again or inspect the depth map in Advanced.`,
        });
        return;
      }
      if (payload.filename) {
        const nextPrep = { ...activePrep, readyDepthKey: payload.filename };
        depthPrepRef.current = nextPrep;
        setDepthPrep(nextPrep);
      }
    }
  }, { enabled: opened });

  // Bound local depth wait so a dropped socket event can never disable Build indefinitely.
  useEffect(() => {
    if (!depthPrep) return;
    const timer = setTimeout(() => {
      if (depthPrepRef.current?.runId !== depthPrep.runId) return;
      clearDepthPrep();
      setTaskState({
        status: 'failed',
        error: 'Local 3D shape preparation timed out. Try again or inspect the depth map in Advanced.',
      });
    }, LOCAL_DEPTH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [clearDepthPrep, depthPrep]);

  const prepCharacter = depthPrep ? records.find((r) => r.ingredientId === depthPrep.characterId) || null : null;
  const prepCharacterMaps = prepCharacter?.maps || [];
  const prepPassingDepth = prepCharacterMaps.find((m) => m.type === 'depth' && m.check?.ok === true) || null;
  const prepFailedDepthCount = prepCharacterMaps.filter((m) => m.type === 'depth' && m.check?.ok === false).length;

  // Finish queueing automatically once local 3D shape preparation produces a passing depth map.
  // Keep depthPrep intact while busy/pending so a passing-map event arriving before the initial
  // POST/refetch settles still hands off to queueing once the request completes.
  useEffect(() => {
    if (!depthPrep || taskId) return;
    if (busy || pending.current) return;
    const resolvedDepthKey = depthPrep.readyDepthKey || prepPassingDepth?.mediaKey || '';
    if (resolvedDepthKey) {
      const pinned = depthPrep;
      depthPrepRef.current = null;
      setDepthPrep(null);
      pending.current = true;
      setBusy('queue');
      queueTaskForConfig(pinned, resolvedDepthKey)
        .catch((error) => {
          if (prepRunIdRef.current !== pinned.runId) return;
          setTaskState({ status: 'failed', error: error.message || 'Could not queue the 3D avatar build.' });
        })
        .finally(() => {
          pending.current = false;
          setBusy(null);
        });
      return;
    }
    if (prepFailedDepthCount > depthPrep.preDepthFailedCount) {
      clearDepthPrep();
      setTaskState({
        status: 'failed',
        error: 'Local 3D shape preparation did not pass the quality check. Try again or inspect the depth map in Advanced.',
      });
    }
  }, [busy, clearDepthPrep, depthPrep, prepFailedDepthCount, prepPassingDepth, queueTaskForConfig, taskId]);

  // Refresh the character's 3D models automatically when the tracked build completes.
  useEffect(() => {
    if (taskState.status !== 'completed' || !taskId || refetchedTaskIdRef.current === taskId) return;
    refetchedTaskIdRef.current = taskId;
    setAwaitingRefreshedModels(true);
    Promise.resolve(media.refetch()).finally(() => setAwaitingRefreshedModels(false));
  }, [taskState.status, taskId, media.refetch]);

  // Pre-select the newly attached valid 3D model after completion refresh.
  useEffect(() => {
    if (taskState.status !== 'completed' || !taskId || awaitingRefreshedModels || !models.length) return;
    const brandNew = models.find((m) => !preBuildModelKeysRef.current.has(m.mediaKey));
    if (brandNew && autoSelectedNewModelRef.current !== taskId) {
      autoSelectedNewModelRef.current = taskId;
      autoSelectedTaskIdRef.current = taskId;
      setSelectedModel(brandNew.mediaKey);
      setHighlightedModelKey(brandNew.mediaKey);
      setSelectionError('');
      return;
    }
    if (autoSelectedTaskIdRef.current === taskId) return;
    autoSelectedTaskIdRef.current = taskId;
    setSelectedModel(models[0].mediaKey);
    setHighlightedModelKey(models[0].mediaKey);
    setSelectionError('');
  }, [awaitingRefreshedModels, models, taskId, taskState.status]);

  const startBuild = () => run('build', async () => {
    if (!character || !hasEnabledProvider) return;
    const runId = ++prepRunIdRef.current;
    const pinnedConfig = {
      runId,
      characterId: character.ingredientId,
      avatarFilename,
      normalKey: effectiveNormalKey,
      provider: providers.selectedProviderId,
      model: providers.selectedModel,
      effort,
      executionOptions,
      preDepthFailedCount: failedDepthCount,
      readyDepthKey: null,
    };
    setSelectionError('');
    setHighlightedModelKey('');
    setTaskId(null);
    preBuildModelKeysRef.current = new Set(models.map((m) => m.mediaKey));
    if (selectedDepth) {
      await queueTaskForConfig(pinnedConfig, selectedDepth.mediaKey);
      return;
    }
    depthPrepRef.current = pinnedConfig;
    setDepthPrep(pinnedConfig);
    setTaskState({ status: 'preparing', error: '' });
    try {
      const result = await generateCatalogSurfaceMap(character.ingredientId, {
        mediaKey: avatarFilename, kind: character.kind, type: 'depth', mode: LOCAL_SURFACE_MAP_MODE,
      }, { silent: true });
      if (prepRunIdRef.current !== runId) return;
      if (result?.error) {
        clearDepthPrep();
        setTaskState({ status: 'failed', error: result.error });
        return;
      }
      await holders.refetch();
    } catch (error) {
      if (prepRunIdRef.current !== runId) return;
      clearDepthPrep();
      setTaskState({ status: 'failed', error: error.message || 'Could not start local 3D shape preparation.' });
    }
  });

  const handleApplyModel = () => run('select', async () => {
    if (!activeSelectedModel) return;
    setSelectionError('');
    try {
      await onSelectRig({ mediaKey: activeSelectedModel });
      setHighlightedModelKey('');
      toast.success('3D avatar passed the compatibility check and is ready to use.');
    } catch (error) {
      setSelectionError(describeRigValidationError(error));
    }
  });

  const blocked = disabled || Boolean(busy);
  const isBuildInFlight = Boolean(depthPrep) || taskState.status === 'preparing' || taskState.status === 'queued' || taskState.status === 'running';
  const canStartBuild = Boolean(character && !holders.loading && !holders.error && hasEnabledProvider && (!normalKey || selectedNormal)) && !blocked && !isBuildInFlight;
  const buildButtonLabel = busy === 'build' || busy === 'queue'
    ? 'Starting build…'
    : taskState.status === 'preparing'
      ? 'Preparing 3D shape…'
      : taskState.status === 'queued'
        ? 'Build queued…'
        : taskState.status === 'running'
          ? 'Building 3D avatar…'
          : 'Build 3D avatar';

  if (!avatarFilename) {
    return <p className="text-xs text-port-text-muted">Choose or generate a portrait first to set up a 3D avatar.</p>;
  }

  return (
    <section className="space-y-3 border-t border-port-border pt-3" aria-label="3D avatar setup">
      {taskId && <ModelingTaskTracker taskId={taskId} onUpdate={handleTaskUpdate} />}
      <button type="button" className={btn} disabled={blocked} onClick={() => setOpened(!opened)} aria-expanded={opened}>
        {opened ? 'Close 3D avatar setup' : '3D avatar setup'}
      </button>
      {opened && (
        <div className="space-y-3">
          <p className="text-xs text-port-text-muted">
            Turn this portrait into a talking 3D avatar using local 3D shape preparation and your modeling agent. No paid image-generation service is used.
          </p>
          {holders.loading ? (
            <p className="text-xs text-port-text-muted">Loading linked characters…</p>
          ) : holders.error ? (
            <div className="space-y-1">
              <p role="alert" className="text-xs text-port-error-text">Could not load linked characters.</p>
              <button type="button" className={btn} onClick={holders.refetch}>Retry</button>
            </div>
          ) : (
            <div className="space-y-2">
              <label className={label}>
                Linked character
                <select className={field} value={character?.ingredientId || ''} disabled={blocked || !records.length} onChange={(e) => clearSelection(e.target.value)}>
                  {!records.length && <option value="">No linked character</option>}
                  {records.map((r) => <option key={r.ingredientId} value={r.ingredientId}>{r.name}</option>)}
                </select>
              </label>
              <button type="button" className={btn} disabled={blocked} onClick={() => setAdding(!adding)}>
                {adding ? 'Cancel' : 'Link or create character'}
              </button>
              {adding && (
                <div className="space-y-2 rounded border border-port-border p-2">
                  <label className={label}>
                    New character name
                    <input className={field} value={newName} onChange={(e) => setNewName(e.target.value)} disabled={blocked} />
                  </label>
                  <button
                    type="button"
                    className={btn}
                    disabled={blocked || !newName.trim()}
                    onClick={() => run('link', async () => attach(await createCatalogIngredient({ name: newName.trim(), type: 'character' }, { silent: true })))}
                  >
                    Create and link portrait
                  </button>
                  {!blocked && <CatalogPickerPane onPickIngredient={(item) => run('link', () => attach(item))} excludedIngredients={records.map((r) => r.ingredientId)} />}
                </div>
              )}
            </div>
          )}

          {character && (
            <>
              <div className="space-y-2 rounded-lg border border-port-border bg-port-card/50 p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="port-btn port-btn-primary text-xs"
                    disabled={!canStartBuild}
                    onClick={startBuild}
                  >
                    {buildButtonLabel}
                  </button>
                  {!selectedDepth && !isBuildInFlight && (
                    <span className="text-xs text-port-text-muted">Includes automatic local 3D shape preparation.</span>
                  )}
                </div>
                {providers.error && <p role="alert" className="text-xs text-port-error-text">Could not load modeling agents.</p>}
                {!providers.loading && !providers.error && !hasEnabledProvider && (
                  <p className="text-xs text-port-warning">Choose an enabled modeling agent in Advanced before building a 3D avatar.</p>
                )}
                <BuildStatusBanner status={taskState.status} error={taskState.error} onRetry={startBuild} onCancel={cancelPreparing} disabled={blocked} />
              </div>

              <div className="space-y-2 border-t border-port-border pt-2">
                <label className={label}>
                  Saved 3D avatars for {character.name}
                  <select
                    className={field}
                    disabled={blocked || media.loading || Boolean(media.error)}
                    value={activeSelectedModel}
                    onChange={(e) => { setSelectedModel(e.target.value); setSelectionError(''); }}
                  >
                    <option value="">Choose a 3D avatar</option>
                    {models.map((m, index) => (
                      <option key={m.mediaKey} value={m.mediaKey}>{formatModelLabel(m, index)}</option>
                    ))}
                  </select>
                </label>
                {highlightedModelKey && activeSelectedModel === highlightedModelKey && (
                  <p className="text-xs text-port-accent">
                    New 3D avatar ready — click &ldquo;Use this 3D avatar&rdquo; to run the compatibility check and apply it.
                  </p>
                )}
                {media.error ? (
                  <p role="alert" className="text-xs text-port-error-text">Could not load saved 3D avatars.</p>
                ) : !media.loading && !models.length && (
                  <p className="text-xs text-port-text-muted">No saved 3D avatars yet. Build one above to create a talking 3D avatar for this portrait.</p>
                )}
                {selectionError && (
                  <p role="alert" className="text-xs text-port-error-text">{selectionError}</p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={btn}
                    disabled={blocked || media.loading || Boolean(media.error) || !activeSelectedModel}
                    onClick={handleApplyModel}
                  >
                    {busy === 'select' ? 'Running compatibility check…' : 'Use this 3D avatar'}
                  </button>
                  <button type="button" className={btn} disabled={blocked || media.loading} onClick={media.refetch}>
                    Refresh list
                  </button>
                </div>
                <p className="text-xs text-port-text-muted">
                  Each 3D avatar runs a compatibility check before use. Your portrait remains the fallback.
                </p>
              </div>

              <div className="border-t border-port-border pt-2">
                <button
                  type="button"
                  className={btn}
                  onClick={() => setAdvancedOpen((open) => !open)}
                  aria-expanded={advancedOpen}
                >
                  {advancedOpen ? 'Hide Advanced' : 'Advanced'}
                </button>
                {advancedOpen && (
                  <div className="mt-2 space-y-3 rounded-lg border border-port-border bg-port-card/40 p-2.5">
                    <div className="flex flex-wrap gap-2">
                      <MapChoice maps={characterMaps} value={effectiveDepthKey} onChange={setDepthKey} type="depth" disabled={blocked} />
                      <MapChoice maps={characterMaps} value={effectiveNormalKey} onChange={setNormalKey} type="normals" allowEmpty disabled={blocked} />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={btn}
                        disabled={blocked}
                        onClick={() => run('depth', async () => {
                          await generateCatalogSurfaceMap(character.ingredientId, {
                            mediaKey: avatarFilename, kind: character.kind, type: 'depth', mode: LOCAL_SURFACE_MAP_MODE,
                          }, { silent: true });
                          toast.success('Local 3D shape preparation started.');
                          await holders.refetch();
                        })}
                      >
                        {busy === 'depth' ? 'Preparing…' : 'Prepare depth locally'}
                      </button>
                      <button
                        type="button"
                        className={btn}
                        disabled={blocked || !selectedDepth || selectedDepth.source?.mode !== LOCAL_SURFACE_MAP_MODE}
                        onClick={() => run('normals', async () => {
                          const file = await makeApproximateNormalsFile(effectiveDepthKey);
                          const saved = await uploadGalleryImage(file, { silent: true });
                          const result = await attachCatalogExistingSurfaceMap(character.ingredientId, {
                            mediaKey: avatarFilename, kind: character.kind, type: 'normals', mapKey: saved.filename,
                          }, { silent: true });
                          if (result.check?.ok === true) {
                            setNormalKey(saved.filename);
                            toast.success('Approximate normals attached to the portrait.');
                          } else {
                            toast.error('Normals attached, but the format check did not pass. Review the map in Creative Catalog.');
                          }
                          await holders.refetch();
                        })}
                      >
                        {busy === 'normals' ? 'Deriving…' : 'Derive approximate normals locally'}
                      </button>
                    </div>
                    <p className="text-xs text-port-text-muted">
                      Approximate normals are estimated locally from depth when no custom normal map is selected. Map format checks do not guarantee alignment.
                    </p>
                    <ProviderModelSelector
                      providers={providers.providers}
                      selectedProviderId={providers.selectedProviderId}
                      selectedModel={providers.selectedModel}
                      availableModels={providers.availableModels}
                      label="Modeling agent provider"
                      modelLabel="Modeling agent model"
                      emptyProviderOption="Choose an agent"
                      emptyModelOption="Provider default"
                      onProviderChange={(id) => { providers.setSelectedProviderId(id); setEffort(''); setExecutionOptions(undefined); }}
                      onModelChange={(id) => { providers.setSelectedModel(id); setEffort(''); }}
                      effort={effort}
                      onEffortChange={setEffort}
                      executionOptions={executionOptions}
                      onExecutionOptionsChange={setExecutionOptions}
                      selectionPolicy={AGENT_POLICY}
                      loading={providers.loading}
                      disabled={blocked}
                      highlightToolUse
                    />
                    {task && (
                      <details className="text-xs">
                        <summary className="cursor-pointer text-port-accent">Review exact modeling instructions</summary>
                        <pre className="mt-1 whitespace-pre-wrap break-words text-port-text-muted">{task.prompt}</pre>
                      </details>
                    )}
                    <div className="space-y-1 text-xs text-port-text-muted">
                      <p className="font-mono break-all">Portrait: {avatarFilename}</p>
                      {activeSelectedModel && <p className="font-mono break-all">Selected 3D model: {activeSelectedModel}</p>}
                      {currentRig?.mediaKey && <p className="font-mono break-all">Active 3D model: {currentRig.mediaKey}</p>}
                    </div>
                    <div className="flex flex-wrap gap-3 text-xs">
                      <Link to={ingredientPath({ id: character.ingredientId, type: 'character' })} className="text-port-accent underline">
                        Open {character.name} in Creative Catalog
                      </Link>
                      {taskId && (
                        <Link to={`/cos/tasks?task=${encodeURIComponent(taskId)}&source=user`} className="text-port-accent underline">
                          Open task in Chief of Staff
                        </Link>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

export default function RiggedAvatarAuthoring(props) {
  return <Authoring key={props.avatarFilename || 'default'} {...props} />;
}
