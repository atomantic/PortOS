/** Per-draft Film progress kept in the work manifest so the library and dashboard never read a body. */
import { filmScript, filmDefaultTake } from './filmScript.js';
import { FILM_SHOT_STATUSES, filmShotStatus } from './filmShotStatus.js';

/**
 * Ids and counts only: `{ shots, runtimeSec, byStatus, poster }`. `poster` is the gallery
 * filename of the first shot's default still, or null. Null when the body has no shots,
 * so a consumer never shows zeros for a script it cannot measure.
 */
export function filmDraftSummary(body) {
  const { scenes, duration } = filmScript(String(body ?? ''));
  if (!scenes.length) return null;
  const byStatus = Object.fromEntries(FILM_SHOT_STATUSES.map(({ id }) => [id, 0]));
  let poster = null;
  for (const shot of scenes) {
    byStatus[filmShotStatus(shot)] += 1;
    poster ??= filmDefaultTake(shot, { kind: 'still' })?.filename ?? null;
  }
  return { shots: scenes.length, runtimeSec: Math.round(duration * 1000) / 1000, byStatus, poster };
}
