/** Saves the current final render of one film shot to Media History, where a Film shot can use it as a take. */
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { readBlenderManifest } from '../film/manifest.js';
import { blenderShotVideo, readBlenderRenders } from '../film/renderIndex.js';
import { blenderRefusal } from '../film/workspace.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { requireFilmProject } from './films.js';
import { publishRenderVideo } from './publishVideo.js';

// One save of a shot at a time, so two clicks on the same render find one row.
const queueShot = createKeyCachedQueue();

const finalNeeded = message => blenderRefusal(message, 'FILM_SHOT_FINAL_NEEDED', 409);

/** The shot and its final render, which must be complete and made from the shot as it is now. */
async function requireCurrentFinal(owner, shotId) {
  const { settings, importedCodeInert } = normalizeBlenderRecord(await owner.readRecord());
  const manifest = await readBlenderManifest(owner);
  const shot = manifest?.shots.find(({ id }) => id === shotId);
  if (!shot) throw blenderRefusal(`This film has no shot ${shotId}`, 'NOT_FOUND', 404);
  const renders = await readBlenderRenders(owner, manifest,
    { settings, shots: [shot], finalsOnly: true, skipCodeClosures: importedCodeInert === true });
  const { final } = renders[shotId];
  if (!final) throw finalNeeded(`Shot ${shotId} has no final render. Render its final first.`);
  if (!final.complete) throw finalNeeded(`The last final render of shot ${shotId} did not finish. Render its final again.`);
  if (final.stale) {
    throw finalNeeded(final.staleReasons.every(reason => reason === 'shadows')
      ? `The final render of shot ${shotId} dropped shadows. Render its final again.`
      : `Shot ${shotId} changed since its final render. Render its final again.`);
  }
  return { shot, final };
}

/** Resolves to the shot's history row. The same render saved again gives the row it already has. */
export async function publishFilmShot(owner, shotId) {
  return queueShot(JSON.stringify([owner.id, shotId]), async () => {
    const project = await requireFilmProject(owner.id);
    const { shot, final } = await requireCurrentFinal(owner, shotId);
    const { finishedAt, frames, width, height, fps } = final;
    const saved = (await readHistorySnapshot()).find(row => row?.codeAnimation?.kind === 'shot'
      && row.codeAnimation.projectId === owner.id && row.codeAnimation.shotId === shotId && row.codeAnimation.finishedAt === finishedAt);
    if (saved) return saved;
    return publishRenderVideo(blenderShotVideo(owner, shotId, 'final'), { commit: async (addRow) => {
      // A render that ran meanwhile may have replaced the file while it was copied.
      if ((await requireCurrentFinal(owner, shotId)).final.finishedAt !== finishedAt) {
        throw blenderRefusal(`Shot ${shotId} was rendered again while it was being saved. Save it again.`, 'FILM_SHOT_RENDER_CHANGED', 409);
      }
      return addRow({ prompt: `${project.title} · ${shot.label || shotId}`, width, height, fps, numFrames: frames, durationSec: frames / fps,
        createdAt: new Date().toISOString(), codeAnimation: { projectId: owner.id, kind: 'shot', shotId, finishedAt } });
    } });
  });
}
