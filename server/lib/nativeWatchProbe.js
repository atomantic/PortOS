/**
 * Probe whether this host delivers native file-change notifications at all.
 *
 * `fs.watch` fails silently when the OS notification service stops delivering
 * (on macOS a wedged `fseventsd`): the handle opens without an error and simply
 * never fires. Everything built on it (fsWatcher.js, certificate reloads, watcher
 * tests) then looks like a product regression. This probe writes into a fresh
 * temporary directory and counts what the native watcher reports, so callers can
 * tell "the host lost notifications" from "the code broke".
 */

import { watch as fsWatch } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from './fileCore.js';

/** The host capability an agent may name in `recovery: { mode: 'host', capability }`. */
export const NATIVE_FILE_NOTIFICATIONS = 'native-file-notifications';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Spread writes over a couple of seconds: an FSEvents stream goes live
 * asynchronously after `fs.watch` returns, so one early write can be missed on a
 * healthy host. Any delivered event proves the stream works.
 *
 * @returns {Promise<{available: boolean, writes: number, events: number, error?: string}>}
 */
export async function probeNativeFileNotifications({
  root = tmpdir(), writes = 12, intervalMs = 150, settleMs = 1000, watch = fsWatch,
} = {}) {
  const dir = await mkdtemp(join(root, 'portos-watch-probe-'));
  let events = 0;
  let watchError = null;
  let handle = null;
  try {
    handle = watch(dir, { persistent: false }, () => { events++; });
    handle.on('error', (err) => { watchError = err; });
    for (let i = 0; i < writes && events === 0; i++) {
      await writeFile(join(dir, `probe-${i}`), String(i));
      await sleep(intervalMs);
    }
    if (events === 0) await sleep(settleMs);
  } catch (err) {
    watchError = err;
  } finally {
    handle?.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  // A watch that cannot even open is a different failure (permissions, limits);
  // report it, but only "opened and stayed silent" is the outage this detects.
  if (watchError) return { available: false, writes, events, error: watchError.code || watchError.message };
  return { available: events > 0, writes, events };
}

/**
 * CPU and memory of the macOS file-event daemon, as evidence for the alert. A
 * wedged `fseventsd` typically pins a core and grows to gigabytes. Null when the
 * platform has no such daemon or `ps` is unavailable.
 */
export async function readFileEventDaemonUsage({ platform = process.platform, exec = execFileAsync } = {}) {
  if (platform !== 'darwin') return null;
  const result = await exec('ps', ['-axo', 'pcpu=,rss=,comm='], { encoding: 'utf8', timeout: 5000 }).catch(() => null);
  return parseFileEventDaemonUsage(result?.stdout);
}

export function parseFileEventDaemonUsage(stdout) {
  if (typeof stdout !== 'string') return null;
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^([\d.]+)\s+(\d+)\s+(.+)$/);
    if (!match || !/(^|\/)fseventsd$/.test(match[3])) continue;
    return { cpuPercent: Number(match[1]), rssBytes: Number(match[2]) * 1024 };
  }
  return null;
}
