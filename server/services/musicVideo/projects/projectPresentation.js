/**
 * The read presentation of a Music Video project: what `GET /:id` adds to the stored record
 * (take staleness, cast-and-sets and run pins, readiness, song-audio drift, a Blender film's state).
 *
 * Split into the reads it needs (`readPresentationInputs`) and a pure step (`presentProjectRecord`)
 * so an edit can present its before and after records from one set of reads (editResult.js).
 */

import { musicVideoRenderDependencyState, presentMusicVideoDependencies } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { productionReadiness } from '../productionReview.js';
import { presentProjectAutonomousRun, presentProjectCastAndSets, presentProjectProductionRuns } from '../processPins.js';

import { withCatalogCheckin } from '../catalogCheckin.js';
import { musicVideoCompletionOverride } from '../../../lib/musicVideo/musicVideoCompletion.js';
import { peekBoardUndo } from '../boardUndo.js';

/** Classify only final render evidence, without projecting historical takes or reading unrelated ledgers. */
export async function readProjectCompletion(project, { reads, requireCatalog = false, onCatalogUnavailable } = {}) {
  const marked = musicVideoCompletionOverride(project);
  if (marked !== null) return marked;
  const usesCatalog = project.castAndSets?.source === 'catalog'
    && Array.isArray(project.renderDependencies?.references)
    && project.renderDependencies.references.some(({ role }) => role === 'clipReferences');
  const current = usesCatalog ? await withCatalogCheckin(project, { reads }) : project;
  if (catalogCheckinUnavailable(current)) {
    onCatalogUnavailable?.();
    if (requireCatalog) {
      const err = new Error('Catalog references are unavailable. Try again.');
      err.status = 503;
      throw err;
    }
  }
  if (musicVideoRenderDependencyState(current)?.status === 'stale') return false;
  if (project.composition?.mode === 'blender') {
    const { blenderFilmReadState } = await import('../blender/renderIndex.js');
    if ((await blenderFilmReadState(project)).finalStale === true) return false;
  }
  return true;
}

export const catalogCheckinUnavailable = project => project.castAndSets?.catalogCheckin?.problems?.some(({ code }) => code === 'CATALOG_UNAVAILABLE');

export const hasPendingProjectArtwork = project => Boolean(project?.publishKit?.youtubeThumbnail?.pending || project?.publishKit?.coverArt?.pending);
/**
 * What presentation reads off this machine for a record: a Blender film's shot renders on disk,
 * whether the track's audio was replaced under the timing (#14793), and this install's render
 * spend ledger for the project (#16506). None depends on the shots' presentation.
 */
export async function readPresentationInputs(project) {
  let film = null;
  if (project?.composition?.mode === 'blender') {
    const { blenderFilmReadState } = await import('../blender/renderIndex.js');
    film = await blenderFilmReadState(project);
  }
  const [{ projectSongAudioChange }, { readProjectRenderSpend }] = await Promise.all([import('../songAudio.js'), import('../render/renderSpend.js')]);
  const [songAudioChange, renderSpend] = await Promise.all([projectSongAudioChange(project), readProjectRenderSpend(project)]);
  return { film, songAudioChange, renderSpend, boardUndo: peekBoardUndo(project?.id) };
}

/**
 * The open-project read leaves out the review's archived evidence (#24738): `reviewedRevisions` and
 * `approvalHistory` (read on demand from `/:id/review-history`) and the `inputs`/`values` each approval keeps for
 * the server's staleness report and revert. No client reads those; apply it after `presentProjectRecord`, which judges readiness from the full record.
 */
export function withoutReviewHistory(project) {
  const review = project?.productionReview;
  if (!review || typeof review !== 'object' || Array.isArray(review)) return project;
  const { reviewedRevisions, approvalHistory, approvals, ...rest } = review;
  const slimApprovals = approvals && typeof approvals === 'object' && !Array.isArray(approvals)
    ? Object.fromEntries(Object.entries(approvals).map(([stage, approval]) => {
      if (!approval || typeof approval !== 'object') return [stage, approval];
      const { inputs, values, ...kept } = approval;
      return [stage, kept];
    }))
    : approvals;
  return { ...project, productionReview: { ...rest, ...(approvals !== undefined ? { approvals: slimApprovals } : {}) } };
}

/** The presented record from a stored one (with its catalog check-in resolved) and its read inputs. */
export function presentProjectRecord(project, { film = null, songAudioChange = null, renderSpend = null, boardUndo = null } = {}) {
  const current = film ? { ...project, blenderShots: film.shots } : project;
  const dependencies = presentMusicVideoDependencies(current);
  // The final video is joined from shot renders the record does not hold, so its evidence cannot
  // see a shot that went out of date or was rendered again since: the film's own reading adds that.
  const presented = presentProjectAutonomousRun(presentProjectCastAndSets(film?.finalStale === true ? { ...dependencies, renderDependencyState: {
    status: 'stale', reasons: [...new Set([...(dependencies.renderDependencyState?.reasons || []), 'Blender shots changed or were rendered again after this final was joined'])],
  } } : dependencies));
  // `renderSpend` and `boardUndo` are read-time like `blenderShots`: machine-local, never stored or synced.
  // Run views are judged on the stored record's own evidence, then laid over the presented one.
  const { productionRuns } = presentProjectProductionRuns(current);
  return { ...presented, ...(productionRuns ? { productionRuns } : {}), productionReadiness: productionReadiness(presented), songAudioChange, ...(renderSpend ? { renderSpend } : {}), ...(boardUndo ? { boardUndo } : {}) };
}

// Approvals decide stage completion and only the server computes them (#10136), so the read
// response carries `productionReadiness`: stages derive from one record, never "not done" while a
// second request is in flight. A restart can archive an artwork render with a pending reservation;
// heal under the project store lock, loading artwork services only for projects with a pending render.
// `catalogCheckinResolved`: the project came from getProject in this request, which already
// resolved its catalog check-in; resolving it again only repeats every linked catalog read (#16210).
export async function presentProjectForRead(project, { catalogCheckinResolved = false } = {}) {
  let current = project;
  if (current?.publishKit?.youtubeThumbnail?.pending) {
    const { reconcileInterruptedYoutubeThumbnail } = await import('../youtubeThumbnail.js');
    current = await reconcileInterruptedYoutubeThumbnail(current);
  }
  if (current?.publishKit?.coverArt?.pending) {
    const { reconcileInterruptedCoverArt } = await import('../coverArt.js');
    current = await reconcileInterruptedCoverArt(current);
  }
  if (current?.songRevision?.status === 'generating' || current?.songRevision?.retime?.status === 'running') {
    const { reconcileInterruptedSongRevision } = await import('../songRevision.js');
    current = await reconcileInterruptedSongRevision(current);
  }
  if (current?.castAndSets?.source === 'catalog' && !(catalogCheckinResolved && current.castAndSets.catalogCheckin)) {
    current = await withCatalogCheckin(current);
  }
  return presentProjectRecord(current, await readPresentationInputs(current));
}
