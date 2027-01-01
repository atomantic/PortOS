/**
 * Apply the Grok usage repair to the server's in-memory ledger.
 *
 * Reconcile on the Usage page calls this from the historical-backfill job, on
 * the same thread that owns the usage ledger. A separate process writing the
 * ledger would lose to the server's next save. Repair ids already on the ledger make
 * a repeat a no-op. A backup of the ledger is saved before the first write of a
 * batch that has something to add.
 *
 * The CLI script is a dry-run and stopped-server wrapper around these two
 * functions. Cache-rate corrections are not part of either path: the report
 * prices tokens when it is built.
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { PATHS } from '../lib/fileUtils.js';
import { parseGrokTurns } from '../lib/provider/providerTranscriptUsage.js';
import { grokUsageProviderIdFromList } from './grokMediaUsage.js';
import { getUserTimezone } from './userTimezone.js';
import {
  galleryImageUsageEvent,
  imagineEventsFromGrokSession,
  planGrokUsageRepair,
  summarizeGrokRepairAdditions,
  videoHistoryUsageEvents,
} from './grokUsageRepair.js';
import {
  collectGallery, faultLabel, listNames, oneLine, providerIdFromFile, readJson, usageDayAt,
} from './usage/galleryUsageRepair.js';
import { addDatedUsageBatch, backupUsageRepairLedger, loadUsage, readUsageRepairLedger } from './usage/usage.js';

const LABEL = 'Grok';
const SCOPE = 'Grok usage repair';

async function fileMtime(path) {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

async function collectSessions(home, timezone) {
  const root = join(home, '.grok', 'sessions');
  const turns = [];
  const fastTurns = [];
  const media = [];
  for (const dirName of await listNames(root, { directories: true, scope: SCOPE })) {
    let cwd = dirName;
    try { cwd = decodeURIComponent(dirName); } catch { /* keep the raw directory name */ }
    const cwdDir = join(root, dirName);
    for (const sessionId of await listNames(cwdDir, { directories: true, scope: SCOPE })) {
      try {
        const sessionDir = join(cwdDir, sessionId);
        const updatesPath = join(sessionDir, 'updates.jsonl');
        const updatesText = await readFile(updatesPath, 'utf8').catch(() => '');
        if (updatesText) {
          const parsed = parseGrokTurns(updatesText);
          for (const turn of parsed.longTurns || []) turns.push(turn);
          for (const turn of parsed.fastTurns || []) fastTurns.push(turn);
        }
        const summary = await readJson(join(sessionDir, 'summary.json'), null, {
          label: `summary.json for session ${oneLine(sessionId)}`, scope: SCOPE,
        });
        const chatPath = join(sessionDir, 'chat_history.jsonl');
        const stamp = Date.parse(summary?.updated_at || summary?.created_at || '')
          || await fileMtime(chatPath)
          || await fileMtime(updatesPath);
        const day = usageDayAt(stamp, timezone);
        const chatText = await readFile(chatPath, 'utf8').catch(() => '');
        media.push(...imagineEventsFromGrokSession({
          chatText, updatesText, sessionId, cwd, day,
        }));
      } catch (err) {
        // One bad session must not drop the gallery, video history, or the
        // sessions already read.
        console.warn(`⚠️ Grok usage repair skipped session ${oneLine(sessionId)} (${faultLabel(err)})`);
      }
      await yieldToEventLoop();
    }
  }
  return { turns, fastTurns, media };
}

const collectGrokGallery = (dataDir, timezone) => collectGallery(dataDir, {
  toEvent: (meta) => galleryImageUsageEvent(meta, timezone), label: LABEL,
});

async function collectVideos(dataDir, timezone) {
  const history = await readJson(join(dataDir, 'video-history.json'), [], { label: 'video-history.json', scope: SCOPE });
  const media = [];
  for (const entry of Array.isArray(history) ? history : []) {
    try {
      media.push(...videoHistoryUsageEvents(entry, timezone));
    } catch (err) {
      console.warn(`⚠️ Grok usage repair skipped a video history entry (${faultLabel(err)})`);
    }
  }
  return media;
}

const providerIdFromGrokFile = (dataDir) => providerIdFromFile(dataDir, {
  family: 'grok', fromList: grokUsageProviderIdFromList, label: LABEL,
});

/**
 * Read sessions, the gallery, and video history without touching the ledger.
 * `repairIds` default to the on-disk list so a dry run does not load the
 * server's in-memory copy.
 */
export async function planGrokUsageRepairFromDisk({
  home = homedir(),
  dataDir = PATHS.data,
  repairIds = null,
  providerId = null,
  ledger = null,
} = {}) {
  ledger ??= await readUsageRepairLedger(dataDir);
  // The watermark lives in the ledger; an install that has not scanned since the
  // move still has it only in the legacy file.
  const scan = ledger?.interactiveScan ?? await readJson(join(dataDir, 'usage-interactive-scan.json'), { watermarks: {} }, {
    label: 'usage-interactive-scan.json', scope: SCOPE,
  });
  const watermarkMs = typeof scan?.watermarks?.grok === 'number' ? scan.watermarks.grok : null;
  const storedIds = repairIds ?? ledger?.grokRepairIds;
  const timezone = await getUserTimezone();
  const sessions = await collectSessions(home, timezone);
  return planGrokUsageRepair({
    turns: sessions.turns,
    fastTurns: sessions.fastTurns,
    media: [
      ...sessions.media,
      ...await collectGrokGallery(dataDir, timezone),
      ...await collectVideos(dataDir, timezone),
    ],
    repairIds: Array.isArray(storedIds) ? storedIds : [],
    watermarkMs,
    providerId: providerId || await providerIdFromGrokFile(dataDir),
    timezone,
  });
}

/**
 * Plan against committed repair ids and add missing rows to the local ledger.
 * @returns {Promise<{ added: number, turns: number, images: number, videos: number,
 *   backedUp: boolean, note: string|null, backupDir: string|null }>}
 */
export async function applyGrokUsageRepair({
  home = homedir(),
  dataDir = PATHS.data,
  providers = null,
  providerId = null,
} = {}) {
  if (resolve(dataDir) !== resolve(PATHS.data)) {
    throw new Error('Grok usage repair writes only the active install ledger');
  }
  const ledger = await loadUsage({ includeRepairEvidence: true });
  const resolvedProviderId = providerId
    || (providers ? grokUsageProviderIdFromList(providers) : await providerIdFromGrokFile(dataDir));
  const plan = await planGrokUsageRepairFromDisk({
    home,
    dataDir,
    ledger,
    providerId: resolvedProviderId,
  });
  const note = plan.notes[0] || null;
  if (plan.additions.length === 0) {
    return { ...summarizeGrokRepairAdditions([]), backedUp: false, note, backupDir: null };
  }
  const backupDir = await backupUsageRepairLedger(dataDir, 'grok-usage', { includeWatermark: true });
  const written = await addDatedUsageBatch(plan.additions);
  return { ...summarizeGrokRepairAdditions(written), backedUp: true, note, backupDir };
}
