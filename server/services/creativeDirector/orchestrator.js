/**
 * Creative Director — pure orchestration helpers.
 *
 * No HTTP, no I/O, no CoS coupling. Keeps routes + runners thin and
 * logic unit-testable.
 */

/** Build the timeline-project clip list from accepted scenes. */
export function buildTimelineClips(project) {
  return (project?.treatment?.scenes || [])
    .filter((s) => s.status === 'accepted' && s.renderedJobId)
    .sort((a, b) => a.order - b.order)
    .map((s) => ({ clipId: s.renderedJobId, inSec: 0, outSec: s.durationSeconds }));
}
