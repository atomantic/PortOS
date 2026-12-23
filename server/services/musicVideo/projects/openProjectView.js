/**
 * What the open project leaves out, so a video with many takes opens quickly. Everything left out is read on demand.
 *
 * Only pure leaves are imported: the socket bridges load this without pulling the projects graph into boot.
 * Apply it after `presentProjectRecord`, which judges readiness and staleness from the full record.
 */
import { sceneUsesTake } from '../../../lib/musicVideo/musicVideoLayers.js';

/**
 * The review's archived evidence (#24738): `reviewedRevisions` and `approvalHistory` (read from
 * `/:id/review-history`) and the `inputs`/`values` each approval keeps for the server's staleness report and revert.
 * No client reads those.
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

function withoutUnusedPrompt(scene, take) {
  if (!take?.prompt || sceneUsesTake(scene, take)) return take;
  const { prompt, ...rest } = take;
  return { ...rest, promptOmitted: true };
}

/**
 * The project as the board opens it: no review history, and no prompt text on a take its shot does not use (#25799).
 * Such a take says `promptOmitted: true` and `/:id/scenes/:sceneId/takes` has its prompt; `prompt: null`
 * still means the take never recorded one.
 */
export function openProjectView(project) {
  const view = withoutReviewHistory(project);
  if (!Array.isArray(view?.scenes)) return view;
  return { ...view, scenes: view.scenes.map((scene) => (Array.isArray(scene?.takes)
    ? { ...scene, takes: scene.takes.map((take) => withoutUnusedPrompt(scene, take)) } : scene)) };
}
