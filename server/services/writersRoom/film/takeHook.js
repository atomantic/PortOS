/**
 * Film shot take hook (#24562): an Image Gen or Video Gen render tagged
 * `params.filmShot = { workId, draftId, shotId }` lands under that shot as a
 * `[[TAKE <file> | …]]` note in the saved screenplay, server-side, so a render
 * that finishes after the director navigated away is still linked.
 *
 * The screenplay text stays the source of truth: the note is appended after the
 * shot's existing takes (the default first take never changes) through the
 * content-hash-checked draft save, which also announces `work-changed`. A render
 * tagged for an earlier draft files into the active version when that version was
 * made from it (New version); otherwise, or when the shot left the script, nothing
 * changes and a `take-skipped` event tells the open page. While the script's latest text is still
 * coming from another machine the take waits, and is filed when that text is here. Every image and
 * video render rides the media job queue (no synchronous lane), so this completion listener covers them all.
 *
 * A Film stills batch (#24606) tags a shot that had no picture with
 * `onlyWithoutTake`: if the shot gained a usable take while the still rendered, the
 * shot is left alone and the still stays in the gallery only.
 */

import { createMediaJobImageHook } from '../../mediaJobImageHook.js';
import { editDescendantDraftBody, announceFilmTakeSkipped, onceDraftTextArrives, updateDraftShotFinishing } from '../local.js';
import { getHistoryItem, mutateVideoHistory, HISTORY_UNCHANGED } from '../../videoGen/history.js';
import { clipTravelOf } from '../../videoGen/clipTravel.js';
import { filmScript, filmTakeLabel, hasUsableFilmPicture, insertFilmTake } from '../../../lib/film/filmScript.js';
import { shotEndFrame } from '../../../lib/film/shotFrames.js';

// A refinement (#25120) or an extension names what it did, so the alternate reads apart from the take it was made from.
function takeLabel(job, shot) {
  const { refinement, extendedFrom, filmShot, modelId } = job.params ?? {};
  const detail = extendedFrom ? 'Extended'
    : refinement ? (refinement.intent === 'lighting' ? 'Lighting edit' : 'Refined')
      : filmShot?.refine ? 'Refined'
        : filmShot?.frame === 'end' ? 'End frame' : '';
  return filmTakeLabel(shot, { kind: job.kind, modelId, detail });
}

const hook = createMediaJobImageHook({
  label: 'film take',
  initLog: '🎬 Film take hook initialized',
  kind: ['image', 'video'],
  tagKey: 'filmShot',
  identify: (tag) => (tag?.workId && tag.draftId && tag.shotId
    ? { workId: tag.workId, draftId: tag.draftId, shotId: tag.shotId, onlyWithoutTake: tag.onlyWithoutTake === true, endFrame: tag.frame === 'end' }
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
  attach: async ({ workId, draftId, shotId, onlyWithoutTake, endFrame, filename, videoHistoryId, job }) => {
    const file = filename || (await getHistoryItem(videoHistoryId))?.filename || `${videoHistoryId}.mp4`;
    // Keep the exact recipe with the completed history row before its bounded queue receipt ages out.
    // This metadata is additive and never overwrites an existing provenance record.
    if (videoHistoryId && job.params?.filmShot?.clipRecipe) {
      await mutateVideoHistory(rows => {
        const row = rows.find(item => item.id === videoHistoryId && item.filename === file);
        if (!row || row.filmClipProvenance) return HISTORY_UNCHANGED;
        row.filmClipProvenance = {
          workId, draftId, shotId, historyId: videoHistoryId, filename: file, recipe: job.params.filmShot.clipRecipe,
          custom: job.params.filmShot.motionOverride !== undefined,
          prompt: row.prompt ?? null, sentPrompt: row.sentPrompt ?? null,
        };
        return rows;
      }).catch(error => console.log(`⚠️ Film clip provenance could not be recorded: ${error.message}`));
    }
    let gainedTake = false;
    let shotGone = false;
    const result = await editDescendantDraftBody(workId, draftId, (body) => {
      const shots = filmScript(body).scenes.filter(shot => shot.sceneId === shotId);
      shotGone = shots.length === 0;
      gainedTake = onlyWithoutTake && shots.some(hasUsableFilmPicture);
      return gainedTake ? body : insertFilmTake(body, shotId, file, takeLabel(job, shots[0]));
    });
    if (result.status === 'text-pending') {
      onceDraftTextArrives(result.draftId, file, () => hook.deliver(job));
      console.log(`🎬 film take ${file} waits for the text of ${workId}`);
      announceFilmTakeSkipped(workId, shotId, 'text-pending');
      return null;
    }
    if (result.status !== 'saved') {
      const reason = result.status === 'inactive' ? 'draft is not the active version or an ancestor of it'
        : gainedTake ? 'shot gained a usable take meanwhile; the still stays in the gallery' : 'shot is gone or already lists it';
      console.log(`🎬 film take ${file} not filed on ${workId}/${shotId}: ${reason}`);
      if (result.status === 'inactive' || shotGone) announceFilmTakeSkipped(workId, shotId, result.status === 'inactive' ? 'inactive' : 'shot-gone');
      return null;
    }
    // The first end frame made for a shot becomes its end frame; one already chosen stays.
    if (endFrame) {
      await updateDraftShotFinishing(workId, result.manifest.activeDraftVersionId, shotId, (entry, script) => {
        const shot = filmScript(script ?? result.body).scenes.find(item => item.sceneId === shotId);
        return shotEndFrame(shot, entry) ? undefined : { ...entry, endFrame: file };
      });
    }
    return { file };
  },
  onAttached: ({ workId, shotId, videoHistoryId }, { file }) => {
    console.log(`🎬 film take ${workId}/${shotId} ← ${file}`);
    // #25030: measure which way a filed clip travels now, so the shot panel's badge reads it from the memo.
    if (videoHistoryId) void clipTravelOf(videoHistoryId);
  },
});

export function initFilmTakeHook() {
  hook.init();
}

// Test-only reset.
export const __testing = hook.__testing;
