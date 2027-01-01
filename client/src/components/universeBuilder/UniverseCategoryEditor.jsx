import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import {
  ArrowUpCircle, FolderTree, Loader2, Play, Plus,
  Sparkles, Trash2,
} from '../icons';
import useDismissablePopover from '../../hooks/useDismissablePopover';
import {
  TRUNK_BY_KIND,
  TRUNK_TABS,
  humanizeCategory,
} from '../../lib/universeBuilderShared';
import EntryCard from '../universe/EntryCard';
import EntryThumbSlot from '../universe/EntryThumbSlot';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import useLockedEntryList from './useLockedEntryList.js';
import {
  BulkLockButton,
  EntryRemoveConfirmRow,
  EntryRowActions,
  LockedEntryForm,
} from './LockedEntryPrimitives.jsx';

const VARIATION_PROMPT_LIMIT = 2000;

const GENERATE_PRESETS = [3, 5, 10];
const GENERATE_CUSTOM_MIN = 1;
const GENERATE_CUSTOM_MAX = 50;

export function CategoryEditor({
  category, variations, canRemove = false, onChange, onRemove,
  canRender = false, onRenderCategory = null, onRenderVariation = null,
  onGenerate = null,
  // `bucketKind` drives the promote-button UX: when `'other'` (or absent)
  // the picker opens to choose a trunk; otherwise we promote directly.
  // `canPromote` gates on universe-persisted (the action reads the saved record).
  canPromote = false, bucketKind = null, onPromote = null,
  // Only set by OtherTab — clicking opens a picker that retags the bucket's
  // `kind` to a canon trunk. Variations stay in place; bucket moves tabs.
  onAssignBucketKind = null,
  // Clicking the row's thumbnail opens the page-level MediaPreview lightbox
  // (same modal that the history / gallery uses). Receives the visible
  // filename so the modal lands on the exact ref the user saw, not a stale
  // primary that may have walked-back on a 404.
  onPreviewVariation = null,
  // Per-row render-pending plumbing — `pendingByEntryId[v.id]` returns the
  // in-flight jobId (or undefined). Completion / failure callbacks fire when
  // the row's MediaJobThumb settles.
  pendingByEntryId = {}, onJobCompleted = null, onJobFailed = null,
}) {
  const requiresTargetKind = !TRUNK_BY_KIND[bucketKind];
  const {
    adding, setAdding, newLabel, setNewLabel, newPrompt, setNewPrompt,
    editKey, editLabel, setEditLabel, editPrompt, setEditPrompt,
    confirmRemoveIdx, lockedCount, allLocked, getEntryKey,
    addEntry: addVariation, cancelAdd, removeAt, confirmRemove, cancelRemove,
    toggleLockAt, setAllLocked, startEdit, saveEdit, cancelEdit,
  } = useLockedEntryList({
    entries: variations,
    onChange,
    promptLimit: VARIATION_PROMPT_LIMIT,
    resetKey: category,
  });
  const [confirmRemoveCategoryKey, setConfirmRemoveCategoryKey] = useState(null);
  const confirmRemoveCategory = confirmRemoveCategoryKey !== null && confirmRemoveCategoryKey === category;
  const [genOpen, setGenOpen] = useState(false);
  const [genCustom, setGenCustom] = useState('');
  const [generating, setGenerating] = useState(false);
  const [promotingIdx, setPromotingIdx] = useState(null);
  const [pickerIdx, setPickerIdx] = useState(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const genWrapRef = useRef(null);
  const pickerWrapRef = useRef(null);
  const assignWrapRef = useRef(null);

  const genTriggerRef = useRef(null);
  const pickerTriggerRef = useRef(null);
  const assignTriggerRef = useRef(null);
  const removeCategoryBtnRef = useRef(null);

  useEffect(() => {
    if (confirmRemoveCategoryKey !== null && confirmRemoveCategoryKey !== category) {
      setConfirmRemoveCategoryKey(null);
    }
  }, [category, confirmRemoveCategoryKey]);

  useDismissablePopover(genOpen, () => setGenOpen(false), { triggerRef: genTriggerRef, ref: genWrapRef });
  useDismissablePopover(pickerIdx !== null, () => setPickerIdx(null), { triggerRef: pickerTriggerRef, ref: pickerWrapRef });
  useDismissablePopover(assignOpen, () => setAssignOpen(false), { triggerRef: assignTriggerRef, ref: assignWrapRef });

  const editorMountedRef = useMounted();
  const runPromote = async (idx, variation, opts) => {
    if (!onPromote) return;
    setPickerIdx(null);
    setPromotingIdx(idx);
    try {
      await onPromote(variation, opts);
    } finally {
      if (editorMountedRef.current) setPromotingIdx(null);
    }
  };

  const runGenerate = async (count) => {
    const n = Math.max(GENERATE_CUSTOM_MIN, Math.min(GENERATE_CUSTOM_MAX, parseInt(count, 10) || 0));
    if (!n || !onGenerate) return;
    setGenOpen(false);
    setGenerating(true);
    try {
      await onGenerate(n);
    } finally {
      setGenerating(false);
      setGenCustom('');
    }
  };

  const categoryLabel = humanizeCategory(category);
  const variationCountLabel = variations.length === 1 ? '1 variation' : `${variations.length} variations`;
  const categoryRemoveDescription = variations.length === 0
    ? 'This category has 0 variations.'
    : lockedCount > 0
      ? `${variationCountLabel} (${lockedCount} locked) will be removed.`
      : `${variationCountLabel} will be removed.`;

  return (
    <div className="bg-port-card border border-port-border rounded p-3">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-white capitalize">
          {categoryLabel}
          <span className="ml-2 text-xs text-gray-500">{variations.length}</span>
        </h3>
        <div className="flex items-center gap-2">
          {onRenderCategory && (
            <button
              onClick={onRenderCategory}
              disabled={!canRender || variations.length === 0}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-accent hover:bg-port-accent/20 disabled:opacity-30 disabled:cursor-not-allowed rounded"
              title={variations.length === 0 ? 'Add variations first' : 'Render this category'}
              aria-label="Render this category"
            >
              <Play size={14} />
            </button>
          )}
          {onAssignBucketKind && requiresTargetKind && (
            <div className="relative" ref={assignWrapRef}>
              <button
                ref={assignTriggerRef}
                onClick={() => setAssignOpen((v) => !v)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-accent hover:bg-port-accent/20 rounded"
                title="Move this bucket into a canon trunk (variations stay in place)"
                aria-label="Assign bucket to a canon trunk"
                aria-expanded={assignOpen}
              >
                <FolderTree size={14} />
              </button>
              {assignOpen && (
                // A named group of plain buttons, NOT role="menu" — no
                // arrow-key roving focus is implemented here, so the menu
                // contract would be a lie (#7265). Tab reaches every row.
                <div
                  role="group"
                  aria-label="Move bucket to trunk"
                  className="absolute right-0 top-full mt-1 z-20 w-44 bg-port-card border border-port-border rounded shadow-lg p-1 flex flex-col gap-0.5"
                >
                  <div className="px-2 pt-1 pb-1 text-[10px] uppercase tracking-wide text-gray-500">
                    Move bucket to trunk
                  </div>
                  {TRUNK_TABS.map((trunk) => {
                    const TrunkIcon = trunk.icon;
                    return (
                      <button
                        key={trunk.kind}
                        onClick={() => { setAssignOpen(false); onAssignBucketKind(trunk.kind); }}
                        className="text-left text-xs px-2 py-1.5 text-gray-200 hover:bg-port-accent/20 rounded flex items-center gap-2"
                      >
                        <TrunkIcon size={12} className="text-port-accent" /> {trunk.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {onGenerate && (
            <div className="relative" ref={genWrapRef}>
              <button
                ref={genTriggerRef}
                onClick={() => setGenOpen((v) => !v)}
                disabled={generating}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-accent hover:bg-port-accent/20 disabled:opacity-30 disabled:cursor-not-allowed rounded"
                title="Ask the LLM for more variations in this category"
                aria-label="Generate more variations"
                aria-expanded={genOpen}
              >
                {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              </button>
              {genOpen && (
                // NOT role="menu" (#7265): this popover owns a number input and
                // preset buttons, which a menu may not contain, and no arrow-key
                // roving focus is implemented. A named group tells the truth.
                <div
                  role="group"
                  aria-label="Generate more variations"
                  className="absolute right-0 top-full mt-1 z-20 w-44 bg-port-card border border-port-border rounded shadow-lg p-1 flex flex-col gap-0.5"
                >
                  {GENERATE_PRESETS.map((n) => (
                    <button
                      key={n}
                      onClick={() => runGenerate(n)}
                      className="text-left text-xs px-2 py-1.5 text-gray-200 hover:bg-port-accent/20 rounded"
                    >
                      Generate {n} more
                    </button>
                  ))}
                  <div className="border-t border-port-border my-1" />
                  <div className="flex items-center gap-1 px-1 pb-1">
                    <input
                      type="number"
                      min={GENERATE_CUSTOM_MIN}
                      max={GENERATE_CUSTOM_MAX}
                      value={genCustom}
                      onChange={(e) => setGenCustom(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') runGenerate(genCustom); }}
                      placeholder="Custom"
                      aria-label="Custom number to generate"
                      className="w-16 bg-port-bg border border-port-border rounded px-1.5 py-1 text-white text-xs focus:outline-hidden focus:border-port-accent"
                    />
                    <button
                      onClick={() => runGenerate(genCustom)}
                      disabled={!Number(genCustom) || Number(genCustom) < GENERATE_CUSTOM_MIN}
                      className="port-studio-btn port-btn-tint flex-1 text-xs px-2 py-1 disabled:opacity-30 disabled:cursor-not-allowed rounded"
                    >
                      Go
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {variations.length > 0 && (
            <BulkLockButton
              allLocked={allLocked}
              onToggle={() => setAllLocked(!allLocked)}
              itemPlural="variations"
              actionLabel="Expand / Generate"
            />
          )}
          <button
            type="button"
            onClick={() => setAdding((v) => !v)}
            className="port-btn port-btn-tint text-xs px-2 py-1 rounded flex items-center gap-1 min-h-[44px] pointer-fine:sm:min-h-0"
          >
            <Plus size={12} /> Add
          </button>
          {canRemove && (
            <>
              <span aria-hidden="true" className="h-5 w-px bg-port-border mx-0.5" />
              <button
                ref={removeCategoryBtnRef}
                type="button"
                onClick={() => {
                  cancelRemove();
                  setConfirmRemoveCategoryKey(category);
                }}
                className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded ${
                  confirmRemoveCategory
                    ? 'text-port-error bg-port-error/10'
                    : 'text-port-text-muted hover:text-port-error'
                }`}
                title="Remove category"
                aria-label="Remove category"
                aria-expanded={confirmRemoveCategory}
              >
                <Trash2 size={14} />
              </button>
            </>
          )}
        </div>
      </div>
      {canRemove && confirmRemoveCategory && (
        <InlineConfirmRow
          className="mb-2"
          tone="error"
          autoFocus
          dismissOnEscape
          returnFocusRef={removeCategoryBtnRef}
          question={`Remove category "${categoryLabel}"?`}
          description={categoryRemoveDescription}
          confirmText="Remove category"
          onConfirm={() => {
            const confirmedCategory = confirmRemoveCategoryKey;
            setConfirmRemoveCategoryKey(null);
            if (confirmedCategory !== category) return;
            onRemove?.();
          }}
          onCancel={() => setConfirmRemoveCategoryKey(null)}
        />
      )}
      {adding && (
        <LockedEntryForm
          variant="add"
          className="mb-2"
          label={newLabel}
          onLabelChange={setNewLabel}
          labelAriaLabel="New entry label"
          labelPlaceholder="Label (e.g. Crystalline canyon basin)"
          prompt={newPrompt}
          onPromptChange={setNewPrompt}
          promptAriaLabel="Prompt fragment"
          promptPlaceholder="Prompt fragment (subject only)"
          promptRows={2}
          promptLimit={VARIATION_PROMPT_LIMIT}
          onSave={addVariation}
          onCancel={cancelAdd}
        />
      )}
      {variations.length === 0 ? (
        <p className="text-xs text-gray-500">No variations yet — expand the starter prompt or add one manually.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 max-h-72 overflow-y-auto">
          {variations.map((v, idx) => {
            const entryKey = getEntryKey(v, idx);
            return (
              <VariationCard
                key={entryKey}
                variation={v}
                idx={idx}
                editMode={editKey === entryKey}
                editLabel={editLabel}
                editPrompt={editPrompt}
                setEditLabel={setEditLabel}
                setEditPrompt={setEditPrompt}
                saveEdit={saveEdit}
                cancelEdit={cancelEdit}
                startEdit={() => {
                  setConfirmRemoveCategoryKey(null);
                  startEdit(idx, v);
                }}
                toggleLock={() => toggleLockAt(idx)}
                remove={() => {
                  setConfirmRemoveCategoryKey(null);
                  removeAt(idx);
                }}
                confirmingRemove={confirmRemoveIdx === idx}
                confirmRemove={confirmRemove}
                cancelRemove={cancelRemove}
                onPromote={onPromote}
                canPromote={canPromote}
                requiresTargetKind={requiresTargetKind}
                promotingIdx={promotingIdx}
                pickerIdx={pickerIdx}
                setPickerIdx={setPickerIdx}
                pickerWrapRef={pickerWrapRef}
                pickerTriggerRef={pickerTriggerRef}
                runPromote={runPromote}
                onRenderVariation={onRenderVariation}
                canRender={canRender}
                onPreviewVariation={onPreviewVariation}
                inFlightJobId={pendingByEntryId[v.id] || null}
                onJobCompleted={onJobCompleted}
                onJobFailed={onJobFailed}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

// Renders through `EntryCard` so the locked accent + layout stay in
// lock-step with `CanonCard`.
function VariationCard({
  variation: v, idx, editMode,
  editLabel, editPrompt, setEditLabel, setEditPrompt,
  saveEdit, cancelEdit, startEdit, toggleLock, remove,
  confirmingRemove = false, confirmRemove = null, cancelRemove = null,
  onPromote, canPromote, requiresTargetKind, promotingIdx,
  pickerIdx, setPickerIdx, pickerWrapRef, pickerTriggerRef, runPromote,
  onRenderVariation, canRender,
  onPreviewVariation = null,
  inFlightJobId = null, onJobCompleted = null, onJobFailed = null,
}) {
  const locked = !!v.locked;
  const removeBtnRef = useRef(null);
  // Hooks MUST run unconditionally and in stable order — calling them after
  // the editMode early-return below would change the hook count between
  // display ↔ edit toggles and crash React with "Rendered more hooks than
  // during the previous render".
  //
  // Delegate job settlement through EntryThumbSlot's own MediaJobThumb
  // subscription so VariationCard opens a single useMediaJobProgress
  // subscription across both edit and display modes. Keep latest parent
  // callbacks in refs so fresh inline arrows (e.g. from UniverseTrunkPanels)
  // never churn callback identity, and fence terminal settlement once per
  // inFlightJobId so React StrictMode replays or parent re-renders cannot
  // emit duplicate callbacks.
  const onJobCompletedRef = useRef(onJobCompleted);
  const onJobFailedRef = useRef(onJobFailed);
  onJobCompletedRef.current = onJobCompleted;
  onJobFailedRef.current = onJobFailed;

  const settledJobIdRef = useRef(null);
  useEffect(() => {
    if (!inFlightJobId) settledJobIdRef.current = null;
  }, [inFlightJobId]);

  const handleComplete = useCallback(
    (filename) => {
      if (!filename || !inFlightJobId || settledJobIdRef.current === inFlightJobId) return;
      settledJobIdRef.current = inFlightJobId;
      onJobCompletedRef.current?.(v.id, filename, inFlightJobId);
    },
    [v.id, inFlightJobId],
  );
  const handleTerminalStatus = useCallback(
    (status, error) => {
      if (!inFlightJobId || settledJobIdRef.current === inFlightJobId) return;
      settledJobIdRef.current = inFlightJobId;
      onJobFailedRef.current?.(v.id, error || status, inFlightJobId);
    },
    [v.id, inFlightJobId],
  );

  // Thumbnail slot is three-state (pending / empty / completed) — see
  // `EntryThumbSlot`. In edit mode, only keep `EntryThumbSlot` mounted while
  // an in-flight job exists so `MediaJobThumb` retains its single
  // `useMediaJobProgress` subscription across display ↔ edit toggles without
  // exposing idle render/preview actions against the unsaved draft. When no
  // job is pending, omit the thumbnail in edit mode to preserve the actionless
  // edit state and prevent launching a render with the old persisted prompt.
  const renders = Array.isArray(v.imageRefs) ? v.imageRefs : [];
  const thumbnail = !editMode || inFlightJobId ? (
    <EntryThumbSlot
      inFlightJobId={inFlightJobId}
      imageRefs={renders}
      alt={`${v.label} render`}
      canRender={!editMode && !!onRenderVariation && canRender}
      disabledHint="Save the world and configure a render backend to enable"
      onRender={!editMode && onRenderVariation ? () => onRenderVariation(v) : null}
      onPreview={!editMode ? (onPreviewVariation || null) : null}
      onComplete={handleComplete}
      onTerminalStatus={handleTerminalStatus}
    />
  ) : null;

  if (editMode) {
    return (
      <EntryCard
        locked={locked}
        thumbnail={thumbnail}
        body={(
          <LockedEntryForm
            variant="edit"
            label={editLabel}
            onLabelChange={setEditLabel}
            labelAriaLabel="Entry label"
            prompt={editPrompt}
            onPromptChange={setEditPrompt}
            promptAriaLabel="Prompt fragment"
            promptRows={3}
            promptLimit={VARIATION_PROMPT_LIMIT}
            onSave={saveEdit}
            onCancel={cancelEdit}
          />
        )}
      />
    );
  }

  const promoteTitle = !canPromote
    ? 'Save the universe first to enable promote'
    : requiresTargetKind
      ? 'Promote to canon — pick a trunk'
      : 'Promote to canon — LLM expands this variation into a full canon entry';

  const title = <div className="min-w-0 text-sm text-white font-medium break-words">{v.label}</div>;
  const body = <div className="text-xs text-gray-400 line-clamp-2 mt-1">{v.prompt}</div>;
  const promoteAction = onPromote ? (
    <div className="relative" ref={pickerIdx === idx ? pickerWrapRef : null}>
      <button
        ref={pickerIdx === idx ? pickerTriggerRef : null}
        onClick={() => {
          if (requiresTargetKind) {
            setPickerIdx(pickerIdx === idx ? null : idx);
            return;
          }
          runPromote(idx, v);
        }}
        disabled={!canPromote || promotingIdx !== null}
        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-success disabled:opacity-30 disabled:cursor-not-allowed rounded"
        title={promoteTitle} aria-label={promoteTitle}
        aria-expanded={requiresTargetKind ? pickerIdx === idx : undefined}
      >
        {promotingIdx === idx
          ? <Loader2 size={14} className="animate-spin" />
          : <ArrowUpCircle size={14} />}
      </button>
      {pickerIdx === idx && requiresTargetKind && (
        // Plain named group, not role="menu" — same reasoning as the
        // assign/generate popovers above (#7265).
        <div
          role="group"
          aria-label="Promote to canon as…"
          className="absolute right-0 top-full mt-1 z-20 w-44 bg-port-card border border-port-border rounded shadow-lg p-1 flex flex-col gap-0.5"
        >
          <div className="px-2 pt-1 pb-1 text-[10px] uppercase tracking-wide text-gray-500">
            Promote to canon as…
          </div>
          {TRUNK_TABS.map((trunk) => (
            <button
              key={trunk.kind}
              onClick={() => runPromote(idx, v, { targetKind: trunk.kind })}
              className="text-left text-xs px-2 py-1.5 text-gray-200 hover:bg-port-success/20 rounded"
            >
              {trunk.label}
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null;
  const actions = (
    <EntryRowActions
      leadingActions={promoteAction}
      onRender={onRenderVariation ? () => onRenderVariation(v) : null}
      canRender={canRender}
      renderButtonLabel="Generate image"
      itemLabel="variation"
      locked={locked}
      imageRefs={renders}
      confirmingRemove={confirmingRemove}
      removeButtonRef={removeBtnRef}
      onToggleLock={toggleLock}
      onStartEdit={startEdit}
      onRemove={remove}
    />
  );
  const footer = confirmingRemove ? (
    <EntryRemoveConfirmRow
      entry={v}
      itemLabel="variation"
      returnFocusRef={removeBtnRef}
      onConfirm={confirmRemove}
      onCancel={cancelRemove}
    />
  ) : null;

  return <EntryCard locked={locked} thumbnail={thumbnail} title={title} body={body} actions={actions} footer={footer} />;
}
