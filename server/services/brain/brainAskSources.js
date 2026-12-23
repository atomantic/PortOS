/** Brain records as Ask sources: their source ids, and erasure of saved copies on delete. */
import { brainEvents, getById } from './brainStorage.js';
import { eraseSourceIds } from '../askConversations.js';
import { askSourceId } from '../../lib/askConversationIds.js';

// Brain store name → the subkind in an Ask source id, for every store Ask cites.
export const BRAIN_ASK_SUBKINDS = Object.freeze({ ideas: 'idea', projects: 'project', inbox: 'inbox' });

export const brainAskSourceId = (subkind, recordId) => askSourceId('brain-note', `${subkind}:${recordId}`);

// `sync:applied` also reports upserts, so only a record that no longer reads back
// (absent or tombstoned) was deleted.
async function eraseSyncedDeletes(records = []) {
  const cited = records.filter(({ type }) => Object.hasOwn(BRAIN_ASK_SUBKINDS, type));
  const gone = await Promise.all(cited.map(async ({ type, id }) => (
    await getById(type, id) ? null : brainAskSourceId(BRAIN_ASK_SUBKINDS[type], id)
  )));
  await eraseSourceIds(gone.filter(Boolean));
}

export function initBrainAskErasure() {
  for (const [type, subkind] of Object.entries(BRAIN_ASK_SUBKINDS)) {
    brainEvents.on(`${type}:deleted`, ({ id }) => eraseSourceIds([brainAskSourceId(subkind, id)]));
  }
  brainEvents.on('sync:applied', ({ records } = {}) => eraseSyncedDeletes(records).catch((err) => {
    console.error(`❌ Ask source erase after Brain sync failed: ${err.code || err.name}`);
  }));
}
