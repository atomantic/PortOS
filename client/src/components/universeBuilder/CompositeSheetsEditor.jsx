import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus } from '../icons';
import { COMPOSITE_PROMPT_MAX } from '../../services/apiUniverseBuilder.js';
import { COMPOSITE_BOARD_KINDS, compositeKindLabel } from '../../lib/universeBuilderShared';
import EntryCard from '../universe/EntryCard';
import EntryThumbSlot from '../universe/EntryThumbSlot';
import useLockedEntryList from './useLockedEntryList.js';
import {
  BulkLockButton,
  EntryRemoveConfirmRow,
  EntryRowActions,
  LockedEntryForm,
} from './LockedEntryPrimitives.jsx';

// Composite-boards editor for the Universe Builder Composites tab. Add / edit /
// remove reference sheets + world-pitch posters, with per-board + bulk lock
// toggles (locked boards survive AI Expand). Extracted from UniverseBuilder.jsx
// (#2374). Pure presentational — `onChange(nextSheets)` owns persistence.
export default function CompositeSheetsEditor({
  sheets, onChange, canRender = false, onRender = null,
  resetKey = undefined,
  // Clicking a board's thumbnail opens the page-level MediaPreview lightbox,
  // same as variation / canon rows. Receives the visible filename.
  onPreview = null,
  // Per-row render-pending plumbing, mirroring the variation grid.
  // `pendingByEntryId[sheet.id]` is the in-flight jobId (or undefined).
  // `onJobSettled(sheetId, filename | null, jobId)` fires when that job reaches
  // a terminal state, so the parent can append the new filename to the board's
  // imageRefs[] and clear the pending entry — a failure/cancel yields no
  // filename and settles with `null`, which is the same clear either way.
  // `onJobFailed(sheetId, 'failed' | 'canceled')` fires after it, only on a
  // terminal failure, so the parent can report a failed render without having
  // to tell one apart from a user-initiated cancel.
  pendingByEntryId = {}, onJobSettled = null, onJobFailed = null,
}) {
  const [newKind, setNewKind] = useState('reference_sheet');
  const [editKind, setEditKind] = useState('reference_sheet');

  const {
    adding, setAdding, newLabel, setNewLabel, newPrompt, setNewPrompt,
    editKey, editLabel, setEditLabel, editPrompt, setEditPrompt,
    confirmRemoveIdx, allLocked: allSheetsLocked, getEntryKey,
    addEntry: addSheet, cancelAdd, removeAt, confirmRemove, cancelRemove,
    toggleLockAt, setAllLocked: setAllSheetsLocked, startEdit, saveEdit, cancelEdit,
  } = useLockedEntryList({
    entries: sheets,
    onChange,
    promptLimit: COMPOSITE_PROMPT_MAX,
    resetKey,
    getNewFields: () => ({ kind: newKind }),
    onResetAdd: () => setNewKind('reference_sheet'),
    onStartEdit: (sheet) => setEditKind(sheet?.kind || 'reference_sheet'),
    getEditFields: () => ({ kind: editKind }),
  });

  return (
    <section className="bg-port-card border border-port-border rounded p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">
          Composite boards
          <span className="ml-2 text-xs text-gray-500">{sheets.length}</span>
        </h2>
        <div className="flex items-center gap-1">
          {sheets.length > 0 && (
            <BulkLockButton
              allLocked={allSheetsLocked}
              onToggle={() => setAllSheetsLocked(!allSheetsLocked)}
              itemPlural="composite boards"
              actionLabel="Expand"
            />
          )}
          <button
            onClick={() => setAdding((v) => !v)}
            className="port-btn port-btn-tint text-xs px-2 py-1 rounded flex items-center gap-1 min-h-[40px] sm:min-h-0"
          >
            <Plus size={12} /> Add
          </button>
        </div>
      </div>
      {adding && (
        <LockedEntryForm
          variant="add"
          extraFields={(
            <select
              aria-label="Sheet kind"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value)}
              className="bg-port-card border border-port-border rounded px-2 py-1 text-white text-sm min-h-[40px]"
            >
              {COMPOSITE_BOARD_KINDS.map((kind) => (
                <option key={kind.value} value={kind.value}>{kind.label}</option>
              ))}
            </select>
          )}
          label={newLabel}
          onLabelChange={setNewLabel}
          labelAriaLabel="New board label"
          labelPlaceholder={newKind === 'world_pitch_poster' ? 'World summary concept pitch poster' : 'Gas-Giant Drifters costume sheet'}
          prompt={newPrompt}
          onPromptChange={setNewPrompt}
          promptAriaLabel="Sheet prompt"
          promptPlaceholder={newKind === 'world_pitch_poster'
            ? 'Create a cinematic world summary concept pitch poster with a hero panorama, inset environments, cultures, creatures, visual language, palette, materials, and theme icons...'
            : 'Create a clean illustrated costume reference sheet...'}
          promptRows={6}
          promptLimit={COMPOSITE_PROMPT_MAX}
          onSave={addSheet}
          onCancel={cancelAdd}
        />
      )}
      {sheets.length === 0 ? (
        <p className="text-xs text-gray-500">No composite boards yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 max-h-96 overflow-y-auto">
          {sheets.map((sheet, idx) => {
            const entryKey = getEntryKey(sheet, idx);
            return (
              <SheetRow
                key={entryKey}
                sheet={sheet}
                editMode={editKey === entryKey}
                editKind={editKind}
                setEditKind={setEditKind}
                editLabel={editLabel}
                setEditLabel={setEditLabel}
                editPrompt={editPrompt}
                setEditPrompt={setEditPrompt}
                saveEdit={saveEdit}
                cancelEdit={cancelEdit}
                canRender={canRender}
                onRender={onRender ? () => onRender(sheet) : null}
                onPreview={onPreview}
                inFlightJobId={pendingByEntryId?.[sheet.id] || null}
                onJobSettled={onJobSettled}
                onJobFailed={onJobFailed}
                onToggleLock={() => toggleLockAt(idx)}
                onStartEdit={() => startEdit(idx, sheet)}
                onRemove={() => removeAt(idx)}
                confirmingRemove={confirmRemoveIdx === idx}
                onConfirmRemove={confirmRemove}
                onCancelRemove={cancelRemove}
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}

// Row for one composite board. Renders through `EntryCard` for the same
// reason VariationCard and CanonCard do — the locked-accent border and the
// thumbnail / title / body / actions slot layout stay in lock-step across every
// universe surface instead of drifting per editor. Stays mounted across display
// and edit modes so an in-flight render's `EntryThumbSlot` subscription never
// unmounts while the user edits the board.
function SheetRow({
  sheet, editMode,
  editKind, setEditKind, editLabel, setEditLabel, editPrompt, setEditPrompt,
  saveEdit, cancelEdit,
  canRender, onRender, onPreview,
  inFlightJobId, onJobSettled, onJobFailed,
  onToggleLock, onStartEdit, onRemove,
  confirmingRemove = false, onConfirmRemove = null, onCancelRemove = null,
}) {
  const locked = !!sheet.locked;
  const removeBtnRef = useRef(null);
  // Hooks MUST run unconditionally and in stable order across display ↔ edit
  // toggles. Keep latest parent callbacks in refs so fresh inline arrows never
  // churn callback identity, and fence terminal settlement once per
  // inFlightJobId so React StrictMode replays or parent re-renders cannot
  // emit duplicate callbacks. Separate settle/fail fences allow terminal
  // failures to invoke `onJobSettled(id, null, jobId)` followed by
  // `onJobFailed(id, status)` for the same jobId while still firing each once.
  const onJobSettledRef = useRef(onJobSettled);
  const onJobFailedRef = useRef(onJobFailed);
  onJobSettledRef.current = onJobSettled;
  onJobFailedRef.current = onJobFailed;

  const settledJobIdRef = useRef(null);
  const failedJobIdRef = useRef(null);
  useEffect(() => {
    if (!inFlightJobId) {
      settledJobIdRef.current = null;
      failedJobIdRef.current = null;
    }
  }, [inFlightJobId]);
  const handleSettled = useCallback(
    (filename) => {
      if (!inFlightJobId || settledJobIdRef.current === inFlightJobId) return;
      settledJobIdRef.current = inFlightJobId;
      onJobSettledRef.current?.(sheet.id, filename, inFlightJobId);
    },
    [sheet.id, inFlightJobId],
  );
  const handleFailed = useCallback(
    (status) => {
      if (!inFlightJobId || failedJobIdRef.current === inFlightJobId) return;
      failedJobIdRef.current = inFlightJobId;
      onJobFailedRef.current?.(sheet.id, status);
    },
    [sheet.id, inFlightJobId],
  );

  // Three-state thumbnail (pending spinner / rendered image / empty placeholder
  // with a one-click render button), matching VariationCard: in edit mode, only
  // keep `EntryThumbSlot` mounted while an in-flight job exists so
  // `MediaJobThumb` retains its single `useMediaJobProgress` subscription across
  // display ↔ edit toggles without exposing idle render/preview actions against
  // the unsaved draft. When no job is pending, omit the thumbnail in edit mode
  // to keep the edit form compact and actionless.
  const renders = Array.isArray(sheet.imageRefs) ? sheet.imageRefs : [];
  const thumbnail = !editMode || inFlightJobId ? (
    <EntryThumbSlot
      inFlightJobId={inFlightJobId}
      imageRefs={renders}
      alt={`${sheet.label} render`}
      canRender={!editMode && !!onRender && canRender}
      disabledHint="Save the world and configure a render backend to enable"
      onRender={!editMode ? onRender : null}
      onPreview={!editMode ? onPreview : null}
      onComplete={handleSettled}
      onTerminalStatus={handleFailed}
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
            extraFields={(
              <select
                aria-label="Sheet kind"
                value={editKind}
                onChange={(e) => setEditKind(e.target.value)}
                className="bg-port-card border border-port-border rounded px-2 py-1 text-white text-sm min-h-[40px]"
              >
                {COMPOSITE_BOARD_KINDS.map((kind) => (
                  <option key={kind.value} value={kind.value}>{kind.label}</option>
                ))}
              </select>
            )}
            label={editLabel}
            onLabelChange={setEditLabel}
            labelAriaLabel="Board label"
            prompt={editPrompt}
            onPromptChange={setEditPrompt}
            promptAriaLabel="Sheet prompt"
            promptRows={8}
            promptLimit={COMPOSITE_PROMPT_MAX}
            onSave={saveEdit}
            onCancel={cancelEdit}
          />
        )}
      />
    );
  }

  const title = (
    <div className="flex items-center gap-2 flex-wrap">
      <div className="min-w-0 text-sm text-white font-medium break-words">{sheet.label}</div>
      <span className="shrink-0 text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-port-accent/10 text-port-accent border border-port-accent/20">
        {compositeKindLabel(sheet.kind)}
      </span>
    </div>
  );
  const body = <div className="text-xs text-gray-400 line-clamp-3">{sheet.prompt}</div>;
  const actions = (
    <EntryRowActions
      onRender={onRender}
      canRender={canRender}
      itemLabel="board"
      locked={locked}
      imageRefs={renders}
      confirmingRemove={confirmingRemove}
      removeButtonRef={removeBtnRef}
      onToggleLock={onToggleLock}
      onStartEdit={onStartEdit}
      onRemove={onRemove}
    />
  );
  const footer = confirmingRemove ? (
    <EntryRemoveConfirmRow
      entry={sheet}
      itemLabel="board"
      returnFocusRef={removeBtnRef}
      onConfirm={onConfirmRemove}
      onCancel={onCancelRemove}
    />
  ) : null;
  return <EntryCard locked={locked} thumbnail={thumbnail} title={title} body={body} actions={actions} footer={footer} />;
}
