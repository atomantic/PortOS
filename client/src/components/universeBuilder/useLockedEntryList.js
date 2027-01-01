import { useEffect, useState } from 'react';
import { isTextOverLimit } from '../ui/LimitedTextarea.jsx';

export const ENTRY_LABEL_MAX = 120;

export function isEntryFormInvalid(label, prompt, promptLimit) {
  return !label.trim() || !prompt.trim() || isTextOverLimit(prompt, promptLimit);
}

export function getEntryRenderCount(entry) {
  return Array.isArray(entry?.imageRefs) ? entry.imageRefs.filter(Boolean).length : 0;
}

export function entryRequiresRemoveConfirm(entry) {
  return entry?.locked === true || getEntryRenderCount(entry) > 0;
}

/**
 * Shared locked-entry list CRUD and bulk-lock state for Universe Builder editors
 * (CompositeSheetsEditor and CategoryEditor).
 *
 * Preserves the locked-entry persistence contract:
 * - labels trimmed and sliced to 120 characters
 * - newly added entries stamped `locked: true`
 * - unlocks persist explicit `locked: false`
 * - edits preserve `id`, `locked`, `imageRefs`, and any other existing keys
 * - optional editor-specific fields are injected via callbacks so this hook
 *   stays decoupled from composite-board or category schemas
 */
export default function useLockedEntryList({
  entries = [],
  onChange,
  promptLimit,
  resetKey = undefined,
  getNewFields = null,
  onResetAdd = null,
  onStartEdit = null,
  getEditFields = null,
}) {
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [editIdx, setEditIdx] = useState(null);
  const [editLabel, setEditLabel] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [confirmRemoveIdx, setConfirmRemoveIdx] = useState(null);

  useEffect(() => {
    setConfirmRemoveIdx(null);
  }, [resetKey]);

  useEffect(() => {
    if (confirmRemoveIdx !== null && confirmRemoveIdx >= entries.length) {
      setConfirmRemoveIdx(null);
    }
  }, [confirmRemoveIdx, entries.length]);

  const addEntry = () => {
    const label = newLabel.trim();
    const prompt = newPrompt.trim();
    if (!label || !prompt || isTextOverLimit(newPrompt, promptLimit)) return;
    // Stamp `locked: true` up front so the in-draft row matches the
    // lock-by-default contract before the next save round-trips through
    // the server sanitizer — otherwise the bulk-toggle's locked-count gate
    // would treat freshly-added entries as unlocked.
    onChange([
      ...entries,
      {
        ...(getNewFields ? getNewFields() : null),
        label: label.slice(0, ENTRY_LABEL_MAX),
        prompt,
        locked: true,
      },
    ]);
    setNewLabel('');
    setNewPrompt('');
    setAdding(false);
    onResetAdd?.();
  };

  const cancelAdd = () => {
    setAdding(false);
    setNewLabel('');
    setNewPrompt('');
    onResetAdd?.();
  };

  const removeAt = (idx) => {
    if (idx < 0 || idx >= entries.length) return;
    if (entryRequiresRemoveConfirm(entries[idx])) {
      setConfirmRemoveIdx(idx);
      return;
    }
    setConfirmRemoveIdx(null);
    onChange(entries.filter((_, i) => i !== idx));
  };

  const confirmRemove = () => {
    if (confirmRemoveIdx === null || confirmRemoveIdx < 0 || confirmRemoveIdx >= entries.length) {
      setConfirmRemoveIdx(null);
      return;
    }
    const targetIdx = confirmRemoveIdx;
    setConfirmRemoveIdx(null);
    onChange(entries.filter((_, i) => i !== targetIdx));
  };

  const cancelRemove = () => setConfirmRemoveIdx(null);

  // Entries default to locked at the sanitizer (locked-by-default contract),
  // so an unlock must persist as explicit `false` — not as an absent key —
  // otherwise the next read would re-lock the entry the user just unlocked.
  const toggleLockAt = (idx) => onChange(entries.map((entry, i) => {
    if (i !== idx) return entry;
    return { ...entry, locked: !entry.locked };
  }));

  // Bulk lock/unlock everything in the list with the same explicit `false`
  // persistence contract.
  const setAllLocked = (nextLocked) =>
    onChange(entries.map((entry) => (entry?.locked === nextLocked ? entry : { ...entry, locked: nextLocked })));

  const startEdit = (idx, entry) => {
    setConfirmRemoveIdx(null);
    setEditIdx(idx);
    setEditLabel(entry?.label || '');
    setEditPrompt(entry?.prompt || '');
    onStartEdit?.(entry, idx);
  };

  const saveEdit = () => {
    if (editIdx === null || editIdx < 0 || editIdx >= entries.length) return;
    const label = editLabel.trim();
    const prompt = editPrompt.trim();
    if (!label || !prompt || isTextOverLimit(editPrompt, promptLimit)) return;
    const next = [...entries];
    // Preserve `id`, `locked`, `imageRefs`, and any unowned metadata so edits
    // never re-mint entry ids or drop accrued render history.
    next[editIdx] = {
      ...next[editIdx],
      ...(getEditFields ? getEditFields() : null),
      label: label.slice(0, ENTRY_LABEL_MAX),
      prompt,
    };
    onChange(next);
    setEditIdx(null);
  };

  const cancelEdit = () => setEditIdx(null);

  const lockedCount = entries.filter((entry) => entry?.locked === true).length;
  const allLocked = entries.length > 0 && lockedCount === entries.length;

  return {
    adding,
    setAdding,
    newLabel,
    setNewLabel,
    newPrompt,
    setNewPrompt,
    editIdx,
    setEditIdx,
    editLabel,
    setEditLabel,
    editPrompt,
    setEditPrompt,
    confirmRemoveIdx,
    lockedCount,
    allLocked,
    addEntry,
    cancelAdd,
    removeAt,
    confirmRemove,
    cancelRemove,
    toggleLockAt,
    setAllLocked,
    startEdit,
    saveEdit,
    cancelEdit,
  };
}
