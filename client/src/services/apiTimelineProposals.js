/**
 * AI edit proposals of a Video Timeline project: list them, preview the exact prompt, ask for one, accept it or dismiss it.
 */

import { request } from './apiCore.js';

const path = (projectId, rest = '') => `/video-timeline/projects/${encodeURIComponent(projectId)}/proposals${rest}`;

export const listTimelineProposals = (projectId, options = {}) => request(path(projectId), options);
// The text a request would send now: `{ sentPrompt, promptAdditions, limit }`. Calls no model.
export const previewTimelineProposal = (projectId, body, options = {}) => request(path(projectId, '/prompt'), {
  ...options, method: 'POST', body: JSON.stringify(body),
});
// One call to the provider in `body`. Aborting `options.signal` stops the run on the server.
export const createTimelineProposal = (projectId, body, options = {}) => request(path(projectId), {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const acceptTimelineProposal = (projectId, proposalId, expectedUpdatedAt, options = {}) => request(path(projectId, `/${encodeURIComponent(proposalId)}/accept`), {
  ...options, method: 'POST', body: JSON.stringify({ expectedUpdatedAt }),
});
export const dismissTimelineProposal = (projectId, proposalId, options = {}) => request(path(projectId, `/${encodeURIComponent(proposalId)}`), {
  ...options, method: 'DELETE',
});
