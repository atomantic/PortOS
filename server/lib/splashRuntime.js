/** Default endpoint and served model shared by the Splash runtime and provider presets. */

import { PORTS } from './ports.js';

export const SPLASH_ORIGIN = `http://127.0.0.1:${PORTS.SPLASH}`;
export const SPLASH_MODEL = 'inkling2-mini';
export const SPLASH_INKLING_ALIAS = 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M';

/** Display one choice for the stock Splash pair. Leave alias-only catalogs and existing selected values usable. */
export function collapseSplashModelAliases(models, selectedModel) {
  const idOf = model => typeof model === 'string' ? model : model?.id;
  const ids = models.map(idOf);
  return ids.includes(SPLASH_MODEL) && ids.includes(SPLASH_INKLING_ALIAS)
    ? models.filter(model => idOf(model) !== (selectedModel === SPLASH_INKLING_ALIAS ? SPLASH_MODEL : SPLASH_INKLING_ALIAS))
    : models;
}
export const SPLASH_CONTEXT = 65536;

export const SPLASH_CONTEXT_WINDOWS = Object.freeze([SPLASH_CONTEXT, 131072, 262144, 524288, 1000000]);
export const isSplashContextWindow = (value) => SPLASH_CONTEXT_WINDOWS.includes(value);

/** Splash context window (always one of `SPLASH_CONTEXT_WINDOWS`) scaled to Apple Silicon unified memory. */
export function recommendedSplashContext(totalMemoryGb) {
  if (totalMemoryGb >= 128) return 1_000_000;
  if (totalMemoryGb >= 64) return 524_288;
  if (totalMemoryGb >= 48) return 262_144;
  return SPLASH_CONTEXT;
}
