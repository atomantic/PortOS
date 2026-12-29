/**
 * Observe-mode triage for the GitHub notifications inbox (#12871): gather
 * metadata for each new or updated thread with `gh`, compute trust and spam
 * signals, and record one decision. Nothing here writes to GitHub, hands work
 * off, or calls a model; later modes act on these recorded decisions.
 *
 * What is read: the subject's author/state, the latest comment's author and
 * a count of @mentions in it (the body itself is never stored), the actor's
 * account age, the actor's permission on an owned repo, org membership for a
 * Private account, and a repo's default branch. Every url comes from
 * `repoApiPath`, so notification data can never aim `gh` at another host.
 */
import { query, withTransaction } from '../../lib/db.js';
import { notificationDiscussionPaths, repoApiPath } from '../../lib/githubNotificationParse.js';
import { applyLearnedRule, computeThreadTrust, decideThread, matchWaitingRun, parseCiBranch, spamSignals, TRIAGE_RULES_VERSION, workflowRunEvidence } from '../../lib/githubNotificationTriage.js';
import { parseGitRemoteUrl, readOriginRemoteUrl } from '../../lib/gitRemote.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { notificationPullRequestTarget, notificationPullRequestView } from '../../lib/githubNotificationPullRequest.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { toPgJson } from '../../lib/pgJson.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { execGh } from './ghCli.js';
import { createGithubActorTrust } from '../forgeActorTrust.js';
import { listAccounts } from './githubAccounts.js';

const GH_TIMEOUT_MS = 20_000;
// Each thread costs a few API calls; the rest wait for the next run. The first
// sync reads the whole inbox, read threads included.
const MAX_THREADS_PER_RUN = 60;
// Concurrent `gh` reads per run; the reader memo dedupes shared lookups across workers.
const GH_READ_CONCURRENCY = 5;
// Open threads a rules-version bump re-decides without new activity: version 2
// changed your own PRs and finished threads (now marked done, not just read);
// version 3 leaves a bot's comment on your own PR to the PR workflow; version
// 4 finishes a review request on a merged or closed PR; version 5 matches a
// deployment approval to its waiting run; version 6 trusts GitHub's own bots
// and, where the account opts in, everyone on an Enterprise instance; version 7
// re-checks commenter trust on legacy commented threads (#13213); version 9
// records a PR's draft and merge state for the inbox row. A thread
// handed off keeps its hand-off; one whose hand-off was refused (a Private
// account without agents) is re-decided like any other. One an Assist model sorted is not
// read again, except your own PR: the rule table decides those, so a verdict
// from before the rule existed must not keep one in front of you.
const REDECIDE_SQL = `(state = 'open' AND decision IS DISTINCT FROM 'handed-off'
  AND ((reason = 'author' AND subject_type = 'PullRequest' AND trust = 'yours')
    OR (decision = 'suggest-mark-read' AND COALESCE(evidence->>'rule', '') NOT LIKE 'ai-%')
    OR (reason = 'review_requested' AND evidence->>'subjectState' IN ('merged', 'closed'))
    OR reason = 'approval_requested'
    OR trust = 'outside'
    OR (subject_type = 'PullRequest' AND COALESCE(evidence->>'rulesVersion', '0') <> '${TRIAGE_RULES_VERSION}')
    OR (latest_comment_api_url IS NOT NULL AND NOT (evidence ? 'commenterTrust'))))`;
// A deployment waiting on you is re-checked every sync: approving or rejecting
// it on GitHub does not touch the notification thread.
const WAITING_DEPLOYMENT_SQL = "(state = 'open' AND decision IS DISTINCT FROM 'handed-off' AND evidence->>'rule' = 'deployment-approval')";
// Operator and automation action records written outside triage. A re-triage of
// the same GitHub activity (a trust change, a rules bump) rebuilds the rest of
// the evidence but must keep these: a hand-off is how the finished resolve task
// finds its thread, and an attempt is what stops a repeated PR action.
const TURN_EVIDENCE_KEYS = ['handoff', 'pullRequestAction', 'pullRequestAttempt'];
const WAITING_RUNS_JQ = '[.workflow_runs[] | {id, name, displayTitle: .display_title, headBranch: .head_branch, event, actor: .actor.login, actorType: .actor.type, createdAt: .created_at, updatedAt: .updated_at}]';
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}(?:\[bot\])?$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

const SUBJECT_JQ = '{author: .user.login, authorType: .user.type, association: .author_association, state: .state, merged: (.merged // false), draft: (.draft // false), mergeableState: .mergeable_state, requestedUsers: [.requested_reviewers[]?.login], requestedTeams: [.requested_teams[]?.id]}';
const COMMENT_JQ = '{author: .user.login, authorType: .user.type, association: .author_association, mentions: ([(.body // "") | scan("@[A-Za-z0-9][A-Za-z0-9-]*")] | length)}';

const REPO_INFO_JQ = '{defaultBranch: .default_branch, canPush: .permissions.push}';

const isBotLogin = (login) => /\[bot\]$/i.test(login);
const loginOrNull = (value) => (typeof value === 'string' && LOGIN_RE.test(value) ? value : null);

/** PortOS managed apps keyed by their repo, as lower-cased `host/owner/repo`. */
export async function managedAppsByRepoKey() {
  const { getAllApps } = await import('../apps.js');
  const apps = await getAllApps({ includeArchived: false }).catch(() => []);
  const withRepo = apps.filter((app) => app.repoPath);
  const remotes = await Promise.all(withRepo.map((app) => readOriginRemoteUrl(app.repoPath).catch(() => null)));
  const byKey = new Map();
  withRepo.forEach((app, index) => {
    const parsed = parseGitRemoteUrl(remotes[index]);
    if (parsed) byKey.set(`${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase(), app);
  });
  return byKey;
}

/**
 * Memoizes managedAppsByRepoKey for one sync pass: it spawns `git remote get-url`
 * per managed app, and triage, PR automation and Autopilot hand-offs all need it.
 */
export function createManagedAppsLoader() {
  let loaded = null;
  return () => (loaded ||= managedAppsByRepoKey());
}

const managedRepoKeys = async (loadApps) => new Set((await loadApps()).keys());

/** Per-run, per-account reader that caches each forge answer once. */
function createReader(account, env) {
  const host = account.host;
  const run = (args) => execGh(['api', '--hostname', host, '--method', 'GET', ...args], GH_TIMEOUT_MS, { env });
  const json = async (path, jq) => safeJSONParse(await run([path, '--jq', jq]).catch(() => null), null, { logError: false });
  const memo = new Map();
  const once = (key, load) => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key);
  };
  // One GET repos/{repo} serves both the default branch and push permission.
  const repoInfo = (repo) => once(`r:${repo}`, async () => {
    const info = await json(`repos/${repo}`, REPO_INFO_JQ);
    return {
      defaultBranch: typeof info?.defaultBranch === 'string' && info.defaultBranch ? info.defaultBranch : null,
      canPush: typeof info?.canPush === 'boolean' ? info.canPush : null,
    };
  });
  return {
    subject: (path) => (path ? once(`s:${path}`, () => json(path, SUBJECT_JQ)) : null),
    comment: (path) => (path ? once(`c:${path}`, () => json(path, COMMENT_JQ)) : null),
    userCreatedAt: (login) => once(`u:${login}`, () => run([`users/${login}`, '--jq', '.created_at']).then((out) => out.trim() || null).catch(() => null)),
    defaultBranch: async (repo) => (await repoInfo(repo)).defaultBranch,
    // Whether this account can push to (and so merge in) the repo; null when unread.
    canPush: async (repo) => (await repoInfo(repo)).canPush,
    // 204 for a member; any failure (404, no visibility) is "not a member".
    orgMember: (org, login) => once(`o:${org}/${login}`, () => run([`orgs/${org}/members/${login}`]).then(() => true).catch(() => false)),
    repoTrust: (repo) => once(`t:${repo}`, () => createGithubActorTrust({
      runGh: (args) => execGh(args, GH_TIMEOUT_MS, { env }), host, repoFullName: repo, currentUser: null,
    })),
    viewer: () => once('viewer', () => run(['user', '--jq', '.login']).then((out) => loginOrNull(out.trim())).catch(() => null)),
    // A positive team-ID match is evidence; missing scope, pagination, or a
    // removed request is never evidence that a request wasn't team-routed.
    viewerTeamIds: () => once('viewer-teams', () => json('user/teams?per_page=100', '[.[].id]')
      .then((ids) => new Set(Array.isArray(ids) ? ids : []))),
    // null when the forge could not be read, so a failure is never "none waiting".
    waitingRuns: (repo) => once(`w:${repo}`, () => json(`repos/${repo}/actions/runs?status=waiting&per_page=50`, WAITING_RUNS_JQ)
      .then((runs) => (Array.isArray(runs) ? runs : null))),
  };
}

async function ownLoginsFor(account, reader) {
  const logins = (await listAccounts())
    .filter((entry) => entry.host === account.host && entry.login)
    .map((entry) => entry.login);
  if (!account.login) {
    const viewer = await reader.viewer();
    if (viewer) logins.push(viewer);
  }
  return logins;
}

const learnedRuleKey = (repo, reason, actor) => `${repo.toLowerCase()}#${reason}#${(actor || '').toLowerCase()}`;

async function loadLearnedRules(accountId) {
  const { rows } = await query('SELECT repo_full_name, reason, actor, decision, hits FROM github_notification_rules WHERE account_id = $1', [accountId]);
  return new Map(rows.map((rule) => [learnedRuleKey(rule.repo_full_name, rule.reason, rule.actor), { decision: rule.decision, hits: rule.hits }]));
}

// One actor's trust on a thread's repo, from forge permissions only.
async function rateActor({ account, reader, ownLogins, repo, repoOwned, repoOwner }, login, actorType = null) {
  const isOwn = ownLogins.some((own) => own.toLowerCase() === login.toLowerCase());
  const actorHasWriteAccess = Boolean(!isOwn && repoOwned && repo) && await (await reader.repoTrust(repo)).isTrusted(login);
  const actorIsOrgMember = Boolean(!isOwn && account.trust === 'private' && repo) && await reader.orgMember(repoOwner, login);
  return computeThreadTrust({
    actorLogin: login, actorType, ownLogins, repoOwned, actorHasWriteAccess, actorIsOrgMember,
    accountTrust: account.trust, trustInstanceUsers: account.trustInstanceUsers === true,
    // Coerced on read: an account stored before bot trust existed trusts bots under "trust everyone".
    trustInstanceBots: account.trustInstanceBots !== false,
    trustedBots: Array.isArray(account.trustedBots) ? account.trustedBots : [],
  });
}

/**
 * Whether a login owns the repo, by name or as a public member of its owning
 * org. Forge identity only; GitHub's `author_association` never counts.
 */
async function isRepoOwner(reader, repoOwner, login) {
  if (!repoOwner || !login) return false;
  if (login.toLowerCase() === repoOwner.toLowerCase()) return true;
  return reader.orgMember(repoOwner, login);
}

const VOUCHED_TRUST = new Set(['yours', 'trusted']);
const DISCUSSION_ACTORS_JQ = 'if type == "array" then .[] | {login: .user.login, type: .user.type} else error("Expected a discussion list") end';
const unreadableDiscussion = () => ({ vouched: false, logins: [], reason: 'Could not verify the GitHub notification discussion authors.' });

/**
 * Read every discussion author's identity without fetching bodies into PortOS.
 * Triage rates only the latest commenter, so generic hand-offs and their
 * launches both check the full roster. An empty result is a verified empty
 * discussion; an unreadable list or unverified author refuses the hand-off.
 */
export async function checkThreadDiscussion(account, env, row) {
  const repo = row.repo_full_name;
  const paths = notificationDiscussionPaths(row.subject_api_url, repo, account.host);
  if (row.subject_type === 'Issue' && paths.length !== 1) return unreadableDiscussion();
  if (row.subject_type === 'PullRequest' && paths.length !== 3) return unreadableDiscussion();
  if (!paths.length) return row.latest_comment_api_url ? unreadableDiscussion() : { vouched: true, logins: [] };
  // The forge's user.type (Bot/User) is needed to apply GitHub-native bot trust.
  const actors = new Map();
  const outputs = await Promise.all(paths.map((path) => execGh(['api', '--hostname', account.host, '--method', 'GET', path, '--paginate', '--jq', DISCUSSION_ACTORS_JQ], GH_TIMEOUT_MS, { env })
    .catch(() => null)));
  for (const out of outputs) {
    if (out === null) return unreadableDiscussion();
    for (const line of out.split('\n').filter(Boolean)) {
      const { login, type } = safeJSONParse(line, null, { logError: false }) || {};
      if (!loginOrNull(login)) return unreadableDiscussion();
      actors.set(login, type === 'Bot' || type === 'User' ? type : null);
    }
  }
  if (!actors.size) return { vouched: true, logins: [] };
  const reader = createReader(account, env);
  const ctx = { account, reader, ownLogins: await ownLoginsFor(account, reader), repo, repoOwned: row.evidence?.repoOwned === true, repoOwner: row.repo_owner };
  // The repo owner reviewing your own PR is the work, as in agentHandoff.
  const ownPullRequest = paths.length > 1 && row.trust === 'yours';
  let untrustedLogin = null;
  await mapWithConcurrency([...actors], GH_READ_CONCURRENCY, async ([login, type]) => {
    if (untrustedLogin) return;
    if (VOUCHED_TRUST.has(await rateActor(ctx, login, type))) return;
    if (ownPullRequest && type === 'User' && await isRepoOwner(reader, row.repo_owner, login)) return;
    untrustedLogin ||= login;
  });
  return untrustedLogin
    ? { vouched: false, logins: [], reason: `GitHub notification discussion author ${untrustedLogin} is untrusted.` }
    : { vouched: true, logins: [...new Set([...actors.keys()].map(login => login.toLowerCase()))] };
}

/** Queue-time gate for inbox hand-offs that only need the verdict. */
export async function threadDiscussionVouched(account, env, row) {
  return (await checkThreadDiscussion(account, env, row)).vouched;
}

/** Revalidate the exact inbox review target with the credential bound for launch. */
export async function notificationReviewBlockReason(metadata, { account, env }) {
  const target = metadata.githubNotificationReview;
  if (!target) return 'This queued GitHub inbox review has no saved notification target. Queue it again from the inbox.';
  if (!account || !env || account.id !== target.accountId || account.host !== target.host?.toLowerCase()
    || !/^\d{1,20}$/.test(String(target.threadId || '')) || metadata.targetPullRequest !== target.pullNumber) {
    return 'Could not verify the GitHub notification review target.';
  }
  const [row] = (await query('SELECT * FROM github_notifications WHERE account_id = $1 AND thread_id = $2', [account.id, target.threadId])).rows;
  const pr = notificationPullRequestTarget(account, row);
  const reviewUrl = metadata.slashdoArgs?.split(/\s+/, 1)[0];
  if (!pr || pr.number !== target.pullNumber || pr.repo.toLowerCase() !== target.repo?.toLowerCase()
    || reviewUrl?.toLowerCase() !== `https://${pr.repoSpec}/pull/${pr.number}`.toLowerCase()
    || !notificationPullRequestView(account, row)?.doReviewEligible) {
    return 'The GitHub notification is unavailable or changed since the review was queued.';
  }
  const discussion = await checkThreadDiscussion(account, { ...withoutServerSecretsEnv(), ...env }, row);
  return discussion.vouched ? null : discussion.reason;
}

// GitHub uses the same notification reason for personal and group requests.
// These are the current PR targets, not a reconstruction of delivery history.
async function readReviewAudience(row, account, reader, subject) {
  if (row.reason !== 'review_requested' || row.subject_type !== 'PullRequest') return null;
  let audience = null;
  if (subject?.state === 'open' && subject.merged !== true) {
    const viewer = (account.login || await reader.viewer())?.toLowerCase();
    const direct = Boolean(viewer) && Array.isArray(subject.requestedUsers)
      && subject.requestedUsers.some((login) => loginOrNull(login)?.toLowerCase() === viewer);
    const teamIds = Array.isArray(subject.requestedTeams) ? subject.requestedTeams.filter(Number.isSafeInteger) : [];
    const memberships = teamIds.length ? await reader.viewerTeamIds() : null;
    const team = Boolean(memberships && teamIds.some((id) => memberships.has(id)));
    audience = direct && team ? 'direct-and-team' : direct ? 'direct' : team ? 'team' : null;
  }
  return { forActivity: new Date(row.gh_updated_at).toISOString(), audience };
}

async function triageThread(row, ctx) {
  const { account, reader, ownLogins, managedKeys, learnedRules, repoThreadCounts, now } = ctx;
  const repo = REPO_RE.test(row.repo_full_name) ? row.repo_full_name : null;
  const owner = row.repo_owner.toLowerCase();
  const repoManaged = repo ? managedKeys.has(`${account.host}/${repo}`.toLowerCase()) : false;
  const repoOwned = repoManaged || ownLogins.some((login) => login.toLowerCase() === owner);

  const subjectPath = repoApiPath(row.subject_api_url, account.host);
  const commentPath = repoApiPath(row.latest_comment_api_url, account.host);
  const [subject, comment] = await Promise.all([
    reader.subject(subjectPath),
    commentPath && commentPath !== subjectPath ? reader.comment(commentPath) : null,
  ]);
  const subjectAuthor = loginOrNull(subject?.author);
  const commenter = loginOrNull(comment?.author);
  const isDeployment = row.reason === 'approval_requested' && row.subject_type === 'WorkflowRun';
  const waitingRun = isDeployment && repo ? matchWaitingRun(await reader.waitingRuns(repo), row.gh_updated_at) : undefined;
  // Trust attaches to the subject's author (for a deployment, whoever started
  // the run); a later commenter can only add suspicion, never lift an outside
  // PR into the trusted lane.
  const actorLogin = subjectAuthor || loginOrNull(waitingRun?.actor) || commenter;

  const trustOf = (login, actorType = null) => rateActor({ account, reader, ownLogins, repo, repoOwned, repoOwner: row.repo_owner }, login, actorType);
  // Any other thread from this repo counts as history, whatever its age: rows
  // from one sync share a created_at, so an age comparison would see none.
  // The row itself is in the batch's per-repo count, so it is subtracted.
  const priorThreads = () => Math.max(0, (repoThreadCounts.get(row.repo_full_name) ?? 0) - 1);
  const signalsFor = async (login, loginTrust, association, mentionCount) => (loginTrust === 'outside'
    ? spamSignals({
      trust: loginTrust,
      actorCreatedAt: await reader.userCreatedAt(login),
      actorAssociation: association,
      mentionCount,
      repoOwned,
      priorThreadsInRepo: priorThreads(),
      reason: row.reason,
      now,
    })
    : []);

  const actorType = subjectAuthor ? subject.authorType : (waitingRun?.actor && actorLogin === loginOrNull(waitingRun.actor) ? waitingRun.actorType : comment?.authorType);
  const trust = actorLogin ? await trustOf(actorLogin, typeof actorType === 'string' ? actorType : null) : computeThreadTrust({ actorLogin: null });
  const signalSet = new Set(actorLogin
    ? await signalsFor(actorLogin, trust, subjectAuthor ? subject.association : comment?.association, subjectAuthor ? 0 : comment?.mentions ?? 0)
    : []);
  // A latest comment that could not be read counts as outside, so your own PR
  // never leaves Needs you on a comment nobody checked.
  let commenterTrust = commentPath && commentPath !== subjectPath && !commenter ? 'outside' : null;
  if (commenter && subjectAuthor && commenter.toLowerCase() !== subjectAuthor.toLowerCase()) {
    // A bot (a CI or review app) commenting on your own PR in your repo was
    // installed there by you, so it is the PR workflow's business, not an
    // outside reply waiting on you. The repo's collaborator list never names it.
    commenterTrust = isBotLogin(commenter) && repoOwned && trust === 'yours' ? 'unknown' : await trustOf(commenter, typeof comment.authorType === 'string' ? comment.authorType : null);
    for (const signal of await signalsFor(commenter, commenterTrust, comment.association, comment.mentions ?? 0)) signalSet.add(signal);
  }
  const signals = [...signalSet];
  // A reply on your own PR in a repo you do not own, from that repo's owner.
  const commenterMaintainer = Boolean(commenter && trust === 'yours' && !repoOwned && row.subject_type === 'PullRequest'
    && commenterTrust === 'outside' && comment?.authorType === 'User') && await isRepoOwner(reader, row.repo_owner, commenter);
  const isOpenPullRequest = row.subject_type === 'PullRequest' && subject?.state === 'open' && subject?.merged !== true;
  const viewerCanPush = isOpenPullRequest && repo ? await reader.canPush(repo) : null;

  const isCi = row.reason === 'ci_activity' || row.subject_type === 'CheckSuite';
  const ciBranch = isCi ? parseCiBranch(row.subject_title) : null;
  const defaultBranch = isCi && ciBranch && repo ? await reader.defaultBranch(repo) : null;
  const tabled = decideThread({
    reason: row.reason,
    subjectType: row.subject_type,
    subjectState: subject?.state || null,
    subjectMerged: subject?.merged === true,
    trust,
    commenterTrust,
    suspect: signals.length > 0,
    repoOwned,
    repoManaged,
    ciBranch,
    defaultBranch,
    deploymentWaiting: waitingRun === undefined ? null : Boolean(waitingRun),
  });
  const { decision, rule } = applyLearnedRule(tabled, learnedRules.get(learnedRuleKey(row.repo_full_name, row.reason, actorLogin)));
  return {
    decision,
    trust,
    suspect: signals.length > 0,
    evidence: {
      rule,
      signals,
      actor: actorLogin,
      actorType: typeof actorType === 'string' ? actorType : null,
      commenter: commenter && commenter !== actorLogin ? commenter : null,
      // Always recorded (null: no other commenter) so the generic agent lane
      // can tell a vouched thread from one triaged before it was kept (#13191).
      commenterTrust,
      commenterMaintainer,
      repoOwned,
      repoManaged,
      subjectState: subject ? (subject.merged === true ? 'merged' : subject.state || null) : null,
      subjectDraft: subject?.draft === true,
      mergeState: typeof subject?.mergeableState === 'string' ? subject.mergeableState : null,
      viewerCanPush,
      reviewAudience: await readReviewAudience(row, account, reader, subject),
      statusCheckedAt: new Date(now).toISOString(),
      ciBranch,
      metadataMissing: Boolean(subjectPath && !subject) || (isDeployment && waitingRun === undefined),
      ...(waitingRun ? { workflowRun: workflowRunEvidence(waitingRun) } : {}),
      rulesVersion: TRIAGE_RULES_VERSION,
    },
  };
}

// Fold repeat default-branch CI notices for the same repo and branch into the
// newest one, so a red main shows once.
async function foldCiDuplicates(client, accountId) {
  const { rows } = await client.query(
    `SELECT thread_id, repo_full_name, evidence->>'ciBranch' AS branch FROM github_notifications
     WHERE account_id = $1 AND state = 'open' AND decision = 'surface' AND evidence->>'rule' = 'ci-default-branch'
     ORDER BY gh_updated_at DESC`,
    [accountId],
  );
  const newest = new Map();
  const folded = [];
  for (const row of rows) {
    const key = `${row.repo_full_name}#${row.branch}`;
    if (!newest.has(key)) newest.set(key, row.thread_id);
    else folded.push({ threadId: row.thread_id, into: newest.get(key) });
  }
  if (!folded.length) return;
  await client.query(
    `UPDATE github_notifications n SET decision = 'duplicate', evidence = n.evidence || jsonb_build_object('foldedInto', f.into_thread), updated_at = NOW()
     FROM unnest($2::text[], $3::text[]) AS f(thread_id, into_thread)
     WHERE n.account_id = $1 AND n.thread_id = f.thread_id`,
    [accountId, folded.map((f) => f.threadId), folded.map((f) => f.into)],
  );
}

/**
 * Re-decide every open thread on the next check, after a change to who the
 * account trusts; the trust a thread was triaged under is otherwise kept until
 * new activity.
 */
export async function retriageOpenThreads(accountId) {
  // A hand-off holds until new GitHub activity, like REDECIDE_SQL.
  const { rowCount } = await query(
    "UPDATE github_notifications SET triaged_for = NULL, updated_at = NOW() WHERE account_id = $1 AND state = 'open' AND decision IS DISTINCT FROM 'handed-off'",
    [accountId],
  );
  return rowCount;
}

// A PR's merge readiness changes without any notification (the base moves, a
// check finishes), and a PR or issue can be merged or closed without any new
// notification activity at all, so open PR and issue threads are re-read on a
// slow cadence. GitHub computes mergeability lazily: a read can answer
// `unknown` and start the computation, which the next pass picks up.
const STATUS_REFRESH_MS = 10 * 60 * 1000;
const MAX_STATUS_REFRESH_PER_RUN = 20;

/**
 * Re-read the state, draft and merge readiness of open pull-request and issue
 * threads whose status is older than STATUS_REFRESH_MS. A PR or issue found
 * merged or closed is finished: its decision becomes `suggest-mark-read`
 * (rule `finished-thread`) right here, so the inbox and the Actions "GitHub
 * alerts" drop it and the automation marks it done, without waiting for a
 * separate re-triage pass (which a learned "surface" rule or the triage cap
 * could undo or delay). Returns the count of rows whose status changed.
 */
export async function refreshOpenPullRequestStatus(account, env, { now = Date.now() } = {}) {
  const cutoff = new Date(now - STATUS_REFRESH_MS).toISOString();
  const { rows } = await query(
    `SELECT * FROM github_notifications WHERE account_id = $1 AND state = 'open'
       AND subject_type IN ('PullRequest', 'Issue')
       AND COALESCE(evidence->>'subjectState', 'open') = 'open'
       AND (COALESCE(evidence->>'statusCheckedAt', '') < $2
         OR (reason = 'review_requested' AND NOT (evidence ? 'reviewAudience')))
     ORDER BY evidence->>'statusCheckedAt' ASC NULLS FIRST, gh_updated_at DESC LIMIT ${MAX_STATUS_REFRESH_PER_RUN}`,
    [account.id, cutoff],
  );
  if (!rows.length) return 0;
  const reader = createReader(account, env);
  const changes = await mapWithConcurrency(rows, GH_READ_CONCURRENCY, async (row) => {
    const subject = await reader.subject(repoApiPath(row.subject_api_url, account.host));
    const statusCheckedAt = new Date(now).toISOString();
    // An unreadable PR (deleted, access lost) is still stamped, so it rotates
    // out of the window instead of starving every other PR.
    const status = subject ? {
      subjectState: subject.merged === true ? 'merged' : subject.state || null,
      subjectDraft: subject.draft === true,
      mergeState: typeof subject.mergeableState === 'string' ? subject.mergeableState : null,
      statusCheckedAt,
    } : { statusCheckedAt };
    const reviewAudience = await readReviewAudience(row, account, reader, subject);
    if (reviewAudience) status.reviewAudience = reviewAudience;
    const audienceMoved = reviewAudience && (row.evidence?.reviewAudience?.audience ?? null) !== reviewAudience.audience;
    const finished = Boolean(subject) && ['merged', 'closed'].includes(status.subjectState);
    const moved = Boolean(subject) && ['subjectState', 'subjectDraft', 'mergeState'].some((key) => (row.evidence?.[key] ?? null) !== status[key]);
    // A hand-off keeps its decision: its resolve task reports back on it. A
    // suspect thread is re-read too: a closed or merged subject is finished
    // whatever its content, and nothing else about it changes.
    const finish = finished && row.decision !== 'handed-off';
    if (finish) Object.assign(status, { rule: 'finished-thread' });
    // Only the status keys change, and only on the row as read.
    const { rowCount } = await query(
      `UPDATE github_notifications SET evidence = evidence || $3::jsonb,
         decision = CASE WHEN $4::boolean THEN 'suggest-mark-read' ELSE decision END,
         updated_at = NOW()
       WHERE account_id = $1 AND thread_id = $2 AND evidence = $5::jsonb`,
      [account.id, row.thread_id, toPgJson(status), finish, toPgJson(row.evidence)],
    );
    if (rowCount && finish && row.decision !== 'suggest-mark-read') {
      await query(
        `INSERT INTO github_notification_events (account_id, thread_id, actor, kind, detail)
         VALUES ($1, $2, 'automation', 'triaged', $3::jsonb)`,
        [account.id, row.thread_id, toPgJson({ decision: 'suggest-mark-read', rule: 'finished-thread', mode: account.mode })],
      ).catch(() => {});
    }
    return rowCount && (moved || audienceMoved) ? 1 : 0;
  });
  return changes.reduce((sum, n) => sum + n, 0);
}

// No new GitHub activity since the last decision (never decided counts: nothing
// newer than a decision exists to supersede an action recorded on the row).
const isSameActivity = (row) => row.triaged_for == null || new Date(row.triaged_for).getTime() >= new Date(row.gh_updated_at).getTime();

function carryTurnEvidence(row, evidence) {
  if (!isSameActivity(row)) return evidence;
  // A refused hand-off pins nothing: a changed rule or trust may now allow it.
  const kept = Object.fromEntries(TURN_EVIDENCE_KEYS
    .filter((key) => row.evidence?.[key] !== undefined && !(key === 'handoff' && row.evidence.handoff?.skipped))
    .map((key) => [key, row.evidence[key]]));
  return { ...evidence, ...kept };
}

// Per-repo thread totals for a batch in one grouped query, for spam history.
async function countThreadsByRepo(accountId, rows) {
  const repos = [...new Set(rows.map((row) => row.repo_full_name))];
  if (!repos.length) return new Map();
  const { rows: counts } = await query(
    'SELECT repo_full_name, COUNT(*)::int AS n FROM github_notifications WHERE account_id = $1 AND repo_full_name = ANY($2::text[]) GROUP BY repo_full_name',
    [accountId, repos],
  );
  return new Map(counts.map((entry) => [entry.repo_full_name, entry.n]));
}

/**
 * Triage this account's threads that are new or have new activity since their
 * last decision. Returns `{ triaged, decisions: { [decision]: n } }`.
 */
export async function triageAccountNotifications(account, env, { now = Date.now(), managedApps = managedAppsByRepoKey } = {}) {
  const { rows } = await query(
    `SELECT * FROM github_notifications WHERE account_id = $1 AND (triaged_for IS NULL OR triaged_for < gh_updated_at
       OR (${REDECIDE_SQL} AND COALESCE((evidence->>'rulesVersion')::int, 0) < $2) OR ${WAITING_DEPLOYMENT_SQL})
     ORDER BY gh_updated_at DESC LIMIT ${MAX_THREADS_PER_RUN}`,
    [account.id, TRIAGE_RULES_VERSION],
  );
  if (!rows.length) return { triaged: 0, decisions: {} };
  const reader = createReader(account, env);
  // A hand-off holds until new activity; a row selected only because its stamp was cleared is re-stamped, not re-decided.
  const held = rows.filter((row) => row.decision === 'handed-off' && isSameActivity(row));
  const pending = rows.filter((row) => !held.includes(row));
  const ctx = {
    account, reader, ownLogins: await ownLoginsFor(account, reader), managedKeys: await managedRepoKeys(managedApps), learnedRules: await loadLearnedRules(account.id),
    repoThreadCounts: await countThreadsByRepo(account.id, pending), now,
  };
  const results = await mapWithConcurrency(pending, GH_READ_CONCURRENCY, async (row) => ({ row, result: await triageThread(row, ctx) }));

  const decisions = {};
  let triaged = 0;
  await withTransaction(async (client) => {
    if (held.length) {
      await client.query(
        `UPDATE github_notifications n SET triaged_for = h.triaged_for
         FROM unnest($2::text[], $3::timestamptz[]) AS h(thread_id, triaged_for)
         WHERE n.account_id = $1 AND n.thread_id = h.thread_id AND n.decision = 'handed-off'`,
        [account.id, held.map((row) => row.thread_id), held.map((row) => row.gh_updated_at)],
      );
    }
    if (results.length) {
      // Triage spent seconds in `gh` after reading each row. Write only rows still
      // as read: a hand-off, learned decision, PR action or Assist verdict landing
      // meanwhile wins, and the next check re-triages that thread. RETURNING names
      // the rows that actually transitioned.
      const prepared = results.map(({ row, result }) => ({ row, result, evidence: carryTurnEvidence(row, result.evidence) }));
      const { rows: written } = await client.query(
        `UPDATE github_notifications n SET decision = r.decision, trust = r.trust, suspect = r.suspect, evidence = r.evidence::jsonb,
           triaged_for = r.triaged_for, updated_at = NOW()
         FROM unnest($2::text[], $3::text[], $4::text[], $5::boolean[], $6::text[], $7::timestamptz[], $8::text[], $9::text[], $10::text[])
           AS r(thread_id, decision, trust, suspect, evidence, triaged_for, old_state, old_decision, old_evidence)
         WHERE n.account_id = $1 AND n.thread_id = r.thread_id
           AND n.state = r.old_state AND n.decision IS NOT DISTINCT FROM r.old_decision AND n.evidence = r.old_evidence::jsonb
         RETURNING n.thread_id`,
        [
          account.id,
          prepared.map((p) => p.row.thread_id),
          prepared.map((p) => p.result.decision),
          prepared.map((p) => p.result.trust),
          prepared.map((p) => p.result.suspect),
          prepared.map((p) => toPgJson(p.evidence)),
          prepared.map((p) => p.row.gh_updated_at),
          prepared.map((p) => p.row.state),
          prepared.map((p) => p.row.decision),
          prepared.map((p) => toPgJson(p.row.evidence)),
        ],
      );
      const transitioned = new Set(written.map((w) => w.thread_id));
      const events = [];
      for (const { row, result } of prepared) {
        if (!transitioned.has(row.thread_id)) continue;
        triaged += 1;
        decisions[result.decision] = (decisions[result.decision] || 0) + 1;
        if (row.decision !== result.decision) {
          events.push({ threadId: row.thread_id, detail: toPgJson({ decision: result.decision, rule: result.evidence.rule, mode: account.mode }) });
        }
      }
      if (events.length) {
        await client.query(
          `INSERT INTO github_notification_events (account_id, thread_id, actor, kind, detail)
           SELECT $1, e.thread_id, 'automation', 'triaged', e.detail::jsonb FROM unnest($2::text[], $3::text[]) AS e(thread_id, detail)`,
          [account.id, events.map((e) => e.threadId), events.map((e) => e.detail)],
        );
      }
    }
    await foldCiDuplicates(client, account.id);
  });
  return { triaged, decisions };
}
