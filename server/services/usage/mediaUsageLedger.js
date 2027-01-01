/**
 * Shared ledger writes for accepted media (Grok Imagine, Antigravity Image Gen).
 *
 * Counts go in the usage ledger and are priced at read time. A repair id written in
 * the same save keeps the historical backfill from adding the job again.
 * Provider lookup prefers the configured CLI of the family so the row sits
 * with the token usage the interactive scan already attributes there, and
 * falls back to `fallbackProviderId` when the install has no such provider.
 */

import { familyForProvider } from '../../lib/provider/providerFamilies.js';
import { userLocalToday } from '../userTimezone.js';

/** The user's local day of `iso`, or today when it is missing or unreadable. */
export function usageDayOf(iso) {
  const ms = Date.parse(iso || '');
  return userLocalToday(Number.isFinite(ms) ? new Date(ms) : new Date());
}

async function writeRow(day, row, repairId) {
  const { addDatedUsage } = await import('./usage.js');
  await addDatedUsage(day, row, { repairId, flush: true });
}

/** CLI, then TUI, then any enabled provider of the family, else `fallbackId`. */
export function familyUsageProviderId(providers, family, fallbackId) {
  const members = (providers || []).filter((provider) => (
    provider && provider.enabled !== false && familyForProvider(provider) === family
  ));
  const preferred = members.find((provider) => provider.type === 'cli')
    || members.find((provider) => provider.type === 'tui')
    || members[0];
  return preferred?.id || fallbackId;
}

/**
 * @param {{ family: string, fallbackProviderId: string, label: string, imageModel: string }} opts
 * @returns {{ providerIdFromList: Function, resolveProviderId: Function, record: Function, recordImageUsage: Function }}
 */
export function createMediaUsageRecorder({ family, fallbackProviderId, label, imageModel }) {
  const providerIdFromList = (providers) => familyUsageProviderId(providers, family, fallbackProviderId);

  async function resolveProviderId() {
    try {
      const { listProviders } = await import('../provider/providers.js');
      return providerIdFromList(await listProviders());
    } catch (err) {
      console.error(`❌ media usage: ${label} usage provider lookup failed: ${err.message}`);
      return fallbackProviderId;
    }
  }

  /**
   * One accepted gallery image. `inputImages` is the init image plus references
   * that were actually passed to the tool.
   */
  async function recordImageUsage({
    jobId, createdAt, inputImages = 0, providerId = null, repairId = null, model = null,
  } = {}) {
    if (!jobId) return;
    await writeRow(await usageDayOf(createdAt), {
      providerId: providerId || await resolveProviderId(),
      model: model || imageModel,
      messages: 0,
      images: 1,
      inputImages: Math.max(0, inputImages || 0),
      source: 'measured',
    }, repairId || `gallery:${jobId}`);
  }

  return { providerIdFromList, resolveProviderId, record: writeRow, recordImageUsage };
}
