import { Search } from '../icons';
import { formatCount } from '../../lib/formatters';
import { PAGE_SIZE } from './apiExplorerUtils';

const FILTER_INPUT_CLASS = 'w-full min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 rounded-lg border border-port-border bg-port-bg py-2 pl-9 pr-3 text-base sm:text-sm text-port-text';
const FILTER_SELECT_CLASS = 'w-full lg:w-auto min-w-0 min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 rounded-lg border border-port-border bg-port-bg px-2 py-2 text-base sm:text-sm text-port-text';
const FILTER_FIELD_CLASS = 'flex w-full min-w-0 flex-col gap-1 text-xs text-port-text-muted lg:w-auto lg:shrink-0 lg:flex-row lg:items-center lg:gap-2';

export function Stat({ label, value, hint, className = '' }) {
  return (
    <div className={`rounded-lg border border-port-border bg-port-card px-3 py-2 min-w-0${className ? ` ${className}` : ''}`}>
      <div className="text-xl font-bold text-port-text">{value ?? '—'}</div>
      <div className="text-xs font-medium text-port-text">{label}</div>
      {hint && <div className="text-[11px] text-port-text-muted truncate">{hint}</div>}
    </div>
  );
}

function ClearFiltersButton({ onClick }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 items-center text-xs text-port-accent hover:underline">
      Clear filters
    </button>
  );
}

export default function CatalogListShell({
  searchLabel,
  searchPlaceholder,
  query,
  onQueryChange,
  filters = [],
  totalCount,
  countLabel,
  filtersActive,
  onClearFilters,
  actions,
  emptyMessage,
  unfilteredEmptyMessage,
  emptyAction,
  remaining = 0,
  onShowMore,
  pageSize = PAGE_SIZE,
  layout = 'divided',
  children,
}) {
  const resolvedEmptyMessage = filtersActive ? emptyMessage : (unfilteredEmptyMessage ?? emptyMessage);
  const emptyContent = (
    <>
      <p>{resolvedEmptyMessage}</p>
      {filtersActive ? (
        <div className="mt-3 flex justify-center">
          <ClearFiltersButton onClick={onClearFilters} />
        </div>
      ) : (
        emptyAction && (
          <div className="mt-3 flex justify-center">
            {emptyAction}
          </div>
        )
      )}
    </>
  );

  return (
    <>
      <div className="rounded-xl border border-port-border bg-port-card p-3 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2">
          <label className="relative w-full min-w-0 flex-1">
            <span className="sr-only">{searchLabel}</span>
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-port-text-muted" />
            <input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder={searchPlaceholder}
              className={FILTER_INPUT_CLASS}
            />
          </label>
          {filters.map((filter) => (
            <label key={filter.label} className={FILTER_FIELD_CLASS}>
              <span>{filter.label}</span>
              <select
                value={filter.value}
                onChange={(event) => filter.onChange(event.target.value)}
                className={filter.selectClassName ? `${FILTER_SELECT_CLASS} ${filter.selectClassName}` : FILTER_SELECT_CLASS}
              >
                {filter.options.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-port-text-muted">
          <span>{formatCount(totalCount)} {countLabel}</span>
          {actions ? (
            <div className="flex flex-wrap items-center gap-3">
              {filtersActive && <ClearFiltersButton onClick={onClearFilters} />}
              {actions}
            </div>
          ) : (
            filtersActive && <ClearFiltersButton onClick={onClearFilters} />
          )}
        </div>
      </div>

      {layout === 'cards' ? (
        <>
          {children}
          {totalCount === 0 && (
            <div className="rounded-xl border border-port-border bg-port-card p-8 text-center text-sm text-port-text-muted">
              {emptyContent}
            </div>
          )}
        </>
      ) : (
        <div className="rounded-xl border border-port-border overflow-hidden divide-y divide-port-border">
          {children}
          {totalCount === 0 && (
            <div className="bg-port-card p-8 text-center text-sm text-port-text-muted">
              {emptyContent}
            </div>
          )}
        </div>
      )}

      {remaining > 0 && (
        <button
          type="button"
          onClick={onShowMore}
          className="block mx-auto rounded-lg border border-port-border bg-port-card px-4 py-2 text-sm text-port-text hover:border-port-accent"
        >
          Show {Math.min(pageSize, remaining)} more
        </button>
      )}
    </>
  );
}
