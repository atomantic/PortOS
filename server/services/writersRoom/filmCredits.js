/** Render or file a Film credits card, then commit it to the exact saved draft it was authored against. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { frameSize } from '../../lib/film/filmFrame.js';
import { retimeFilmPreviz } from '../../lib/film/filmPreviz.js';
import { filmScript, writeFilmCreditsShot } from '../../lib/film/filmScript.js';
import { blockingRetimes } from '../../lib/film/retime/rolledCutPatch.js';
import { creditsOutroSeconds, normalizeCreditsOutro } from '../../lib/musicVideo/musicVideoCreditsOutro.js';
import { badRequest, notFound, queueWorkWrite } from './_shared.js';
import { ERR_DRAFT_CONFLICT, saveDraftBodyNow } from './drafts.js';
import { getWorkWithBody } from './workManifest.js';

const rendering = new Set();

async function creditsDraft(workId, base) {
  const { manifest, body, textPending } = await getWorkWithBody(workId);
  const draft = manifest.drafts.find(item => item.id === manifest.activeDraftVersionId);
  if (textPending || draft?.id !== base.id || draft.contentHash !== base.contentHash) {
    throw new ServerError('The saved draft changed. Reload it before saving credits.', { status: 409, code: ERR_DRAFT_CONFLICT });
  }
  if (manifest.kind !== 'screenplay') throw badRequest('Credits shots belong to a Film screenplay.');
  return { body, draft, frame: frameSize(draft.finishing?.frame) };
}

export async function saveFilmCreditsShot(workId, { baseDraft, shotId, credits: input, artworkImageId = null }, signal) {
  if (rendering.has(workId)) throw new ServerError('This film already has a credits save in progress.', { status: 409, code: 'FILM_CREDITS_BUSY' });
  const credits = normalizeCreditsOutro({ ...input, enabled: true, artist: '', showPerformer: false });
  if (!artworkImageId && !creditsOutroSeconds(credits)) throw badRequest('Add a title, credit block, social account, or closing line.');
  const image = artworkImageId || credits.backgroundImageId;
  if (image && !resolveGalleryImage(image)) throw notFound('Credits image');
  rendering.add(workId);
  let folder;
  try {
    const before = await creditsDraft(workId, baseDraft);
    if (shotId && !filmScript(before.body).scenes.some(shot => shot.sceneId === shotId && shot.creditsCard)) throw notFound('Credits shot');
    let publish = null;
    if (!artworkImageId) {
      const [{ renderStatsOutroClip }, { saveUploadedGalleryVideoFile }] = await Promise.all([
        import('../musicVideo/statsOutro.js'), import('../videoUpload.js'),
      ]);
      folder = await mkdtemp(join(tmpdir(), 'portos-film-credits-'));
      const outputPath = join(folder, 'credits.mp4');
      await renderStatsOutroClip({
        project: { creditsOutro: credits }, outputPath, ...before.frame,
        fps: 30, jobId: randomUUID(), signal,
      });
      publish = () => saveUploadedGalleryVideoFile(outputPath, 'Credits card');
    }
    return await queueWorkWrite(workId, async () => {
      signal?.throwIfAborted();
      const current = await creditsDraft(workId, baseDraft);
      if (!isDeepStrictEqual(current.frame, before.frame)) {
        throw new ServerError('The film frame changed. Save the credits again for the new frame.', { status: 409, code: 'FILM_FRAME_CHANGED' });
      }
      if (image && !resolveGalleryImage(image)) throw notFound('Credits image');
      const reserved = [...Object.keys(current.draft.finishing?.shots ?? {}), ...Object.keys(current.draft.previz?.shots ?? {})];
      const filename = artworkImageId || (await publish()).filename;
      const result = writeFilmCreditsShot(current.body, shotId, { credits, artworkImageId, filename, reserved });
      if (!result) throw badRequest('The credits shot could not be filed in this draft.');
      // Marks and camera keys keep their film time when the card has another length, in the same save as the text.
      const stored = current.draft.previz;
      const retimed = stored && retimeFilmPreviz(stored, blockingRetimes(filmScript(current.body).scenes, filmScript(result.body).scenes));
      const previz = retimed !== stored ? { ...retimed, revision: randomUUID() } : undefined;
      const { manifest, body } = await saveDraftBodyNow(workId, result.body, { baseDraft, previz });
      return { work: { ...manifest, activeDraftBody: body }, shotId: result.shotId };
    });
  } catch (error) {
    // An encoder killed by the cancel reports its own failure; the cancel is the cause.
    signal?.throwIfAborted();
    throw error;
  } finally {
    rendering.delete(workId);
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
