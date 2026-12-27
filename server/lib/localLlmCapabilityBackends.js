// Backend and provider identities shared by the local LLM capability endpoints and their consumers.

export const LOCAL_LLM_PROVIDER_ID_BY_BACKEND = Object.freeze({
  ollama: 'ollama',
  lmstudio: 'lmstudio',
});

export const LOCAL_LLM_PROVIDER_IDS = Object.freeze(Object.values(LOCAL_LLM_PROVIDER_ID_BY_BACKEND));

// Local API backends used by the scene evaluator for automatic routing.
export const LOCAL_VISION_BACKENDS = new Set(Object.keys(LOCAL_LLM_PROVIDER_ID_BY_BACKEND));

// Splash reports per-model capabilities even for its CLI wrappers. Generic CLI
// rows only assert harness-level vision, and must not vouch for local models.
export const LOCAL_VISION_PICKER_BACKENDS = new Set([...LOCAL_VISION_BACKENDS, 'splash']);
