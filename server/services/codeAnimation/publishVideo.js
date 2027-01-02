/** Puts one finished Code Animation render into Media History: its copy, its thumbnail and its row, or none of them. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/paths.js';
import { generateThumbnail } from '../../lib/ffmpeg.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { fileCompositionVideos } from '../mediaCollectionRules.js';
import { mutateVideoHistory } from '../videoGen/history.js';

/**
 * Copies `source`, then runs `commit(addRow, { videoId, filename, thumbnail })`. `commit` checks that the render is
 * still the one asked for and calls `addRow(fields)`, which resolves to the saved row. If anything fails before the
 * row is saved, the copy and the thumbnail are removed. Resolves to what `commit` returns.
 */
export async function publishRenderVideo(source, { signal, commit }) {
  const videoId = randomUUID();
  // Film finds a take's history row by the name of its file.
  const filename = `${videoId}.mp4`;
  const destination = join(PATHS.videos, filename);
  await mkdir(PATHS.videos, { recursive: true });
  let thumbnail;
  let committed = false;
  const addRow = async (fields) => {
    const row = { id: videoId, filename, thumbnail, modelId: 'code-animation-film', ...fields };
    await mutateVideoHistory(history => {
      history.unshift(row);
      return history;
    });
    // History now owns the file even if the rest of the caller's commit fails.
    committed = true;
    return row;
  };
  try {
    signal?.throwIfAborted();
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    thumbnail = await generateThumbnail(destination, videoId);
    if (!thumbnail) throw new Error('The video thumbnail could not be made, so nothing was saved');
    signal?.throwIfAborted();
    return await withBackupAssetPublication(async () => {
      signal?.throwIfAborted();
      const result = await commit(addRow, { videoId, filename, thumbnail });
      await fileCompositionVideos([videoId]);
      return result;
    });
  } finally {
    if (!committed) {
      await rm(destination, { force: true });
      if (thumbnail) await rm(join(PATHS.videoThumbnails, thumbnail), { force: true });
    }
  }
}
