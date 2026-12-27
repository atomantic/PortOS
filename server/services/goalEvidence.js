/**
 * Goal evidence: what PortOS itself recorded in a goal's feature areas since the owner last updated the goal.
 *
 * Read when asked and never stored; it never changes a goal's progress. One call reads each area at most once,
 * however many goals share it, through the light list readers. A count that could not be read is `null`, never 0.
 * An area with nothing new has no row.
 */

import { toUserDayKey, unionActiveDayKeys } from '../lib/activeDays.js';
import { getGoalFeatureAreas, GOAL_FEATURE_AREAS } from '../lib/goalFeatureMap.js';
import { goalTimeline } from '../lib/goalTimeline.js';
import { threadRefUrl } from '../lib/threadRefKinds.js';
import { isInstanceFeatureEnabled } from './instanceFeatures.js';
import { getUserTimezone } from './userTimezone.js';

// Its final render dates a video, not the project's creation. A video whose inputs changed after that render was
// still finished, and the versions of one video count once.
async function readFinishedVideos() {
  const [{ listProjectCardHeaders }, { listAssetPrompts }, { isMusicVideoCompleted }] = await Promise.all([
    import('./musicVideo/projects/projects.js'), import('./mediaAssetIndex/db.js'), import('../lib/musicVideo/musicVideoSummary.js'),
  ]);
  const finished = (await listProjectCardHeaders({ completion: true })).filter(isMusicVideoCompleted);
  const renders = await listAssetPrompts(finished.map(({ renderHistoryId }) => `video:${renderHistoryId}`), 0);
  const byRoot = new Map();
  for (const { id, name, createdAt, renderHistoryId, rootProjectId } of finished) {
    const at = renders.get(`video:${renderHistoryId}`)?.createdAt ?? createdAt;
    const root = rootProjectId || id;
    if (!byRoot.has(root) || at > byRoot.get(root).at) byRoot.set(root, { at, title: name, to: threadRefUrl('music-video', id) });
  }
  return [...byRoot.values()];
}

async function readTracks() {
  const { listTrackSummaries } = await import('./tracks/index.js');
  return (await listTrackSummaries()).filter(({ audioFilename }) => audioFilename)
    .map(({ id, title, createdAt }) => ({ at: createdAt, title, to: threadRefUrl('track', id) }));
}

async function readPostSessions() {
  const [{ getPostSessions }, { filterPostEvidenceRecords }] = await Promise.all([
    import('./meatspace/postSessionHistory.js'),
    import('../lib/post/postStreak.js'),
  ]);
  return filterPostEvidenceRecords(await getPostSessions(undefined, undefined, { strict: true }))
    .map(({ startedAt, date }) => ({ at: startedAt ?? date }));
}

async function readHealthLogDays(timezone) {
  const { getLoggingStats } = await import('./meatspace/meatspaceLoggingStats.js');
  const { activeDayKeys } = await getLoggingStats({ strict: true, withActiveDayKeys: true });
  return unionActiveDayKeys([activeDayKeys], timezone).map((at) => ({ at }));
}

// Each reader resolves dated items `{ at, title?, to? }`, where `at` is an instant or a bare `YYYY-MM-DD` day.
function createReaders(timezone) {
  let works;
  const readWorks = async (isShown) => {
    works ??= import('./writersRoom/local.js').then(({ listWorks }) => listWorks());
    return (await works).filter(isShown)
      .map(({ id, title, kind, updatedAt }) => ({ at: updatedAt, title, to: threadRefUrl('work', id, { workKind: kind }) }));
  };
  return {
    musicVideo: readFinishedVideos,
    music: readTracks,
    // A screenplay is a film; every other work belongs to the Writers Room, so no edit counts twice.
    film: () => readWorks(({ kind }) => kind === 'screenplay'),
    writersRoom: () => readWorks(({ kind }) => kind !== 'screenplay'),
    post: readPostSessions,
    bodyHealth: () => readHealthLogDays(timezone),
  };
}

const isDay = (at) => !at.includes('T');
// A bare day has no time to compare, so what was made on the day of the last update counts as covered by it.
const isAfter = (item, since) => (isDay(item.at) || isDay(since.at) ? item.day > since.day : Date.parse(item.at) > Date.parse(since.at));

async function enabledFeatures() {
  const ids = [...new Set(Object.values(GOAL_FEATURE_AREAS).map(({ feature }) => feature).filter(Boolean))];
  const enabled = await Promise.all(ids.map(isInstanceFeatureEnabled));
  return new Set(ids.filter((_, index) => enabled[index]));
}

/**
 * Evidence for the active goals among `goals`, by goal id:
 * `{ [goalId]: { sinceCheckIn, areas: [{ area, count, newest? }] } }`. `sinceCheckIn` is false for a goal that was
 * never updated, which counts from its creation. `newest` is `{ title, to }`, where the area has named records.
 */
export async function readGoalEvidence(goals) {
  const [timezone, features] = await Promise.all([getUserTimezone(), enabledFeatures()]);
  const readers = createReaders(timezone);
  const reads = new Map();
  const readArea = (area) => {
    if (!reads.has(area)) {
      reads.set(area, readers[area]().then((items) => items
        .map((item) => ({ ...item, day: toUserDayKey(item.at, timezone) }))
        .filter(({ day }) => day)
        .sort((a, b) => b.at.localeCompare(a.at))).catch((error) => {
        console.log(`⚠️ Goal evidence: ${area} count unavailable (${error.message})`);
        return null;
      }));
    }
    return reads.get(area);
  };

  const evidenceOf = async (goal) => {
    const { createdAt, lastUpdateAt } = goalTimeline(goal);
    const at = lastUpdateAt ?? createdAt;
    if (!at) return null;
    const since = { at, day: toUserDayKey(at, timezone) };
    const counted = getGoalFeatureAreas(goal, (feature) => !feature || features.has(feature)).filter(({ evidence }) => evidence);
    const areas = (await Promise.all(counted.map(async ({ area }) => {
      const items = await readArea(area);
      if (!items) return { area, count: null };
      const [newest, ...others] = items.filter((item) => isAfter(item, since));
      if (!newest) return null;
      return { area, count: others.length + 1, ...(newest.to ? { newest: { title: newest.title, to: newest.to } } : {}) };
    }))).filter(Boolean);
    return areas.length ? [goal.id, { sinceCheckIn: lastUpdateAt !== null, areas }] : null;
  };

  const entries = await Promise.all(goals.filter(({ status }) => status === 'active').map(evidenceOf));
  return Object.fromEntries(entries.filter(Boolean));
}
