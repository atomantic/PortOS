/** Brain records as Ask sources: their source ids, and erasure of saved copies and AI runs on delete. */
import { brainEvents, getById } from './brainStorage.js';
import { eraseSourceIds } from '../askConversations.js';
import { askSourceId } from '../../lib/askConversationIds.js';
import { purgeRunsAfterDelete } from '../privacy/runPurge.js';

// Brain store name → the subkind in an Ask source id, for every store Ask cites.
export const BRAIN_ASK_SUBKINDS = Object.freeze({ ideas: 'idea', projects: 'project', inbox: 'inbox' });

export const brainAskSourceId = (subkind, recordId) => askSourceId('brain-note', `${subkind}:${recordId}`);

// The inbox and every store the classifier files to: a `brain-*` run can quote any of their records.
const BRAIN_RUN_TYPES = Object.freeze(['inbox', 'people', 'projects', 'ideas', 'admin', 'memories']);

// One prompt can quote several records, so every Brain run goes, not only those for the deleted one.
const purgeBrainRuns = () => purgeRunsAfterDelete((source) => source.startsWith('brain-'), 'Brain');

// `sync:applied` also reports upserts, so only a record that no longer reads back
// (absent or tombstoned) was deleted.
async function eraseSyncedDeletes(records = []) {
  const relevant = records.filter(({ type }) => BRAIN_RUN_TYPES.includes(type));
  const gone = (await Promise.all(relevant.map(async (record) => (
    await getById(record.type, record.id) ? null : record
  )))).filter(Boolean);
  if (gone.length === 0) return;
  await purgeBrainRuns();
  await eraseSourceIds(gone
    .filter(({ type }) => Object.hasOwn(BRAIN_ASK_SUBKINDS, type))
    .map(({ type, id }) => brainAskSourceId(BRAIN_ASK_SUBKINDS[type], id)));
}

export function initBrainAskErasure() {
  for (const [type, subkind] of Object.entries(BRAIN_ASK_SUBKINDS)) {
    brainEvents.on(`${type}:deleted`, ({ id }) => eraseSourceIds([brainAskSourceId(subkind, id)]));
  }
  for (const type of BRAIN_RUN_TYPES) brainEvents.on(`${type}:deleted`, purgeBrainRuns);
  brainEvents.on('sync:applied', ({ records } = {}) => eraseSyncedDeletes(records).catch((err) => {
    console.error(`❌ Ask source erase after Brain sync failed: ${err.code || err.name}`);
  }));
}
