/**
 * Series Autopilot — pause result for a judge/verify call that refused over-window
 * content (`assertContentFitsWindow`, server/lib/contextBudget.js).
 */

import { CONTENT_OVER_WINDOW_CODE } from '../../../lib/contextBudget.js';

// The refusal's own message becomes the pause reason, so the banner names the
// character count, the budget and the model. Returns null for any other error.
// gapFiled:true — the pause already names the fix, like the budget pause.
export function contentOverWindowPause(err) {
  if (err?.code !== CONTENT_OVER_WINDOW_CODE) return null;
  return { pause: true, gapFiled: true, pauseKind: 'contentOverWindow', reason: err.message };
}
