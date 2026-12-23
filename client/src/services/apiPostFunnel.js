/** Fire-and-forget reporting of daily POST prompt funnel steps. */

import { request } from './apiCore.js';

// Measurement must never interrupt practice, so failures are swallowed.
export const reportPostFunnelStep = (step, surface) => request('/meatspace/post/funnel', {
  method: 'POST',
  body: JSON.stringify({ step, ...(surface ? { surface } : {}) }),
  silent: true,
}).catch(() => {});
