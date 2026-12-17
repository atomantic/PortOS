/**
 * Telegram goal check-in log (`data/telegram/checkins.json`): its write queue
 * and strict load/save. Kept apart from the bot service so a live backup
 * restore can fence check-in writes without loading the bot.
 */

import { join } from 'path';
import { PATHS, readJSONFileStrict, atomicWrite } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';

export const CHECKINS_DIR = join(PATHS.data, 'telegram');
const CHECKINS_FILE = join(CHECKINS_DIR, 'checkins.json');

/** Serializes every load -> mutate -> save cycle on checkins.json. */
export const queueCheckinsWrite = createFileWriteQueue();

export const withLiveRestore = (restore) => queueCheckinsWrite(() => restore());

/**
 * Load the check-in log, or `null` when the file is present but unreadable.
 *
 * Strict (#4115) with a null sentinel rather than a throw: every caller runs
 * inside a `bot.on(...)` handler that node-telegram-bot-api never awaits, so a
 * rejection would leak as an unhandled rejection instead of reaching a caller.
 * Callers must bail on `null` — `handleCheckinResponse` is a
 * `load → push → atomicWrite`, so treating an unreadable file as "no check-ins
 * yet" would write a one-entry log over the user's entire check-in history.
 *
 * A file that reads cleanly but has no `checkins` array is untrustworthy for the
 * same reason and gets the same `null`: we can't interpret it, so we must not
 * replace it. Only ENOENT yields the real empty log (the default below).
 *
 * @returns {Promise<{checkins: Array}|null>} the log, or null if untrustworthy
 */
export async function loadCheckins() {
  const { ok, value } = await readJSONFileStrict(CHECKINS_FILE, { checkins: [] });
  if (!ok || !Array.isArray(value?.checkins)) {
    console.error(`📱 Telegram: check-in log at data/telegram/checkins.json is unreadable — refusing to overwrite it`);
    return null;
  }
  return value;
}

export async function saveCheckins(data) {
  await atomicWrite(CHECKINS_FILE, data);
}
