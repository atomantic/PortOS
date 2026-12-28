/**
 * Shared state and cleanup for the cached cross-domain Insights narrative
 * (`data/insights/narrative.json`). Kept as a leaf module so upstream delete
 * paths (meatspace, genome, Apple Health, taste memory, peer sync) can clear
 * the cache and invalidate in-flight refreshes without pulling in the full
 * Insights / AI-provider dependency graph.
 */

import { join } from 'node:path';
import { PATHS, unlinkGuarded } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { purgeRunsAfterDelete } from './privacy/runPurge.js';

export const NARRATIVE_FILE = join(PATHS.data, 'insights', 'narrative.json');
export const queueNarrativeWrite = createFileWriteQueue();

let narrativeEpoch = 0;

export const getNarrativeEpoch = () => narrativeEpoch;

/**
 * INS-04: Remove the cached cross-domain narrative (e.g. when upstream data is deleted).
 * Idempotent: ignores ENOENT and rethrows unexpected filesystem errors.
 * When supplied, afterClear removes the source data while new refreshes wait.
 */
export function clearCrossDomainNarrative(afterClear) {
  return queueNarrativeWrite(async () => {
    narrativeEpoch++;
    await unlinkGuarded(NARRATIVE_FILE).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await afterClear?.();
  });
}

/**
 * Clear the cached cross-domain narrative and any legacy `insights-narrative` runs
 * after an upstream delete has committed. Cleanup failures are logged by error code
 * only (never a message that could quote a path or record text) and never fail the delete.
 */
export async function clearInsightsNarrativeAfterDelete(label) {
  await clearCrossDomainNarrative().catch((err) => {
    console.error(`❌ Insights narrative clear failed after a ${label} delete: ${err?.code || err?.name || 'Error'}`);
  });
  await purgeRunsAfterDelete('insights-narrative', label);
}
