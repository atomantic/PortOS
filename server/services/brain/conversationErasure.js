/**
 * Removes the archive and images of a deleted ChatGPT conversation from this machine, whichever machine it was deleted on.
 *
 * Archives and images stay on the machine that imported them, so a delete that arrives by sync has to
 * remove them here. Its tombstone keeps their names until they are gone (`erasing`, recordStore.js).
 */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { createFileWorkFence, createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { deleteMemoryAssets } from '../chatgptImport.js';
import { purgeRunsAfterDelete } from '../privacy/runPurge.js';
import { brainEvents, finishErasure, listErasures } from './brainStorage.js';
import { hasLinkedRecord } from './threadLinks.js';

// An import links stored files before the memories that use them are saved, and can write the archive of a
// conversation that is deleted meanwhile. So a removal waits for the imports that run, and new ones for it.
const importedFiles = createFileWorkFence();

// Imports also run one at a time: each reads the memories it saw before its loop, and both write the same
// `<assetId>.part` temp files, so a second import that overlapped the first would save its conversations twice
// and fail its ZIP rename.
const queueImport = createFileWriteQueue();

/** Runs a ChatGPT import, from the look at the stored files to the last saved memory. */
export const whileImporting = (work) => importedFiles.run(() => queueImport(work));

async function removeFiles(conversation) {
  // A Writers Room draft opened from this conversation can hold links to its images.
  const keepAssets = await hasLinkedRecord({ kind: 'brain.memory', id: conversation.id }, 'work');
  await deleteMemoryAssets(conversation, { keepAssets });
}

// No title, text or file name: an error message can hold a path.
const logFailure = (err) => console.error(`❌ Files of a deleted conversation were not removed, PortOS tries again when it starts: ${err.code || err.name}`);

/**
 * Removes the files of the deleted conversations among these memory ids, or of every one that still has
 * some. Never rejects: the conversation is deleted either way. The backup lease comes before the record's
 * write queue, as in an import: a writer that holds the lease can be waiting for that queue.
 */
export async function eraseDeletedConversations(ids) {
  const erasures = await listErasures(ids).catch((err) => {
    logFailure(err);
    return [];
  });
  for (const id of erasures) {
    await importedFiles.exclusive(() => withBackupAssetPublication(
      () => finishErasure(id, removeFiles),
      { timeoutMs: FINISHED_OUTPUT_ADMISSION_MS },
    )).catch(logFailure);
  }
  // A long transcript is sent to a model to be summarized for its embedding.
  if (erasures.length > 0) await purgeRunsAfterDelete('memory-embedding-summary', 'Conversation');
}

/** Follows the deletes that arrive from other machines, and finishes what an earlier run of PortOS left. */
export function initConversationErasure() {
  brainEvents.on('sync:applied', ({ records }) => eraseDeletedConversations(
    records.filter(({ type }) => type === 'memories').map(({ id }) => id),
  ));
  return eraseDeletedConversations();
}
