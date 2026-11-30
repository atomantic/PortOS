/**
 * API client for security scans of Hugging Face models: list recorded scans, read one with its templates, run a scan.
 */

import { request } from './apiCore.js';

export const getModelScans = (options) => request('/local-llm/model-scans', options);

export const getModelScan = (key, options) => request(`/local-llm/model-scans/detail?key=${encodeURIComponent(key)}`, options);

// `target` is `{ backend, modelId }` (a local-LLM install id) or `{ repo, quant?, file? }`.
export const runModelScan = (target, options = {}) => request('/local-llm/model-scans', {
  method: 'POST',
  body: JSON.stringify(target),
  ...options,
});
