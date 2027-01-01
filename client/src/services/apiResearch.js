/** Web research: ask a question, follow or cancel its run, and read the saved cited reports. */

import { request, queryString } from './apiCore.js';

const reportPath = (id, suffix = '') => `/brain/research/${encodeURIComponent(id)}${suffix}`;
const post = (path, body, options) => request(path, { method: 'POST', body: JSON.stringify(body), ...options });

// `{ q, limit, offset }`. Resolves to `{ items, total, limit, offset }` without the report text.
export const listResearchReports = (filters = {}, options = {}) => request(`/brain/research${queryString(filters)}`, options);

export const getResearchReport = (id, options = {}) => request(reportPath(id), options);

// The exact prompt a run with this question and depth sends. Starts nothing.
export const previewResearch = ({ question, depth }, options = {}) => post('/brain/research/preview', { question, depth }, options);

// `{ question, depth, providerId, model, effort }`. Resolves to the running report.
export const startResearch = (input, options = {}) => post('/brain/research', input, options);

export const cancelResearch = (id, options = {}) => post(reportPath(id, '/cancel'), {}, options);

// Looks for each source's quote on its page again. Resolves to the report, marked `checking`.
export const checkResearchSources = (id, options = {}) => post(reportPath(id, '/check'), {}, options);

export const deleteResearchReport = (id, options = {}) => request(reportPath(id), { method: 'DELETE', ...options });
