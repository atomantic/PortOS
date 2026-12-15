/**
 * Completed Demucs results keyed by source content and separation mode.
 *
 * Storage: `ephemeral-file`. The index is machine-local and excluded from
 * backup under data/cache. The WAV files themselves live in the backed-up music library.
 */

import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { atomicWrite, ensureDir, PATHS, readJSONFile, renameGuarded, rmGuarded } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { isSafeMusicFilename } from '../../lib/musicFilename.js';
import { resolveContainedRegularFile } from '../../lib/pathSafety.js';
import { importFileToDir } from '../../lib/uploads.js';
import { deleteMusicTrack } from '../pipeline/musicLibrary.js';

const cacheFile = () => join(PATHS.data, 'cache', 'demucs-stems-v1.json');
const read = () => readJSONFile(cacheFile(), {}, { allowArray: false, strict: true });
const write = createFileWriteQueue();

export async function verifiedStems(row, names) {
  const files = await Promise.all(names.map(async (name) => {
    const filename = row?.[name];
    if (!isSafeMusicFilename(filename) || !filename.endsWith('.wav')) return null;
    const result = await resolveContainedRegularFile(PATHS.music, join(PATHS.music, filename));
    return result ? [name, filename] : null;
  }));
  return files.every(Boolean) ? Object.fromEntries(files) : null;
}

export async function readStemModes(hash, modePlans) {
  const rows = await read();
  const modes = await Promise.all(Object.entries(modePlans).map(async ([mode, plan]) =>
    [mode, await verifiedStems(rows[`${hash}:${mode}`], Object.keys(plan.outputs))]));
  return Object.fromEntries(modes.filter(([, stems]) => stems));
}

export async function readStemCache(hash, mode, names) {
  return verifiedStems((await read())[`${hash}:${mode}`], names);
}

export function publishStems(hash, mode, outputs, beforeCommit) {
  return write(() => withBackupAssetPublication(async () => {
    const rows = await read();
    const key = `${hash}:${mode}`;
    const existing = await verifiedStems(rows[key], Object.keys(outputs));
    beforeCommit();
    if (existing) return existing;
    await ensureDir(PATHS.music);
    const stage = await mkdtemp(join(PATHS.music, '.demucs-'));
    const files = {};
    try {
      for (const [name, path] of Object.entries(outputs)) {
        const staged = await importFileToDir(path, `${name}.wav`, stage, { extensions: ['.wav'] });
        const filename = `${staged.id}-${name}.wav`;
        await renameGuarded(join(stage, staged.filename), join(PATHS.music, filename));
        files[name] = filename;
      }
      rows[key] = files;
      await atomicWrite(cacheFile(), JSON.stringify(rows));
      return files;
    } catch (error) {
      await Promise.all(Object.values(files).map((filename) => deleteMusicTrack(filename).catch((cleanupError) => {
        console.error(`❌ Demucs stem rollback failed: ${cleanupError.message}`);
      })));
      throw error;
    } finally {
      await rmGuarded(stage, { recursive: true, force: true }).catch((error) => {
        console.error(`❌ Demucs staging cleanup failed: ${error.message}`);
      });
    }
  }));
}
