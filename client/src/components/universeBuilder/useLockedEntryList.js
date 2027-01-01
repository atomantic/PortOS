import { useCallback, useEffect, useRef, useState } from 'react';
import { getAdoptedEntrySource } from '../../lib/universeBuilderShared';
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

function getEntryId(entry) {
  if (typeof entry?.id === 'string') {
    return entry.id.trim() ? entry.id : null;
  }
  if (typeof entry?.id === 'number' && Number.isFinite(entry.id)) {
    return entry.id;
  }
  return null;
}

function createConfirmRemoveTarget(entry, resetKey) {
  const id = getEntryId(entry);
  if (id !== null) {
    return { kind: 'id', id, resetKey };
  }
  return { kind: 'ref', entry, resetKey };
}

function resolveConfirmRemoveIdx(entries, target, resetKey) {
  if (!target || !Array.isArray(entries) || !Object.is(target.resetKey, resetKey)) {
    return null;
  }

  let matchIdx = null;
  if (target.kind === 'id') {
    for (let i = 0; i < entries.length; i += 1) {
      if (getEntryId(entries[i]) === target.id) {
        if (matchIdx !== null) return null;
        matchIdx = i;
      }
    }
    return matchIdx;
  }

  if (target.kind === 'ref') {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i] === target.entry) {
        if (matchIdx !== null) return null;
        matchIdx = i;
      }
    }
    return matchIdx;
  }

  return null;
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
 *
 * Edit state and row identity are keyed by stable entry identity (`entry.id`
 * when persisted, or a non-mutating WeakMap-backed local key for freshly added
 * unsaved entries) so removing sibling rows never shifts an active edit onto
 * another entry and never pollutes serialized payloads or dirty baselines.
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
  const [editKey, setEditKey] = useState(null);
  const [editLabel, setEditLabel] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState(null);

  const confirmRemoveIdx = resolveConfirmRemoveIdx(entries, confirmRemoveTarget, resetKey);

  useEffect(() => {
    if (confirmRemoveTarget !== null && confirmRemoveIdx === null) {
      setConfirmRemoveTarget(null);
    }
  }, [confirmRemoveTarget, confirmRemoveIdx]);

  // Stable client-only fallback identity for unsaved entries that do not yet
  // have a server-assigned `id`. Kept out-of-band in a WeakMap so we never
  // mutate entry objects or leak synthetic keys into API payloads / dirty
  // snapshots, staying compatible with `adoptServerEntryIds`.
  const fallbackKeysRef = useRef(new WeakMap());
  const nextFallbackKeyRef = useRef(0);
  // Maps a server-assigned or migrated `entry.id` back to the stable identity
  // key the record already held before `adoptServerEntryIds` replaced it, so
  // active inline edits and row keys survive ID adoption (and subsequent
  // clones/refreshes carrying that adopted id) without matching by index/label.
  const idAliasesRef = useRef(new Map());

  const resolveAdoptedKey = useCallback((entry) => {
    const visited = new Set();
    const chain = [];
    let cursor = entry;
    let deepestSourceIdKey = null;
    while (cursor && typeof cursor === 'object' && !visited.has(cursor)) {
      visited.add(cursor);
      const source = getAdoptedEntrySource(cursor);
      if (!source) break;
      chain.push(cursor);
      const existingFallback = fallbackKeysRef.current.get(source);
      if (existingFallback) {
        for (const node of chain) {
          if (node.id) idAliasesRef.current.set(node.id, existingFallback);
        }
        return existingFallback;
      }
      if (source.id) {
        deepestSourceIdKey = idAliasesRef.current.get(source.id) || `id:${source.id}`;
      }
      cursor = source;
    }
    if (deepestSourceIdKey) {
      for (const node of chain) {
        if (node.id) idAliasesRef.current.set(node.id, deepestSourceIdKey);
      }
      return deepestSourceIdKey;
    }
    return null;
  }, []);

  const getEntryKey = useCallback((entry, fallbackIdx = 0) => {
    if (entry?.id) {
      const aliased = idAliasesRef.current.get(entry.id);
      if (aliased) return aliased;
      const adoptedKey = resolveAdoptedKey(entry);
      if (adoptedKey) return adoptedKey;
      return `id:${entry.id}`;
    }
    if (entry && typeof entry === 'object') {
      let key = fallbackKeysRef.current.get(entry);
      if (!key) {
        nextFallbackKeyRef.current += 1;
        key = `local:${nextFallbackKeyRef.current}`;
        fallbackKeysRef.current.set(entry, key);
      }
      return key;
    }
    return `idx:${fallbackIdx}`;
  }, [resolveAdoptedKey]);

  const copyFallbackKey = useCallback((fromEntry, toEntry) => {
    if (!fromEntry || !toEntry || typeof fromEntry !== 'object' || typeof toEntry !== 'object') return;
    if (fromEntry.id || toEntry.id) return;
    const key = getEntryKey(fromEntry);
    fallbackKeysRef.current.set(toEntry, key);
  }, [getEntryKey]);

  const resolvedEditIdx = editKey === null
    ? -1
    : entries.findIndex((entry, idx) => getEntryKey(entry, idx) === editKey);
  const editIdx = resolvedEditIdx >= 0 ? resolvedEditIdx : null;

  useEffect(() => {
    if (editKey !== null && resolvedEditIdx === -1) {
      setEditKey(null);
    }
  }, [editKey, resolvedEditIdx]);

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

  const clearEditIfTarget = (idx) => {
    const target = entries[idx];
    if (editKey !== null && target !== undefined && getEntryKey(target, idx) === editKey) {
      setEditKey(null);
    }
  };

  const removeAt = (idx) => {
    if (idx < 0 || idx >= entries.length) return;
    if (entryRequiresRemoveConfirm(entries[idx])) {
      const target = createConfirmRemoveTarget(entries[idx], resetKey);
      if (resolveConfirmRemoveIdx(entries, target, resetKey) === null) {
        setConfirmRemoveTarget(null);
        return;
      }
      setConfirmRemoveTarget(target);
      return;
    }
    setConfirmRemoveTarget(null);
    clearEditIfTarget(idx);
    onChange(entries.filter((_, i) => i !== idx));
  };

  const confirmRemove = () => {
    const targetIdx = resolveConfirmRemoveIdx(entries, confirmRemoveTarget, resetKey);
    setConfirmRemoveTarget(null);
    if (targetIdx === null) return;
    clearEditIfTarget(targetIdx);
    onChange(entries.filter((_, i) => i !== targetIdx));
  };

  const cancelRemove = () => setConfirmRemoveTarget(null);

  // Entries default to locked at the sanitizer (locked-by-default contract),
  // so an unlock must persist as explicit `false` — not as an absent key —
  // otherwise the next read would re-lock the entry the user just unlocked.
  const toggleLockAt = (idx) => onChange(entries.map((entry, i) => {
    if (i !== idx) return entry;
    const updated = { ...entry, locked: !entry.locked };
    copyFallbackKey(entry, updated);
    return updated;
  }));

  // Bulk lock/unlock everything in the list with the same explicit `false`
  // persistence contract.
  const setAllLocked = (nextLocked) =>
    onChange(entries.map((entry) => {
      if (entry?.locked === nextLocked) return entry;
      const updated = { ...entry, locked: nextLocked };
      copyFallbackKey(entry, updated);
      return updated;
    }));

  const startEdit = (idx, entry = entries[idx]) => {
    setConfirmRemoveTarget(null);
    setEditKey(getEntryKey(entry, idx));
    setEditLabel(entry?.label || '');
    setEditPrompt(entry?.prompt || '');
    onStartEdit?.(entry, idx);
  };

  const saveEdit = () => {
    if (resolvedEditIdx < 0 || resolvedEditIdx >= entries.length) return;
    const label = editLabel.trim();
    const prompt = editPrompt.trim();
    if (!label || !prompt || isTextOverLimit(editPrompt, promptLimit)) return;
    const next = [...entries];
    const current = next[resolvedEditIdx];
    // Preserve `id`, `locked`, `imageRefs`, and any unowned metadata so edits
    // never re-mint entry ids or drop accrued render history.
    const updated = {
      ...current,
      ...(getEditFields ? getEditFields() : null),
      label: label.slice(0, ENTRY_LABEL_MAX),
      prompt,
    };
    copyFallbackKey(current, updated);
    next[resolvedEditIdx] = updated;
    onChange(next);
    setEditKey(null);
  };

  const cancelEdit = () => setEditKey(null);

  const lockedCount = entries.filter((entry) => entry?.locked === true).length;
  const allLocked = entries.length > 0 && lockedCount === entries.length;

  return {
    adding,
    setAdding,
    newLabel,
    setNewLabel,
    newPrompt,
    setNewPrompt,
    editKey,
    setEditKey,
    editIdx,
    editLabel,
    setEditLabel,
    editPrompt,
    setEditPrompt,
    confirmRemoveIdx,
    lockedCount,
    allLocked,
    getEntryKey,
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
