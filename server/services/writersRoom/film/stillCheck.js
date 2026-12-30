/**
 * "Check this still" for a Film shot: the Music Video frame check, run on the shot's own prompt and the
 * references its stills are rendered with. Only a direct request runs it and nothing is saved.
 */
import { ServerError } from '../../../lib/errorHandler.js';
import { shotEndFrame } from '../../../lib/film/shotFrames.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../../lib/pathSafety.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from '../../../lib/referenceLimits.js';
import { checkedFilmScript, composeFilmShot, filmStillSourceProblem } from '../filmStills.js';

const fail = (message, status = 422, code = 'FILM_STILL_CHECK') => new ServerError(message, { status, code });

export async function checkFilmStill(workId, input) {
  const [{ getWorkWithBody }, { loadWorkCast }] = await Promise.all([import('../local.js'), import('../workCast.js')]);
  const { manifest, body } = await getWorkWithBody(workId);
  const { active, plan } = checkedFilmScript(manifest, body, input);
  const shot = plan.scenes.find(item => item.sceneId === input.shotId);
  if (!shot) throw fail(`Shot ${input.shotId} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
  const problem = filmStillSourceProblem(shot, input.source);
  if (problem) throw fail(problem);
  const finishing = active.finishing?.shots?.[shot.sceneId];
  // The shot's end frame is judged against the end frame's prompt and references, as it was rendered.
  const end = Boolean(finishing?.endFramePrompt) && shotEndFrame(shot, finishing)?.filename === input.source;
  const composed = composeFilmShot(manifest, active, shot, { ...await loadWorkCast(workId), end });
  const references = [];
  const skippedReferences = [];
  for (const { name, filename } of composed.references) {
    if (filename === input.source) continue;
    const path = resolveGalleryImage(filename) || resolveImageInputPath(filename);
    if (!path || references.length >= IMAGE_REFERENCE_REQUEST_LIMIT) skippedReferences.push({ name, filename });
    else references.push({ name, filename, path });
  }
  const { resolvePlateReviewer, reviewStill } = await import('../../musicVideo/plateReview.js');
  const reviewer = await resolvePlateReviewer(input.reviewer ?? {})
    .catch((error) => { throw new ServerError(error.message, { status: error.status || 422, code: error.code || 'PLATE_REVIEWER_UNAVAILABLE' }); });
  const result = await reviewStill({ assetId: input.source, prompt: composed.prompt, references, reviewer });
  console.log(`🔎 Film still check ${workId}/${shot.sceneId}: ${result.verdict} by ${result.providerId}`);
  return { ...result, source: input.source, references: references.map(({ name, filename }) => ({ name, filename })), skippedReferences };
}
