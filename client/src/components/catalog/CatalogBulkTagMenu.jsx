// The popover of the selection bar's "Add tag" and "Remove tag" actions.

import { useId, useState } from 'react';

const MENU_CLASS = 'absolute bottom-full mb-2 left-0 right-0 sm:left-auto sm:min-w-[220px] max-h-[60vh] sm:max-h-72 overflow-y-auto bg-port-card border border-port-border rounded-lg shadow-lg p-2';

export default function CatalogBulkTagMenu({ action, popoverRef, suggestions, removable, onApply }) {
  const [draft, setDraft] = useState('');
  const inputId = useId();
  const listId = useId();

  if (action === 'remove') {
    return (
      <div ref={popoverRef} role="group" aria-label="Remove tag" className={MENU_CLASS}>
        {removable.length === 0 && <p className="px-1 py-1 text-sm text-gray-500">The selected items have no tags.</p>}
        {removable.map((tag) => (
          <button key={tag} type="button" onClick={() => onApply('remove', tag)}
            className="w-full text-left px-2 py-2 rounded text-sm text-gray-200 hover:bg-port-bg hover:text-white break-words">
            {tag}
          </button>
        ))}
      </div>
    );
  }

  const tag = draft.trim();
  return (
    <form ref={popoverRef} aria-label="Add tag" className={`${MENU_CLASS} flex items-end gap-2`}
      onSubmit={(e) => { e.preventDefault(); if (tag) onApply('add', tag); }}>
      <div className="flex-1 min-w-0">
        <label htmlFor={inputId} className="block text-[10px] uppercase tracking-wider text-gray-500 mb-1">Tag to add</label>
        <input id={inputId} type="text" list={listId} value={draft} maxLength={60} onChange={(e) => setDraft(e.target.value)}
          className="w-full px-2 py-2 bg-port-bg border border-port-border rounded text-port-text text-sm" />
        <datalist id={listId}>
          {suggestions.map((value) => <option key={value} value={value} />)}
        </datalist>
      </div>
      <button type="submit" disabled={!tag} className="port-btn port-btn-secondary min-h-[40px]">Add</button>
    </form>
  );
}
