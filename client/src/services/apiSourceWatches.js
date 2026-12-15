/** Read, configure and preview watches for saved Brain links and feed subscriptions. */

import { request } from './apiCore.js';

export const getSourceWatches = (type, options) => request(`/brain/watches?${new URLSearchParams({ sourceType: type })}`, options);
export const saveSourceWatch = (type, id, settings, options) => request(`/brain/watches/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, {
  ...options, method: 'PUT', body: JSON.stringify(settings),
});
export const previewSourceWatch = (type, id, settings, options) => request(`/brain/watches/${encodeURIComponent(type)}/${encodeURIComponent(id)}/preview`, {
  ...options, method: 'POST', body: JSON.stringify(settings),
});
export const removeSourceWatch = (type, id, options) => request(`/brain/watches/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, {
  ...options, method: 'DELETE',
});
