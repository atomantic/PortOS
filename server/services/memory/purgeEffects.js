/** Remove local approval state and notify observers after a PostgreSQL memory purge commits. */
import { removeByMetadata } from '../notifications.js';
import { cosEvents } from '../cos/cosEvents.js';
import { askSourceId } from '../../lib/askConversationIds.js';

export async function finishMemoryPurge(id, removed) {
  const { removeMemoryApprovalItems } = await import('../review.js');
  await removeMemoryApprovalItems(id);
  await removeByMetadata('memoryId', id);
  const { eraseSourceIds } = await import('../askConversations.js');
  await eraseSourceIds([askSourceId('memory', id)]);
  const { purgeRunsAfterDelete } = await import('../privacy/runPurge.js');
  await purgeRunsAfterDelete('memory-embedding-summary', 'Memory');

  console.log(`🧠 Memory purged: ${id}`);
  cosEvents.emit('memory:deleted', { id, hard: true });
}
