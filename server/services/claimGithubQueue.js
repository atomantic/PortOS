/** Read-only GitHub issue and claim evidence for a picker reporting an exhausted queue. */
import { safeJSONParse } from '../lib/fileUtils.js';
import { runCliBounded } from '../lib/runCliBounded.js';
import { claimIssueNumber, collectGithubPrIssueNumbers, githubClaimPrArgs, githubPrRowsFromPages, issueCreatedBeforeMs } from '../lib/issueClaimEvidence.js';
import { GITHUB_ACTIONS_ISSUE_LOGIN, isPortosActionsClaimRepo } from '../lib/cos/githubActionsIssueAuthor.js';
import { isActionableIssue } from './perpetualWork.js';

const nonempty = value => typeof value === 'string' && value.length > 0;
const login = value => nonempty(value) ? value.toLowerCase() : null;

async function readAuthors(mode, read, readPages, repo, owner, target) {
  if (mode === 'any') return { matches: () => true, allowSelfAssignee: null };
  if (mode === 'owner') {
    if (owner?.type === 'Organization') return { matches: () => false, allowSelfAssignee: null };
    const author = owner?.type === 'User' && login(owner.login);
    return author ? { matches: issue => login(issue.user?.login) === author, allowSelfAssignee: null } : null;
  }
  const self = login((await read('user'))?.login);
  if (!self) return null;
  if (mode === 'self-or-assigned') {
    return {
      matches: issue => login(issue.user?.login) === self
        || (Array.isArray(issue.assignees) && issue.assignees.length > 0
          && issue.assignees.every(assignee => login(assignee?.login) === self)),
      allowSelfAssignee: self,
    };
  }
  if (mode !== 'collaborators') return { matches: issue => login(issue.user?.login) === self, allowSelfAssignee: null };
  const pages = await readPages(`${repo}/collaborators?per_page=100`);
  if (!pages?.every(Array.isArray)) return null;
  const members = pages.flat().map(row => login(row?.login));
  if (members.includes(null)) return null;
  const authors = new Set([self, ...members]);
  const includePortosActions = isPortosActionsClaimRepo(target.apiHost, target.fullName);
  return {
    matches: issue => authors.has(login(issue.user?.login))
      || (includePortosActions && issue.user?.type === 'Bot' && login(issue.user.login) === GITHUB_ACTIONS_ISSUE_LOGIN),
    allowSelfAssignee: null,
  };
}

function validIssue(issue, mode) {
  return Number.isSafeInteger(issue?.number) && issue.number > 0 && issue.state === 'open'
    && (issue.pull_request != null || (nonempty(issue.title) && Number.isFinite(Date.parse(issue.created_at))
      && Array.isArray(issue.assignees) && issue.assignees.every(row => nonempty(row?.login))
      && Array.isArray(issue.labels) && issue.labels.every(row => nonempty(row?.name))
      && (mode === 'any' || nonempty(issue.user?.login))));
}

export async function readGithubClaimQueue({ target, run, source, metadata }) {
  const repo = `repos/${target.fullName}`;
  const parse = raw => safeJSONParse(raw, null, { logError: false });
  const read = async endpoint => parse(await run(['api', '--hostname', target.apiHost, endpoint]));
  const readPages = async (...args) => {
    const pages = parse(await run(['api', '--hostname', target.apiHost, '--paginate', '--slurp', ...args]));
    return Array.isArray(pages) && pages.length ? pages : null;
  };
  const mode = metadata?.issueAuthorFilter;
  const repository = await read(repo);
  // A renamed repository answers with its new name; only GitHub can redirect this read.
  if (!repository?.full_name) return null;
  const authorPolicy = await readAuthors(mode, read, readPages, repo, repository.owner, target);
  if (!authorPolicy) return null;

  // The picker uses an oldest-first search window. The final proof needs every
  // page, so use the repository issues API, which also returns PRs as rows.
  const pages = await readPages(`${repo}/issues?state=open&sort=created&direction=asc&per_page=100`);
  if (!pages?.every(Array.isArray)) return null;
  const rows = pages.flat();
  if (rows.some(row => !validIssue(row, mode)) || new Set(rows.map(row => row.number)).size !== rows.length) return null;

  // Read the local refs along with live origin refs so a stale local origin
  // tracking ref cannot make an available issue look claimed. The picker also
  // counts other remotes' tracking refs from the checkout.
  const [refs, branches, prOutput] = await Promise.all([
    runCliBounded('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/'], { cwd: source }),
    readPages(`${repo}/branches?per_page=100`),
    run([...githubClaimPrArgs(target.fullName), '--hostname', target.apiHost]),
  ]);
  if (refs.code !== 0 || !branches?.every(Array.isArray) || branches.flat().some(row => !nonempty(row?.name))) return null;
  const integrated = new Map();
  const isCommitIntegrated = (oid, _defaultBranch, defaultOid) => {
    const key = `${oid}:${defaultOid}`;
    if (!integrated.has(key)) {
      // Verify ancestry of the exact live default OID without updating the checkout.
      integrated.set(key, runCliBounded('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', oid, defaultOid],
        { cwd: source }).then(async result => {
        if (result.code === 0 || result.code === 1) return result.code === 0;
        // The object may not exist locally yet. Ask the forge about those same OIDs.
        const comparison = await read(`${repo}/compare/${oid}...${defaultOid}?per_page=1`);
        if (comparison?.base_commit?.sha !== oid || !/^[a-f0-9]{40}$/.test(comparison.merge_base_commit?.sha || '')
          || !['ahead', 'identical', 'behind', 'diverged'].includes(comparison.status)) {
          throw new Error('GitHub claim PR ancestry is unverified');
        }
        return comparison.merge_base_commit.sha === oid;
      }));
    }
    return integrated.get(key);
  };
  const prNumbers = await collectGithubPrIssueNumbers(githubPrRowsFromPages(parse(prOutput)),
    path => readPages(`${repo}/${path}`), { isCommitIntegrated });
  if (!prNumbers) return null;
  const localRefs = refs.stdout.split('\n').filter(Boolean)
    .filter(ref => !ref.startsWith('refs/remotes/origin/'))
    .map(ref => ref.replace(/^refs\/(heads|remotes)\//, ''));
  const inFlight = new Set([...prNumbers, ...[...localRefs, ...branches.flat().map(row => row.name)]
    .map(claimIssueNumber).filter(number => number !== null)]);
  const excludeLabels = metadata?.issueExcludeLabels;
  const createdBefore = issueCreatedBeforeMs(metadata?.issueMinAgeMinutes);
  const candidates = rows.filter(row => row.pull_request == null && authorPolicy.matches(row));
  const actionOpts = authorPolicy.allowSelfAssignee ? { allowSelfAssignee: authorPolicy.allowSelfAssignee } : null;
  return { candidateCount: candidates.length, inFlight,
    hasEligibleIssue: () => candidates.some(({ number, title, labels, assignees, user, created_at }) =>
      isActionableIssue({ number, title, labels, assignees, authorLogin: user?.login, createdAt: created_at }, inFlight, excludeLabels, createdBefore, actionOpts)) };
}
