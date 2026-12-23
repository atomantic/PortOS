/** Erasure of the copies a deleted autobiography story leaves outside the stories file. */
import { askSourceId } from '../../lib/askConversationIds.js';
import { PATHS } from '../../lib/fileUtils.js';

/**
 * Purge stored AI runs and blank saved Ask citations for deleted stories. The
 * delete has already committed (locally or from a peer), so a failure is logged
 * and never thrown.
 */
export async function eraseDeletedStoryCopies(storyIds) {
  if (storyIds.length === 0) return;
  const { purgeStoredRunsBySource } = await import('../privacy/runPurge.js');
  await purgeStoredRunsBySource((source) => source.startsWith('autobiography-'), { runsPath: PATHS.runs })
    .catch((err) => console.error(`❌ Autobiography run purge failed: ${err.code || err.name}`));
  const { eraseSourceIds } = await import('../askConversations.js');
  await eraseSourceIds(storyIds.map((id) => askSourceId('autobiography', id)));
}
