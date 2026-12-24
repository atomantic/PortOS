/** House rules: reusable prompt lines for Music Video and Film renders. */

import { request } from './apiCore.js';

// → { rules, projectsOff, suggestions } where `projectsOff` lists `music-video:<id>` and `film:<work id>`.
export const getProductionRules = (options = {}) => request('/production-rules', options);
// → { days, minimum, stills, clips, noModel }, each kind `[{ model, takes, kept }]`.
export const getKeepRates = (options = {}) => request('/production-rules/keep-rates', options);
export const createProductionRule = (rule, options = {}) => request('/production-rules', { method: 'POST', body: JSON.stringify(rule), ...options });
export const updateProductionRule = (id, patch, options = {}) => request(`/production-rules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch), ...options });
export const deleteProductionRule = (id, options = {}) => request(`/production-rules/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const setHouseRulesOffForProject = (kind, id, off, options = {}) => request(`/production-rules/projects/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {
  method: 'PUT', body: JSON.stringify({ off }), ...options,
});
export const dismissRuleSuggestion = (reason, options = {}) => request(`/production-rules/suggestions/${encodeURIComponent(reason)}/dismiss`, { method: 'POST', body: '{}', ...options });
