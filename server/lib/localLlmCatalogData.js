/** Loads and freezes the curated local model catalog and retired install mappings. */
import catalogData from './data/localLlmCatalog.json' with { type: 'json' };

const freezeTree = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeTree(child);
  }
  return value;
};

freezeTree(catalogData);

export const BACKENDS = catalogData.backends;
export const INKLING_OLLAMA_SHARED_TAGS = catalogData.inklingOllamaSharedTags;
export const LOCAL_LLM_CATEGORIES = catalogData.localLlmCategories;
export const LOCAL_LLM_CATALOG = catalogData.localLlmCatalog;
export const RETIRED_MODEL_MAPPINGS = catalogData.retiredModelMappings;
