/** Compose the AI Toolkit provider service, including provider records, model catalogs, refresh groups, and execution modes. */

import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createProviderCrudService } from './internal/providerCrudService.js';
import { createProviderCatalogService } from './internal/providerCatalogService.js';
import { createProviderServiceState } from './internal/providerServiceState.js';
import { expandModePair, modeSiblingPayload, providerModeGroups, sharedModeUpdates } from './internal/providerModes.js';
import { gatewayForProvider } from '../provider/providerGateways.js';
import { normalizeModelAccess } from './internal/modelAccess.js';

export { isOllamaBackedProvider } from './internal/ollamaBacked.js';
export { isGatewayBackedProvider } from '../provider/providerGateways.js';
export { ollamaRefreshGroupKey, canRefreshModels } from './internal/modelFetchers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLE_PATH = join(__dirname, 'defaults/providers.sample.json');

function withGatewayApiKey(provider, providers) {
  const gateway = gatewayForProvider(provider);
  const siblingKey = gateway ? providers?.[gateway.id]?.apiKey : null;
  if (!gateway || provider.apiKey || !siblingKey) return provider;
  const executionProvider = { ...provider };
  Object.defineProperty(executionProvider, 'apiKey', {
    value: siblingKey,
    enumerable: false,
    configurable: true,
  });
  return executionProvider;
}

function withGatewayModelAccess(provider, providers) {
  if (!provider || typeof provider !== 'object') return provider;
  const own = normalizeModelAccess(provider.modelAccess);
  if (own) {
    const result = { ...provider, modelAccessEffective: own, modelAccessSource: 'own' };
    const key = Object.getOwnPropertyDescriptor(provider, 'apiKey');
    if (key && !key.enumerable) Object.defineProperty(result, 'apiKey', key);
    return result;
  }
  const gateway = gatewayForProvider(provider);
  const inherited = gateway ? normalizeModelAccess(providers?.[gateway.id]?.modelAccess) : null;
  if (!inherited) return provider;
  const result = { ...provider, modelAccessEffective: inherited, modelAccessSource: gateway.id };
  const key = Object.getOwnPropertyDescriptor(provider, 'apiKey');
  if (key && !key.enumerable) Object.defineProperty(result, 'apiKey', key);
  return result;
}

const readProvider = (provider, providers) => (provider
  ? withGatewayApiKey(withGatewayModelAccess(provider, providers), providers)
  : null);

export function createProviderService(config = {}) {
  const {
    loadProviders,
    loadProvidersForWrite,
    withProvidersWrite,
    saveProviders,
    restoreProvidersFile,
    buildProviderRecord,
    storeProviderRecords,
    sampleFile,
    cachedModelIds,
    resolveCompositeProvider,
  } = createProviderServiceState(config);
  const crud = createProviderCrudService({
    loadProviders,
    loadProvidersForWrite,
    saveProviders,
    buildProviderRecord,
    storeProviderRecords,
    withGatewayModelAccess,
    readProvider,
    resolveCompositeProvider,
    expandModePair,
    modeSiblingPayload,
    providerModeGroups,
    sharedModeUpdates,
    normalizeModelAccess,
  });
  const catalog = createProviderCatalogService({
    loadProviders,
    loadProvidersForWrite,
    withProvidersWrite,
    saveProviders,
    withGatewayApiKey,
    cachedModelIds,
    sampleFile,
    defaultSamplePath: DEFAULT_SAMPLE_PATH,
    cliProbeTimeouts: config.cliProbeTimeouts,
  });
  const service = { ...crud, ...catalog };
  for (const name of ['setActiveProvider', 'createProvider', 'createProviderModes', 'createProviderTuiMode',
    'updateProvider', 'applyProviderPatches', 'deleteProvider']) {
    const operation = service[name];
    service[name] = function (...args) {
      return withProvidersWrite(() => operation.apply(service, args));
    };
  }
  config.registerProviderRestore?.(restoreProvidersFile);
  return service;
}
