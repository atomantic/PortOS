/** Read, configure and preview watches for saved Brain links and feed subscriptions. */

import { request } from './apiCore.js';

const ROOT = '/brain/watches';
const sourcePath = (type, id) => `${ROOT}/${type}/${encodeURIComponent(id)}`;

export const getSourceWatches = (type, options) => request(`${ROOT}?sourceType=${type}`, options);
export const saveSourceWatch = (type, id, settings, options) => request(sourcePath(type, id), {
  ...options, method: 'PUT', body: JSON.stringify(settings),
});
export const previewSourceWatch = (type, id, settings, options) => request(`${sourcePath(type, id)}/preview`, {
  ...options, method: 'POST', body: JSON.stringify(settings),
});
export const removeSourceWatch = (type, id, options) => request(sourcePath(type, id), {
  ...options, method: 'DELETE',
});
