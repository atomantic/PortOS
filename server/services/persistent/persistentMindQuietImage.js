/** Optional, paced local creative fallback. The GPU queue and the Ideas feed are
 * the source of truth, not a second counter or a self-granted permission. */
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { queueMindMediaDraft } from './mindMediaDrafts.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const queueAdmission = createFileWriteQueue();
const skipped = (reason) => ({ status: 'skipped', reason });

export function quietImageHold({ capacity, jobs, unrated, now = Date.now() }) {
  const lane = capacity?.lanes?.gpu;
  if (!lane || lane.running || lane.queued) return 'local-media-busy';
  if (unrated.length) return 'mind-research-awaiting-review';
  if (jobs.some(job => job.params?.mindMediaOrigin?.quietWakeImage === true
    && now - Date.parse(job.queuedAt) < DAY_MS)) return 'quiet-image-made-recently';
  return null;
}

export function queueQuietWakeImage(prompt) {
  return queueAdmission(async () => {
    const [{ getQueueCapacity, listJobs }, { listSketches }] = await Promise.all([
      import('../mediaJobQueue/index.js'), import('../creativeSketches/store.js'),
    ]);
    const unrated = await listSketches({ source: 'mind', unrated: true, limit: 1 });
    const reason = quietImageHold({ capacity: getQueueCapacity(), jobs: listJobs({ kind: 'image' }), unrated });
    if (reason) return skipped(reason);
    return queueMindMediaDraft({ kind: 'image', backend: 'local', prompt, standalone: true, quietWakeImage: true });
  });
}
