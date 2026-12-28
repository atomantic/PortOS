import { BookOpen, Search } from '../../icons';
import FormField from '../../ui/FormField';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import { localLlmBackendLabel } from '../../../lib/localLlmBackends.js';

export default function CatalogSearchPanel({ backend, state, placeholder, loadingLabel, manualInstall, showReferencesToggle = false }) {
  const {
    query, setQuery, catalog, catalogLoading, catalogError, systemMemoryGb,
    catalogCategories, activeCategory, setActiveCategory, reloadCatalog,
    includeReferences = false, setIncludeReferences,
  } = state;
  return (
    <>
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="flex-1 flex items-center gap-2 bg-port-bg border border-port-border rounded-lg px-3 focus-within:border-port-accent">
          <Search size={14} className="text-port-text-muted" />
          <FormField label={`Search the ${localLlmBackendLabel(backend)} model catalog`} labelClassName="sr-only" className="flex-1">
            <input
              id="llm-catalog-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              className="w-full flex-1 bg-transparent py-2 text-sm text-port-text placeholder-port-text-muted/70 focus:outline-hidden"
            />
          </FormField>
        </div>
        {manualInstall}
      </div>

      {(catalogCategories.length > 0 || showReferencesToggle) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {catalogCategories.length > 0 && (
            <div role="group" aria-label="Model category" className="flex flex-wrap gap-1.5 pointer-coarse:gap-2">
              <button
                type="button"
                aria-pressed={activeCategory === 'all'}
                onClick={() => setActiveCategory('all')}
                className={`px-2.5 py-1 pointer-coarse:min-h-11 text-xs rounded transition-colors ${activeCategory === 'all' ? 'bg-port-accent/20 text-port-accent' : 'bg-port-bg text-port-text-muted hover:text-port-text'}`}
              >
                All ({catalog.length})
              </button>
              {catalogCategories.map((category) => (
                <button
                  key={category.id}
                  type="button"
                  aria-pressed={activeCategory === category.id}
                  onClick={() => setActiveCategory(category.id)}
                  className={`px-2.5 py-1 pointer-coarse:min-h-11 text-xs rounded transition-colors ${activeCategory === category.id ? 'bg-port-accent/20 text-port-accent' : 'bg-port-bg text-port-text-muted hover:text-port-text'}`}
                >
                  {category.label}{category.count != null ? ` (${category.count})` : ''}
                </button>
              ))}
            </div>
          )}
          {showReferencesToggle && setIncludeReferences && (
            <button
              type="button"
              aria-pressed={includeReferences}
              onClick={() => setIncludeReferences((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 pointer-coarse:min-h-11 text-xs rounded border transition-colors ${includeReferences ? 'border-port-accent/60 bg-port-accent/15 text-port-accent' : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'}`}
            >
              <BookOpen size={12} aria-hidden="true" />
              Show research references
            </button>
          )}
        </div>
      )}

      {catalogLoading && (
        <div className="flex items-center gap-2 text-xs text-gray-400">
          <BrailleSpinner />
          {loadingLabel}
        </div>
      )}
      {catalogError && (
        <ListLoadError what="model catalog" error={catalogError} onRetry={reloadCatalog} />
      )}
      {Number.isFinite(systemMemoryGb) && catalog.some((m) => Array.isArray(m.variants) && m.variants.length > 1) && (
        <p className="text-[11px] text-gray-500">
          This machine has {systemMemoryGb} GB of memory — the default quant balances memory and quality, or honors a fitting curated choice. Fit is estimated from weights and overhead, not a guarantee at maximum context. Use the Quant menu to choose a different build.
        </p>
      )}
    </>
  );
}
