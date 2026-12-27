import { isDeepStrictEqual } from 'node:util';
import { resolveExecutionOptions } from './executionOptions.js';
import { isCompositeProviderId } from '../../provider/providerRef.js';

export function createProviderCrudService({
  loadProviders,
  loadProvidersForWrite,
  saveProviders,
  buildProviderRecord,
  storeProviderRecords,
  withGatewayModelAccess,
  readProvider,
  resolveCompositeProvider = null,
  resolveProviderAvailability = null,
  expandModePair,
  modeSiblingPayload,
  providerModeGroups,
  sharedModeUpdates,
  normalizeModelAccess,
}) {
  const normalizeClearedFields = (record) => {
    if (record.credentialBootstrap === null) delete record.credentialBootstrap;
    if (Object.hasOwn(record, 'modelAccess')) {
      const normalized = normalizeModelAccess(record.modelAccess);
      if (normalized) record.modelAccess = normalized;
      else delete record.modelAccess;
    }
  };

  async function applyAvailability(record) {
    if (!record || typeof resolveProviderAvailability !== 'function') return record;
    return resolveProviderAvailability(record);
  }

  async function executionSelection(record, providers) {
    if (!record?.executionSourceProviderId) return applyAvailability(record);
    const id = record.executionSourceProviderId;
    const source = providers[id]
      ? await applyAvailability(providers[id])
      : (typeof resolveCompositeProvider === 'function' && isCompositeProviderId(id)
        ? await resolveCompositeProvider(id) : null);
    if (!source || source.executionSourceProviderId) {
      return { ...record, enabled: false, unavailableReason: 'Execution selection source is unavailable' };
    }
    const resolved = { ...source, id: record.id, name: record.name,
      enabled: source.enabled !== false && record.enabled !== false,
      ...(source.enabled === false && source.unavailableReason ? { unavailableReason: source.unavailableReason } : {}),
      executionSourceProviderId: id,
      executionSelectionDefaults: source.executionOptions,
      executionSelectionOptions: record.executionOptions,
      executionOptions: resolveExecutionOptions({ source: 'provider', options: source.executionOptions },
        { source: 'selection', options: record.executionOptions }).requested };
    if (source.apiKey) Object.defineProperty(resolved, 'apiKey', { value: source.apiKey, enumerable: false, configurable: true });
    return resolved;
  }

  return {
    async getAllProviders() {
      const data = await loadProviders();
      return {
        activeProvider: data.activeProvider,
        providers: await Promise.all(Object.values(data.providers).map(async provider => withGatewayModelAccess(await executionSelection(provider, data.providers), data.providers)))
      };
    },

    async getProviderById(id) {
      const data = await loadProviders();
      const stored = readProvider(await executionSelection(data.providers[id], data.providers), data.providers);
      if (stored || typeof resolveCompositeProvider !== 'function' || !isCompositeProviderId(id)) return stored;
      return (await resolveCompositeProvider(id)) ?? null;
    },

    async getActiveProvider() {
      const data = await loadProviders();
      if (!data.activeProvider) return null;
      return readProvider(await executionSelection(data.providers[data.activeProvider], data.providers), data.providers);
    },

    async setActiveProvider(id) {
      const data = await loadProvidersForWrite();
      if (!data.providers[id]) return null;
      data.activeProvider = id;
      await saveProviders(data);
      return executionSelection(data.providers[id], data.providers);
    },

    async createProvider(providerData, { assertCatalog } = {}) {
      const data = await loadProvidersForWrite();
      assertCatalog?.(Object.values(data.providers));
      const provider = buildProviderRecord(data.providers, providerData);
      storeProviderRecords(data, [provider]);
      await saveProviders(data);
      return provider;
    },

    async createProviderModes(providerData) {
      const split = expandModePair(providerData);
      if (!split) throw new Error('createProviderModes requires a modes declaration');

      const data = await loadProvidersForWrite();
      const created = split.map(modeData => buildProviderRecord(data.providers, modeData));
      storeProviderRecords(data, created);
      await saveProviders(data);
      return created;
    },

    async createProviderTuiMode(id, tuiOverrides = {}) {
      const data = await loadProvidersForWrite();
      const stored = data.providers[id];
      if (!stored) return null;
      if (stored.type !== 'cli') throw new Error('Only a CLI provider can gain a TUI mode');

      const created = buildProviderRecord(data.providers, modeSiblingPayload(stored, 'tui', tuiOverrides));
      storeProviderRecords(data, [created]);
      await saveProviders(data);
      return created;
    },

    async updateProvider(id, updates, { trackModelRemovals = false, assertCatalog } = {}) {
      const data = await loadProvidersForWrite();
      assertCatalog?.(Object.values(data.providers));
      const previous = data.providers[id];
      if (!previous) return null;

      if (previous.executionSourceProviderId && Object.keys(updates).some(key => !['name', 'enabled', 'executionOptions'].includes(key))) {
        const error = new Error('Edit the source provider to change this execution selection route.');
        error.status = 400;
        throw error;
      }
      if (trackModelRemovals && Array.isArray(updates.models)) {
        const selected = new Set(updates.models);
        const previousRemoved = Array.isArray(previous.removedModels) ? previous.removedModels : [];
        const previousModels = Array.isArray(previous.models) ? previous.models : [];
        const removedModels = [...new Set([...previousRemoved, ...previousModels])]
          .filter(model => !selected.has(model));
        if (removedModels.length > 0 || previousRemoved.length > 0) updates = { ...updates, removedModels };
      }
      const provider = { ...previous, ...updates, id };
      normalizeClearedFields(provider);

      const group = providerModeGroups(Object.values(data.providers)).find(modes => modes.some(mode => mode.id === id));
      data.providers[id] = provider;
      for (const sibling of group || []) {
        if (sibling.id === id) continue;
        Object.assign(sibling, sharedModeUpdates(updates));
        normalizeClearedFields(sibling);
      }
      await saveProviders(data);
      return provider;
    },

    async applyProviderPatches(patches) {
      const data = await loadProvidersForWrite();
      const applied = [];
      for (const [id, updates] of Object.entries(patches || {})) {
        if (!data.providers[id]) continue;
        const merged = { ...data.providers[id], ...updates, id };
        // Report only what was written: callers log and acknowledge the
        // returned ids, and a no-op patch must not rewrite the credentials file.
        if (isDeepStrictEqual(merged, data.providers[id])) continue;
        data.providers[id] = merged;
        applied.push(id);
      }
      if (applied.length > 0) await saveProviders(data);
      return applied;
    },

    async deleteProvider(id) {
      const data = await loadProvidersForWrite();
      if (!data.providers[id]) return false;

      const group = providerModeGroups(Object.values(data.providers)).find(modes => modes.some(mode => mode.id === id));
      const removed = (group || []).map(mode => mode.id);
      for (const modeId of removed) delete data.providers[modeId];

      // Which provider and account to run on is the user's choice, so a deleted
      // default leaves none rather than being replaced.
      if (removed.includes(data.activeProvider)) data.activeProvider = null;

      await saveProviders(data);
      return true;
    },
  };
}
