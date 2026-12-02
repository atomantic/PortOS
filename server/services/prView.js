/**
 * The single `gh pr view --json` reader every orchestration caller shares.
 *
 * A leaf below both `git.js` and `prProbe.js`: `prProbe.js` imports `git.js`,
 * so `git.js` reading a merged PR through it was a lazy import back up that
 * held both in one CI-selection cycle (#12285, #17499). `prProbe.js`
 * re-exports these for its existing callers.
 */

import { safeJSONParse } from '../lib/jsonIo.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { awaitsRequiredHumanReview, classifyChecks, checkName } from '../lib/pullRequestReadiness.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';

/**
 * Read one pull request's `gh pr view --json` fields through the single path every
 * orchestration caller shares, so exec options, backoff and parsing never diverge.
 *
 * Returns `{ view, reason }`: `view` is the parsed plain object, or null with a
 * `reason` ('gh-failed' detail text, or 'unparseable') when the forge could not
 * be read. The gh read and parse never throw; a credential failure while
 * resolving the repo's forge account still propagates, because an unavailable
 * pin must never degrade into running as gh's active login.
 *
 * Callers pass either `repoPath` (+ `forgeAccount`) to have the forge options
 * resolved here, or an already-resolved `cwd`/`env`. `repoSpec` adds `--repo` and
 * keys the shared gh backoff; a PR URL carries its own repo, so the backoff key
 * is derived from it when no spec is given. `execGh` is an injection seam for
 * suites that stub the gh runner.
 *
 * @param {string|number} prRef - PR number or URL
 * @param {string|string[]} fields - `--json` field list
 * @param {{ repoPath?: string|null, repoSpec?: string|null, forgeAccount?: string|null, timeoutMs?: number, cwd?: string|null, env?: object|null, execGh?: Function }} [opts]
 * @returns {Promise<{ view: object|null, reason: string|null }>}
 */
export async function readPullRequestOutcome(prRef, fields, { repoPath = null, repoSpec = null, forgeAccount = null, timeoutMs, cwd = null, env = null, execGh = null } = {}) {
  const exec = execGh || (await import('./github/github.js')).execGh;
  const options = repoPath ? await resolveForgeExecOptions(repoPath, { forgeAccount }) : { cwd, env };
  const ref = String(prRef);
  const fromUrl = parsePullRequestUrl(ref);
  const backoffKey = repoSpec || (fromUrl ? `${fromUrl.host}/${fromUrl.owner}/${fromUrl.repo}` : null);
  const args = ['pr', 'view', ref, ...(repoSpec ? ['--repo', repoSpec] : []), '--json', [].concat(fields).join(',')];
  const raw = await exec(args, timeoutMs, { cwd: options.cwd, env: options.env, ...(backoffKey ? { backoffKey } : {}) })
    .catch(err => err);
  if (raw instanceof Error) return { view: null, reason: raw.message };
  const view = safeJSONParse(raw, null);
  return view && typeof view === 'object' && !Array.isArray(view)
    ? { view, reason: null }
    : { view: null, reason: 'gh returned unparseable output' };
}

/** The parsed pull request, or null when it could not be read (callers map null to their own fail-closed reason). */
export async function readPullRequest(prRef, fields, opts) {
  return (await readPullRequestOutcome(prRef, fields, opts)).view;
}

const REQUIRED_CHECKS_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename
... on CheckRun{name isRequired(pullRequestNumber:$number)} ... on StatusContext{context isRequired(pullRequestNumber:$number)}}}}}}}}}}`;

/**
 * Names of the checks branch protection requires on a PR's head, or null when that cannot be established
 * (lookup failure, truncated rollup, malformed answer). Null must never be read as "nothing is required".
 * @param {number} number
 * @param {string|null} headOid - the head the caller's rollup came from; requiredness read for any other head is refused
 * @param {{ repoSpec: string, repoPath?: string|null, forgeAccount?: string|null, cwd?: string|null, env?: object|null, timeoutMs?: number, execGh?: Function }} opts
 * @returns {Promise<Set<string>|null>}
 */
export async function readRequiredCheckNames(number, headOid, { repoPath = null, repoSpec = null, forgeAccount = null, cwd = null, env = null, timeoutMs, execGh = null } = {}) {
  const parts = String(repoSpec || '').split('/');
  const prNumber = Number(number);
  if (parts.length !== 3 || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  const [host, owner, repo] = parts;
  const exec = execGh || (await import('./github/github.js')).execGh;
  const options = repoPath ? await resolveForgeExecOptions(repoPath, { forgeAccount }) : { cwd, env };
  const raw = await exec(['api', 'graphql', '--hostname', host, '-f', `query=${REQUIRED_CHECKS_QUERY}`,
    '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${prNumber}`], timeoutMs,
  { cwd: options.cwd, env: options.env, backoffKey: repoSpec }).catch(() => null);
  const parsed = safeJSONParse(raw, null);
  const commit = parsed?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts;
  if (parsed?.errors || !headOid || String(commit?.oid || '').toLowerCase() !== String(headOid).toLowerCase()
    || contexts?.pageInfo?.hasNextPage !== false || !Array.isArray(contexts.nodes)) return null;
  // A node without a boolean verdict or a name is unreadable, never "advisory".
  if (contexts.nodes.some(node => typeof node?.isRequired !== 'boolean' || !checkName(node))) return null;
  return new Set(contexts.nodes.filter(node => node.isRequired).map(checkName));
}

/**
 * Read configured check names before a PR or its status rollup exists. A
 * missing or unreadable policy source must never turn into an empty set.
 */
export async function readRequiredCheckNamesForBase(base, { repoSpec, cwd, env, execGh = null } = {}) {
  const [host, owner, repo, ...extra] = String(repoSpec || '').split('/');
  if (!host || !owner || !repo || extra.length || !base) return null;
  const exec = execGh || (await import('./github/github.js')).execGh;
  const repoPath = `repos/${owner}/${repo}`;
  const branch = encodeURIComponent(base);
  const api = (path, ...flags) => exec(['api', '--hostname', host, ...flags, path], undefined, { cwd, env });
  const [rulesRaw, classicRaw] = await Promise.all([
    api(`${repoPath}/rules/branches/${branch}`, '--paginate', '--slurp').catch(() => null),
    api(`${repoPath}/branches/${branch}/protection/required_status_checks`).catch(err =>
      // The REST API also uses 404 for inaccessible resources. Only its
      // explicit absence messages prove there is no classic check policy.
      /^gh: (Branch not protected|Required status checks not enabled) \(HTTP 404\)$/i.test(err.ghStderr || err.message)
        ? '{"contexts":[]}' : null),
  ]);
  const pages = safeJSONParse(rulesRaw, null);
  const classic = safeJSONParse(classicRaw, null);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) return null;
  if (!Array.isArray(classic?.contexts) && !Array.isArray(classic?.checks)) return null;
  if ((classic.contexts != null && !Array.isArray(classic.contexts))
    || (classic.checks != null && !Array.isArray(classic.checks))) return null;
  const names = [...(classic.contexts || []), ...(classic.checks || []).map(check => check?.context)];
  for (const rule of pages.flat()) {
    // Ruleset-required workflows are a separate gate with no status context.
    if (typeof rule?.type !== 'string' || rule.type === 'workflows') return null;
    if (rule.type !== 'required_status_checks') continue;
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks)) return null;
    names.push(...checks.map(check => check?.context));
  }
  return names.every(name => typeof name === 'string' && name.trim()) ? new Set(names) : null;
}

/**
 * `awaitsRequiredHumanReview` that discounts advisory checks: when only the checks make the PR look unready, ask the
 * forge which are required and judge those alone. An unreadable required set keeps the all-checks verdict.
 */
export async function awaitsHumanReviewOnRequiredChecks(view, opts) {
  if (awaitsRequiredHumanReview(view)) return true;
  if (view?.reviewDecision !== 'REVIEW_REQUIRED' || classifyChecks(view.statusCheckRollup) !== 'failed') return false;
  const names = await readRequiredCheckNames(view.number, view.headRefOid, opts).catch(() => null);
  return names ? awaitsRequiredHumanReview(view, names) : false;
}
