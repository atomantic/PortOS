import { memo, useState } from 'react';
import { Plus } from '../../icons';
import FormField from '../../ui/FormField';
import { plural } from '../../../lib/formatters.js';
import { localLlmBackendLabel as labelFor } from '../../../lib/localLlmBackends.js';
import CatalogSearchPanel from './CatalogSearchPanel';
import CatalogModelCard from './CatalogModelCard';
import HuggingFaceSearchPanel from './HuggingFaceSearchPanel';
import useLocalLlmCatalog, { categoryLabel } from './useLocalLlmCatalog';

// Install progress can arrive many times per second. The browser only needs
// action transitions and refreshed status, never the individual messages.
export default memo(function CatalogBrowser({
  selected, catalogSource, actionInProgress, busy, install, installAudio, reloadCatalogRef,
}) {
  const state = useLocalLlmCatalog(selected, catalogSource, reloadCatalogRef);
  const {
    catalog, catalogLoading, catalogError,
    selectedVariants, setSelectedVariants, activeCategory, query, visibleCatalogGroups, visibleReferenceModels,
  } = state;
  const onVariantChange = (key, variant) => setSelectedVariants((prev) => ({ ...prev, [key]: variant }));
  const [manualId, setManualId] = useState('');

  const matches = visibleCatalogGroups.reduce((total, group) => total + group.models.length, visibleReferenceModels.length);
  const noMatches = !matches && !catalogLoading && !catalogError
    ? `No ${catalog.length ? categoryLabel(activeCategory) : 'catalog'} matches${query ? ` for "${query}"` : ''}.`
    : '';
  // A reload after an install keeps its rows, so this text stays the same and is not read again.
  const matchStatus = matches
    ? `${plural(matches, 'model')}${query ? ` ${matches === 1 ? 'matches' : 'match'} "${query}"` : ''}`
    : noMatches;

  const manualInstall = (
    <div className="flex items-center gap-2">
      <FormField label={`Install a model by id from ${labelFor(selected)}`} labelClassName="sr-only" className="flex-1 sm:w-56">
        <input
          id="llm-manual-install"
          value={manualId}
          onChange={(e) => setManualId(e.target.value)}
          placeholder={selected === 'ollama' ? 'pull by name e.g. llama3.2' : 'publisher/Model-GGUF'}
          className="w-full flex-1 sm:w-56 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent"
        />
      </FormField>
      <button
        onClick={() => { const id = manualId.trim(); if (id) { install(id); setManualId(''); } }}
        disabled={busy || !manualId.trim()}
        className="port-btn port-btn-tint flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg disabled:opacity-50"
      >
        <Plus size={14} /> Install
      </button>
    </div>
  );

  return (
    <>
      {catalogSource === 'huggingface' ? (
        <HuggingFaceSearchPanel backend={selected} state={state} manualInstall={manualInstall} />
      ) : (
        <CatalogSearchPanel
          backend={selected}
          state={state}
          placeholder={`Search the ${labelFor(selected)} catalog…`}
          loadingLabel="Loading recommendations"
          manualInstall={manualInstall}
          showReferencesToggle
        />
      )}

      {/* Catalog cards */}
      <div className="space-y-4">
        <p role="status" className={noMatches ? 'text-xs text-port-text-muted' : 'sr-only'}>{matchStatus}</p>
        {visibleCatalogGroups.map((group) => (
          <div key={group.category} className="space-y-2">
            {activeCategory === 'all' && (
              <h3 className="text-xs font-medium text-port-text-muted">{group.label}</h3>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {group.models.map((model) => (
                <CatalogModelCard
                  key={model.key || model.id}
                  model={model}
                  selected={selected}
                  variantId={selectedVariants[model.key]}
                  onVariantChange={onVariantChange}
                  busy={busy}
                  actionInProgress={actionInProgress}
                  install={install}
                  installAudio={installAudio}
                  headingLevel={activeCategory === 'all' ? 'h4' : 'h3'}
                />
              ))}
            </div>
          </div>
        ))}
        {visibleReferenceModels.length > 0 && (
          <section aria-label="Research references" className="space-y-2 pt-2 border-t border-port-border">
            <h3 className="text-xs font-medium text-port-text-muted">Research references (not directly installable)</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {visibleReferenceModels.map((model) => (
                <CatalogModelCard
                  key={model.key || model.id}
                  model={model}
                  selected={selected}
                  variantId={selectedVariants[model.key]}
                  onVariantChange={onVariantChange}
                  busy={busy}
                  actionInProgress={actionInProgress}
                  install={install}
                  installAudio={installAudio}
                  headingLevel="h4"
                />
              ))}
            </div>
          </section>
        )}
      </div>
    </>
  );
});
