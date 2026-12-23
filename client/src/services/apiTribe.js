/**
 * Tribe people (relationship rings + contacts), plus `getTribeDuplicateIdentifiers()` (`GET
 * /tribe/duplicate-identifiers`): a non-blocking report of emails/phones shared by more than one
 * person.
 */

import { request } from './apiCore.js';

export const getTribePeople = (options = {}) => {
  const params = new URLSearchParams();
  if (options.search) params.set('search', options.search);
  if (options.ring && options.ring !== 'all') params.set('ring', options.ring);
  const qs = params.toString();
  return request(`/tribe/people${qs ? `?${qs}` : ''}`, { silent: options.silent });
};

// Emails/phones shared by more than one person (#5908) — a non-blocking report,
// never a merge. Read-only and cheap: safe to call on every Tribe page load.
export const getTribeDuplicateIdentifiers = (options = {}) =>
  request('/tribe/duplicate-identifiers', { silent: options.silent });

export const getTribeCareSummary = (options = {}) => {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  return request(`/tribe/care${qs ? `?${qs}` : ''}`, { silent: options.silent });
};

// `options` lets a caller suppress request()'s auto-toast with `{ silent: true }`
// when it already renders its own error UI.
export const createTribePerson = (data, options = {}) => request('/tribe/people', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

export const updateTribePerson = (id, data, options = {}) => request(`/tribe/people/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options,
});

export const deleteTribePerson = (id, options = {}) => request(`/tribe/people/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

// Newest first; `before` is the previous page's `nextCursor`.
export const getTribeTouchpoints = (personId, { limit = 50, before } = {}, options = {}) =>
  request(`/tribe/people/${encodeURIComponent(personId)}/touchpoints?${new URLSearchParams({ limit, ...(before ? { before } : {}) })}`, options);

export const createTribeTouchpoint = (personId, data = {}, options = {}) => request(`/tribe/people/${encodeURIComponent(personId)}/touchpoints`, {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

const touchpointPath = (personId, touchpointId) =>
  `/tribe/people/${encodeURIComponent(personId)}/touchpoints/${encodeURIComponent(touchpointId)}`;

export const updateTribeTouchpoint = (personId, touchpointId, data, options = {}) => request(touchpointPath(personId, touchpointId), {
  method: 'PATCH',
  body: JSON.stringify(data),
  ...options,
});

export const deleteTribeTouchpoint = (personId, touchpointId, options = {}) =>
  request(touchpointPath(personId, touchpointId), { method: 'DELETE', ...options });

export const getTribeMemoryLinks = (personId, options = {}) => request(`/tribe/people/${encodeURIComponent(personId)}/memories`, options);

export const linkTribeMemory = (personId, data, options = {}) => request(`/tribe/people/${encodeURIComponent(personId)}/memories`, {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

export const unlinkTribeMemory = (personId, memoryId, options = {}) =>
  request(`/tribe/people/${encodeURIComponent(personId)}/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE', ...options });

// Unanswered inbound threads from Tribe people, detected from the activity
// timeline (#2158). Read-only, no LLM.
export const getTribeOutreach = (options = {}) => {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  return request(`/tribe/outreach${qs ? `?${qs}` : ''}`, { silent: options.silent });
};

// Generate a grounded outreach draft for one detected thread (user-action-gated
// LLM call). Never sends — returns the filed draft for review.
export const generateTribeOutreachDraft = (seed, options = {}) =>
  request('/tribe/outreach/draft', {
    method: 'POST',
    body: JSON.stringify(seed),
    ...options,
  });
