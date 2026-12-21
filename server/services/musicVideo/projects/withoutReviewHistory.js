// Leaf module: no imports, so the socket bridges can load it without pulling the projects graph into boot.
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
