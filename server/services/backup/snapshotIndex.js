/**
 * Regenerable manifest summaries for the backup inventory.
 *
 * Storage: `ephemeral-file` on this install only. The snapshot manifests own
 * the metadata and the index is excluded from backup and federation.
 */
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { z } from '../../lib/schema/index.js';
import { PATHS, atomicWrite, readJSONFile, readJSONFileStrict } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';

export const SNAPSHOT_SCAN_CONCURRENCY = 8;

const queueIndex = createFileWriteQueue();
const summarySchema = z.object({
  generatedAt: z.string().refine(value => Number.isFinite(Date.parse(value))).nullable(),
  fileCount: z.number(),
  manifestSize: z.number().nonnegative(),
  manifestMtimeMs: z.number(),
});

function withIndex(destPath, update) {
  return queueIndex(async () => {
    const path = join(PATHS.data, 'backup-snapshot-index.json');
    const destination = resolve(destPath);
    const read = await readJSONFileStrict(path, null, { logError: false });
    // An unreadable index contributes no entries. Rebuild from manifests.
    const stored = read.ok ? read.value : null;
    const previous = stored?.destination === destination && stored.entries
      && typeof stored.entries === 'object' && !Array.isArray(stored.entries)
      ? stored.entries : {};
    const entries = { ...previous };
    const result = await update(entries);
    const keys = Object.keys(entries);
    if (keys.length !== Object.keys(previous).length || keys.some(key => entries[key] !== previous[key])) {
      // A cache write failure must never fail a backup, deletion or inventory.
      await atomicWrite(path, { destination, entries }, { mode: 0o600, bestEffortMode: true }).catch(() => {});
    }
    return result;
  });
}

async function manifestFingerprint(path) {
  const info = await stat(path).catch(() => null);
  return info?.isFile?.() ? { manifestSize: info.size, manifestMtimeMs: info.mtimeMs } : null;
}

function summarizeManifest(manifest) {
  const generatedAt = manifest?.generatedAt;
  return {
    generatedAt: typeof generatedAt === 'string' && Number.isFinite(Date.parse(generatedAt)) ? generatedAt : null,
    fileCount: manifest?.fileCount ?? 0,
  };
}

export function readSnapshotSummaries(destPath, discover) {
  return withIndex(destPath, async entries => {
    // Discover under the same queue as manifest writers and removals so an
    // older inventory cannot drop a newly published entry.
    const snapshots = await discover();
    const fingerprints = await mapWithConcurrency(
      snapshots,
      SNAPSHOT_SCAN_CONCURRENCY,
      ({ manifestPath }) => manifestFingerprint(manifestPath),
    );
    const present = new Set(snapshots.map(({ key }) => key));
    for (const key of Object.keys(entries)) {
      if (!present.has(key)) delete entries[key];
    }

    const summaries = [];
    for (const [index, { key, manifestPath }] of snapshots.entries()) {
      const fingerprint = fingerprints[index];
      const cached = entries[key];
      if (fingerprint && cached?.manifestSize === fingerprint.manifestSize
          && cached.manifestMtimeMs === fingerprint.manifestMtimeMs && summarySchema.safeParse(cached).success) {
        summaries.push(cached);
        continue;
      }

      const manifest = await readJSONFile(manifestPath, null, { logError: false });
      const summary = summarizeManifest(manifest);
      summaries.push(summary);
      if (manifest && fingerprint && Number.isFinite(summary.fileCount)) {
        entries[key] = { ...summary, ...fingerprint };
      } else {
        delete entries[key];
      }
      // Only the summary survives to the next iteration. Let other requests
      // run between synchronous JSON parses when rebuilding a cold index.
      await setImmediate();
    }
    return snapshots.map((snapshot, index) => ({ ...snapshot, summary: summaries[index] }));
  });
}

export async function recordSnapshotSummary(destPath, key, manifestPath, manifest) {
  const fingerprint = await manifestFingerprint(manifestPath);
  if (fingerprint) {
    await withIndex(destPath, entries => {
      entries[key] = { ...summarizeManifest(manifest), ...fingerprint };
    });
  }
}

export function forgetSnapshotSummary(destPath, key) {
  return withIndex(destPath, entries => { delete entries[key]; });
}
