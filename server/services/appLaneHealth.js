/** Collect audit lane health from an app-wide incremental tracker snapshot. */
import { laneHealthFile, loadLaneHealth, saveLaneHealth } from './appLaneHealthStore.js';
import { emitToOperators } from './socketIo.js';
import { execGit } from '../lib/execGit.js';
import { withGlabJson } from '../lib/glabArgs.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { auditDomainFor } from '../lib/auditDomains.js';
import { auditLanes, computeLaneHealth, extractProblemFileReferences, extractAuditKeys, revertsFor, HISTORICAL_LANE_LABELS, LANE_HEALTH_WINDOW_DAYS, LANE_REFILE_WINDOW_DAYS } from '../lib/laneHealth.js';
import { resolveAppWorkTracker } from './managedAppWorkTracker.js';
import { resolveForgeTokenEnv } from './forgeAuth.js';
import { describeForgeReadFailure, resolveForgeContext, runForgeCli } from './taskDataInputs.js';

const DAY_MS = 86_400_000;
// GitHub's issue search returns at most 1000 results per query, so a busy repo
// is read in pages walked back by creation time. The page cap bounds a runaway
// read; past it the report covers the window it actually reached.
const ISSUE_PAGE_LIMIT = 1000;
// GitLab answers at most 100 rows whatever a page asks for, so a larger limit reads a cut-off list as a whole one.
const GLAB_PAGE_LIMIT = 100;
const MAX_ISSUE_PAGES = 10;
// Revert commits name few PRs; a lookup past these caps is a runaway revert storm, not a health signal.
const MAX_PR_NUMBER_LOOKUPS = 10;
const MAX_PR_SHA_LOOKUPS = 10;
// A 60-day window barely moves in half an hour; `refresh` skips the entry.
const CACHE_TTL_MS = 30 * 60_000;
const PR_JSON_FIELDS = 'number,mergeCommit,commits,closingIssuesReferences,body';
const REVERT_SUBJECT = /^\s*revert\b/i;
// GitLab names a merge request `!N` and an issue `#N`; either may sit in a revert message.
const PR_NUMBER_REFERENCE = { gh: /(?<![\w#])#(\d+)(?!\d)/g, glab: /(?<![\w#!])[#!](\d+)(?!\d)/g };
const SHA_REFERENCE = /\b[0-9a-f]{7,40}\b/g;
// A `#N` in a revert message may be an issue; the forge answers that lookup with a not-found, which is not a failed read.
const NOT_FOUND = /could not resolve|not found|404|no pull requests? match/i;
const GIT_TIMEOUT_MS = 15_000;
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)/gi;

const dateOnly = (ms) => new Date(ms).toISOString().slice(0, 10);
const labelNames = (labels) => (Array.isArray(labels) ? labels : [])
  .map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean);
const searchLabelTerm = (labels) => `label:${labels.map((label) => `"${label}"`).join(',')}`;
const closingIssueNumbers = (text) => [...String(text || '').matchAll(CLOSING_KEYWORD)].map((match) => Number(match[1]));

function normalizeIssue(cli, item) {
  if (cli === 'glab') {
    return {
      number: item.iid, title: item.title || '', labels: labelNames(item.labels),
      createdAt: item.created_at || null, closedAt: item.closed_at || null,
      state: String(item.state || '').toLowerCase() === 'opened' ? 'open' : String(item.state || '').toLowerCase(),
      // GitLab has no close reason; a closed issue reads as completed.
      stateReason: null, body: item.description || '', url: item.web_url || null, linkedPullRequests: [],
    };
  }
  return {
    number: item.number, title: item.title || '', labels: labelNames(item.labels),
    createdAt: item.createdAt || null, closedAt: item.closedAt || null,
    state: String(item.state || '').toLowerCase(), stateReason: item.stateReason || null,
    body: item.body || '', url: item.url || null,
    linkedPullRequests: (item.closedByPullRequestsReferences || []).map((ref) => ref?.number).filter((n) => n != null),
  };
}

function normalizePullRequest(cli, item) {
  if (cli === 'glab') {
    return {
      number: item.iid, mergeCommit: item.merge_commit_sha || null,
      commitShas: [item.sha].filter(Boolean), closesIssues: closingIssueNumbers(item.description),
    };
  }
  return {
    number: item.number, mergeCommit: item.mergeCommit?.oid || null,
    // Only the oids: the commits payload also carries author identities.
    commitShas: (item.commits || []).map((commit) => commit?.oid).filter(Boolean),
    closesIssues: [
      ...(item.closingIssuesReferences || []).map((ref) => ref?.number).filter((n) => n != null),
      ...closingIssueNumbers(item.body),
    ],
  };
}

function parseRows(cli, result) {
  if (result.code !== 0 || !result.stdout.trim()) return { ok: false, error: result.code !== 0 ? (result.stderr || '') : `${cli} returned no parseable list` };
  const parsed = safeJSONParse(result.stdout, null, { logError: false });
  return Array.isArray(parsed) ? { ok: true, rows: parsed } : { ok: false, error: `${cli} returned no parseable list` };
}

/**
 * Issues created since `since` (epoch ms), newest first; `updatedSince` bounds a delta and
 * `labels` to any of several (a GitHub OR search; glab has no OR, so it reads unfiltered).
 * On GitHub a full page continues with a search bounded by the oldest creation time seen; GitLab takes a page number.
 */
async function listForgeIssuesSince({ cli, cwd, env, repoSpec, since, updatedSince = null, labels = null, membershipOnly = false, limit = cli === 'glab' ? GLAB_PAGE_LIMIT : ISSUE_PAGE_LIMIT, maxPages = MAX_ISSUE_PAGES, exec = runForgeCli } = {}) {
  if (!cwd || (cli !== 'gh' && cli !== 'glab')) return { ok: false, issues: [], truncated: false };
  const pageArgs = (until, page) => (cli === 'glab'
    ? ['issue', 'list', '--all', '-P', String(limit), ...(page ? ['-p', String(page + 1)] : []), ...(updatedSince ? ['--updated-after', updatedSince] : [])]
    : [
        'issue', 'list', '--state', 'all', '--limit', String(limit),
        '--search', `created:${until ? `${dateOnly(since)}..${until}` : `>=${dateOnly(since)}`}${updatedSince ? ' updated:>=' + updatedSince.replace(/\.\d{3}Z$/, 'Z') : ''} sort:created-desc${labels?.length ? ` ${searchLabelTerm(labels)}` : ''}`,
        '--json', membershipOnly ? 'number,labels,createdAt' : 'number,title,labels,createdAt,closedAt,state,stateReason,body,url,closedByPullRequestsReferences',
      ]);
  const byNumber = new Map();
  let until = null;
  for (let page = 0; page < maxPages; page += 1) {
    const parsed = parseRows(cli, await exec(cli, [...pageArgs(until, page), ...(cli === 'gh' && repoSpec ? ['--repo', repoSpec] : [])], { cwd, env }));
    if (!parsed.ok) return { ok: false, issues: [], truncated: false, error: parsed.error };
    const before = byNumber.size;
    for (const item of parsed.rows) {
      const issue = normalizeIssue(cli, item);
      if (Number.isFinite(Date.parse(issue.createdAt)) && Date.parse(issue.createdAt) < since) continue;
      const { body, ...row } = issue;
      byNumber.set(row.number, { ...row, paths: extractProblemFileReferences(row.title, body), keys: extractAuditKeys(body) });
    }
    const full = parsed.rows.length >= limit;
    // The next page's range ends at (and repeats) the oldest issue seen; a full page
    // that adds nothing new cannot advance, so the read stops there.
    const oldest = Math.min(...parsed.rows.map((item) => Date.parse(item.createdAt ?? item.created_at)).filter(Number.isFinite));
    if (!full || oldest <= since) return { ok: true, issues: [...byNumber.values()], truncated: false };
    if (byNumber.size === before || !Number.isFinite(oldest)) break;
    until = new Date(oldest).toISOString().replace('.000Z', 'Z');
  }
  return { ok: true, issues: [...byNumber.values()], truncated: true };
}

/**
 * The pull/merge requests a set of revert commits name, by `#N` reference or
 * (gh only) by a commit SHA the revert body cites. Reading only these, rather
 * than the newest merged PRs, sees a revert of any age in the window. `ok:false`
 * only when a lookup failed for a reason other than "no such pull request".
 */
async function listForgePullRequestsForReverts({ cli, cwd, env, repoSpec, reverts, exec = runForgeCli } = {}) {
  if (!cwd || (cli !== 'gh' && cli !== 'glab')) return { ok: false, items: [] };
  const numbers = new Set();
  const shas = new Set();
  for (const { subject, body } of reverts) {
    const text = `${subject}\n${body}`;
    for (const match of text.matchAll(PR_NUMBER_REFERENCE[cli])) numbers.add(match[1]);
    for (const match of text.toLowerCase().matchAll(SHA_REFERENCE)) shas.add(match[0]);
  }
  const lookups = [
    ...[...numbers].slice(0, MAX_PR_NUMBER_LOOKUPS).map((number) => (cli === 'glab'
      ? withGlabJson(['mr', 'view', number])
      : ['pr', 'view', number, '--json', PR_JSON_FIELDS])),
    ...(cli === 'gh' ? [...shas].slice(0, MAX_PR_SHA_LOOKUPS).map((sha) => (
      ['pr', 'list', '--state', 'merged', '--limit', '5', '--search', sha, '--json', PR_JSON_FIELDS])) : []),
  ];
  const results = await Promise.all(lookups.map((args) => exec(cli, [...args, ...(cli === 'gh' && repoSpec ? ['--repo', repoSpec] : [])], { cwd, env })));
  const byNumber = new Map();
  let failed = false;
  results.forEach((result) => {
    if (result.code !== 0) {
      if (!NOT_FOUND.test(result.stderr || '')) failed = true;
      return;
    }
    const parsed = safeJSONParse(result.stdout || '', null, { logError: false });
    const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : null);
    if (!rows) { failed = true; return; }
    for (const row of rows) {
      const item = normalizePullRequest(cli, row);
      if (item.number != null) byNumber.set(item.number, item);
    }
  });
  return { ok: !failed, items: [...byNumber.values()] };
}

/**
 * Commits since `since` whose message has a line starting with "Revert" — a
 * cheap prefilter; `computeLaneHealth` re-checks the subject. `null` when git fails,
 * so a broken checkout is not read as "nothing was reverted".
 */
async function listRevertCommitsSince(repoPath, since, { runGit = execGit } = {}) {
  if (!repoPath) return null;
  const result = await runGit(
    ['log', `--since=${new Date(since).toISOString()}`, '-i', '--grep=^revert', '--format=%H%x1f%s%x1f%b%x1e', 'HEAD'],
    repoPath,
    { ignoreExitCode: true, timeout: GIT_TIMEOUT_MS },
  ).catch(() => null);
  if (!result || result.exitCode !== 0) return null;
  return result.stdout.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [sha, subject = '', body = ''] = record.split('\x1f');
    return { sha: sha.trim(), subject: subject.trim(), body: body.trim() };
  });
}

const inflight = new Map();

async function readSnapshot(app, forge, now, deps, previous) {
  const lanes = auditLanes();
  const domainLabels = new Set(lanes.flatMap((row) => [row.metricLabel, ...(HISTORICAL_LANE_LABELS[row.id] || []), `source:${row.id}`]));
  const windowDays = LANE_HEALTH_WINDOW_DAYS;
  const refileDays = LANE_REFILE_WINDOW_DAYS;
  const from = now - windowDays * DAY_MS;
  const forgeOptions = { cli: forge.cli, cwd: app.repoPath, env: forge.env, repoSpec: forge.repoSpec };
  // `deps.exec` / `deps.runGit` replace the forge CLI and git spawns.
  const exec = deps.exec || runForgeCli;
  const readReverts = async () => {
    // The fork checkout may be on a runtime branch or behind upstream. Its
    // unverified local HEAD is not evidence about the upstream's revert history.
    if (forge.contributionTarget) return { commits: null, pullRequests: { ok: true, items: [] } };
    const allCommits = await listRevertCommitsSince(app.repoPath, from, { runGit: deps.runGit || execGit });
    const revertCommits = allCommits && allCommits.filter((commit) => REVERT_SUBJECT.test(commit.subject));
    // Pull requests matter only to revert detection: with no revert commit (or an
    // unreadable log) there is nothing to match, so the forge is not asked.
    const found = revertCommits?.length
      ? await listForgePullRequestsForReverts({ ...forgeOptions, reverts: revertCommits, exec })
      : { ok: true, items: [] };
    return { commits: revertCommits, pullRequests: found };
  };
  const issueOptions = { ...forgeOptions, since: from - refileDays * DAY_MS, updatedSince: previous?.fetchedAt, exec };
  const [issues, membership, { commits, pullRequests }] = await Promise.all([
    listForgeIssuesSince({ ...issueOptions, labels: [...domainLabels] }),
    // The label-filtered read misses removals. Fetch only inexpensive metadata
    // across changed issues to retire rows that lost their last lane label.
    previous?.issues.length && forge.cli === 'gh' ? listForgeIssuesSince({ ...issueOptions, membershipOnly: true }) : null,
    readReverts(),
  ]);
  if (!issues.ok || membership?.ok === false) return { ok: false, reason: 'issues', error: issues.error || membership?.error };
  if (previous && (issues.truncated || membership?.truncated)) {
    // A capped delta cannot advance the watermark safely. Rebuild the bounded
    // baseline with its normal truncation coverage.
    return readSnapshot(app, forge, now, deps, null);
  }

  const partial = [...(pullRequests.ok ? [] : ['pull-requests']), ...(commits === null ? ['commits'] : [])];
  // A closing reference recorded on the PR side links the issue the same way
  // the forge's own issue-side reference does.
  const linkedByIssue = new Map();
  for (const pullRequest of pullRequests.ok ? pullRequests.items : []) {
    for (const number of pullRequest.closesIssues) linkedByIssue.set(number, [...(linkedByIssue.get(number) || []), pullRequest.number]);
  }
  const merged = new Map((previous?.issues || []).map(row => [row.number, row]));
  for (const row of issues.issues) merged.set(row.number, row);
  for (const row of membership?.issues || []) {
    if (!row.labels.some(label => domainLabels.has(label.toLowerCase()))) merged.delete(row.number);
  }
  const byPr = new Map((pullRequests.ok ? pullRequests.items : []).map(pr => [pr.number, pr]));
  const rows = [...merged.values()].filter(row => Date.parse(row.createdAt) >= from - refileDays * DAY_MS
    && (forge.cli !== 'gh' || row.labels.some(label => domainLabels.has(label.toLowerCase()))));
  for (const row of rows) {
    const linkedPullRequests = [...new Set([...row.linkedPullRequests, ...(linkedByIssue.get(row.number) || [])])];
    row.reverts = revertsFor({ linkedPullRequests }, byPr, commits || []);
  }
  return { ok: true, snapshot: { fetchedAt: new Date(now).toISOString(), issues: rows, partial, truncated: issues.truncated } };
}

function report(snapshot, now, lane, refreshing = false) {
  const from = now - LANE_HEALTH_WINDOW_DAYS * DAY_MS;
  const oldest = snapshot.truncated && snapshot.issues.length
    ? Math.max(from, Math.min(...snapshot.issues.map(issue => Date.parse(issue.createdAt)))) : from;
  const result = computeLaneHealth({ issues: snapshot.issues, now, from: oldest });
  if (lane) result.lanes = result.lanes.filter(row => row.id === lane);
  return { ok: true, ...result, partial: snapshot.partial, truncated: snapshot.truncated, fetchedAt: snapshot.fetchedAt, refreshing };
}

function asPage({ ok, ...result }) {
  return { available: ok, ...result };
}

// Failed renewals of this process by snapshot file, `{ at, reason }`; the next success clears one.
const failures = new Map();
// A failure is announced and the page then reads again, which must not start the same renewal at once.
const RETRY_AFTER_FAILURE_MS = 60_000;

/**
 * The app's tracker snapshot as `{ ok, snapshot, refreshing, failed }` or `{ ok: false, reason }`. `background`
 * answers with a usable saved one while an old one is renewed; `atOnce` does so even with nothing saved;
 * `after` (epoch ms) makes one saved earlier old; `saved` answers from disk alone, so it cannot serve
 * an upstream app.
 */
async function readLaneSnapshot(app, options) {
  const { now = Date.now(), deps = {}, refresh, background, atOnce = false, after = -Infinity, saved = false } = options;
  if (!app?.repoPath) return { ok: false, reason: 'forge-unavailable' };
  if (saved && app.contributionMode === 'upstream') return { ok: false, reason: 'not-read-yet' };
  const resolveForge = async () => Object.hasOwn(options, 'forge') ? options.forge : resolveForgeContext(app, {
    resolveTracker: resolveAppWorkTracker, resolveTokenEnv: resolveForgeTokenEnv, environment: process.env, ...deps,
  });
  // Upstream snapshots must bind to the freshly verified repository identity,
  // never the fork's old cache or a different upstream with reused issue numbers.
  const upstreamForge = app.contributionMode === 'upstream' ? await resolveForge().catch(() => null) : null;
  if (app.contributionMode === 'upstream' && (!upstreamForge?.repoSpec || upstreamForge.contributionTarget?.upstreamRepo !== upstreamForge.repoSpec)) return { ok: false, reason: 'forge-unavailable' };
  const file = laneHealthFile(app, upstreamForge?.contributionTarget);
  const hit = await loadLaneHealth(file);
  const fetchedMs = Date.parse(hit?.fetchedAt);
  const age = now - fetchedMs;
  const usable = age >= 0 && age < LANE_HEALTH_WINDOW_DAYS * DAY_MS;
  const failed = failures.get(file);
  const answer = { ...(usable ? { ok: true, snapshot: hit } : { ok: false, reason: 'not-read-yet' }), ...(failed && { failed }) };
  if (saved) return answer;
  let pending = inflight.get(file);
  const young = usable && age < CACHE_TTL_MS && fetchedMs >= after;
  if (!refresh && !pending && (young || (atOnce && now - failed?.at < RETRY_AFTER_FAILURE_MS))) return answer;
  if (!pending) {
    const startedAt = Date.now();
    const run = async () => {
      const forge = upstreamForge || await resolveForge();
      if (!forge) return { ok: false, reason: 'forge-unavailable' };
      const result = await readSnapshot(app, forge, now, deps, usable && !hit.truncated ? hit : null);
      if (!result.ok) {
        const error = describeForgeReadFailure({ cli: forge.cli, stderr: result.error, host: forge.host });
        return { ok: false, reason: result.reason, error };
      }
      await saveLaneHealth(file, result.snapshot);
      return result;
    };
    pending = run().catch(() => ({ ok: false, reason: 'issues', error: 'Lane health could not be refreshed.' }))
      .then(result => {
        if (result.ok) failures.delete(file);
        // Dated when it ended: a read can take longer to fail than the pause that follows it.
        else failures.set(file, { at: now + Date.now() - startedAt, reason: result.reason });
        // The page reads again on this event, so the renewal must no longer count as running.
        inflight.delete(file);
        emitToOperators('app:lane-health', { appId: app.id, data: asPage(result.ok ? report(result.snapshot, now) : result) });
        return result;
      });
    inflight.set(file, pending);
  }
  return atOnce || (usable && background) ? { ...answer, refreshing: true } : pending;
}

export async function collectLaneHealth(app, options = {}) {
  const { now = Date.now(), taskType } = options;
  const lane = taskType && auditDomainFor(taskType);
  if (taskType && !auditLanes().some(item => item.id === lane)) return { ok: false, reason: 'not-an-audit-lane' };
  const read = await readLaneSnapshot(app, { ...options, now });
  return read.ok ? report(read.snapshot, now, lane, read.refreshing) : read;
}

/**
 * The lane issues a quality score follows: what is saved, at once, renewed behind it when old or read
 * before `after`. A list of apps passes `saved` and so never starts one forge read per app. `fresh`
 * waits for a new read, and answers `ok: false` when it fails. `failedAt` is when the last renewal
 * failed; an app that has no tracker to read has not failed.
 */
export async function readLaneIssues(app, { after, saved, fresh = false, now = Date.now(), ...deps } = {}) {
  const read = await readLaneSnapshot(app, { after, saved, now, deps, refresh: fresh, atOnce: !fresh });
  const failed = read.failed ?? (read.ok || read.reason === 'not-read-yet' ? null : { at: now, reason: read.reason });
  const noTracker = failed?.reason === 'forge-unavailable' && app.contributionMode !== 'upstream';
  return { ok: read.ok, ...(read.ok ? read.snapshot : { reason: read.reason }), refreshing: read.refreshing === true,
    failedAt: failed && !noTracker ? new Date(failed.at).toISOString() : null };
}

export async function getAppLaneHealth(app, { refresh = false, ...deps } = {}) {
  return asPage(await collectLaneHealth(app, { now: deps.now, deps, refresh, background: true }));
}
