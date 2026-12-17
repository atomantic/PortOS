/** Default endpoint and served model shared by the Splash runtime and provider presets. */

import { PORTS } from './ports.js';

export const SPLASH_ORIGIN = `http://127.0.0.1:${PORTS.SPLASH}`;
export const SPLASH_MODEL = 'inkling2-mini';
export const SPLASH_INKLING_ALIAS = 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M';

/**
 * Reviewed models the managed Splash runtime may prepare and serve. Each repo
 * is pinned to an exact Hugging Face commit; `draftRepo` is the DFlash2 draft
 * Splash's model families table (install/families.py) pairs with it, so
 * download progress can name it. `downloadBytes` is the quoted figure and the
 * disk preflight's estimate for the target quant plus its draft. `id` is the
 * served model name every Splash provider preset lists.
 */
export const SPLASH_MODELS = Object.freeze([
  Object.freeze({
    id: SPLASH_MODEL,
    label: 'Inkling 2 Mini',
    repo: SPLASH_INKLING_ALIAS,
    revision: '8078d149286eec7193795413b9e0643da6d11fa1',
    draftRepo: 'incoai/Inkling-2-Mini-DFlash2',
    downloadBytes: 17e9,
    license: 'Apache-2.0',
  }),
  Object.freeze({
    id: 'qwen4-35b-a3b',
    label: 'Qwen4-35B-A3B',
    repo: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M',
    revision: '85a51187d937d87d799be9a10fa30732ee31432c',
    draftRepo: 'RadixArk/Qwen4-35B-A3B-Dflash2',
    downloadBytes: 36e9,
    license: 'Apache-2.0',
    licenseNote: 'Its RadixArk DFlash2 draft states no license on its model card.',
  }),
]);

/** The reviewed Splash model with this served id, or null for anything unlisted. */
export const splashModelById = (id) => SPLASH_MODELS.find((model) => model.id === id) ?? null;

/** Display one choice per reviewed model. Leave alias-only catalogs and existing selected values usable. */
export function collapseSplashModelAliases(models, selectedModel) {
  const idOf = model => typeof model === 'string' ? model : model?.id;
  const ids = new Set(models.map(idOf));
  const hidden = new Set();
  for (const { id, repo } of SPLASH_MODELS) {
    if (ids.has(id) && ids.has(repo)) hidden.add(selectedModel === repo ? id : repo);
  }
  return hidden.size ? models.filter(model => !hidden.has(idOf(model))) : models;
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
