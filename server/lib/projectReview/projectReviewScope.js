/**
 * What a director review looks at, and which run a new one has to wait for.
 *
 * A run without a `scope` looks at the whole project. `{ type: 'code' }` looks
 * only at the code that draws a Music Video's shots, and with a `sceneId` at
 * one shot's. Pure and browser-safe.
 */

// `stopping`: the director canceled a run whose agent may still be editing; it
// stays open (busy, findings held) until Chief of Staff confirms the agent ended.
const OPEN_STATUSES = new Set(['queued', 'running', 'stopping']);

export const isOpenReview = (review) => OPEN_STATUSES.has(review?.status);

export const isSameReviewScope = (a, b) => (a?.type || null) === (b?.type || null) && (a?.sceneId || null) === (b?.sceneId || null);

/** The open run that keeps a new one from starting: agents that edit take turns, reviews of different things do not. */
export const blockingReview = (list, mode, scope = null) => list.find((entry) => isOpenReview(entry) && entry.mode === mode
  && !entry.sourceReviewId && (mode === 'action' || isSameReviewScope(entry.scope, scope))) || null;
