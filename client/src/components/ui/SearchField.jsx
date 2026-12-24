// Shared search input for list pages. Controlled and data-free: the caller owns the query
// (usually via `hooks/useSearchQuery`) and filters its own rows. Pass `results`, the number of rows that match, and it
// is announced to screen readers while there is a query; leave it null while the matches are still loading.

import { useRef } from 'react';
import { Search, X } from '../icons';
import { formatCount } from '../../lib/formatters';

export default function SearchField({ label, value, onChange, placeholder = 'Search…', results = null, className = '' }) {
  const inputRef = useRef(null);
  const found = results === 0 ? 'No results' : `${formatCount(results)} ${results === 1 ? 'result' : 'results'}`;

  const handleClear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  return (
    <div className={`relative w-full ${className}`.trim()}>
      <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-gray-500" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className="w-full pl-9 pr-10 py-2 bg-port-card border border-port-border rounded-lg text-port-text text-sm focus:border-port-accent [&::-webkit-search-cancel-button]:hidden"
      />
      {value ? (
        <button
          type="button"
          onClick={handleClear}
          aria-label={`Clear ${label}`}
          className="absolute right-0 top-1/2 -translate-y-1/2 min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-gray-500 hover:text-white transition-colors"
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
      <span role="status" className="sr-only">{value && results !== null ? found : ''}</span>
    </div>
  );
}
