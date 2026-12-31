/**
 * Open pull-request / merge-request listing for a managed app's PR tab.
 *
 * Read-only. The resolve action is owned by the app route and queues the shared
 * review-loop follow-up; this service never changes a forge or calls an LLM.
 */

import { ghListQuotaFailure } from './github/ghListQuotaFailure.js';
import { execGh, ensureForgeReachable } from './github/github.js';
import { isExpectedGhSkipError, logExpectedGhSkip } from '../lib/ghHandledWait.js';
import { execGlabJson } from './gitlab.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { resolveAppForgeTarget } from '../lib/workTracker.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { forkHeadFromGithubPr } from '../lib/forkHead.js';
import { createForgeListCache, FORGE_LIST_CACHE_SWR_MS } from '../lib/github/forgeListCache.js';

const GH_LIST_LIMIT = 200;
const GL_PER_PAGE = 100;

// `isCrossRepository`/`maintainerCanModify`/`headRepository*` are what make an
// EXTERNAL contribution actionable: a fork PR's head branch has no
// `origin/<headRefName>`, so anything that attaches a worktree to it needs the
// fork's own address (#6064). They are free on this same call.
const GH_PR_FIELDS = [
  'number', 'title', 'author', 'url', 'createdAt', 'updatedAt', 'isDraft',
  'headRefName', 'headRefOid', 'baseRefName', 'baseRefOid', 'reviewDecision', 'mergeStateStatus',
  'mergeable', 'statusCheckRollup', 'labels',
  'isCrossRepository', 'maintainerCanModify', 'headRepository', 'headRepositoryOwner'
].join(',');

const baseResult = {
  forge: null,
  tracker: null,
  fullName: null,
  pullRequests: [],
  transient: false,
  headline: null,
  remedy: null,
};

const normalizeStatus = (value, fallback = 'PENDING') => {
  const status = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return status || fallback;
};

function normalizeCheck(check, fallbackName = 'Check') {
  return {
    name: [check?.name, check?.workflowName, check?.context]
      .find(value => typeof value === 'string' && value) || fallbackName,
    status: normalizeStatus(check?.conclusion || check?.state || check?.status),
    url: [check?.detailsUrl, check?.targetUrl, check?.web_url]
      .find(value => typeof value === 'string' && value) || null,
  };
}

function normalizeGithubPullRequest(pr) {
  return {
    number: Number(pr?.number),
    title: typeof pr?.title === 'string' ? pr.title : '',
    url: typeof pr?.url === 'string' ? pr.url : '',
    state: typeof pr?.state === 'string' ? pr.state.toLowerCase() : 'open',
    author: typeof pr?.author?.login === 'string' ? pr.author.login : null,
    authorIsBot: pr?.author?.is_bot === true,
    createdAt: typeof pr?.createdAt === 'string' ? pr.createdAt : null,
    updatedAt: typeof pr?.updatedAt === 'string' ? pr.updatedAt : null,
    isDraft: pr?.isDraft === true,
    headSha: typeof pr?.headRefOid === 'string' ? pr.headRefOid : null,
    headBranch: typeof pr?.headRefName === 'string' ? pr.headRefName : '',
    baseBranch: typeof pr?.baseRefName === 'string' ? pr.baseRefName : '',
    baseSha: typeof pr?.baseRefOid === 'string' ? pr.baseRefOid : null,
    reviewDecision: typeof pr?.reviewDecision === 'string' ? pr.reviewDecision : null,
    mergeStateStatus: typeof pr?.mergeStateStatus === 'string' ? pr.mergeStateStatus : null,
    mergeable: typeof pr?.mergeable === 'string' ? pr.mergeable : null,
    labels: Array.isArray(pr?.labels)
      ? pr.labels.map(label => label?.name).filter(label => typeof label === 'string' && label)
      : [],
    checks: Array.isArray(pr?.statusCheckRollup)
      ? pr.statusCheckRollup.filter(Boolean).map(check => normalizeCheck(check))
      : [],
    // Strict booleans, or null when the forge didn't answer — the same
    // fail-closed reading `resolvePullRequestWriteAccess` expects, so this row
    // can be handed to it without inventing a write-access answer.
    isCrossRepository: typeof pr?.isCrossRepository === 'boolean' ? pr.isCrossRepository : null,
    maintainerCanModify: typeof pr?.maintainerCanModify === 'boolean' ? pr.maintainerCanModify : null,
    forkHead: forkHeadFromGithubPr(pr),
  };
}

/** Read one current head with the same check/review projection as the app list. */
export async function readGithubPullRequest({ repoSpec, number, env, cwd }) {
  const raw = await execGh(['pr', 'view', String(number), '--repo', repoSpec, '--json', `${GH_PR_FIELDS},state`], undefined, { env, cwd });
  const row = safeJSONParse(raw, null);
  if (!row || Number(row.number) !== number || !['OPEN', 'CLOSED', 'MERGED'].includes(row.state)) return null;
  return normalizeGithubPullRequest(row);
}

function normalizeGitlabPipeline(mr) {
  const pipeline = mr?.head_pipeline || mr?.pipeline;
  if (!pipeline) return [];
  return [normalizeCheck(pipeline, 'Pipeline')];
}

function normalizeGitlabReviewDecision(mr) {
  if (mr?.approved === true || (Array.isArray(mr?.approved_by) && mr.approved_by.length > 0)) {
    return 'APPROVED';
  }
  if (mr?.approved === false) return 'REVIEW_REQUIRED';
  return null;
}

function normalizeGitlabPullRequest(mr) {
  return {
    number: Number(mr?.iid),
    title: typeof mr?.title === 'string' ? mr.title : '',
    url: typeof mr?.web_url === 'string' ? mr.web_url : '',
    state: 'open',
    author: typeof mr?.author?.username === 'string'
      ? mr.author.username
      : (typeof mr?.author?.name === 'string' ? mr.author.name : null),
    createdAt: typeof mr?.created_at === 'string' ? mr.created_at : null,
    updatedAt: typeof mr?.updated_at === 'string' ? mr.updated_at : null,
    isDraft: mr?.draft === true || mr?.work_in_progress === true,
    headSha: typeof mr?.sha === 'string' ? mr.sha : null,
    headBranch: typeof mr?.source_branch === 'string' ? mr.source_branch : '',
    baseBranch: typeof mr?.target_branch === 'string' ? mr.target_branch : '',
    reviewDecision: normalizeGitlabReviewDecision(mr),
    mergeStateStatus: typeof mr?.detailed_merge_status === 'string'
      ? mr.detailed_merge_status
      : (typeof mr?.merge_status === 'string' ? mr.merge_status : null),
    mergeable: typeof mr?.merge_status === 'string' ? mr.merge_status : null,
    labels: Array.isArray(mr?.labels)
      ? mr.labels.map(label => typeof label === 'string' ? label : label?.name)
        .filter(label => typeof label === 'string' && label)
      : [],
    checks: normalizeGitlabPipeline(mr),
    // Shape parity with the GitHub row, deliberately unanswered: `glab` reports
    // a fork MR through project ids, not a clone URL, so there is no fork
    // address to hand a worktree. Null (not false) so nothing reads an
    // unimplemented lookup as "this head is ours to push to".
    isCrossRepository: null,
    maintainerCanModify: null,
    forkHead: null,
  };
}

function answeredResult(rows, normalize, limit) {
  if (rows.length >= limit) return { pullRequests: [], reason: 'incomplete-page', transient: true };
  const pullRequests = rows.map(normalize).filter(pr => Number.isInteger(pr.number) && pr.number > 0);
  if (pullRequests.length !== rows.length) {
    return {
      pullRequests: [],
      reason: 'unreadable-response',
      transient: true,
      headline: "The forge returned an unreadable pull-request list",
      remedy: 'retry the request after checking the forge CLI version',
    };
  }
  return {
    pullRequests,
    reason: rows.length ? 'ok' : 'no-open-pull-requests',
    transient: false,
  };
}

async function fetchGithubPullRequests(repoSpec, apiHost, { repoPath = null, forgeAccount = null, interactive = false } = {}) {
  const { cwd, env, customEnv } = await resolveForgeExecOptions(repoPath, { forgeAccount });

  const forge = await ensureForgeReachable('app-pull-requests', {
    hostname: apiHost,
    ...(customEnv ? { env: customEnv } : {}),
  });
  if (!forge.ok) {
    if (forge.status === 'rate-limited') return { pullRequests: [], ...ghListQuotaFailure(forge) };
    return {
      pullRequests: [],
      reason: `gh-${forge.status}`,
      transient: true,
      remedy: forge.remedy || null,
    };
  }

  const read = await execGh([
    'pr', 'list', '--repo', repoSpec, '--state', 'open',
    '--limit', String(GH_LIST_LIMIT), '--json', GH_PR_FIELDS,
  ], undefined, { cwd, env, interactive }).then(raw => ({ raw })).catch(err => {
    if (isExpectedGhSkipError(err)) logExpectedGhSkip('app-pull-requests', `gh pr list for ${repoSpec}`, err);
    else console.error(`❌ app-pull-requests: gh pr list failed for ${repoSpec}: ${err.message}`);
    if (err.code === 'GITHUB_QUOTA_WAIT') return { quota: ghListQuotaFailure(err) };
    return { raw: null };
  });
  if (read.quota) return { pullRequests: [], ...read.quota };
  const raw = read.raw;
  const rows = safeJSONParse(raw, null);
  if (!Array.isArray(rows)) {
    return {
      pullRequests: [],
      reason: 'fetch-failed',
      transient: true,
      headline: "Couldn't read GitHub's pull-request list",
      remedy: 'run `gh pr list` in the repo to see what gh reports',
    };
  }
  return answeredResult(rows, normalizeGithubPullRequest, GH_LIST_LIMIT);
}

async function fetchGitlabPullRequests(repoPath) {
  const { rows, reason } = await execGlabJson(['mr', 'list', '--per-page', String(GL_PER_PAGE)], repoPath);
  if (rows) return answeredResult(rows, normalizeGitlabPullRequest, GL_PER_PAGE);
  if (reason === 'not-json') {
    return {
      pullRequests: [],
      reason: 'glab-output-not-json',
      transient: true,
      headline: "Reached GitLab, but couldn't read its answer",
      remedy: 'update `glab` — its JSON output flag moved (check `glab mr list --help`)',
    };
  }
  return {
    pullRequests: [],
    reason: 'fetch-failed',
    transient: true,
    headline: "Couldn't reach GitLab",
    remedy: 'check `glab auth status` and that `glab` is installed and can reach the host',
  };
}

/**
 * List open PRs/MRs for the repository behind a managed app.
 *
 * Unlike the Issues tab, this is not gated on the app's work tracker: an app
 * can use PLAN.md or JIRA for work and still have a GitHub/GitLab change
 * request that needs attention. `resolveAppForgeTarget` is still used so an
 * explicit forge pin can identify self-hosted installations.
 *
 * @param {object} app - managed app record (needs `repoPath`)
 * @returns {Promise<{forge:string|null, tracker:string|null, fullName:string|null, pullRequests:object[], reason:string, transient:boolean, headline:string|null, remedy:string|null}>}
 */
export async function listAppPullRequests(app, { interactive = false, repositoryScope = 'origin' } = {}) {
  if (!app?.repoPath) return { ...baseResult, reason: 'no-repo-path' };

  const { tracker, target } = repositoryScope === 'upstream' || app.contributionMode === 'upstream'
    ? await import('./managedAppRepositories.js').then(async ({ resolveAppContributionTarget }) => {
      const topology = await resolveAppContributionTarget(app);
      return { tracker: 'github', target: (repositoryScope === 'upstream' ? topology?.upstream : topology?.origin) || null };
    })
    : await resolveAppForgeTarget(app);
  if (!target) return { ...baseResult, tracker, reason: 'unsupported-forge' };

  const result = target.forge === 'github'
    ? await fetchGithubPullRequests(target.repoSpec, target.apiHost, { repoPath: app.repoPath, forgeAccount: app.forgeAccount, interactive })
    : await fetchGitlabPullRequests(app.repoPath);

  return {
    ...baseResult,
    forge: target.forge,
    tracker,
    ...(app.contributionMode === 'upstream' ? { repositoryScope } : {}),
    fullName: target.fullName,
    pullRequests: result.pullRequests,
    reason: result.reason,
    transient: result.transient,
    headline: result.headline || null,
    remedy: result.remedy || null,
    ...(result.retryAt ? { retryAt: result.retryAt } : {}),
  };
}

// The cross-app batch read (a page the user opened, so interactive) shares one short cache; the per-app route and every
// route that re-reads before acting on a request keep calling the uncached
// `listAppPullRequests`. A transient answer is never stored. Past its TTL an entry is still served at once for a few
// minutes while one background read refreshes it, so reopening the tab never waits on every app's forge CLIs.
const batchCache = createForgeListCache({
  shouldCache: result => !result?.transient,
  staleWhileRevalidateMs: FORGE_LIST_CACHE_SWR_MS,
});

export const listAppPullRequestsCached = (app, { refresh = false } = {}) =>
  batchCache.get(app.id, () => listAppPullRequests(app, { interactive: true }), { refresh });

/** Drop one app's cached list after a mutation changes its open requests. */
export const invalidateAppPullRequestsCache = (appId) => batchCache.invalidate(appId);
