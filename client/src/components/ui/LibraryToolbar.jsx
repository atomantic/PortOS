// The one toolbar row of the creative project libraries: search, the library's own filters, then Sort.

import { useId } from 'react';
import SearchField from './SearchField.jsx';

export const LIBRARY_SELECT_CLASS = 'min-h-[44px] min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';

/** On a phone, search and Sort keep the first row and the filters (`children`) wrap below them. */
export default function LibraryToolbar({ searchLabel, placeholder, query, onQueryChange, sorts, sort, onSortChange, children }) {
  const sortId = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <SearchField label={searchLabel} value={query} onChange={onQueryChange} placeholder={placeholder} className="min-w-0 flex-1 basis-40 sm:max-w-xs" />
      {children && <div className="order-last flex w-full flex-wrap items-center gap-2 sm:order-none sm:w-auto">{children}</div>}
      <div className="ml-auto flex items-center gap-2">
        <label htmlFor={sortId} className="sr-only text-sm text-port-text-muted sm:not-sr-only">Sort</label>
        <select id={sortId} value={sort} onChange={(e) => onSortChange(e.target.value)} className={LIBRARY_SELECT_CLASS}>
          {sorts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
    </div>
  );
}
