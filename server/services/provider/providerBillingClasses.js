/**
 * Billing class (local/free or paid, plus subscription family) for every provider id this machine's usage ledger can name, including providers since deleted or renamed.
 *
 * The ledger keys usage by provider id alone. Once a provider record is
 * deleted, its past runs lose the configuration that said whether they ran a
 * local model or a paid plan, and the Usage page can only report them as
 * unpriced. So every class seen on a saved provider is remembered here and
 * outlives the record. A provider that is still configured is always
 * classified from its live record; a remembered class only answers for an id
 * the configuration no longer holds. For a provider deleted before this store
 * existed, the owner can declare the class from the Usage page.
 *
 * Storage: `file-primary` — machine-local `data/provider-billing-classes.json`
 * beside `providers.json`. It is not regenerable once a provider is deleted.
 * The file itself is not federated: peers receive the merged classes through
 * the usage snapshot's `providerClasses` (see `peerUsage.js`).
 */

import { join } from 'node:path';
import { atomicWrite, readJSONFile, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { isPlainObject, POLLUTING_KEYS } from '../../lib/objects.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { isFreeProvider } from '../../lib/modelPricing.js';
import { familyForProvider, PROVIDER_FAMILY_IDS } from '../../lib/provider/providerFamilies.js';

export const PROVIDER_BILLING_CLASSES_FILE = join(PATHS.data, 'provider-billing-classes.json');

const MAX_ID_LENGTH = 200;
const SOURCES = new Set(['observed', 'declared']);
const withLock = createMutex();

const isProviderId = (id) => isNonBlankStr(id) && id.length <= MAX_ID_LENGTH && !POLLUTING_KEYS.has(id);

/** The billing class one live provider record carries. */
export const providerBillingClass = (provider) => ({ free: isFreeProvider(provider), family: familyForProvider(provider) });

function sanitizeEntry(value) {
  if (!isPlainObject(value) || typeof value.free !== 'boolean') return null;
  if (value.family !== null && !PROVIDER_FAMILY_IDS.includes(value.family)) return null;
  return {
    free: value.free,
    family: value.family,
    source: SOURCES.has(value.source) ? value.source : 'observed',
    ...(isNonBlankStr(value.updatedAt) && { updatedAt: value.updatedAt }),
  };
}

async function readStore() {
  // An unreadable store must never be overwritten with a fresh one: it may hold
  // the only record of how a deleted provider was billed.
  const raw = await readJSONFile(PROVIDER_BILLING_CLASSES_FILE, null, { strict: true });
  const out = {};
  for (const [id, value] of Object.entries(isPlainObject(raw?.providers) ? raw.providers : {})) {
    const entry = isProviderId(id) ? sanitizeEntry(value) : null;
    if (entry) out[id] = entry;
  }
  return out;
}

const sameClass = (a, b) => a?.free === b?.free && a?.family === b?.family;

const configuredProviders = (providers) => (Array.isArray(providers) ? providers : [])
  .filter((provider) => isProviderId(provider?.id));

/**
 * Remember the class of every configured provider. Writes only when a class is
 * new or changed, so calling it on every provider save or usage read is cheap.
 */
export function rememberProviderBillingClasses(providers) {
  const current = configuredProviders(providers);
  if (!current.length) return Promise.resolve(false);
  return withLock(async () => {
    const stored = await readStore();
    let changed = false;
    for (const provider of current) {
      const next = providerBillingClass(provider);
      const previous = stored[provider.id];
      if (previous?.source === 'observed' && sameClass(previous, next)) continue;
      stored[provider.id] = { ...next, source: 'observed', updatedAt: new Date().toISOString() };
      changed = true;
    }
    if (changed) await atomicWrite(PROVIDER_BILLING_CLASSES_FILE, { providers: stored });
    return changed;
  });
}

/**
 * `{ <providerId>: { free, family } }` for every configured provider, plus the
 * remembered class of each provider id the configuration no longer holds.
 */
export async function getProviderBillingClasses(providers) {
  const current = configuredProviders(providers);
  await rememberProviderBillingClasses(current).catch((err) => {
    console.error(`❌ Failed to remember provider billing classes: ${err.message}`);
  });
  const stored = await readStore().catch((err) => {
    console.error(`❌ Provider billing classes unreadable: ${err.message}`);
    return {};
  });
  const out = Object.fromEntries(Object.entries(stored).map(([id, { free, family }]) => [id, { free, family }]));
  for (const provider of current) out[provider.id] = providerBillingClass(provider);
  return out;
}

/**
 * The owner's classification of a provider id that is no longer configured.
 * A configured provider is classified from its own record, so editing that
 * record is the only way to change it; a declaration for one is refused.
 * A paid declaration records no subscription family: the deleted record is
 * the only thing that could say which plan (if any) covered it, so the spend
 * stays priced at API rates under its own row instead of joining a plan by a
 * guess from its id.
 */
export async function declareProviderBillingClass(providerId, { free }, providers) {
  if (!isProviderId(providerId)) throw new ServerError('Invalid provider ID.', { status: 400 });
  if (configuredProviders(providers).some((provider) => provider.id === providerId)) {
    throw new ServerError('This provider is configured. Edit its settings to change how it is billed.', { status: 409, code: 'PROVIDER_CONFIGURED' });
  }
  const entry = { free, family: null, source: 'declared', updatedAt: new Date().toISOString() };
  await withLock(async () => {
    const stored = await readStore();
    stored[providerId] = entry;
    await atomicWrite(PROVIDER_BILLING_CLASSES_FILE, { providers: stored });
  });
  return { providerId, free: entry.free, family: entry.family };
}
