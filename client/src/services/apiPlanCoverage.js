/**
 * Plan coverage API (#25122): the read-only preview and check Film and Music Video share. Server: server/routes/film/planCoverage.js.
 */

import { request } from './apiCore.js';

export const previewCoveragePlan = (input, options = {}) => request('/plan-coverage/preview', { method: 'POST', body: JSON.stringify(input), ...options });

export const checkCoveragePlan = (input, plan, options = {}) => request('/plan-coverage/check', { method: 'POST', body: JSON.stringify({ input, plan }), ...options });
