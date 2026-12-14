import { createSettingsGatedScheduler } from './createSettingsGatedScheduler.js';
import { getAccount, listAccounts, listTerritories, syncAccount } from './stackerNews.js';

const PREFIX = 'stacker-news-sync:';
const FEATURE_ID = 'stacker-news';

const hasEffectiveMonitoring = (account, territories) => account.enabled
  && territories.some((territory) => territory.monitoringEnabled ?? account.monitoringEnabled);

// Lazy import keeps instanceFeatures.js (and its DB-reaching userActions edge)
// out of stackerNewsScheduler's static closure.
const isStackerNewsEnabled = async () => (await import('./instanceFeatures.js')).isInstanceFeatureEnabled(FEATURE_ID);

const scheduler = createSettingsGatedScheduler({
  label: 'Stacker News scheduler',
  resyncLabel: 'Stacker News scheduler',
  source: 'stackerNewsScheduler',
  useSettingsSnapshot: false,
  listenForInvalidation: true,
  checkEvent: true,
  readSettings: async () => ({
    settings: { enabled: await isStackerNewsEnabled() },
  }),
  toRegistration: async ({ enabled }) => {
    if (!enabled) return [];
    const accounts = await listAccounts();
    const entries = [];
    for (const account of accounts) {
      const { monitoringIntervalMinutes } = account;
      if (!Number.isFinite(monitoringIntervalMinutes) || monitoringIntervalMinutes <= 0) continue;
      const territories = await listTerritories(account.id);
      if (!hasEffectiveMonitoring(account, territories)) continue;
      entries.push({
        id: `${PREFIX}${account.id}`,
        key: account.id,
        intervalMs: monitoringIntervalMinutes * 60_000,
        metadata: { accountId: account.id },
      });
    }
    return entries;
  },
  run: async (accountId) => {
    if (!await isStackerNewsEnabled()) return;
    const current = await getAccount(accountId);
    if (!current || !hasEffectiveMonitoring(current, await listTerritories(accountId))) return;
    const { emitToOperators } = await import('./socketIo.js');
    try {
      await syncAccount(accountId);
    } finally {
      // A failed sync can still persist territory, item, or account changes.
      emitToOperators('stacker-news:changed', { accountId });
    }
  },
  onChange: (count) => console.log(`📰 Stacker News scheduler: armed ${count} opted-in account(s)`),
});

export function reconcileStackerNewsSchedulers() {
  return scheduler.reconcile();
}

export function stopStackerNewsSchedulers() {
  scheduler.stop();
}
