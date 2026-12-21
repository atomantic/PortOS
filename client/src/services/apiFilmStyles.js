/**
 * Film styles API: the Develop look preview (#25119) under `/film-styles`. Server: server/routes/filmStyles.js.
 */

import { request } from './apiCore.js';

// Stateless reference-to-shot look plan; saves nothing and queues nothing. Body: lookDevelopmentPreviewSchema.
export const previewLookDevelopment = (input, options = {}) => request('/film-styles/look-development/preview', {
  ...options, method: 'POST', body: JSON.stringify(input),
});
