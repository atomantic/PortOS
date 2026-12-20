/**
 * Film shot take hook (#24562): an Image Gen or Video Gen render tagged
 * `params.filmShot = { workId, draftId, shotId }` lands under that shot as a
 * `[[TAKE <file> | …]]` note in the saved screenplay, server-side, so a render
 * that finishes after the director navigated away is still linked.
 *
 * The screenplay text stays the source of truth: the note is appended after the
 * shot's existing takes (the default first take never changes) through the
 * content-hash-checked draft save, which also announces `work-changed`. Nothing
 * changes when the tagged draft is no longer the active version or the shot left
 * the script. Every image and video render rides the media job queue (no
 * synchronous lane), so this completion listener covers them all.
 */

import { createMediaJobImageHook } from '../mediaJobImageHook.js';
import { editActiveDraftBody } from '../writersRoom/local.js';
import { getHistoryItem } from '../videoGen/history.js';
import { insertFilmTake } from '../../lib/film/filmScript.js';

const TAKE_LABELS = { image: 'Image Gen still', video: 'Video Gen clip' };

const hook = createMediaJobImageHook({
  label: 'film take',
  initLog: '🎬 Film take hook initialized',
  kind: ['image', 'video'],
  tagKey: 'filmShot',
  identify: (tag) => (tag?.workId && tag.draftId && tag.shotId
    ? { workId: tag.workId, draftId: tag.draftId, shotId: tag.shotId }
    : null),
  // A video's history id is its job id; its file is `<id>.mp4` unless the history says otherwise.
  extractResult: (job) => {
    const filename = typeof job.result?.filename === 'string' && job.result.filename ? job.result.filename : null;
    if (job.kind === 'image') return filename ? { filename } : null;
    const videoHistoryId = (typeof job.result?.generationId === 'string' && job.result.generationId) || job.id;
    return typeof videoHistoryId === 'string' && videoHistoryId ? { filename, videoHistoryId } : null;
  },
  // Takes for one work share one draft file.
  serializeKey: ({ workId }) => workId,
  describe: ({ workId, shotId }) => `${workId}/${shotId}`,
  attach: async ({ workId, draftId, shotId, filename, videoHistoryId, job }) => {
    const file = filename || (await getHistoryItem(videoHistoryId))?.filename || `${videoHistoryId}.mp4`;
    const result = await editActiveDraftBody(workId, draftId, (body) => insertFilmTake(body, shotId, file, TAKE_LABELS[job.kind]));
    if (result.status !== 'saved') {
      console.log(`🎬 film take ${file} not filed on ${workId}/${shotId}: ${result.status === 'inactive' ? 'draft is no longer the active version' : 'shot is gone or already lists it'}`);
      return null;
    }
    return { file };
  },
  onAttached: ({ workId, shotId }, { file }) => {
    console.log(`🎬 film take ${workId}/${shotId} ← ${file}`);
  },
});

export function initFilmTakeHook() {
  hook.init();
}

// Test-only reset.
export const __testing = hook.__testing;
