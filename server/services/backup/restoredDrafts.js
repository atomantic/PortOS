/**
 * Clear the send times in message drafts that a file restore brought back.
 *
 * A snapshot can hold an approved draft that was scheduled then and has been sent since. Its time would
 * send the message again. This runs before any store loads, so it changes the file directly.
 */
import { join } from 'node:path';
import { atomicWrite, PATHS, readJSONFileStrict } from '../../lib/fileUtils.js';

const DRAFTS_FILE = 'messages/drafts.json';

/** Whether a restore of this scope (null for everything) replaces the message drafts. */
export const restoresDrafts = scope => !scope || ['messages', DRAFTS_FILE].includes(scope.toLowerCase());

export async function clearRestoredSendTimes() {
  const path = join(PATHS.data, DRAFTS_FILE);
  const { value, readErrorCode } = await readJSONFileStrict(path, null, { logError: false, includeReadErrorCode: true });
  if (readErrorCode) throw new Error(`The message drafts could not be read (${readErrorCode})`);
  // Messages itself refuses a damaged store, so nothing in one can be sent.
  if (!Array.isArray(value)) return;
  const scheduled = value.filter(draft => draft?.sendAt !== undefined);
  if (scheduled.length === 0) return;
  for (const draft of scheduled) delete draft.sendAt;
  await atomicWrite(path, value, { mode: 0o600, dirMode: 0o700 });
  console.log(`💾 Restore cleared the send time of ${scheduled.length} message draft(s)`);
}
