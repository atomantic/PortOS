import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from '../../lib/router/index.js';
import { Box, Loader2 } from '../icons';
import AgentBlenderReadiness from '../blenderModels/AgentBlenderReadiness.jsx';
import ProviderModelSelector from '../ProviderModelSelector';
import { CastSurfaceResult } from '../media/CastFitEvidence.jsx';
import ListLoadError from '../ui/ListLoadError';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import toast from '../ui/Toast';
import { useSocketResource } from '../../hooks/useSocketResource';
import useRunWithPicker from '../../hooks/useRunWithPicker';
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars.js';
import { startCatalogMetaHumanBuild } from '../../services/apiCatalog';
import { safeReadJsonSession, safeRemoveSession, safeWriteJsonSession } from '../../lib/safeStorage.js';
import { catalogMetaHumanInputs } from '../../../../server/lib/catalog/catalogMetaHumanInputs.js';
import { CAST_LIKENESS_TARGETS, DEFAULT_CAST_LIKENESS_TARGET } from '../../../../server/lib/catalog/catalogMetaHumanLikeness.js';
import { formatPercent } from '../../lib/formatters.js';
import { humanoidModelRevision, isHumanoidVoiceReady } from '../../../../server/lib/voice/riggedAvatar.js';

const AVATAR_EVENTS = ['voice:avatar:library:changed'];
const DIRECTION_LIMIT = 2000;
const DRAFT_STORAGE_PREFIX = 'portos:cast-metahuman-draft:';
const ACTIVE_STATUS_LABEL = {
  staging: 'Preparing modeling workspace',
  pending: 'Modeling agent queued',
  in_progress: 'Modeling agent running',
  blocked: 'Modeling agent blocked',
};
const inputClass = 'w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-port-text';

const draftStorageKey = (recordId, refinement) =>
  `${DRAFT_STORAGE_PREFIX}${recordId}:${refinement?.mediaKey || 'new'}`;

function readDraft(key) {
  const raw = safeReadJsonSession(key, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pin = raw.providerPin && typeof raw.providerPin === 'object' && !Array.isArray(raw.providerPin)
    ? {
      provider: typeof raw.providerPin.provider === 'string' ? raw.providerPin.provider : '',
      model: typeof raw.providerPin.model === 'string' ? raw.providerPin.model : '',
      effort: typeof raw.providerPin.effort === 'string' ? raw.providerPin.effort : '',
    }
    : null;
  return {
    base: typeof raw.base === 'string' ? raw.base : '',
    direction: typeof raw.direction === 'string' ? raw.direction : '',
    likenessTarget: typeof raw.likenessTarget === 'string' && Object.hasOwn(CAST_LIKENESS_TARGETS, raw.likenessTarget)
      ? raw.likenessTarget
      : DEFAULT_CAST_LIKENESS_TARGET,
    providerPin: pin,
  };
}

function draftsMatch(a, b) {
  if (!a || !b) return false;
  return a.base === b.base
    && a.direction === b.direction
    && a.likenessTarget === b.likenessTarget
    && (a.providerPin?.provider ?? null) === (b.providerPin?.provider ?? null)
    && (a.providerPin?.model ?? null) === (b.providerPin?.model ?? null)
    && (a.providerPin?.effort ?? null) === (b.providerPin?.effort ?? null);
}

function clearDraftIfMatching(draftKey, draftSnapshot) {
  const stored = readDraft(draftKey);
  if (!stored || !draftsMatch(stored, draftSnapshot)) return false;
  safeRemoveSession(draftKey);
  return true;
}

// Module-level keyed admission store so pending queue state survives card
// collapse/reopen and full Catalog3dPanel / CastMetaHumanBuild unmount/remount
// across tab switches.
const inFlightCastIds = new Set();
const stateListeners = new Set();
const activeBuildListeners = new Set();
const clearedDraftByCastId = new Map();
let clearedDraftSeq = 0;

function notifyStateListeners() {
  for (const listener of stateListeners) listener();
}

function notifyActiveBuildListeners(recordId, next) {
  for (const listener of activeBuildListeners) {
    if (listener.recordIdRef.current === recordId) {
      listener.onActiveBuildRef.current?.(next);
    }
  }
}

function notifyRefreshActiveBuildListeners(recordId, reason) {
  for (const listener of activeBuildListeners) {
    if (listener.recordIdRef.current === recordId) {
      listener.onRefreshActiveBuildRef.current?.(reason);
    }
  }
}

function subscribeQueueState(listener) {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

export function resetMetaHumanBuildQueueStore() {
  inFlightCastIds.clear();
  clearedDraftByCastId.clear();
  clearedDraftSeq = 0;
  notifyStateListeners();
}

/**
 * Subscribes a mounted Catalog3dPanel or standalone CastMetaHumanBuild to the
 * keyed shared per-Cast admission store so pending queue state survives card
 * collapse/reopen and full tab unmount/remount, while only clearing a draft if
 * it still matches the submitted snapshot.
 */
export function useMetaHumanBuildQueue({ recordId, onActiveBuild, onRefreshActiveBuild }) {
  const activeRecordIdRef = useRef(recordId);
  activeRecordIdRef.current = recordId;
  const onActiveBuildRef = useRef(onActiveBuild);
  onActiveBuildRef.current = onActiveBuild;
  const onRefreshActiveBuildRef = useRef(onRefreshActiveBuild);
  onRefreshActiveBuildRef.current = onRefreshActiveBuild;

  const queuing = useSyncExternalStore(
    subscribeQueueState,
    () => Boolean(recordId) && inFlightCastIds.has(recordId),
    () => false,
  );
  const clearedDraft = useSyncExternalStore(
    subscribeQueueState,
    () => (recordId ? clearedDraftByCastId.get(recordId) ?? null : null),
    () => null,
  );

  useEffect(() => {
    if (!recordId) return undefined;
    const listener = { recordIdRef: activeRecordIdRef, onActiveBuildRef, onRefreshActiveBuildRef };
    activeBuildListeners.add(listener);
    return () => activeBuildListeners.delete(listener);
  }, [recordId]);

  const queueBuild = useCallback(async ({ payload, draftKey, draftSnapshot, isRefinement }) => {
    const targetRecordId = activeRecordIdRef.current;
    if (!targetRecordId || inFlightCastIds.has(targetRecordId)) return null;
    inFlightCastIds.add(targetRecordId);
    notifyStateListeners();
    try {
      let result;
      try {
        result = await startCatalogMetaHumanBuild(targetRecordId, payload, { silent: true });
      } catch (err) {
        if (err?.status === 409 && err?.code === 'CAST_METAHUMAN_BUILD_ACTIVE') {
          if (err?.context?.taskId) {
            notifyActiveBuildListeners(targetRecordId, {
              taskId: err.context.taskId,
              runId: err.context.runId ?? null,
              status: err.context.status || 'in_progress',
            });
          } else if (err?.context?.status === 'staging') {
            notifyActiveBuildListeners(targetRecordId, {
              taskId: null,
              runId: err.context.runId ?? null,
              status: 'staging',
            });
            notifyRefreshActiveBuildListeners(targetRecordId, 'conflict-staging');
          } else {
            notifyRefreshActiveBuildListeners(targetRecordId, 'conflict');
          }
          toast.error(err.message);
          return null;
        }
        notifyRefreshActiveBuildListeners(targetRecordId, 'error');
        toast.error(err?.message || 'Action failed');
        return null;
      }
      if (!result?.taskId) {
        notifyRefreshActiveBuildListeners(targetRecordId, 'error');
        toast.error('Modeling job was not queued');
        return null;
      }
      clearDraftIfMatching(draftKey, draftSnapshot);
      clearedDraftSeq += 1;
      clearedDraftByCastId.set(targetRecordId, { key: draftKey, snapshot: draftSnapshot, seq: clearedDraftSeq });
      notifyStateListeners();
      notifyActiveBuildListeners(targetRecordId, { taskId: result.taskId, runId: result.runId ?? null, status: 'pending' });
      toast.success(isRefinement ? 'MetaHuman refinement agent queued' : 'MetaHuman modeling agent queued');
      return result;
    } finally {
      inFlightCastIds.delete(targetRecordId);
      notifyStateListeners();
    }
  }, []);

  return { queuing, queueBuild, clearedDraft };
}

async function loadBases({ signal }) {
  const result = await listHumanoidAvatars({}, { signal, silent: true });
  if (!Array.isArray(result?.avatars)) throw new Error('Invalid saved avatar list');
  return result.avatars.filter(avatar => avatar.build?.backend === 'metahuman');
}

const ready = avatar => isHumanoidVoiceReady(avatar?.build) && avatar.build.mappedJointCount >= 10;

function BuildForm({ record, inputs, missingMedia, activeBuild, queuing, onQueueBuild, clearedDraft, refinement }) {
  const { data: bases, loading, error, refetch } = useSocketResource(loadBases, { events: AVATAR_EVENTS });
  const isRefinement = Boolean(refinement);
  const draftKey = draftStorageKey(record.id, refinement);
  const [initialDraft] = useState(() => readDraft(draftKey));
  const defaultBase = refinement?.library.humanoidAvatar.avatarId || '';
  const [base, setBase] = useState(() => (isRefinement ? defaultBase : initialDraft?.base || ''));
  const [direction, setDirection] = useState(() => initialDraft?.direction || '');
  const [likenessTarget, setLikenessTarget] = useState(() => initialDraft?.likenessTarget || DEFAULT_CAST_LIKENESS_TARGET);
  const [draftPin, setDraftPin] = useState(() => initialDraft?.providerPin || null);
  const target = CAST_LIKENESS_TARGETS[likenessTarget];
  const likenessId = useId();
  const baseFieldId = useId();
  const directionId = useId();
  const referenceCount = new Set(inputs.references.map(row => row.mediaKey)).size;
  const missingFiles = [...inputs.references, ...inputs.maps].filter(row => missingMedia?.has(row.mediaKey));
  const chosenBase = bases?.find(avatar => avatar.id === base);
  const pickerSeed = draftPin ?? (isRefinement ? chosenBase?.build.castReferenceBuild?.execution : null);
  const picker = useRunWithPicker({
    seed: pickerSeed,
    preselectDefaults: draftPin ? Boolean(draftPin.provider) : true,
  });
  const currentDraft = useMemo(() => ({
    base: isRefinement ? '' : base,
    direction,
    likenessTarget,
    providerPin: draftPin,
  }), [isRefinement, base, direction, likenessTarget, draftPin]);
  const currentDraftRef = useRef(currentDraft);
  currentDraftRef.current = currentDraft;
  const lastHandledClearSeqRef = useRef(clearedDraft?.seq ?? 0);
  const hasDraftContent = (!isRefinement && Boolean(base))
    || Boolean(direction)
    || likenessTarget !== DEFAULT_CAST_LIKENESS_TARGET
    || Boolean(draftPin);

  useEffect(() => {
    if (hasDraftContent) {
      safeWriteJsonSession(draftKey, {
        ...(isRefinement ? {} : { base }),
        direction,
        likenessTarget,
        ...(draftPin && { providerPin: draftPin }),
      });
    } else {
      safeRemoveSession(draftKey);
    }
  }, [draftKey, isRefinement, base, direction, likenessTarget, draftPin, hasDraftContent]);

  useEffect(() => {
    if (!clearedDraft || clearedDraft.seq === lastHandledClearSeqRef.current) return;
    lastHandledClearSeqRef.current = clearedDraft.seq;
    if (clearedDraft.key !== draftKey) return;
    if (!draftsMatch(currentDraftRef.current, clearedDraft.snapshot)) return;
    if (!isRefinement) setBase('');
    setDirection('');
    setLikenessTarget(DEFAULT_CAST_LIKENESS_TARGET);
    setDraftPin(null);
  }, [clearedDraft, draftKey, isRefinement]);

  const clearDraft = ({ resetPicker = false } = {}) => {
    safeRemoveSession(draftKey);
    if (!isRefinement) setBase('');
    setDirection('');
    setLikenessTarget(DEFAULT_CAST_LIKENESS_TARGET);
    setDraftPin(null);
    if (resetPicker) {
      picker.setSelectedProviderId?.('');
      picker.setSelectedModel?.('');
      picker.setEffort?.('');
    }
  };

  const selectorProps = {
    ...picker.selectorProps,
    onProviderChange: (id) => {
      picker.selectorProps?.onProviderChange?.(id);
      setDraftPin({ provider: id, model: '', effort: '' });
    },
    onModelChange: (model) => {
      picker.selectorProps?.onModelChange?.(model);
      setDraftPin(prev => ({
        provider: prev?.provider ?? picker.selectedProviderId ?? '',
        model,
        effort: prev?.effort ?? picker.effort ?? '',
      }));
    },
    onEffortChange: (effort) => {
      picker.selectorProps?.onEffortChange?.(effort);
      setDraftPin(prev => ({
        provider: prev?.provider ?? picker.selectedProviderId ?? '',
        model: prev?.model ?? picker.selectedModel ?? '',
        effort,
      }));
    },
  };

  const validParent = !isRefinement || (chosenBase?.castMediaKey === refinement.mediaKey
    && chosenBase.spec?.castIngredientId === record.id);
  const hasFront = !inputs.missingViews.includes('front');
  const hasActiveTask = Boolean(activeBuild?.taskId);
  const isStagingBuild = activeBuild?.status === 'staging' && !hasActiveTask;
  const hasActiveBuild = hasActiveTask || isStagingBuild;
  const hasReadyBaseOption = Boolean(bases?.some(ready));
  const needsBaseSelection = !isRefinement && !loading && !error && hasReadyBaseOption && !base;
  const staleSelectedBase = !isRefinement && !loading && !error && hasReadyBaseOption && Boolean(base) && !ready(chosenBase);
  const noProcessProviders = !picker.loading && !picker.error && picker.providers.length === 0;
  const canQueue = !hasActiveBuild && hasFront && !missingFiles.length && !loading && !error && ready(chosenBase) && validParent
    && !picker.loading && !picker.error && picker.providers.length > 0 && !isTextOverLimit(direction, DIRECTION_LIMIT);

  const handleSubmit = (event) => {
    event.preventDefault();
    if (!canQueue || queuing) return;
    onQueueBuild({
      payload: {
        baseAvatarId: base,
        direction,
        likenessTarget,
        ...picker.pin,
        ...(refinement && { refinement: { mediaKey: refinement.mediaKey, revision: humanoidModelRevision(chosenBase) } }),
      },
      draftKey,
      draftSnapshot: currentDraft,
      isRefinement,
    });
  };

  return <form className="space-y-3" onSubmit={handleSubmit}>
    <div className="space-y-1 text-xs text-port-text-muted">
      <p>{referenceCount} identity reference{referenceCount === 1 ? '' : 's'} · {inputs.maps.length} current map candidate{inputs.maps.length === 1 ? '' : 's'}. {inputs.excludedMaps > 0 && <>{inputs.excludedMaps} failed, rejected, misaligned or out-of-date map candidates excluded.</>}</p>
      {!hasFront && <p className="text-port-warning">Choose a usable front view above before starting a model.</p>}
      {hasFront && inputs.missingViews.length > 0 && <p className="text-port-warning">Missing {inputs.missingViews.join(' and ')} view. Add matching angles for higher fidelity.</p>}
      {inputs.uncertainMaps > 0 && <p>{inputs.uncertainMaps} map candidate{inputs.uncertainMaps === 1 ? ' has' : 's have'} no confirmed alignment to the full reference view. The agent must compare framing and silhouette before use.</p>}
      {inputs.missingMaps.length > 0 && <p>Format checks do not prove view alignment. Format-passing depth, normal or mask candidates are missing for {inputs.missingMaps.length} view/map combinations. They are optional; the agent will assess alignment and identify gaps.</p>}
      {missingFiles.length > 0 && <p className="text-port-warning">Some reference files are missing on this instance. Restore or remove the missing images before building.</p>}
    </div>
    {refinement ? <div className="space-y-1 text-xs">
      <p className="font-medium">Starting model: {chosenBase?.spec?.name || refinement.caption || refinement.mediaKey}</p>
      {loading && <p>Loading saved avatar…</p>}
      {error && <ListLoadError what="saved avatar" error={error} onRetry={refetch} />}
      {!loading && !error && (!validParent || !ready(chosenBase)) && <p className="text-port-warning">The saved avatar is missing, changed, or no longer voice ready. Reload or restore this model to refine it.</p>}
      {chosenBase?.build.castReferenceBuild && <CastSurfaceResult quality={chosenBase.build.castReferenceBuild.quality} />}
      <p className="text-port-text-muted">This uses this exact saved model and the current references; any older reference lineage stays with the previous model. PortOS prepares a comparison grid of the current source views and selected model when native rendering is available. The agent also gets the original model and can restart from it if this one has surface damage. To branch from an earlier version, refine it from its own card. Results appear as a new candidate next to the existing one.</p>
    </div> : <div className="space-y-1">
      <label htmlFor={baseFieldId} className="block text-xs font-medium">Base MetaHuman</label>
      <select id={baseFieldId} className={inputClass} value={base} onChange={event => setBase(event.target.value)} disabled={loading || Boolean(error) || queuing}>
        <option value="">{loading ? 'Loading imported MetaHumans…' : 'Choose imported MetaHuman'}</option>
        {bases?.map(avatar => <option key={avatar.id} value={avatar.id} disabled={!ready(avatar)}>
          {avatar.spec?.name || avatar.id} · {ready(avatar) ? 'Voice ready' : 'Needs skeleton or speech controls'}
        </option>)}
      </select>
      {error && <ListLoadError what="imported MetaHumans" error={error} onRetry={refetch} />}
      {!loading && !error && !hasReadyBaseOption && <p className="text-xs text-port-warning">No voice-ready base available. <Link to="/3d/avatars" className="underline">Import a MetaHuman</Link> with its skeletal and facial controls first.</p>}
      {needsBaseSelection && <p className="text-xs text-port-warning">Select a voice-ready base MetaHuman above before queueing.</p>}
      {staleSelectedBase && <p className="text-xs text-port-warning">The previously selected base MetaHuman is no longer available or voice ready. Select another base above.</p>}
      {hasReadyBaseOption && <Link to="/3d/avatars" className="text-xs text-port-accent-text underline">Manage base avatars</Link>}
    </div>}
    <div className="space-y-1">
      <p className="text-xs font-medium">Run with</p>
      <ProviderModelSelector {...selectorProps} disabled={queuing} />
      {noProcessProviders && (
        <p className="text-xs text-port-warning">
          No enabled local process provider available. Enable a CLI or coding agent provider in <Link to="/ai/presets" className="underline">AI Providers</Link> before queueing.
        </p>
      )}
      {!picker.loading && !picker.error && picker.providers.length > 0 && <AgentBlenderReadiness key={picker.pin.provider ?? ''} provider={picker.pin.provider} disabled={queuing} />}
    </div>
    <div className="space-y-1">
      <label htmlFor={likenessId} className="block text-xs font-medium">Likeness target</label>
      <select id={likenessId} className={inputClass} value={likenessTarget} onChange={event => setLikenessTarget(event.target.value)} disabled={queuing}>
        {Object.entries(CAST_LIKENESS_TARGETS).map(([level, preset]) => <option key={level} value={level}>{preset.label}</option>)}
      </select>
      <p className="text-xs text-port-text-muted">The agent iterates within this run toward the selected target: landmark distance ≤ {formatPercent(target.landmarkTolerance * 100, { decimals: 1 })}, contour distance ≤ {formatPercent(target.contourTolerance * 100, { decimals: 1 })} of the visible face width (portrait/face) or body height (full body), with holdout and visual checks. These are residual goals, not an identity percentage. Higher precision may take longer; ambiguous or insufficient references can prevent verification. The report distinguishes a reached goal from a plateau or incomplete evidence.</p>
    </div>
    <div className="space-y-1">
      <label htmlFor={directionId} className="block text-xs font-medium">{refinement ? 'Refinement feedback (optional)' : 'Modeling direction (optional)'}</label>
      <LimitedTextarea id={directionId} rows={3} limit={DIRECTION_LIMIT} className={inputClass}
        value={direction} onChange={event => setDirection(event.target.value)} disabled={queuing}
        placeholder={refinement ? "What needs improvement, and which details should stay as they are?" : "Which wardrobe, expression or material details should the agent prioritize?"} />
    </div>
    <p className="text-xs text-port-text-muted">The agent uses the Cast's selected identity references and maps with local modeling tools; it works on local copies of the selected base and references, saves editable sources, tests a rigged GLB, and attaches a new model to Cast only when it passes the importer and retains working controls. MetaHuman assets are not for AI training. This does not activate a Voice Call avatar.</p>
    <div className="flex flex-wrap items-center gap-2">
      <button type="submit" className="port-btn port-btn-primary text-xs" disabled={!canQueue || queuing}>
        {queuing && <Loader2 size={13} aria-hidden="true" className="animate-spin" />}{refinement ? 'Queue refinement' : 'Queue MetaHuman modeling'}
      </button>
      {hasDraftContent && (
        <button type="button" className="port-btn port-btn-secondary text-xs" disabled={queuing} onClick={() => clearDraft({ resetPicker: true })}>
          Reset draft
        </button>
      )}
    </div>
    {!hasActiveTask && (queuing || isStagingBuild) && (
      <p className="text-xs text-port-text-muted">
        {queuing ? 'Queueing a modeling task for this Cast…' : 'A modeling task is currently being prepared for this Cast…'}
      </p>
    )}
    {hasActiveTask && (
      <p className="text-xs text-port-text-muted">
        A modeling task is already active for this Cast. Open it in Chief of Staff before queueing another.
      </p>
    )}
  </form>;
}

export default function CastMetaHumanBuild({ record, media, missingMedia, refinement, activeBuild, onActiveBuild, onRefreshActiveBuild, queuing, onQueueBuild, clearedDraft }) {
  const [open, setOpen] = useState(false);
  const [localActiveBuild, setLocalActiveBuild] = useState(null);
  const currentActiveBuild = activeBuild !== undefined ? activeBuild : localActiveBuild;
  const isStagingBuild = currentActiveBuild?.status === 'staging' && !currentActiveBuild?.taskId;
  const handleActiveBuild = useCallback((next) => {
    if (onActiveBuild) onActiveBuild(next);
    else setLocalActiveBuild(next);
  }, [onActiveBuild]);
  const handleRefreshActiveBuild = useCallback((reason) => {
    if (onRefreshActiveBuild) onRefreshActiveBuild();
    else if (reason !== 'conflict-staging') setLocalActiveBuild(prev => (prev?.taskId ? prev : null));
  }, [onRefreshActiveBuild]);
  const localQueue = useMetaHumanBuildQueue({
    recordId: onQueueBuild ? null : record?.id,
    onActiveBuild: handleActiveBuild,
    onRefreshActiveBuild: handleRefreshActiveBuild,
  });
  const currentQueuing = onQueueBuild ? Boolean(queuing) : localQueue.queuing;
  const handleQueueBuild = onQueueBuild || localQueue.queueBuild;
  const currentClearedDraft = onQueueBuild ? clearedDraft : localQueue.clearedDraft;
  const inputs = useMemo(() => catalogMetaHumanInputs(media), [media]);
  return <section className="space-y-2 rounded border border-port-border p-3" aria-label={refinement ? "MetaHuman refinement" : "MetaHuman modeling"}>
    <div className="flex flex-wrap gap-2 justify-between items-start">
      <div className="min-w-0">
        <h4 className="text-xs font-semibold text-port-text flex items-center gap-1"><Box size={13} aria-hidden="true" />{refinement ? 'Continue refining' : 'Build from a MetaHuman'}</h4>
        <p className="text-xs text-port-text-muted">{refinement ? 'Enhance this model without replacing it or changing its existing uses.' : "Customize an imported base with the Cast's identity and surface maps, for films and Voice Call."}</p>
      </div>
      <button type="button" className="port-btn port-btn-secondary text-xs" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {open ? 'Hide modeling settings' : refinement ? 'Refine with agent' : 'Create MetaHuman with agent'}
      </button>
    </div>
    {isStagingBuild && (
      <p
        role="status"
        className="text-xs rounded border px-2.5 py-1.5 border-port-border bg-port-bg text-port-text-muted"
      >
        {ACTIVE_STATUS_LABEL.staging} (staging). Waiting for Chief of Staff task to be queued.
      </p>
    )}
    {currentActiveBuild?.taskId && (
      <p
        role="status"
        className={`text-xs rounded border px-2.5 py-1.5 ${
          currentActiveBuild.status === 'blocked'
            ? 'border-port-warning/40 bg-port-warning/10 text-port-warning'
            : 'border-port-success/40 bg-port-success/10 text-port-success'
        }`}
      >
        {ACTIVE_STATUS_LABEL[currentActiveBuild.status] || 'Modeling agent active'}{currentActiveBuild.status ? ` (${currentActiveBuild.status})` : ''}.{' '}
        <Link to={`/cos/tasks?task=${encodeURIComponent(currentActiveBuild.taskId)}&source=user`} className="underline">
          Follow the task
        </Link>.
      </p>
    )}
    {open && <BuildForm record={record} inputs={inputs} missingMedia={missingMedia} activeBuild={currentActiveBuild}
      queuing={currentQueuing} onQueueBuild={handleQueueBuild} clearedDraft={currentClearedDraft} refinement={refinement} />}
  </section>;
}
