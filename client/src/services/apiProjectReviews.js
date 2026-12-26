/** Director review endpoints for Film and Music Video projects: list, request, decide findings, apply with an agent, cancel. */

import { request } from './apiCore.js';

const base = (kind, targetId) => `/project-reviews/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`;
const post = (path, body, options) => request(path, { method: 'POST', body: JSON.stringify(body ?? {}), ...options });

// `{ kind, targetId, name, reviews }`, newest first.
export const getProjectReviews = (kind, targetId, options = {}) => request(base(kind, targetId), options);
// Body: { mode: 'review'|'action', scope?: { type: 'code', sceneId? }, note?, providerId?, model?, effort? }. 202 `{ review }`; the agent runs in Chief of Staff.
export const requestProjectReview = (kind, targetId, body, options = {}) => post(base(kind, targetId), body, options);
// `decision`: 'accept' (PortOS applies the finding's edit), 'dismiss' or 'reopen'. `{ review, finding }`.
export const decideProjectReviewFinding = (kind, targetId, reviewId, findingId, decision, options = {}) => post(
  `${base(kind, targetId)}/${encodeURIComponent(reviewId)}/findings/${encodeURIComponent(findingId)}`, { decision }, options,
);
// Body: { findingIds, note?, providerId?, model?, effort? }. 202 `{ review }`: an action run for those findings.
export const applyProjectReviewFindings = (kind, targetId, reviewId, body, options = {}) => post(`${base(kind, targetId)}/${encodeURIComponent(reviewId)}/apply`, body, options);
// `{ review, stillRunning }`: a running agent is stopped from Chief of Staff.
export const cancelProjectReview = (kind, targetId, reviewId, options = {}) => post(`${base(kind, targetId)}/${encodeURIComponent(reviewId)}/cancel`, {}, options);
