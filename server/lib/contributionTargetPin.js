/** Project a verified managed fork topology into a compact immutable queue target. */

export function contributionTargetPin({ origin, upstream }) {
  return {
    originRepo: origin.repoSpec,
    upstreamRepo: upstream.repoSpec,
    originId: origin.repositoryId,
    upstreamId: upstream.repositoryId,
    baseBranch: upstream.branch,
  };
}
