/** Runway Creative workspace OAuth and media calls, separate from Runway Dev. */
import { request } from './apiCore.js';

export const runwayCreativeStatus = (options) => request('/video-gen/runway-creative/status', options);
export const runwayCreativeConnect = (data, options) => request('/video-gen/runway-creative/connect', { method: 'POST', body: JSON.stringify(data), ...options });
export const runwayCreativeCallback = (data, options) => request('/video-gen/runway-creative/callback', { method: 'POST', body: JSON.stringify(data), ...options });
export const runwayCreativeDisconnect = (options) => request('/video-gen/runway-creative/disconnect', { method: 'POST', ...options });
export const runwayCreativeModels = (options) => request('/video-gen/runway-creative/models', { method: 'POST', ...options });
export const runwayCreativeGenerate = (data, options) => request('/video-gen/runway-creative/generate', {
  method: 'POST', body: data instanceof FormData ? data : JSON.stringify(data), ...options,
});
export const runwayCreativeTask = (data, options) => request('/video-gen/runway-creative/task', { method: 'POST', body: JSON.stringify(data), ...options });
export const runwayCreativeImport = (data, options) => request('/video-gen/runway-creative/import', { method: 'POST', body: JSON.stringify(data), ...options });
export const runwayCreativePreview = (data, options) => request('/video-gen/runway-creative/preview', { method: 'POST', body: JSON.stringify(data), ...options });
