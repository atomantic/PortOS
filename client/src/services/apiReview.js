/**
 * Review hub.
 */

import { request, queryString } from './apiCore.js';
import { ACTION_QUEUE_CHANGED } from '../constants/events.js';

const actionChanged = (result) => {
  window.dispatchEvent(new Event(ACTION_QUEUE_CHANGED));
  return result;
};
export const claimReviewQueueDelivery = (id, options = {}) => request('/review/queue/delivery', {
  method: 'POST', body: JSON.stringify({ id }), ...options,
});

// Review Hub
// Cross-domain live queue (source-owned obligations plus domain projections).
// Keep transport options (silent, headers, abort signal) separate from the
// pagination query so callers can continue using the old options-only shape.
export const getReviewQueue = ({ view, limit, cursor, ...options } = {}) => {
  const query = queryString({ view, limit, cursor });
  return request(`/review/queue${query}`, options);
};
// Resolve a single queue row in place (id is `<source>:<rawId>`). Source-owned
// approvals may pass `operation` (approve/reject); feedback's `rate` operation
// additionally carries the required rating and optional comment. Transport
// options stay out of the JSON body.
export const resolveReviewQueueItem = (id, { operation, rating, comment, ...options } = {}) => request('/review/queue/resolve', {
  method: 'POST',
  body: JSON.stringify({
    id,
    ...(operation ? { operation } : {}),
    ...(rating ? { rating } : {}),
    ...(comment !== undefined ? { comment } : {}),
  }),
  ...options
}).then(actionChanged);
// Persist a presentation-only queue decision. The server re-reads the source
// row and checks the revision the user saw before marking that occurrence done.
export const triageReviewQueueItem = (id, { operation, snoozedUntil, observed, ...options } = {}) => request('/review/queue/triage', {
  method: 'POST',
  body: JSON.stringify({
    id,
    operation,
    ...(snoozedUntil ? { snoozedUntil } : {}),
    ...(observed ? { observed } : {}),
  }),
  ...options
}).then(actionChanged);
// Promote an Ask row's latest assistant answer into Brain, a CoS task, or a
// Goal's progress in place (id is `ask:<conversationId>`, target is
// 'brain' | 'task' | 'goal'; goalId is required for the 'goal' target).
export const promoteAskReviewQueueItem = (id, target, { goalId, ...options } = {}) => request('/review/queue/promote-ask', {
  method: 'POST',
  body: JSON.stringify({ id, target, ...(goalId ? { goalId } : {}) }),
  ...options
}).then(actionChanged);
export const updateReviewItem = (id, data, options = {}) => request(`/review/items/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(data),
  ...options
});

export const getRequiredCiMigration = (id, options = {}) => request(
  `/review/required-ci-migrations/${encodeURIComponent(id)}`, options,
);
export const applyRequiredCiMigration = (notificationId, revision, password) => request(
  '/review/required-ci-migrations/apply',
  { method: 'POST', body: JSON.stringify({ notificationId, revision, password }), silent: true },
).then(actionChanged);
