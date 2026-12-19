/**
 * Model catalog cache and text-transport bench for the Codex app-server client.
 * Both are account-scoped: a sign-in or sign-out invalidates them together.
 */
import { CODEX_ERROR_CODES } from '../../lib/codexAccount.js';
import { CODEX_TURN_RPC, normalizeCodexModels } from '../../lib/codexTurn.js';
import { call } from './transport.js';

/** The catalog changes when a plan does. Long enough to not re-list per call. */
const MODELS_TTL_MS = 10 * 60_000;
/** A real catalog is tens of models; this only bounds a misbehaving server. */
const MODEL_LIST_MAX_PAGES = 20;

/**
 * `{ at, models }` — the last successful `model/list`. `null` = NEVER FETCHED,
 * which is not the same as a fetched catalog that is genuinely empty; a failed
 * read leaves the last-known-good list in place rather than publishing "this
 * account has no models".
 */
let modelsCache = null;
/**
 * `{ code, message }` from the LAST `model/list` attempt, or `null` when the most
 * recent attempt succeeded (or none has run). Cached beside — never inside —
 * `modelsCache`, so a failed read stays distinguishable from a never-fetched
 * one while the last-known-good list survives: a picker reading the peek can
 * then say WHY it is showing the shipped list instead of the account's.
 */
let modelsError = null;
/** `{ until, category, message }` while the TEXT transport is benched. */
let textTransportBench = null;

/**
 * Is the text transport benched right now?
 *
 * Returns `null` when it is usable, or `{ until, category, message }` while a
 * quota/auth failure is still in its cooldown. Benching is SCOPED TO THE
 * TRANSPORT on purpose: an exhausted subscription window must not take the
 * `codex` coding harness — which the user may still want for a task that is
 * already mid-flight — off the board as a side effect.
 */
export function getCodexTextTransportBench() {
  if (!textTransportBench) return null;
  if (Date.now() >= textTransportBench.until) {
    textTransportBench = null;
    return null;
  }
  return { ...textTransportBench };
}

/**
 * Bench the text transport for `waitMs`.
 *
 * The DURATION is the caller's, resolved from the shared cooldown policy in
 * `lib/provider/providerCooldown.js`, so a quota exhaustion waits the same window here
 * as it does on every other path. A longer bench never shortens an existing
 * one.
 */
export function benchCodexTextTransport({ waitMs, category, message } = {}) {
  const until = Date.now() + Math.max(Number(waitMs) || 0, 0);
  if (textTransportBench && textTransportBench.until >= until) return getCodexTextTransportBench();
  textTransportBench = { until, category: category || null, message: message || null };
  console.log(`⚠️ Codex subscription text transport benched for ${Math.round((until - Date.now()) / 60000)}m: ${category || 'unknown'}`);
  return getCodexTextTransportBench();
}

/** Clear the bench — used when the account is re-read as ready, and by tests. */
export function clearCodexTextTransportBench() {
  textTransportBench = null;
}


/**
 * Read the whole `model/list` catalog through `request`, following `nextCursor`.
 *
 * A truncated catalog is not just a short picker: a model on a later page is
 * absent from `cachedModelEntry`, so its effort is sent unclamped. The page cap
 * bounds a server that never stops handing back a cursor; hitting it throws
 * (via `makeError`) rather than returning a partial list, so a truncated read
 * is never cached or reported as authoritative.
 */
export const fetchAllCodexModels = async (request, makeError = (message) => new Error(message)) => {
  const models = [];
  let cursor = null;
  for (let page = 0; page < MODEL_LIST_MAX_PAGES; page += 1) {
    const result = normalizeCodexModels(await request(CODEX_TURN_RPC.modelList, cursor ? { cursor } : {}));
    models.push(...result.models);
    cursor = result.nextCursor;
    if (!cursor) return models;
  }
  console.error(`❌ Codex model/list stopped after ${MODEL_LIST_MAX_PAGES} pages with a cursor still pending`);
  throw makeError(`model/list did not finish paginating within ${MODEL_LIST_MAX_PAGES} pages`);
};

/**
 * The models this ChatGPT account may run, from the app-server catalog.
 *
 * `null` means NEVER FETCHED and `[]` means fetched-and-empty; a failed read
 * returns the last-known-good list rather than either. That distinction is what
 * lets the Providers page tell "we have not asked yet" from "this plan really
 * has no models", and stops one transient failure from emptying a good picker.
 *
 * LAZY: only an explicit request reaches this. Nothing on the boot path may.
 */
export async function listCodexModels({ fresh = false } = {}) {
  if (!fresh && modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) {
    return { models: modelsCache.models, fetchedAt: modelsCache.at, error: null };
  }
  try {
    const models = await fetchAllCodexModels((method, params) => call(method, params));
    storeModels(models);
    return { models, fetchedAt: modelsCache.at, error: null };
  } catch (err) {
    console.error(`❌ Codex model/list failed: ${err.message}`);
    modelsError = { code: err.code || CODEX_ERROR_CODES.protocol, message: err.message };
    return {
      models: modelsCache ? modelsCache.models : null,
      fetchedAt: modelsCache ? modelsCache.at : null,
      error: modelsError,
    };
  }
}

/** The cached catalog without spawning anything. `null` = never fetched. */
export function peekCodexModels() {
  return modelsCache ? { models: modelsCache.models, fetchedAt: modelsCache.at } : null;
}

/**
 * The cached catalog as the three-state shape a picker needs, without spawning
 * anything. `models: null` = NEVER FETCHED, `[]` = fetched and genuinely empty,
 * and a populated array is this account's real catalog; `error` is set when the
 * last attempt failed, in which case `models` is the last-known-good list (or
 * `null` if there never was one). A caller must fall back to its shipped list
 * for every state except a successful read — that is the whole point of keeping
 * the three apart.
 *
 * CACHE-ONLY, like `peekCodexAccountReadiness`: this is what the providers list
 * may call on a render path, where spawning `codex app-server` is forbidden.
 */
export function peekCodexModelCatalog({ includeDiagnostics = true } = {}) {
  return {
    models: modelsCache ? modelsCache.models : null,
    fetchedAt: modelsCache ? modelsCache.at : null,
    error: includeDiagnostics || !modelsError
      ? modelsError
      : { code: modelsError.code, message: 'Codex model catalog check failed.' },
  };
}

/** The catalog entry for `modelId`, or `null` when the catalog is unknown. */
export const cachedModelEntry = (modelId) => {
  if (!modelId || !modelsCache?.models) return null;
  return modelsCache.models.find((entry) => entry.id === modelId) ?? null;
};

/** The cached catalog while it is still within its TTL, else `null`. */
export const readFreshModels = () =>
  (modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS ? modelsCache.models : null);

/** Cache a successfully read catalog and clear the last error. */
export const storeModels = (models) => {
  modelsCache = { at: Date.now(), models };
  modelsError = null;
  return models;
};

/** Forget the catalog and its error (account changed or app-server stopped). */
export const clearCodexModelCache = () => {
  modelsCache = null;
  modelsError = null;
};

export const resetModelsAndBench = () => {
  clearCodexModelCache();
  textTransportBench = null;
};
