/**
 * Apple Health.
 */

import { request } from './apiCore.js';

// Apple Health
export const ingestAppleHealth = (data) => request('/health/ingest', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const getAppleHealthMetrics = (metricName, from, to, options = {}) => {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return request(`/health/metrics/${encodeURIComponent(metricName)}/daily?${params}`, options);
};
export const getAvailableHealthMetrics = (options) => request('/health/metrics/available', options);
export const getLatestHealthMetrics = (metricNames, options = {}) =>
  request(`/health/metrics/latest?${new URLSearchParams({ metrics: metricNames.join(',') })}`, options);
export const getAppleHealthCorrelation = (from, to, options) => {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return request(`/health/correlation?${params}`, options);
};
export const uploadAppleHealthXml = (file, options = {}) => {
  const formData = new FormData();
  formData.append('file', file);
  // request() detects FormData bodies and lets the browser set the multipart
  // boundary automatically. Accept `options` so callers with their own error
  // UI can pass `{ silent: true }` to suppress the helper's toast.
  return request('/health/import/xml', { method: 'POST', body: formData, ...options });
};

// Genome / Health Correlations
export const getGenomeHealthCorrelations = (options) => request('/insights/genome-health', options);
