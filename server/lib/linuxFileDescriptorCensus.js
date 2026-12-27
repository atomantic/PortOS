/** Bounded Linux process descriptor counts, run only in a short-lived diagnostic child. */
import { opendirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_PROCESSES = 4096;
const MAX_PER_PROCESS = 100_000;
const MAX_ROWS = 10;
const BUDGET_MS = 1100;

const processLabel = name => name.trim().replace(/[^a-zA-Z0-9 ._+-]/g, '?').slice(0, 32) || 'Unknown';

export function countLinuxFileDescriptors({ root = '/proc', now = () => performance.now(), maxProcesses = MAX_PROCESSES, maxPerProcess = MAX_PER_PROCESS } = {}) {
  const deadline = now() + BUDGET_MS;
  const rows = [];
  let scanned = 0;
  let skipped = 0;
  let partial = false;
  const proc = opendirSync(root, { bufferSize: 32 });
  try {
    let entry;
    while ((entry = proc.readSync()) !== null) {
      if (now() >= deadline || scanned + skipped >= maxProcesses) { partial = true; break; }
      if (!/^\d{1,10}$/.test(entry.name)) continue;
      const pid = Number(entry.name);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      let fd;
      try {
        // Count directory entries only. Never follow descriptor symlinks, inspect
        // open filenames/socket endpoints, or read process command-line arguments.
        fd = opendirSync(join(root, entry.name, 'fd'), { bufferSize: 32 });
        let count = 0;
        let item;
        let truncated = false;
        while ((item = fd.readSync()) !== null) {
          if (now() >= deadline || count >= maxPerProcess) { truncated = true; partial = true; break; }
          if (/^\d+$/.test(item.name)) count++;
        }
        fd.closeSync();
        fd = null;
        if (truncated) { skipped++; continue; }
        const name = processLabel(readFileSync(join(root, entry.name, 'comm'), 'utf8').slice(0, 128));
        scanned++;
        rows.push({ pid, name, count });
        rows.sort((a, b) => b.count - a.count || a.pid - b.pid);
        if (rows.length > MAX_ROWS) rows.pop();
      } catch {
        skipped++;
        partial = true;
      } finally {
        try { fd?.closeSync(); } catch { /* process exited */ }
      }
    }
  } finally { proc.closeSync(); }
  return { rows, scanned, skipped, partial };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { process.stdout.write(JSON.stringify(countLinuxFileDescriptors())); }
  catch { process.exitCode = 1; }
}
