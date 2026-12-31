/** Read-only upstream contributions from the configured fork, never the upstream's general PR queue. */
import { ServerError } from '../lib/errorHandler.js';
import { execGit } from '../lib/execGit.js';
import { isContributionFeatureBranch } from './upstreamContributionFollowUp.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { execGh } from './github/github.js';
import { resolveAppContributionTarget } from './managedAppRepositories.js';

const PAGE_SIZE = 50;
const QUERY = `query($owner:String!,$repo:String!,$first:Int!,$after:String) {
  repository(owner:$owner,name:$repo) {
    nameWithOwner databaseId
    pullRequests(first:$first,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state isDraft updatedAt reviewDecision
        headRefName headRefOid baseRefName
        comments { totalCount }
        reviewThreads { totalCount }
        headRepository { nameWithOwner databaseId }
        baseRepository { nameWithOwner databaseId }
        commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
      }
    }
  }
}`;

const sameRepository = (actual, expected) => typeof actual?.nameWithOwner === 'string'
  && actual.nameWithOwner.toLowerCase() === expected.fullName.toLowerCase()
  && Number.isSafeInteger(expected.repositoryId) && expected.repositoryId > 0
  && actual.databaseId === expected.repositoryId;

function normalizeContribution(row, target, origin, runtimeBranch) {
  if (!Number.isSafeInteger(row.number) || row.number <= 0 || !['OPEN', 'CLOSED', 'MERGED'].includes(row.state)
    || typeof row.title !== 'string' || typeof row.headRefName !== 'string' || typeof row.baseRefName !== 'string'
    || !/^[a-f0-9]{40}$/i.test(row.headRefOid || '') || typeof row.isDraft !== 'boolean') {
    throw unavailable();
  }
  const commit = row.commits?.nodes?.[0]?.commit;
  const checkState = commit?.oid === row.headRefOid ? commit.statusCheckRollup?.state : null;
  const hasFeedback = [row.comments?.totalCount, row.reviewThreads?.totalCount]
    .some(count => Number.isSafeInteger(count) && count > 0);
  return {
    number: row.number,
    title: row.title,
    url: `https://${target.webHost}/${target.fullName}/pull/${row.number}`,
    state: row.state.toLowerCase(),
    isDraft: row.isDraft,
    headBranch: row.headRefName,
    headSha: row.headRefOid,
    followUpEligible: row.state === 'OPEN' && !row.isDraft && row.baseRefName === target.branch && isContributionFeatureBranch(row.headRefName, origin, target, runtimeBranch)
      && (row.reviewDecision === 'CHANGES_REQUESTED' || ['FAILURE', 'ERROR'].includes(checkState) || hasFeedback),
    hasFeedback,
    baseBranch: row.baseRefName,
    updatedAt: row.updatedAt,
    reviewDecision: ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(row.reviewDecision) ? row.reviewDecision : null,
    checkState: ['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED'].includes(checkState) ? checkState : null,
  };
}

function unavailable() {
  return new ServerError('Could not verify the upstream contribution list. Check the fork account and repository configuration, then retry.', {
    status: 502, code: 'UPSTREAM_CONTRIBUTIONS_UNAVAILABLE',
  });
}

export async function listAppUpstreamContributions(app, { cursor } = {}) {
  const targets = await resolveAppContributionTarget(app);
  if (!targets) return { enabled: false, contributions: [], nextCursor: null };
  const { origin, upstream } = targets;
  const runtimeBranch = await execGit(['branch', '--show-current'], app.repoPath, { timeout: 5000 })
    .then(r => r.stdout.trim()).catch(() => null);
  const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  const raw = await execGh([
    'api', 'graphql', '--hostname', upstream.apiHost,
    '-f', `query=${QUERY}`, '-f', `owner=${upstream.owner}`, '-f', `repo=${upstream.repo}`,
    '-F', `first=${PAGE_SIZE}`, ...(cursor ? ['-f', `after=${cursor}`] : []),
  ], 60_000, { cwd, env: withoutServerSecretsEnv(env) }).catch(() => { throw unavailable(); });
  const result = safeJSONParse(raw, null);
  const repository = result?.data?.repository;
  const list = repository?.pullRequests;
  if (result?.errors || !sameRepository(repository, upstream) || !Array.isArray(list?.nodes)
    || list.nodes.length > PAGE_SIZE || typeof list.pageInfo?.hasNextPage !== 'boolean'
    || (list.pageInfo.hasNextPage && (typeof list.pageInfo.endCursor !== 'string' || !list.pageInfo.endCursor
      || list.pageInfo.endCursor === cursor || list.pageInfo.endCursor.length > 2048))) throw unavailable();
  return {
    enabled: true,
    origin: origin.fullName,
    upstream: upstream.fullName,
    originRepositoryId: origin.repositoryId,
    upstreamRepositoryId: upstream.repositoryId,
    contributions: list.nodes.filter(row => sameRepository(row?.headRepository, origin)
      && sameRepository(row?.baseRepository, upstream)).map(row => normalizeContribution(row, upstream, origin, runtimeBranch)),
    nextCursor: list.pageInfo.hasNextPage ? list.pageInfo.endCursor : null,
  };
}
