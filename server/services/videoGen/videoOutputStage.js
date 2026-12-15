/** Private render staging and atomic installation of a finished MP4 under backup publication admission. */

import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { copyFileGuarded, renameGuarded, rmGuarded, unlinkGuarded } from '../../lib/fileCore.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';

export async function createVideoOutputStage(jobId, filename) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-video-output-'));
  return {
    path: join(dir, basename(filename)),
    async cleanup() {
      await rmGuarded(dir, { recursive: true, force: true }).catch(error => {
        maintenance.markCurrentUnsettled();
        maintenance.markResourceUnsettled('media', jobId);
        console.error(`❌ Video staging cleanup failed [${jobId.slice(0, 8)}]: ${error.code ?? 'RM_FAILED'}`);
      });
    },
  };
}

// The caller retains the scratch directory through publication. If the system
// temp directory lives on another volume, copy into a backup-excluded sibling
// before the final rename, without buffering a second full video in memory.
export async function installStagedVideo(stagedPath, destination) {
  try {
    await renameGuarded(stagedPath, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const temp = join(dirname(destination), `.media-copy-${randomUUID()}.tmp`);
    try {
      await copyFileGuarded(stagedPath, temp);
      await renameGuarded(temp, destination);
    } catch (copyError) {
      await unlinkGuarded(temp).catch(err => { if (err.code !== 'ENOENT') throw err; });
      throw copyError;
    }
  }
}
