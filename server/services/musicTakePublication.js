/** Stage potentially slow audio encoding outside the backup cut, then publish
 * its final bytes and track row under one admission lease. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { PATHS, ensureDir } from '../lib/fileUtils.js';
import { writeWavAudioFile } from '../lib/wavAudioFile.js';
import * as tracks from './tracks/index.js';

export async function publishMusicTake({ trackId, wav, wavPath, take, patch = {} }) {
  const stageDir = wavPath ? null : await mkdtemp(join(tmpdir(), 'portos-music-take-'));
  try {
    const base = `music-${randomUUID()}`;
    const filename = wavPath ? `${base}.wav` : await writeWavAudioFile(wav, stageDir, base);
    return await withBackupAssetPublication(async () => {
      await ensureDir(PATHS.music);
      await copyFile(wavPath ?? join(stageDir, filename), join(PATHS.music, filename), constants.COPYFILE_EXCL);
      const published = { ...take, audioFilename: filename };
      const track = await tracks.appendActiveTake(trackId, published, ...(Object.keys(patch).length ? [patch] : []));
      return { track, filename };
    });
  } finally {
    if (stageDir) await rm(stageDir, { recursive: true, force: true });
  }
}
