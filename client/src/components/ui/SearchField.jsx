// Shared search input for list pages. Controlled and data-free: the caller owns the query
// (usually via `hooks/useSearchQuery`) and filters its own rows.

import { Search, X } from '../icons';

export default function SearchField({ label, value, onChange, placeholder = 'Search…', className = '' }) {
  return (
    <div className={`relative w-full ${className}`.trim()}>
      <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className="w-full pl-9 pr-10 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm focus:outline-none focus:border-port-accent focus-visible:ring-2 focus-visible:ring-port-accent/50 [&::-webkit-search-cancel-button]:hidden"
      />
      {value ? (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label={`Clear ${label}`}
          className="absolute right-0 top-1/2 -translate-y-1/2 min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-gray-500 hover:text-white transition-colors"
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
