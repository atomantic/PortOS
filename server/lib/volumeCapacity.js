/** Finder-style available storage for health reporting. macOS may reclaim
 * snapshots and caches, whereas statfs reports only immediately free blocks.
 *
 * Write admission and emergency disk reserves must still use statfs.
 */
import { runCliBounded } from './runCliBounded.js';
import { parseFilesystemStats } from './fileCore.js';

const CAPACITY_SCRIPT = `ObjC.import("Foundation");
function run(paths) {
  return JSON.stringify(paths.map(path => {
    const url = $.NSURL.fileURLWithPath(path);
    const value = Ref();
    return url.getResourceValueForKeyError(value, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null)
      ? ObjC.unwrap(value[0]) : null;
  }));
}`;

export async function readMacAvailableCapacity(paths, { platform = process.platform, run = runCliBounded } = {}) {
  const unavailable = paths.map(() => null);
  if (platform !== 'darwin') return unavailable;
  try {
    const result = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CAPACITY_SCRIPT, '--', ...paths], { timeoutMs: 3000 });
    if (result.code !== 0) return unavailable;
    const values = JSON.parse(result.stdout);
    if (!Array.isArray(values) || values.length !== paths.length) return unavailable;
    return values.map(value => Number.isSafeInteger(value) && value >= 0 ? value : null);
  } catch {
    return unavailable;
  }
}

/** Preserve the low-level measurement separately; only the reporting estimate
 * can include reclaimable bytes. Never reinterpret an unavailable statfs as 0.
 */
export function parseHealthCapacity(stats, available) {
  const raw = parseFilesystemStats(stats);
  if (!raw || !Number.isSafeInteger(available) || available < 0) return raw;
  const free = Math.min(raw.total, Math.max(raw.free, available));
  const used = raw.total - free;
  return {
    ...raw, free, used, freeBytes: free, usedBytes: used,
    usagePercent: Math.round(used / raw.total * 100),
    immediateFree: raw.free,
    immediateUsagePercent: raw.usagePercent,
    capacityKind: 'macos-important',
  };
}

/** macOS Finder reports decimal GB/TB, not binary GiB/TiB. */
export function formatFinderCapacity(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return `${(bytes / 1000 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}
