/** What a plan step keeps of its finished media job: the job id and, for a video, how long the clip plays. */

import { historySourceDuration } from '../../lib/video/videoTimelineSourceSpans.js';

export async function finishedJobResult({ id: jobId, kind }) {
  if (kind !== 'video') return { jobId };
  const { getHistoryItem } = await import('../videoGen/history.js');
  // The history entry has the real length, whichever backend or machine made the clip.
  const durationSeconds = historySourceDuration(await getHistoryItem(jobId).catch(() => null));
  return { jobId, ...(durationSeconds && { durationSeconds }) };
}
