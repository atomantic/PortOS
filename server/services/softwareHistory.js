/**
 * Recent software and Homebrew maintenance outcomes for Settings › Software.
 *
 * Storage: `ephemeral-file` — `data/cache/software-maintenance-history.json` is
 * machine-local, never federated, and safe to delete. It keeps the last 20 job
 * outcomes so the page can show them after a restart. Losing it only hides that
 * list; the next job starts a new one. Overlapping writers share one file queue.
 */
import { mkdir, open, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PATHS, readJSONFile } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { assertNotRealDataWrite } from '../lib/testDataIsolation.js';

const MAX_RUNS = 20;
const TEXT = 240;
// Outcome sentences carry a bounded line of vendor output and must be saved whole.
const MESSAGE_TEXT = 500;
const filePath = () => join(PATHS.data, 'cache', 'software-maintenance-history.json');
const queueWrite = createFileWriteQueue();

const clip = (value, limit = TEXT) => {
  if (value == null) return null;
  const text = String(value).replace(/\/(?:Users|home)\/[^/\s]+/g, '/<home>').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, limit) : null;
};

function normalize(input = {}) {
  const packages = Array.isArray(input.packages) ? input.packages.map((name) => clip(name)).filter(Boolean).slice(0, 40) : [];
  const checks = Array.isArray(input.checks) ? input.checks.slice(0, 20).map((check) => ({
    id: clip(check?.id),
    label: clip(check?.label),
    ok: check?.ok === true,
  })) : [];
  return {
    at: new Date().toISOString(),
    area: input.area === 'homebrew' ? 'homebrew' : 'software',
    component: clip(input.component),
    packages,
    kind: clip(input.kind) || 'update',
    before: clip(input.before),
    after: clip(input.after),
    checks,
    error: clip(input.error, MESSAGE_TEXT),
    // A run that succeeded but still has something to say.
    note: clip(input.note, MESSAGE_TEXT),
  };
}

/** Write without creating missing parents. A removed test data root must stay removed. */
async function writeRuns(path, runs) {
  assertNotRealDataWrite(path, 'software history');
  const cacheDir = dirname(path);
  try {
    await mkdir(cacheDir);
  } catch (error) {
    if (error?.code !== 'EEXIST') return false;
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tmp, 'w').catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)));
  if (!handle) return false;
  try {
    await handle.writeFile(JSON.stringify(runs, null, 2));
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
  return true;
}

/** Append one outcome and keep the newest `MAX_RUNS`. Never throws. */
export function recordSoftwareMaintenance(input) {
  const run = normalize(input);
  return queueWrite(async () => {
    const path = filePath();
    const current = await readJSONFile(path, []);
    const runs = [run, ...(Array.isArray(current) ? current.filter((entry) => entry && typeof entry === 'object') : [])].slice(0, MAX_RUNS);
    if (!await writeRuns(path, runs)) return null;
    console.log(`🧰 Software history saved: ${run.kind} ${run.component || run.packages[0] || run.area}`);
    return run;
  }).catch((error) => {
    console.log(`⏭️ Software history was not saved: ${error.message}`);
    return null;
  });
}

/** `{ runs }` newest first. A missing or unreadable file is an empty list. */
export async function listSoftwareMaintenanceHistory() {
  const current = await readJSONFile(filePath(), []);
  const runs = Array.isArray(current) ? current.filter((entry) => entry && typeof entry === 'object').slice(0, MAX_RUNS) : [];
  return { runs };
}

export const __testing = { MAX_RUNS, filePath };
