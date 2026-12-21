/** Optional, paced local creative fallback. Existing GPU and review queues are
 * the source of truth, not a second counter or a self-granted permission. */
import { getNotifications } from '../notifications.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { NOTIFICATION_TYPES } from '../../lib/notificationTypes.js';
import { queueMindMediaDraft } from './mindMediaDrafts.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const queueAdmission = createFileWriteQueue();
const skipped = (reason) => ({ status: 'skipped', reason });

export function quietImageHold({ capacity, jobs, notifications, now = Date.now() }) {
  const lane = capacity?.lanes?.gpu;
  if (!lane || lane.running || lane.queued) return 'local-media-busy';
  if (notifications.some(record => record.actionCompleted !== true)) return 'mind-research-awaiting-review';
  if (jobs.some(job => job.params?.mindMediaOrigin?.quietWakeImage === true
    && now - Date.parse(job.queuedAt) < DAY_MS)) return 'quiet-image-made-recently';
  return null;
}

export function queueQuietWakeImage(prompt) {
  return queueAdmission(async () => {
    const { getQueueCapacity, listJobs } = await import('../mediaJobQueue/index.js');
    const notifications = await getNotifications({ type: NOTIFICATION_TYPES.MIND_RESEARCH_READY, includeHidden: true });
    const reason = quietImageHold({ capacity: getQueueCapacity(), jobs: listJobs({ kind: 'image' }), notifications });
    if (reason) return skipped(reason);
    return queueMindMediaDraft({ kind: 'image', backend: 'local', prompt, standalone: true, quietWakeImage: true });
  });
}
