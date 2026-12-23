import { memo, useState } from 'react';
import { Plus } from '../../icons';
import FormField from '../../ui/FormField';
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
    selectedVariants, setSelectedVariants, activeCategory, query, visibleCatalogGroups,
  } = state;
  const onVariantChange = (key, variant) => setSelectedVariants((prev) => ({ ...prev, [key]: variant }));
  const [manualId, setManualId] = useState('');

  const manualInstall = (
    <div className="flex items-center gap-2">
      <FormField label={`Install a model by id from ${labelFor(selected)}`} labelClassName="sr-only" className="flex-1 sm:w-56">
        <input
          id="llm-manual-install"
          value={manualId}
          onChange={(e) => setManualId(e.target.value)}
          placeholder={selected === 'ollama' ? 'pull by name e.g. llama3.2' : 'publisher/Model-GGUF'}
          className="w-full flex-1 sm:w-56 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-port-accent"
        />
      </FormField>
      <button
        onClick={() => { const id = manualId.trim(); if (id) { install(id); setManualId(''); } }}
        disabled={busy || !manualId.trim()}
        className="flex items-center gap-1.5 px-3 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent text-sm font-medium rounded-lg disabled:opacity-50"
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
        />
      )}

      {/* Catalog cards */}
      <div className="space-y-4">
        {visibleCatalogGroups.map((group) => (
          <div key={group.category} className="space-y-2">
            {activeCategory === 'all' && (
              <h3 className="text-xs font-medium text-gray-400">{group.label}</h3>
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
                />
              ))}
            </div>
          </div>
        ))}
        {!catalogLoading && !catalogError && catalog.length === 0 && (
          <p className="text-xs text-gray-500">No catalog matches{query ? ` for "${query}"` : ''}.</p>
        )}
        {!catalogLoading && !catalogError && catalog.length > 0 && visibleCatalogGroups.length === 0 && (
          <p className="text-xs text-gray-500">No {categoryLabel(activeCategory)} matches{query ? ` for "${query}"` : ''}.</p>
        )}
      </div>
    </>
  );
});
