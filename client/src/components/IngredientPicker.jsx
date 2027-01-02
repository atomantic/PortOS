/**
 * IngredientPicker — modal for attaching catalog ingredients to a parent
 * record (universe, series, issue, writers-room).
 *
 * Built on top of the shared `ui/Modal` chrome so Esc / backdrop / portal
 * stacking match every other modal in the app. The search, filter and rows are
 * `catalog/CatalogPickerList`.
 *
 * Props:
 *   open         — visibility flag.
 *   onClose      — fires on Esc, backdrop click, or the X button.
 *   onSelect     — fires with the chosen ingredient when `multi` is false,
 *                  or with an array of chosen ingredients when `multi` is
 *                  true (user hit "Add Selected").
 *   type         — optional `'character' | 'place' | ...` to scope the search.
 *   types        — optional; several types to offer instead of one.
 *   multi        — checkbox-mode toggle; defaults to single-click select.
 *   maxSelected  — optional; how many may be checked at once in `multi` mode.
 *   excludeIds   — ids to hide from the result list (already-attached set).
 *   preferUniverseId — optional; that universe's Catalog entries are listed first (a film's linked universe).
 *   refKind/refId — currently unused by this component, but accepted so
 *                   callers can wire up an "Already attached" section without
 *                   the API surface changing later.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import { Plus, X, Sparkles } from './icons';
import Modal from './ui/Modal';
import { ingredientPath } from '../lib/creativeLibraries';
import CatalogPickerList from './catalog/CatalogPickerList';

export default function IngredientPicker({
  open,
  onClose,
  onSelect,
  type,
  types,
  multi = false,
  maxSelected = Number.POSITIVE_INFINITY,
  excludeIds = [],
  preferUniverseId = null,
}) {
  // Holds the ticked records, not only ids: a new search drops the earlier rows from the list.
  const [selected, setSelected] = useState(() => new Map());

  // Single-shot pickers never inherit yesterday's checkboxes. The search resets
  // by itself: the closed modal unmounts the list.
  useEffect(() => {
    if (open) setSelected(new Map());
  }, [open]);

  // Exclusion set lookup — Set is O(1), array .includes is O(n) per row.
  const excludeSet = useMemo(() => new Set(excludeIds || []), [excludeIds]);

  const toggleSelected = (it) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(it.id)) next.delete(it.id); else next.set(it.id, it);
      return next;
    });
  };
  // A record the parent attaches while the picker is open is no longer a pick.
  const picked = [...selected.values()].filter((it) => !excludeSet.has(it.id));

  const handleSingleSelect = (it) => {
    onSelect?.(it);
    onClose?.();
  };

  const handleAddSelected = () => {
    if (picked.length === 0) return;
    onSelect?.(picked);
    onClose?.();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      closeOnBackdrop
      // Portal to <body>, as GalleryImagePicker does: opened from inside a
      // drawer or a glass-theme card, an inline fixed overlay is trapped in
      // that ancestor's stacking context.
      usePortal
      panelClassName="bg-port-card border border-port-border rounded-xl flex flex-col"
      ariaLabelledBy="ingredient-picker-title"
    >
      <div className="flex items-center justify-between p-4 border-b border-port-border shrink-0">
        <div className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-port-accent" aria-hidden="true" />
          <h2 id="ingredient-picker-title" className="text-lg font-bold text-white">
            {multi ? 'Pick ingredients' : 'Pick an ingredient'}
            {type ? <span className="text-sm font-normal text-gray-400 ml-2">({type})</span> : null}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close ingredient picker"
          className="p-2 text-gray-500 hover:text-white rounded min-h-[44px] min-w-[44px] flex items-center justify-center"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <CatalogPickerList
        types={types ?? (type ? [type] : undefined)}
        preferUniverseId={preferUniverseId}
        excludeIds={excludeIds}
        onPick={handleSingleSelect}
        selection={multi ? {
          isChecked: (it) => selected.has(it.id),
          isDisabled: (it) => !selected.has(it.id) && picked.length >= maxSelected,
          onToggle: toggleSelected,
        } : null}
        searchLabel="Search ingredients"
        typeLabel="Filter ingredients by type"
        what="ingredients"
        loadMoreLabel="Load more ingredients"
        autoFocus
        toolbarClassName="p-4 border-b border-port-border shrink-0"
        listClassName="flex-1 overflow-y-auto p-4 min-h-0"
        renderRowFooter={(it) => (
          <Link to={ingredientPath(it)} onClick={onClose} className="inline-block mt-1 text-xs text-port-accent hover:underline"
            aria-label={`Inspect ${it.name || it.id} ownership, usages and forks`}>Inspect ownership, usages &amp; forks</Link>
        )}
        renderEmpty={() => (
          <div className="text-sm text-gray-400 space-y-2">
            <p>No matching ingredients.</p>
            <Link to="/catalog" onClick={onClose} className="inline-flex items-center gap-1 text-port-accent hover:underline">
              <Plus size={12} aria-hidden="true" />
              Create new in Catalog
            </Link>
          </div>
        )}
      />

      {multi && picked.length > 0 && (
        <ul aria-label="Selected ingredients" className="flex flex-wrap gap-2 px-4 py-2 border-t border-port-border max-h-28 overflow-y-auto shrink-0">
          {picked.map((it) => (
            <li key={it.id} className="inline-flex items-center gap-1 max-w-full rounded border border-port-border bg-port-bg pl-2 text-xs text-port-text">
              <span className="truncate">{it.name || '(untitled)'}</span>
              <button
                type="button"
                onClick={() => toggleSelected(it)}
                aria-label={`Remove ${it.name || it.id}`}
                className="inline-flex shrink-0 items-center justify-center min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {multi && (
        <div className="p-4 border-t border-port-border flex items-center justify-between shrink-0">
          <span className="text-xs text-gray-400">{picked.length} selected{Number.isFinite(maxSelected) ? ` of up to ${maxSelected}` : ''}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 rounded text-sm text-gray-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleAddSelected}
              disabled={picked.length === 0}
              className="port-btn port-btn-primary gap-2"
            >
              <Plus size={14} aria-hidden="true" />
              Add Selected
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
