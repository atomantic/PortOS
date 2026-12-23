/**
 * Music Video render spend hook: every paid image or clip a media job completes for a music
 * video (tagged `musicVideoProjectId` or `musicVideo.projectId`) lands in that project's spend
 * ledger, and one for a film (tagged `filmShot`) in that film's (`film:<workId>`, #24999), whether a shot card, the generic Video Gen / Image Gen routes, an agent test or a
 * plate rendered it, and whether or not it ever becomes a take (#16506).
 *
 * A render that fails or is canceled after a billed-on-submit lane (Higgsfield, Google, Vivix) accepted
 * the request was still charged, and so was one a restart interrupted: it is recorded with its
 * `outcome` and the job's stored estimate (#24697).
 *
 * Best-effort bookkeeping: a failure is logged, never thrown. Mounted once at server boot; it
 * only listens.
 */

import { mediaJobEvents } from './mediaJobQueue/index.js';
import { isMeteredProjectRender, recordCompletedRender } from './musicVideo/render/renderSpend.js';

const inFlight = new Set();
const TERMINAL_EVENTS = ['completed', 'failed', 'canceled', 'restartFailed'];
let handler = null;

export function initMusicVideoRenderSpendHook() {
  if (handler) return;
  handler = (job) => {
    if (!isMeteredProjectRender(job)) return;
    const handled = recordCompletedRender(job)
      .catch((err) => console.error(`❌ music-video spend hook failed for job ${String(job.id).slice(0, 8)}: ${err?.message || err}`));
    inFlight.add(handled);
    handled.finally(() => inFlight.delete(handled));
  };
  for (const event of TERMINAL_EVENTS) mediaJobEvents.on(event, handler);
  console.log('💵 Music Video render spend hook initialized');
}

export const __testing = {
  reset() {
    if (handler) for (const event of TERMINAL_EVENTS) mediaJobEvents.off(event, handler);
    handler = null;
  },
  async drain() {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  },
};
