/** What a plan step keeps of its finished media job: the job id, how long a video plays, and the file of a track. */

import { localImageFilename } from '../../lib/localImageFilename.js';
import { historySourceDuration } from '../../lib/video/videoTimelineSourceSpans.js';

export async function finishedJobResult({ id: jobId, kind, result }) {
  if (kind === 'image' && localImageFilename(result?.filename)) return { jobId, filename: localImageFilename(result.filename) };
  if (kind === 'audio' && result?.filename) return { jobId, filename: result.filename };
  if (kind !== 'video') return { jobId };
  const { getHistoryItem } = await import('../videoGen/history.js');
  // The history entry has the real length, whichever backend or machine made the clip.
  const durationSeconds = historySourceDuration(await getHistoryItem(jobId).catch(() => null));
  return { jobId, ...(durationSeconds && { durationSeconds }) };
}
