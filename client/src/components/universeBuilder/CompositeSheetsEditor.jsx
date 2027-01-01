import { useCallback, useRef, useState } from 'react';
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
    editIdx, editLabel, setEditLabel, editPrompt, setEditPrompt,
    confirmRemoveIdx, allLocked: allSheetsLocked,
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
          {sheets.map((sheet, idx) => (
            editIdx === idx ? (
              <EntryCard
                key={`${sheet.label}-${idx}`}
                locked={!!sheet.locked}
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
            ) : (
              <SheetRow
                key={`${sheet.label}-${idx}`}
                sheet={sheet}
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
            )
          ))}
        </ul>
      )}
    </section>
  );
}

// Display row for one composite board. Renders through `EntryCard` for the same
// reason VariationCard and CanonCard do — the locked-accent border and the
// thumbnail / title / body / actions slot layout stay in lock-step across every
// universe surface instead of drifting per editor.
function SheetRow({
  sheet, canRender, onRender, onPreview,
  inFlightJobId, onJobSettled, onJobFailed,
  onToggleLock, onStartEdit, onRemove,
  confirmingRemove = false, onConfirmRemove = null, onCancelRemove = null,
}) {
  const removeBtnRef = useRef(null);
  const renders = Array.isArray(sheet.imageRefs) ? sheet.imageRefs : [];
  // `onComplete` is EntryThumbSlot's own settle bridge — it fires with the
  // rendered filename, or with `null` on a terminal failure/cancel — so the row
  // needs no second `useMediaJobProgress` subscription against a jobId the slot
  // is already watching. `inFlightJobId` rides in from the closure because the
  // parent shifts exactly that jobId out of the board's pending queue.
  //
  // The identity MUST be stable: MediaJobThumb fires its `onFilename` effect on
  // `[effectiveFilename, onFilename]`, so a fresh arrow per render would settle
  // the same job again on every page re-render (every keystroke in the builder
  // draft) — each one a full listImageGallery() refetch — instead of once when
  // the job lands.
  const handleSettled = useCallback(
    (filename) => onJobSettled?.(sheet.id, filename, inFlightJobId),
    [onJobSettled, sheet.id, inFlightJobId],
  );
  const handleFailed = useCallback(
    (status) => onJobFailed?.(sheet.id, status),
    [onJobFailed, sheet.id],
  );
  // Three-state thumbnail (pending spinner / rendered image / empty placeholder
  // with a one-click render button), matching the variation + canon rows so a
  // rendered board reads the same way its characters / places / objects do.
  const thumbnail = (
    <EntryThumbSlot
      inFlightJobId={inFlightJobId}
      imageRefs={renders}
      alt={`${sheet.label} render`}
      canRender={canRender}
      disabledHint="Save the world and configure a render backend to enable"
      onRender={onRender}
      onPreview={onPreview}
      onComplete={handleSettled}
      onTerminalStatus={handleFailed}
    />
  );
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
      locked={!!sheet.locked}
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
  return <EntryCard locked={!!sheet.locked} thumbnail={thumbnail} title={title} body={body} actions={actions} footer={footer} />;
}
