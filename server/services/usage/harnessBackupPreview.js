import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { claudeProjectsRoot, previewClaudeUsageDays } from '../claudeCodeTranscriptUsage.js';
import { usageDayKeyer } from '../nativeUsageDayStore.js';
import { NATIVE_USAGE_STORES, scanCodexUsageDays } from '../nativeUsageHistory.js';

async function directory(path) {
  const info = await lstat(path).catch(() => null);
  return info?.isDirectory() ? realpath(path).catch(() => null) : null;
}

const sumDay = models => Object.values(models ?? {}).reduce((sum, row) =>
  sum + (row.input || 0) + (row.output || 0) + (row.cacheRead || 0) + (row.cacheWrite || 0), 0);

function compareDays(observed, saved) {
  const dates = Object.keys(observed).sort();
  let observedTokens = 0;
  let savedTokens = 0;
  let daysAboveSaved = 0;
  for (const date of dates) {
    const current = sumDay(observed[date]);
    const previous = sumDay(saved[date]);
    observedTokens += current;
    savedTokens += previous;
    if (current > previous) daysAboveSaved += 1;
  }
  if (![observedTokens, savedTokens].every(Number.isSafeInteger)) return { incomplete: 'counter_overflow' };
  return { from: dates[0] ?? null, to: dates.at(-1) ?? null, observedTokens, savedTokens, daysAboveSaved };
}

// One explicit, bounded host scan at a time. These are observations, never an
// import receipt: some persisted usage may no longer exist in any raw source.
let scanning = false;
export async function previewHarnessBackupUsage({ family, backupPath, signal, liveRoot, savedStore }) {
  if (scanning) throw new ServerError('A backup preview is already running.', { status: 409 });
  scanning = true;
  try {
    if (!isAbsolute(backupPath)) throw new ServerError('Select the absolute path to a harness backup folder.', { status: 400 });
    const backup = await directory(backupPath);
    if (!backup) throw new ServerError('The backup folder is unavailable or is a symbolic link.', { status: 400 });
    const source = family === 'claude' ? await directory(join(backup, 'projects')) : backup;
    if (!source) throw new ServerError('Select a Claude backup folder that contains a projects directory.', { status: 400 });
    const configured = liveRoot ?? (family === 'claude' ? claudeProjectsRoot() : process.env.CODEX_HOME || join(homedir(), '.codex'));
    const live = await directory(configured);
    if (live === source) throw new ServerError('Select an old backup, not the active harness folder.', { status: 400 });
    if (!live && (await lstat(configured).catch(error => error.code === 'ENOENT' ? null : true))) {
      return { complete: false, reason: 'unreadable_live_root' };
    }
    const roots = [source, ...(live ? [live] : [])];
    // Read first: the backup is filed under the days the saved history uses.
    const saved = await (savedStore ?? NATIVE_USAGE_STORES[family]).read().catch(() => null);
    if (!saved) return { complete: false, reason: 'unreadable_saved_usage' };
    const scan = family === 'claude' ? previewClaudeUsageDays : scanCodexUsageDays;
    const result = await scan({ roots, signal, dayOf: usageDayKeyer(saved) });
    if (result.incomplete) return { complete: false, reason: result.incomplete, filesScanned: result.filesScanned };
    const comparison = compareDays(result.days, saved.days);
    if (comparison.incomplete) return { complete: false, reason: comparison.incomplete, filesScanned: result.filesScanned };
    return { complete: true, filesScanned: result.filesScanned, includesLive: Boolean(live), ...comparison };
  } finally {
    scanning = false;
  }
}
