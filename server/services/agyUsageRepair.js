/**
 * Pure plan for repairing Antigravity image usage that was not recorded in the ledger.
 *
 * Saved gallery outputs are added as image units. Transcript planner requests
 * do not prove execution or output and cannot establish measured image usage.
 */

import { AGY_IMAGEGEN_IMAGE_MODEL } from '../lib/image/imageGenCapabilities.js';
import { galleryImageUsageEvent as buildGalleryEvent } from './usage/galleryUsageRepair.js';

export function galleryAgyImageUsageEvent(meta, timezone) {
  return buildGalleryEvent(meta, { family: 'agy', imageModel: AGY_IMAGEGEN_IMAGE_MODEL, metaModel: true, timezone });
}

/**
 * @param {{ media?: object[], repairIds?: string[], providerId?: string }} input
 * @returns {{ additions: object[], notes: string[] }}
 */
export function planAgyUsageRepair({
  media = [], repairIds = [], providerId = 'antigravity-cli',
} = {}) {
  const known = new Set(repairIds.filter((id) => typeof id === 'string' && id));
  const additions = [];
  const notes = ['Antigravity transcript image requests are not counted without verified completion evidence. Saved gallery outputs are counted.'];
  for (const item of media) {
    if (!item?.id || !item.day || known.has(item.id)) continue;
    known.add(item.id);
    additions.push({
      repairId: item.id,
      day: item.day,
      record: {
        providerId,
        model: item.model || AGY_IMAGEGEN_IMAGE_MODEL,
        messages: 0,
        images: item.images || 0,
        videoSeconds: 0,
        inputImages: item.inputImages || 0,
        source: item.source || 'measured',
      },
    });
  }
  return { additions, notes };
}

/** Counts for the reconcile status line. */
export function summarizeAgyRepairAdditions(additions = []) {
  const summary = { added: 0, images: 0 };
  for (const item of additions) {
    summary.added += 1;
    summary.images += item?.record?.images || 0;
  }
  return summary;
}
