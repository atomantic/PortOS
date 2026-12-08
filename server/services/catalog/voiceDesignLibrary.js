/**
 * Persist reusable text-first voice directions in the Creative Catalog.
 *
 * Storage: `file-primary`, backed up locally and never federated. No audio
 * artifacts or relational links: casting and audition explicitly take copies.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createCollectionStore } from '../../lib/collectionStore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { VOICE_DESIGN_ID } from '../../lib/catalog/voiceDesign.js';

export const voiceDesignStore = createCollectionStore({
  dir: join(PATHS.data, 'catalog-voice-designs'), type: 'catalog-voice-designs',
  schemaVersion: 1, idPattern: VOICE_DESIGN_ID,
  sanitizeRecord: row => typeof row?.id === 'string' && VOICE_DESIGN_ID.test(row.id)
    && typeof row.label === 'string' && typeof row.description === 'string' && typeof row.brief === 'string' ? row : null,
});
const PAGE = 30;
const order = (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

export async function listVoiceDesigns({ q, offset }) {
  const { records, failedIds } = await voiceDesignStore.loadAllResult();
  const query = q.toLowerCase();
  const matching = records.filter(row => [row.label, row.description].some(value => value.toLowerCase().includes(query))).sort(order);
  const end = offset + PAGE;
  return { items: matching.slice(offset, end), nextCursor: end < matching.length ? String(end) : null, total: matching.length, meta: { unavailable: failedIds.length } };
}

export async function getVoiceDesign(id) {
  const item = await voiceDesignStore.loadOne(id);
  if (!item) throw new ServerError('Voice design not found.', { status: 404 });
  return item;
}

export async function createVoiceDesign(input) {
  const id = randomUUID();
  const now = new Date().toISOString();
  await voiceDesignStore.saveTypeIndex({});
  const item = { ...input, id, createdAt: now, updatedAt: now };
  await voiceDesignStore.saveOne(id, item);
  return item;
}

export function updateVoiceDesign(id, input) {
  return voiceDesignStore.queueRecordWrite(id, async () => {
    const previous = await getVoiceDesign(id);
    const item = { ...previous, ...input, updatedAt: new Date().toISOString() };
    await voiceDesignStore.saveOneNow(id, item);
    return item;
  });
}

export function deleteVoiceDesign(id) {
  return voiceDesignStore.deleteOne(id);
}
