/**
 * Schedules the saved-post watch: a five-minute tick checks each enabled X account whose own interval has elapsed.
 *
 * The tick only reads the database and the signed-in managed browser; it makes
 * no AI provider call. Agent triage is queued only for accounts whose owner
 * turned the watch on, which is the configured schedule the provider policy allows.
 */
import { schedule } from './eventScheduler.js';
import { emitToOperators } from './socketIo.js';
import { cosEvents } from './cos/cosEvents.js';
import { checkDueSavedWatches, onXSavedChanged, settleXSavedTaskChange } from './xSaved.js';

const EVENT_ID = 'x-saved-watch';
const TICK_MS = 5 * 60_000;
let started = false;

export function startXSavedWatchScheduler() {
  if (started) return;
  started = true;
  onXSavedChanged((accountId) => emitToOperators('x:saved:changed', { accountId }));
  // Investigations settle from their CoS tasks; each check also reconciles any change this missed.
  cosEvents.on('tasks:changed', (change) => {
    settleXSavedTaskChange(change)?.catch((error) => {
      console.error(`❌ X saved investigation settlement failed: ${error?.message || error}`);
    });
  });
  schedule({
    id: EVENT_ID,
    type: 'interval',
    intervalMs: TICK_MS,
    handler: () => checkDueSavedWatches().catch((error) => {
      console.log(`⚠️ X saved-post watch tick skipped: ${error?.message || error}`);
    }),
    metadata: { source: 'xSavedWatch' },
  });
}
