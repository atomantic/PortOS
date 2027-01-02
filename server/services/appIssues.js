/**
 * Open-issue listing for a managed app's Issues tab.
 *
 * Distinct from `workItems.js`, which answers "what could `/do:next` CLAIM?" —
 * that list is deliberately narrowed (assigned / blocked / in-flight / decomposed-epic
 * issues are filtered out) and carries only `{ ref, title }`. The Issues tab
 * shows the tracker as it actually is: EVERY open issue, with the labels,
 * assignees, and body the user reads before deciding to claim one.
 *
 * Forge-agnostic. The origin→forge classification is `resolveRepoForgeTarget`
 * (shared with the issue reconciler) so "which repo do we query" has exactly one
 * definition: github.* → `gh`, gitlab.* → `glab`, anything else → null. JIRA is
 * NOT handled here — JIRA-tracked apps have their own tab with the sprint board.
 *
 * Crucially the tab lists ONLY the tracker a claim would actually run against
 * (see `listAppIssues`), so the Claim button can never queue a run against a
 * tracker other than the one the user is looking at.
 *
 * Sentinel discipline (AGENTS.md): "couldn't ask the forge" never collapses into
 * "there are no issues". A failed probe returns `issues: []` WITH
 * `transient: true`, a `reason`, and the `headline`/`remedy` that describe it, so
 * the UI says "couldn't load" instead of the lie "no open issues" — and says WHY
 * without guessing, since the classifier is the only thing that knows.
 */

import { collectGithubPrIssueNumbers, collectGitlabMrIssueNumbers, flattenSlurpedPages, githubClaimPrArgs, githubPrRowsFromPages, readGithubLinkedWork } from '../lib/issueClaimEvidence.js';
import { ghListQuotaFailure } from './github/ghListQuotaFailure.js';
import { execGh, ensureForgeReachable } from './github/github.js';
import { isExpectedGhSkipError, logExpectedGhSkip } from '../lib/ghHandledWait.js';
import { execGlab, execGlabJson } from './gitlab.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { repoIssueUrlBase } from '../lib/workTracker.js';
import { resolveAppForgeTarget } from './managedAppWorkTracker.js';
import { matchesNotificationIssueRepository } from '../lib/githubNotificationIssue.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { CONTRIBUTOR_LABELS, EPIC_LABEL, IN_PROGRESS_LABEL, dispatchLabelSpec, titleMarksEpic } from '../lib/dispatchLabels.js';
import { withGlabJson } from '../lib/glabArgs.js';
import { ServerError, boundedErrorMessage } from '../lib/errorHandler.js';
import { forgeIssueCreateArgs, forgeLabelCreateArgs, parseCreatedForgeIssue } from '../lib/forgeIssueCli.js';
import { createForgeListCache } from '../lib/github/forgeListCache.js';
import { scrubHomePath } from '../lib/homePath.js';
import { scrubSecretTokens } from '../lib/secretText.js';
import { redactPii } from '../lib/piiRedactionPatterns.js';
import { issueDispatchHints } from '../lib/issueDispatchHints.js';
import { ISSUE_BODY_PREVIEW_MAX_CHARS, isCompleteIssueContext } from '../lib/cos/issueContext.js';

// Single-user repos never realistically exceed this; `glab` caps a page at 100.
const GH_LIST_LIMIT = 200;
const GL_PER_PAGE = 100;

// Issue bodies are rendered in an expandable panel, not a full markdown reader —
// cap what we ship so a novel-length issue can't bloat the payload.
const truncateBody = (body) => {
  const text = typeof body === 'string' ? body : '';
  return text.length > ISSUE_BODY_PREVIEW_MAX_CHARS ? `${text.slice(0, ISSUE_BODY_PREVIEW_MAX_CHARS)}\n\n…(truncated)` : text;
};

/**
 * Forge label colors arrive bare (`d73a4a`) or `#`-prefixed (`#d73a4a`);
 * the UI needs the `#rrggbb` form `chipColors`/`parseColor` accepts.
 */
const normalizeLabelColor = (color) => (
  color ? `#${String(color).replace(/^#/, '')}` : null
);

/**
 * Normalize a raw `gh issue list --json` row into the common issue shape.
 * GitHub labels carry a hex `color` with no `#`; the UI needs it prefixed.
 *
 * `gh` has no scalar comment-count field — its `comments` field is the full
 * comment array — so the count is derived here and the bodies are dropped
 * rather than shipped to a UI that only renders a number.
 */
function normalizeGithubIssue(issue) {
  return {
    number: issue.number,
    title: issue.title || '',
    body: truncateBody(issue.body),
    bodyTruncated: typeof issue.body === 'string' && issue.body.length > ISSUE_BODY_PREVIEW_MAX_CHARS,
    url: issue.url || '',
    labels: Array.isArray(issue.labels)
      ? issue.labels.filter(Boolean).map((l) => ({
        name: l.name || '',
        color: normalizeLabelColor(l.color),
        description: l.description || '',
      })).filter((l) => l.name)
      : [],
    assignees: Array.isArray(issue.assignees)
      ? issue.assignees.map((a) => a?.login).filter(Boolean)
      : [],
    author: issue.author?.login || null,
    milestone: issue.milestone?.title || null,
    updatedAt: issue.updatedAt || null,
    commentCount: Array.isArray(issue.comments) ? issue.comments.length : 0,
  };
}

/**
 * Normalize a raw `glab issue list --output json` row. GitLab keys the number on
 * `iid` and assignees/author on `username`. Labels are plain strings on current
 * `glab`, but the object form is tolerated too — the JSON label shape has varied
 * across glab versions, and a silently-dropped label list is worse than an
 * unused branch. GitLab counts discussion in `user_notes_count` (system notes
 * excluded), which is already the scalar the UI wants.
 *
 * String labels carry no color of their own — they are joined against the
 * name-keyed map built from `glab label list` (see `buildGitlabLabelMap`), so
 * the tab renders forge colors instead of the neutral fallback. A label absent
 * from the map keeps `color: null` and renders neutral, exactly as before.
 */
function normalizeGitlabIssue(issue, labelMap = null) {
  return {
    number: issue.iid,
    title: issue.title || '',
    body: truncateBody(issue.description),
    bodyTruncated: typeof issue.description === 'string' && issue.description.length > ISSUE_BODY_PREVIEW_MAX_CHARS,
    url: issue.web_url || '',
    labels: Array.isArray(issue.labels)
      ? issue.labels
        .map((l) => {
          if (typeof l === 'string') {
            const known = labelMap?.get(l);
            return known ? { name: l, ...known } : { name: l, color: null, description: '' };
          }
          return { name: l?.name || '', color: normalizeLabelColor(l?.color), description: l?.description || '' };
        })
        .filter((l) => l.name)
      : [],
    assignees: Array.isArray(issue.assignees)
      ? issue.assignees.map((a) => a?.username).filter(Boolean)
      : [],
    author: issue.author?.username || null,
    milestone: issue.milestone?.title || null,
    updatedAt: issue.updated_at || null,
    commentCount: Number.isFinite(issue.user_notes_count) ? issue.user_notes_count : 0,
  };
}

/**
 * Build the name-keyed `{ color, description }` map `normalizeGitlabIssue`
 * joins string labels against, from a `glab label list` row list. GitLab
 * colors use the same `#rrggbb` form GitHub normalizes to, so they go through
 * the same prefixing. First row wins on duplicate names.
 */
function buildGitlabLabelMap(labelRows) {
  const map = new Map();
  for (const row of labelRows) {
    const name = row?.name;
    if (!name || map.has(name)) continue;
    map.set(name, { color: normalizeLabelColor(row?.color), description: row?.description || '' });
  }
  return map;
}

/**
 * Classify an ANSWERED row list. The absent-vs-empty split is the whole point —
 * a CLI that answered with zero rows is the definitive `no-open-issues`, never
 * conflated with a read we couldn't make.
 */
function toIssueResult(rows, normalize, pageLimit) {
  const issues = rows.map(normalize);
  return {
    issues,
    reason: rows.length ? 'ok' : 'no-open-issues',
    transient: false,
    // A full page is conservatively incomplete: neither CLI reports whether more
    // rows existed, so only a page shorter than the cap proves exhaustion.
    enumeration: {
      capped: rows.length >= pageLimit,
      bodiesClipped: issues.some((issue) => issue.bodyTruncated),
    },
  };
}

/**
 * Open issues from GitHub. `repoSpec` is the host-qualified `HOST/OWNER/REPO`
 * selector so enterprise repos resolve correctly and a fork+upstream checkout
 * stays deterministic. The reachability probe runs first: without it an
 * unreachable `gh` returns an empty page that reads as "no open issues".
 */
async function fetchGithubIssues(repoSpec, apiHost, { repoPath = null, forgeAccount = null, interactive = false } = {}) {
  const { cwd, env, customEnv } = await resolveForgeExecOptions(repoPath, { forgeAccount });

  const forge = await ensureForgeReachable('app-issues', {
    hostname: apiHost,
    ...(customEnv ? { env: customEnv } : {}),
  });
  if (!forge.ok) {
    if (forge.status === 'rate-limited') return { issues: [], ...ghListQuotaFailure(forge) };
    return { issues: [], reason: `gh-${forge.status}`, transient: true, remedy: forge.remedy || null };
  }
  const read = await execGh([
    'issue', 'list', '--repo', repoSpec, '--state', 'open',
    '--limit', String(GH_LIST_LIMIT),
    '--json', 'number,title,body,labels,assignees,author,milestone,url,updatedAt,comments',
  ], undefined, { cwd, env, interactive }).then(raw => ({ raw })).catch((err) => {
    if (isExpectedGhSkipError(err)) logExpectedGhSkip('app-issues', `gh issue list for ${repoSpec}`, err);
    else console.error(`❌ app-issues: gh issue list failed for ${repoSpec}: ${err.message}`);
    if (err.code === 'GITHUB_QUOTA_WAIT') return { quota: ghListQuotaFailure(err) };
    return { raw: null };
  });
  if (read.quota) return { issues: [], ...read.quota };
  const raw = read.raw;
  const rows = safeJSONParse(raw, null);
  if (!Array.isArray(rows)) {
    return {
      issues: [], reason: 'fetch-failed', transient: true,
      headline: 'Couldn\'t read GitHub\'s issue list',
      remedy: 'run `gh issue list` in the repo to see what gh reports',
    };
  }
  return toIssueResult(rows, normalizeGithubIssue, GH_LIST_LIMIT);
}

/**
 * Open issues from GitLab. `glab` resolves the project from the origin remote in
 * its working directory, so every call runs in `repoPath`.
 *
 * glab's two failure modes get two different sentences, because they send the
 * user to two different places: `cli-failed` really can be an unauthenticated or
 * unreachable CLI, while `not-json` means glab answered fine and only its output
 * flags moved. Collapsing the latter into the reachability framing is what told
 * an authenticated user to "retry once the CLI is authenticated".
 */
async function fetchGitlabIssues(repoPath) {
  // `glab issue list` defaults to OPEN issues.
  const { rows, reason } = await execGlabJson(['issue', 'list', '--per-page', String(GL_PER_PAGE)], repoPath);
  if (!rows) {
    if (reason === 'not-json') {
      return {
        issues: [], reason: 'glab-output-not-json', transient: true,
        headline: "Reached GitLab, but couldn't read its answer",
        remedy: 'update `glab` — its JSON output flag moved (check `glab issue list --help`)',
      };
    }
    return {
      issues: [], reason: 'fetch-failed', transient: true,
      headline: "Couldn't reach GitLab",
      remedy: 'check `glab auth status` and that `glab` is installed and can reach the host',
    };
  }
  // Best-effort color enrichment, same cwd the issue list resolved its project
  // from (so enterprise/custom-host repos get it too — no hostname gating).
  // A failed lookup must never become a whole-tab failure: unknown labels keep
  // `color: null` and the issue list is returned untouched.
  const labelLookup = await execGlabJson(['label', 'list', '--per-page', String(GL_PER_PAGE)], repoPath);
  const labelMap = labelLookup.rows ? buildGitlabLabelMap(labelLookup.rows) : null;
  return toIssueResult(rows, (issue) => normalizeGitlabIssue(issue, labelMap), GL_PER_PAGE);
}

/**
 * List the open issues on the forge this app's work actually lives on.
 *
 * The listed tracker MUST be the one a claim would run against, so this gates on
 * the app's RESOLVED work tracker (`resolveAppWorkTracker`) — not on the git
 * origin alone. `workTracker` is user-settable, and `resolveWorkTracker`
 * short-circuits on an explicit value before consulting the host: an app with a
 * GitHub origin but `workTracker: 'jira'` claims JIRA tickets, so listing its
 * GitHub issues here would offer a Claim button that queues `claim-issue-jira`
 * against a ticket key that doesn't exist. Same resolver as
 * `buildClaimWorkTask`, so the list and the claim agree by construction.
 *
 * The forge-target probe needs the RESOLVED tracker first (see
 * `resolveRepoForgeTarget`'s `preferredForge`, which lets an explicitly-pinned
 * github/gitlab tracker reach a self-hosted forge whose hostname doesn't spell
 * out "github."/"gitlab."), so both reads run through the composed
 * `resolveAppForgeTarget` rather than being threaded by hand here — the same
 * helper `issueReconcile.js` uses, so the tab and the zombie scan can't drift on
 * which forge a pinned custom-host app resolves to. It resolves the target even
 * for a plan/jira tracker (one extra origin read); the tracker gate below still
 * refuses to list anything for those, since a claim wouldn't touch it.
 *
 * @param {object} app - managed app record (needs `repoPath`, `workTracker`)
 * @returns {Promise<{forge:'github'|'gitlab'|null, tracker:string|null, fullName:string|null, apiHost:string|null, issues:object[], reason:string, transient:boolean, headline:string|null, remedy:string|null}>}
 */
export async function listAppIssues(app, { interactive = false } = {}) {
  const base = { forge: null, tracker: null, fullName: null, apiHost: null, issues: [], transient: false, headline: null, remedy: null };
  if (!app?.repoPath) return { ...base, reason: 'no-repo-path' };

  const { tracker, target } = await resolveAppForgeTarget(app, { purpose: 'issue' });

  // PLAN.md / JIRA apps have no forge issue list — and, more importantly, no
  // claim this tab could honestly offer.
  if (tracker !== 'github' && tracker !== 'gitlab') return { ...base, tracker, reason: 'tracker-not-a-forge' };

  if (!target) return { ...base, tracker, reason: 'unsupported-forge' };
  // Explicitly tracking one forge from the other's remote: we can't query the
  // configured tracker (no selector for it) and must not silently list the
  // other one, since that is not what a claim would touch.
  if (target.forge !== tracker) return { ...base, tracker, reason: 'tracker-forge-mismatch' };

  const result = tracker === 'github'
    ? await fetchGithubIssues(target.repoSpec, target.apiHost, { repoPath: app.repoPath, forgeAccount: app.forgeAccount, interactive })
    : await fetchGitlabIssues(app.repoPath);

  return {
    forge: target.forge,
    tracker,
    fullName: target.fullName,
    apiHost: target.apiHost,
    ...(target.contributionMode === 'upstream' ? { repositoryScope: 'upstream', contributionTargetAtQueue: target.contributionTargetAtQueue } : {}),
    issues: result.issues,
    enumeration: result.enumeration || null,
    reason: result.reason,
    transient: result.transient,
    // Headline + remedy ride WITH the reason, so the sentence and the state it
    // describes cannot drift apart across the HTTP boundary (mirrors
    // github.js#ghRemedy). The client renders them; it never re-derives them.
    headline: result.headline || null,
    remedy: result.remedy || null,
    ...(result.retryAt ? { retryAt: result.retryAt } : {}),
  };
}

// The cross-app batch read (a page the user opened, so interactive) shares one short cache; the per-app route and the
// claim/filing paths keep calling the uncached `listAppIssues`. A transient
// answer is never stored.
const batchCache = createForgeListCache({ shouldCache: result => !result?.transient });

export const listAppIssuesCached = (app, { refresh = false } = {}) =>
  batchCache.get(app.id, () => listAppIssues(app, { interactive: true }), { refresh });

const MAX_PREFLIGHT_LINKED_ITEMS = 25;

/**
 * Check whether an issue has zero third-party human comments (non-bot, non-self).
 * Fails closed (`false`) on any lookup/parse error so the agent still runs its
 * own comment screen rather than trusting a missing read.
 */
async function probeIssueCommentsClear({ tracker, target, issueNumber, account, repoPath, cwd, env }) {
  if (!account) return false;
  const raw = tracker === 'github'
    ? await execGh(['api', '--hostname', target.apiHost, '--paginate', '--slurp',
      `repos/${target.fullName}/issues/${issueNumber}/comments?per_page=100`], undefined, { cwd, env }).catch(() => null)
    : await execGlab(['api', '--paginate', `projects/:id/issues/${issueNumber}/notes?per_page=100`], repoPath, undefined, { rejectOnError: true }).catch(() => null);
  if (raw === null) return false;
  const rows = flattenSlurpedPages(safeJSONParse(raw, null, { logError: false }));
  if (!rows) return false;
  const selfLower = account.toLowerCase();
  return !rows.some(comment => {
    if (!comment || typeof comment !== 'object') return true;
    if (tracker === 'github') {
      const login = String(comment.user?.login || '').toLowerCase();
      const type = String(comment.user?.type || '').toLowerCase();
      return type !== 'bot' && login !== selfLower;
    }
    if (comment.system === true) return false;
    const username = String(comment.author?.username || '').toLowerCase();
    const bot = comment.author?.bot === true;
    return !bot && username !== selfLower;
  });
}

/**
 * Prefetch cross-referenced linked issues and PRs/MRs for Phase 3b.
 * Fails closed (`{ clear: false, items: null }`) on any lookup/parse error.
 */
async function probeIssueLinkedWork({ tracker, target, issueNumber, repoPath, cwd, env }) {
  if (tracker === 'github') {
    const items = await readGithubLinkedWork({
      host: target.apiHost, repo: target.fullName, issueNumber, maxItems: MAX_PREFLIGHT_LINKED_ITEMS,
      readGh: args => execGh(args, undefined, { cwd, env }),
    });
    return { clear: items?.length === 0, items };
  }
  const [mrsRaw, linksRaw] = await Promise.all([
    execGlab(['api', `projects/:id/issues/${issueNumber}/related_merge_requests`], repoPath, undefined, { rejectOnError: true }).catch(() => null),
    execGlab(['api', `projects/:id/issues/${issueNumber}/links`], repoPath, undefined, { rejectOnError: true }).catch(() => null),
  ]);
  if (mrsRaw === null || linksRaw === null) return { clear: false, items: null };
  const mrs = safeJSONParse(mrsRaw, null, { logError: false });
  const links = safeJSONParse(linksRaw, null, { logError: false });
  if (!Array.isArray(mrs) || !Array.isArray(links)) return { clear: false, items: null };
  const items = [
    ...mrs.map(mr => ({ iid: mr.iid, state: mr.state || '', author: mr.author?.username || '', isMergeRequest: true })),
    ...links.map(link => ({ iid: link.iid, state: link.state || '', author: link.author?.username || '', isMergeRequest: false, labels: Array.isArray(link.labels) ? link.labels : [] })),
  ];
  if (!items.length) return { clear: true, items: [] };
  return { clear: false, items: items.length <= MAX_PREFLIGHT_LINKED_ITEMS ? items : null };
}

/**
 * Verify a fresh targeted claim, then retire contributor invitations before queueing.
 * Resolves `{ epic }` by default; when `{ includePreflight: true }`, also returns
 * the authoritative `issueContext`, `issueAuthor`, `forgeContext`, `commentsClear`,
 * `linkedWorkClear`, and `linkedItems` so the agent can start implementing on Turn 1.
 */
export async function prepareAppIssueClaim(app, issueNumber, tracker, { includePreflight = false, expectedGithubIssue, expectedIssueUrl, expectedContributionTarget, readOnly = false, inboxEnv } = {}) {
  const { tracker: resolvedTracker, target } = await resolveAppForgeTarget(app, { purpose: 'issue' });
  if (!target || resolvedTracker !== tracker || target.forge !== tracker) {
    throw new ServerError('Could not resolve the issue tracker for this claim', { status: 400, code: 'CLAIM_TRACKER_MISMATCH' });
  }
  if ((expectedIssueUrl && expectedIssueUrl !== `${repoIssueUrlBase(target)}/${issueNumber}`)
    || (target.contributionMode === 'upstream' && expectedContributionTarget && JSON.stringify(expectedContributionTarget) !== JSON.stringify(target.contributionTargetAtQueue))) {
    throw new ServerError('The selected issue repository changed. Refresh the issue list before claiming.', { status: 409, code: 'CONTRIBUTION_TARGET_CHANGED' });
  }
  if (expectedGithubIssue && !matchesNotificationIssueRepository(target, expectedGithubIssue)) {
    throw new ServerError('The managed app no longer points to this GitHub repository', { status: 409, code: 'CLAIM_TRACKER_MISMATCH' });
  }
  const { cwd, env } = inboxEnv ? { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(), ...inboxEnv } }
    : await resolveForgeExecOptions(tracker === 'github' ? app?.repoPath : null, { forgeAccount: app?.forgeAccount });

  let accountLookup;
  const readAccount = async () => {
    const account = tracker === 'github'
      ? (await execGh(['api', 'user', '--hostname', target.apiHost, '--jq', '.login'], undefined, { cwd, env })).trim()
      : safeJSONParse(await execGlab(['api', 'user'], app.repoPath, undefined, { rejectOnError: true }), null)?.username;
    if (typeof account !== 'string' || !account.trim()) throw new Error('Missing forge account');
    return account.toLowerCase();
  };

  if (expectedGithubIssue) {
    const login = await (accountLookup ??= readAccount().catch(() => null));
    if (!login || login !== expectedGithubIssue.login?.toLowerCase()) {
      throw new ServerError('The managed app uses a different GitHub login from this notification. Check its Forge Account setting.', {
        status: 409, code: 'CLAIM_ACCOUNT_MISMATCH',
      });
    }
  }

  let epic = false;
  let lastIssue = null;
  const readLabels = async () => {
    const raw = tracker === 'github'
      ? await execGh(['issue', 'view', issueNumber, '--repo', target.repoSpec, '--json', 'labels,assignees,state,title,body,url,author'], undefined, { cwd, env })
      : await execGlab(withGlabJson(['issue', 'view', issueNumber]), app.repoPath, undefined, { rejectOnError: true });
    const issue = safeJSONParse(raw, null);
    if (!Array.isArray(issue?.labels) || issue.labels.some(label => typeof label !== 'string' && typeof label?.name !== 'string')) {
      throw new ServerError('Could not read issue labels before claiming', { status: 502, code: 'CLAIM_LABELS_UNAVAILABLE' });
    }
    if (expectedGithubIssue && (typeof issue.author?.login !== 'string'
      || issue.author.login.toLowerCase() !== expectedGithubIssue.author?.toLowerCase())) {
      throw new ServerError('Could not verify the issue author seen in the inbox', { status: 409, code: 'CLAIM_AUTHOR_CHANGED' });
    }
    const names = issue.labels.map(label => typeof label === 'string' ? label : label.name);
    if (!Array.isArray(issue.assignees) || typeof issue.state !== 'string') {
      throw new ServerError('Could not read issue claim state', { status: 502, code: 'CLAIM_STATE_UNAVAILABLE' });
    }
    if (names.some(name => name.toLowerCase() === IN_PROGRESS_LABEL)
      || !['open', 'opened'].includes(issue.state.toLowerCase())) {
      throw new ServerError('Issue is already claimed or closed', { status: 409, code: 'ISSUE_IN_FLIGHT' });
    }
    if (issue.assignees.length) {
      const account = await (accountLookup ??= readAccount().catch(() => {
        throw new ServerError('Could not verify the authenticated forge account before claiming', { status: 502, code: 'CLAIM_STATE_UNAVAILABLE' });
      }));
      const field = tracker === 'github' ? 'login' : 'username';
      if (issue.assignees.some(assignee => {
        const login = assignee?.[field];
        return typeof login !== 'string' || login.toLowerCase() !== account;
      })) {
        throw new ServerError('Issue is already claimed by another assignee', { status: 409, code: 'ISSUE_IN_FLIGHT' });
      }
    }
    lastIssue = issue;
    epic = names.some(name => name.toLowerCase() === EPIC_LABEL) || titleMarksEpic(issue.title);
    return names.filter(name => CONTRIBUTOR_LABELS.includes(name.toLowerCase()));
  };
  const labels = await readLabels();
  const rawChanges = tracker === 'github'
    ? await execGh([...githubClaimPrArgs(target.fullName), '--hostname', target.apiHost], undefined, { cwd, env })
    : await execGlab(withGlabJson(['mr', 'list', '--per-page', '100']), app.repoPath, undefined, { rejectOnError: true });
  const changes = safeJSONParse(rawChanges, null);
  const changeNumbers = tracker === 'github'
    ? await collectGithubPrIssueNumbers(githubPrRowsFromPages(changes), async path => {
      const raw = await execGh(['api', '--hostname', target.apiHost, '--paginate', '--slurp',
        `repos/${target.fullName}/${path}`], undefined, { cwd, env }).catch(() => null);
      return safeJSONParse(raw, null);
    })
    : collectGitlabMrIssueNumbers(changes);
  if (!changeNumbers) {
    throw new ServerError('Could not read complete open PR/MR claim evidence', { status: 502, code: 'CLAIM_PRS_UNAVAILABLE' });
  }
  if (changeNumbers.has(Number(issueNumber))) {
    throw new ServerError('An open PR/MR already covers this issue', { status: 409, code: 'ISSUE_IN_FLIGHT' });
  }
  let evidence = null;
  if (target.contributionMode === 'upstream') {
    const { verifyUpstreamIssueAvailable } = await import('./upstreamIssueClaim.js');
    evidence = await verifyUpstreamIssueAvailable(target, issueNumber, args => execGh(args, undefined, { cwd, env }));
    // Callers refuse an upstream epic, so its text never reaches an agent. At launch the repository was
    // just checked at the exact commit the agent starts from; only the issue can have changed.
    if (!epic) {
      if (readOnly) await (await import('./issueScreening.js')).assertIssueClear({ app, ...evidence });
      else await (await import('./upstreamScreening.js')).assertUpstreamClaimClear({ app, target, ...evidence });
    }
  }
  const author = tracker === 'github' ? lastIssue?.author?.login : lastIssue?.author?.username;
  let checkedText = evidence && { title: evidence.issue.title, body: evidence.issue.body };
  if (target.contributionMode !== 'upstream') {
    const { assertOthersIssueClear } = await import('./issueScreening.js');
    checkedText = await assertOthersIssueClear({
      app, tracker, host: target.apiHost, fullName: target.fullName, issueNumber, author,
      // Nobody to compare an unknown author with: it counts as someone else.
      account: author ? await (accountLookup ??= readAccount().catch(() => null)) : null,
      run: args => (tracker === 'github' ? execGh(args, undefined, { cwd, env }) : execGlab(args, app.repoPath, undefined, { rejectOnError: true })),
    });
  }
  // Launch admission reuses exactly the same evidence, but never edits labels
  // or imports the issue description into the already-pinned task.
  if (readOnly) return { epic };
  if (labels.length && target.contributionMode !== 'upstream') {
    if (tracker === 'github') {
      await execGh(['issue', 'edit', issueNumber, '--repo', target.repoSpec,
        ...labels.flatMap(label => ['--remove-label', label])], undefined, { cwd, env });
    } else {
      await execGlab(['issue', 'update', issueNumber, '--unlabel', labels.join(',')], app.repoPath, undefined, { rejectOnError: true });
    }
    if ((await readLabels()).length) {
      throw new ServerError('Contributor labels remain on the issue; claim was not queued', { status: 502, code: 'CLAIM_LABELS_REMAIN' });
    }
  }
  if (!includePreflight) return { epic };

  const account = await (accountLookup ??= readAccount().catch(() => null));
  const [commentsClear, linkedWork] = await Promise.all([
    probeIssueCommentsClear({ tracker, target, issueNumber, account, repoPath: app.repoPath, cwd, env }),
    probeIssueLinkedWork({ tracker, target, issueNumber, repoPath: app.repoPath, cwd, env }),
  ]);

  const rawBody = tracker === 'github' ? lastIssue?.body : lastIssue?.description;
  const rawUrl = tracker === 'github' ? lastIssue?.url : lastIssue?.web_url;
  // The agent is handed exactly the text that was checked, not an earlier read of it.
  const issueText = checkedText || { title: lastIssue?.title, body: rawBody };
  const candidateContext = {
    number: Number(issueNumber),
    title: typeof issueText.title === 'string' ? issueText.title : '',
    body: typeof issueText.body === 'string' ? issueText.body : '',
    ...(typeof rawUrl === 'string' && rawUrl ? { url: rawUrl } : {}),
  };
  const issueContext = isCompleteIssueContext(candidateContext) ? candidateContext : null;
  const issueAuthor = typeof author === 'string' && author.trim() ? author.trim().toLowerCase() : null;
  const forgeContext = {
    repo: target.fullName,
    host: target.apiHost || null,
    me: account || null,
    ...(target.contributionMode === 'upstream' ? { contributionMode: 'upstream', repoSpec: target.repoSpec, branch: target.branch, contributionTargetAtQueue: target.contributionTargetAtQueue } : {}),
  };

  return {
    epic,
    issueContext,
    dispatchHints: issueDispatchHints({ labels: lastIssue?.labels, title: lastIssue?.title, body: rawBody }),
    issueAuthor,
    forgeContext,
    commentsClear,
    linkedWorkClear: linkedWork.clear,
    linkedItems: linkedWork.items,
  };
}

/**
 * Check an issue an agent will read without claiming it, when the connected account did not file it.
 * @returns {Promise<object|null>} the checked discussion, or null for its own issue
 */
export async function checkIssueForRead({ app, tracker, target, issueNumber }) {
  const github = tracker === 'github';
  const { cwd, env } = await resolveForgeExecOptions(github ? app.repoPath : null, { forgeAccount: app.forgeAccount });
  const run = args => (github ? execGh(args, undefined, { cwd, env }) : execGlab(args, app.repoPath, undefined, { rejectOnError: true }));
  const path = github ? `repos/${target.fullName}/issues/${issueNumber}` : `projects/:id/issues/${issueNumber}`;
  const hostArgs = github ? ['--hostname', target.apiHost] : [];
  // An unread account or author counts as someone else, so a failed read leads to the check, not past it.
  const read = args => run(['api', ...hostArgs, ...args]).then(raw => safeJSONParse(raw, null, { logError: false }), () => null);
  const [me, issue] = await Promise.all([read(['user']), read([path])]);
  const { assertOthersIssueClear } = await import('./issueScreening.js');
  return assertOthersIssueClear({
    app, tracker, host: target.apiHost, fullName: target.fullName, issueNumber, run,
    account: github ? me?.login : me?.username, author: github ? issue?.user?.login : issue?.author?.username,
  });
}

/**
 * Release PortOS's own claim markers (`@me` + `in-progress`) on a server-provisioned
 * issue when the run exits cleanly with no PR (e.g. already fixed, stale, or blocked
 * before any commit). Never touches an issue assigned to another user (such as a
 * volunteer handoff) or already closed.
 */
export async function releaseAppIssueClaim(app, issueNumber, { inboxIssue, inboxLogin, inboxEnv, upstreamReceipt, prUrl } = {}) {
  if (app?.contributionMode === 'upstream' || upstreamReceipt) {
    if (!upstreamReceipt || Number(issueNumber) !== upstreamReceipt.issueNumber) return { released: false, reason: 'upstream-claim-receipt-required' };
    const { target } = await resolveAppForgeTarget(app, { purpose: 'issue' });
    if (target?.contributionMode !== 'upstream') throw new Error('Upstream claim target changed');
    const { cwd, env } = inboxIssue && inboxEnv ? { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(), ...inboxEnv } }
      : await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
    const { settleUpstreamIssueClaim } = await import('./upstreamIssueClaim.js');
    await settleUpstreamIssueClaim(target, upstreamReceipt, args => execGh(args, undefined, { cwd, env }), prUrl);
    return { released: true };
  }
  const { tracker, target } = await resolveAppForgeTarget(app, { purpose: 'issue' }).catch(() => ({ tracker: null, target: null }));
  if (!target || target.forge !== tracker || !['github', 'gitlab'].includes(tracker)) {
    return { released: false, reason: 'tracker-unresolved' };
  }
  if (inboxIssue && (!inboxEnv || !inboxLogin || String(inboxIssue.number) !== String(issueNumber)
    || !matchesNotificationIssueRepository(target, inboxIssue))) {
    return { released: false, reason: 'inbox-target-unavailable' };
  }
  const { cwd, env } = inboxIssue ? { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(), ...inboxEnv } }
    : await resolveForgeExecOptions(tracker === 'github' ? app?.repoPath : null, { forgeAccount: app?.forgeAccount });
  const run = tracker === 'github'
    ? args => execGh(args, undefined, { cwd, env })
    : args => execGlab(args, app.repoPath, undefined, { rejectOnError: true });

  const [rawIssue, account] = await Promise.all([
    (tracker === 'github'
      ? run(['issue', 'view', String(issueNumber), '--repo', target.repoSpec, '--json', 'state,assignees,labels'])
      : run(withGlabJson(['issue', 'view', String(issueNumber)]))).catch(() => null),
    (tracker === 'github'
      ? run(['api', 'user', '--hostname', target.apiHost, '--jq', '.login']).then(s => s.trim())
      : run(['api', 'user']).then(s => safeJSONParse(s, null)?.username)).catch(() => null),
  ]);
  const issue = safeJSONParse(rawIssue, null, { logError: false });
  if (!issue || !account) return { released: false, reason: 'state-unavailable' };
  if (!['open', 'opened'].includes(String(issue.state || '').toLowerCase())) {
    return { released: false, reason: 'not-open' };
  }
  if (inboxIssue && account.toLowerCase() !== inboxLogin.toLowerCase()) {
    return { released: false, reason: 'inbox-account-mismatch' };
  }
  const selfLower = String(account).toLowerCase();
  const field = tracker === 'github' ? 'login' : 'username';
  const assignees = Array.isArray(issue.assignees) ? issue.assignees.map(a => String(a?.[field] || '').toLowerCase()).filter(Boolean) : [];
  if (assignees.some(login => login !== selfLower)) {
    return { released: false, reason: 'assigned-to-other' };
  }
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
    : [];
  const hasInProgress = labels.includes(IN_PROGRESS_LABEL);
  const assignedSelf = assignees.includes(selfLower);
  if (!hasInProgress && !assignedSelf) return { released: false, reason: 'no-markers' };

  if (tracker === 'github') {
    const args = ['issue', 'edit', String(issueNumber), '--repo', target.repoSpec];
    if (assignedSelf) args.push('--remove-assignee', '@me');
    if (hasInProgress) args.push('--remove-label', IN_PROGRESS_LABEL);
    const ok = await run(args).then(() => true, () => false);
    return ok ? { released: true } : { released: false, reason: 'edit-failed' };
  }
  const args = ['issue', 'update', String(issueNumber)];
  if (assignedSelf) args.push('--unassign');
  if (hasInProgress) args.push('--unlabel', IN_PROGRESS_LABEL);
  const ok = await run(args).then(() => true, () => false);
  return ok ? { released: true } : { released: false, reason: 'edit-failed' };
}

/**
 * Stamp the cross-machine claim markers (this account as assignee, `in-progress`)
 * on an issue whose claim checkout PortOS provisioned at spawn. Each marker is
 * attempted even when the other fails; a failure throws naming what is missing,
 * and the prompt tells the agent to set any marker it finds absent.
 */
export async function markAppIssueClaimed(app, issueNumber, { inboxIssue, inboxEnv, expectedContributionTarget, persistUpstreamReceipt } = {}) {
  const { tracker, target } = await resolveAppForgeTarget(app, { purpose: 'issue' });
  if (!target || target.forge !== tracker || !['github', 'gitlab'].includes(tracker)) {
    throw new Error('the issue tracker could not be resolved');
  }
  if (inboxIssue && (!inboxEnv || String(inboxIssue.number) !== issueNumber || !matchesNotificationIssueRepository(target, inboxIssue))) {
    throw new Error('the GitHub inbox issue no longer matches this claim');
  }
  if (target.contributionMode === 'upstream') {
    if (!expectedContributionTarget || !persistUpstreamReceipt
      || JSON.stringify(expectedContributionTarget) !== JSON.stringify(target.contributionTargetAtQueue)) {
      throw new Error('Upstream claim needs verified queued target and durable ownership');
    }
    // Check existing PRs and live claim state again, not the queued snapshot.
    await prepareAppIssueClaim(app, issueNumber, 'github', { expectedContributionTarget, readOnly: true, inboxEnv });
    const { cwd, env } = inboxEnv ? { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(), ...inboxEnv } }
      : await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
    const { acquireUpstreamIssueClaim } = await import('./upstreamIssueClaim.js');
    return acquireUpstreamIssueClaim(target, issueNumber, args => execGh(args, undefined, { cwd, env }), persistUpstreamReceipt);
  }
  const cli = tracker === 'github' ? 'gh' : 'glab';
  const spec = dispatchLabelSpec(IN_PROGRESS_LABEL, { cli });
  let run;
  let assignArgs;
  let labelArgs;
  if (tracker === 'github') {
    const { cwd, env } = inboxIssue ? { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(), ...inboxEnv } }
      : await resolveForgeExecOptions(app?.repoPath, { forgeAccount: app?.forgeAccount });
    run = args => execGh(args, undefined, { cwd, env });
    assignArgs = ['issue', 'edit', issueNumber, '--repo', target.repoSpec, '--add-assignee', '@me'];
    labelArgs = ['issue', 'edit', issueNumber, '--repo', target.repoSpec, '--add-label', spec.name];
  } else {
    run = args => execGlab(args, app.repoPath, undefined, { rejectOnError: true });
    // glab's --assignee wants a username; `@me` is not universally supported.
    const me = safeJSONParse(await run(['api', 'user']).catch(() => null), null)?.username;
    assignArgs = typeof me === 'string' && me ? ['issue', 'update', issueNumber, '--assignee', me] : null;
    labelArgs = ['issue', 'update', issueNumber, '--label', spec.name];
  }
  await run(forgeLabelCreateArgs(cli, spec, { repo: tracker === 'github' ? target.repoSpec : null })).catch(() => null);
  const missing = [];
  if (!assignArgs || !await run(assignArgs).then(() => true, () => false)) missing.push('assignee');
  if (!await run(labelArgs).then(() => true, () => false)) missing.push(spec.name);
  if (missing.length) throw new Error(`could not set ${missing.join(' and ')}`);
}

/**
 * The last thing that happens to a title/body before any filer's issue reaches
 * a forge. A filed issue is world-readable the moment it lands, so the strip
 * has to be enforced mechanically rather than trusted to each caller's own
 * copy (#7687 — three filers had re-implemented this, and only two called it).
 * `scrubHomePath` collapses the running user's home prefix (which embeds the OS
 * username in `/Users/<name>/…`); `scrubSecretTokens` replaces credential-shaped
 * substrings; `redactPii` replaces emails, phone numbers, IP/MAC literals,
 * `.ts.net`/`.local` hosts and labelled GPS coordinates (#8460 — only one of
 * three filers applied it). Its phone pattern also collapses ISO dates such as
 * `2026-09-25`, an accepted over-redaction. None is a content filter — deciding whether a sentence names a
 * private record is not mechanically decidable, so that stays a prompt
 * instruction for the callers that reach an LLM. A non-string passes through
 * untouched.
 *
 * Exported (not just used internally by `fileForgeIssue`) because a filer that
 * needs to scrub text for a NON-forge tracker in the same request — JIRA,
 * today — still needs one shared definition to call.
 */
export const scrubForgeIssueText = (value) => {
  const scrubbed = scrubSecretTokens(scrubHomePath(value));
  return typeof scrubbed === 'string' ? redactPii(scrubbed) : scrubbed;
};

/**
 * Refuse to proceed against an unreachable GitHub forge, in the `{ ok, error }`
 * shape every filer already returns on refusal. GitLab has no equivalently
 * cheap reachability probe (`ensureForgeReachable` is gh-specific), so a
 * non-`gh` cli is always reported reachable. One definition instead of the
 * inline block `persistentMindIssueCapability.js` carried (#7687).
 */
export async function probeForgeReachability({ cli, hostname, env = null, label }) {
  if (cli !== 'gh' || !hostname) return { ok: true };
  const forge = await ensureForgeReachable(label, { hostname, env });
  if (forge.ok) return { ok: true };
  return { ok: false, error: `GitHub is not reachable (${forge.status}); ${forge.remedy || 'check `gh auth status`'}` };
}

/**
 * Adapt `execGh`/`execGlab` (this module's own spawn primitives) to the
 * `(cli, args, { cwd, env }) => { code, stdout, stderr }` shape the Layered
 * Intelligence loop's `runCli` already uses and never rejects — so
 * `fileForgeIssue` reads one result shape regardless of which CLI answered,
 * and a caller that already has an injectable exec (`runCli`, or a test
 * double shaped like it) can pass it straight through instead.
 */
async function execForgeIssueCli(cli, args, { cwd, env } = {}) {
  const run = cli === 'glab'
    ? execGlab(args, cwd, undefined, { env, rejectOnError: true })
    : execGh(args, undefined, { cwd, env });
  return run.then(
    (stdout) => ({ code: 0, stdout: stdout || '', stderr: '' }),
    (error) => ({ code: 1, stdout: '', stderr: error?.message || String(error) }),
  );
}

/**
 * Create every label an issue is about to carry, before the issue itself.
 * Both CLIs 422 the whole `issue create` on an undefined label, so this always
 * runs first. One label-failure policy for every filer (#7687) — including
 * `applyBlockingLabel`'s own label-only path in `forgeFiler.js`, which delegates
 * here rather than re-running its own "already exists" check: an "already
 * exists" reply is expected and fine (label creation is otherwise idempotent),
 * anything else aborts the file — a permission or auth problem should surface
 * now rather than let the caller proceed to a create that is doomed anyway (or,
 * worse, silently ships without the label a caller assumed would exist).
 * Returns the first hard-failure message, or `null` when every label is ready.
 */
async function ensureForgeIssueLabels({ cli, exec, cwd, env, repo = null, labels }) {
  const results = await Promise.all(labels.map(async (spec) => {
    const { code, stdout, stderr } = await exec(cli, forgeLabelCreateArgs(cli, spec, { repo }), { cwd, env });
    if (code === 0) return null;
    if (/already exists/i.test(`${stderr || ''}\n${stdout || ''}`)) return null;
    return boundedErrorMessage(new Error(stderr || `${cli} label create failed for "${spec.name}"`), `Could not create label "${spec.name}"`);
  }));
  return results.find(Boolean) || null;
}

/**
 * File one issue on a forge — the exec half every filer needs (#7687): probe
 * reachability, ensure each label exists, create the issue, and parse its
 * number/url back out — scrubbing the title/body by construction rather than
 * trusting each caller to remember to.
 *
 * Primitive-first on purpose rather than `{ app, target }`, so each caller passes
 * what it already has. `persistentMindIssueCapability.js` keeps its own early
 * reachability probe (via the same `probeForgeReachability` this uses) ahead of
 * its pre-file duplicate check — an unreachable forge should short-circuit
 * before that read, not after — so it omits `hostname` here to avoid probing twice.
 *
 * @param {object} args
 * @param {'gh'|'glab'} args.cli
 * @param {string} [args.cwd] - spawn cwd/env context for `gh` (irrelevant once `repo` is set)
 * @param {object} [args.env]
 * @param {string|null} [args.repo] - `gh --repo` selector; unused for `glab`, which resolves from cwd
 * @param {string|null} [args.repoPath] - repo checkout root `glab` must run in; falls back to `cwd`
 * @param {string|null} [args.hostname] - github API host to probe; omit to skip the probe (already done, or non-github)
 * @param {string} args.title
 * @param {string} args.body
 * @param {string} [args.trailer] - machine-generated text appended to the body AFTER scrubbing (a dedup marker the scrub must not rewrite); never pass model- or user-authored text here
 * @param {{name:string, color:string, description:string}[]} [args.labels] - applied to the issue AND created first
 * @param {(cli:string, args:string[], opts:object) => Promise<{code:number, stdout:string, stderr:string}>} [args.exec]
 * @returns {Promise<{ok:true, number:number|null, url:string}|{ok:false, error:string}>}
 */
export async function fileForgeIssue({
  cli, cwd = undefined, env = undefined, repo = null, repoPath = null,
  hostname = null, title, body, trailer = '', labels = [], existingLabels = [], exec = execForgeIssueCli,
} = {}) {
  const probe = await probeForgeReachability({ cli, hostname, env, label: 'file-forge-issue' });
  if (!probe.ok) return { ok: false, error: probe.error };

  const execCwd = cli === 'glab' ? (repoPath ?? cwd) : cwd;
  const labelError = await ensureForgeIssueLabels({ cli, exec, cwd: execCwd, env, repo, labels });
  if (labelError) return { ok: false, error: labelError };

  const issueLabelNames = [...new Set([
    ...labels.map((spec) => spec.name),
    ...existingLabels.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()),
  ])];
  const args = forgeIssueCreateArgs(cli, {
    title: scrubForgeIssueText(title),
    body: `${scrubForgeIssueText(body)}${trailer}`,
    labels: issueLabelNames,
    repo: cli === 'glab' ? null : repo,
  });
  const { code, stdout, stderr } = await exec(cli, args, { cwd: execCwd, env });
  if (code !== 0) {
    return { ok: false, error: boundedErrorMessage(new Error(stderr || `${cli} exited with code ${code}`), 'Issue creation failed') };
  }
  return { ok: true, ...parseCreatedForgeIssue(stdout) };
}
