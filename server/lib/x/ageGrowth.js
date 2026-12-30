/** Compare received X metrics at similar post ages without backfilling or conflating public views and owner analytics. */
import { computeMedian } from './growth.js';

const HOUR_MS = 3_600_000;
export const AGE_WINDOWS = Object.freeze([
  { targetHours: 1, toleranceHours: 0.5 },
  { targetHours: 24, toleranceHours: 3 },
  { targetHours: 48, toleranceHours: 6 },
]);
export const AGE_POST_LIMIT = 100;
export const X_OBSERVATION_METRICS = Object.freeze(['impressions', 'replies', 'reposts', 'bookmarks']);
export const observationCount = value => Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
const sourceGroup = source => source === 'manual' ? 'manual' : ['browser-profile', 'browser-latest'].includes(source) ? 'browser' : null;

export function observationView(row) {
  const observedMs = new Date(row.observed_at).getTime();
  const publishedMs = new Date(row.published_at).getTime();
  return {
    id: row.id, remoteId: row.remote_id, source: row.source,
    publishedAt: new Date(publishedMs).toISOString(), observedAt: new Date(observedMs).toISOString(), recordedAt: row.recorded_at ? new Date(row.recorded_at).toISOString() : null,
    ageHours: (observedMs - publishedMs) / HOUR_MS,
    ...Object.fromEntries(X_OBSERVATION_METRICS.map(metric => [metric, observationCount(row[metric])])),
  };
}

export function computeAgeGrowth({ observations = [], posts = [], nowMs = Date.now() }) {
  const postMap = new Map(posts.slice(0, AGE_POST_LIMIT).map(post => [post.remoteId, post]));
  const valid = observations.filter(item => postMap.has(item.remoteId) && sourceGroup(item.source)
    && Number.isFinite(item.ageHours) && item.ageHours >= 0 && Date.parse(item.observedAt) <= nowMs);
  const recent = [...valid].sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt) || a.id.localeCompare(b.id)).slice(0, 20);
  const cohorts = AGE_WINDOWS.flatMap(window => ['manual', 'browser'].map(source => {
    const nearest = new Map();
    for (const item of valid) {
      if (sourceGroup(item.source) !== source) continue;
      const distance = Math.abs(item.ageHours - window.targetHours);
      if (distance > window.toleranceHours) continue;
      const prev = nearest.get(item.remoteId);
      if (!prev || distance < prev.distance || (distance === prev.distance && Date.parse(item.observedAt) > Date.parse(prev.item.observedAt))
        || (distance === prev.distance && Date.parse(item.observedAt) === Date.parse(prev.item.observedAt) && item.id < prev.item.id)) {
        nearest.set(item.remoteId, { item, distance });
      }
    }
    const samples = [...nearest.values()].map(({ item }) => item).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.id.localeCompare(b.id));
    const rates = Object.fromEntries(X_OBSERVATION_METRICS.slice(1).map(metric => {
      const paired = samples.filter(item => item.impressions > 0 && item[metric] !== null);
      return [metric, { median: computeMedian(paired.map(item => item[metric] / item.impressions * 100)), count: paired.length }];
    }));
    const impressions = samples.map(item => item.impressions).filter(value => value !== null);
    return { ...window, source, sampleCount: samples.length, impressionsCount: impressions.length, medianImpressions: computeMedian(impressions), rates, samples };
  }));
  return { postLimit: AGE_POST_LIMIT, cohorts, recent, posts: [...postMap.values()].map(({ remoteId, remoteCreatedAt, body, sourceUrl }) => ({ remoteId, remoteCreatedAt, body: (body || '').slice(0, 140), sourceUrl })) };
}
