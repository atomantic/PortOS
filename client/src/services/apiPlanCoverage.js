/**
 * Plan coverage API (#25122): the preview and check Film and Music Video share, plus on-request take evidence (local transcription, contact sheet). Server: server/routes/film/planCoverage.js.
 */

import { request } from './apiCore.js';

export const previewCoveragePlan = (input, options = {}) => request('/plan-coverage/preview', { method: 'POST', body: JSON.stringify(input), ...options });

export const checkCoveragePlan = (input, plan, options = {}) => request('/plan-coverage/check', { method: 'POST', body: JSON.stringify({ input, plan }), ...options });

export const transcribeCoverageTake = ({ filename, syncSec, window }, options = {}) => request('/plan-coverage/transcribe', { method: 'POST', body: JSON.stringify({ filename, syncSec, window }), ...options });

export const coverageContactSheet = ({ filename, syncSec, study }, options = {}) => request('/plan-coverage/contact-sheet', { method: 'POST', body: JSON.stringify({ filename, syncSec, study }), ...options });
