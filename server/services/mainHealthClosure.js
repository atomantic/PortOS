/**
 * Verifies from GitHub Actions evidence that the repository's Main health
 * workflow closed a "main is red" incident after a green default-branch CI run.
 *
 * The closing actor (the shared `github-actions` bot), the title, labels and the
 * recovery line are only pointers: any workflow in the repository acts as that
 * bot. Authority comes from the Actions API, which outside contributors cannot
 * forge: the named CI run is a successful push/scheduled `ci.yml` run on the
 * default branch whose commit the live default head contains, and the closure
 * happened while exactly one Main health report job was running and that job
 * succeeded. Every missing or mismatched piece fails closed.
 *
 * The monitor is a `workflow_run` workflow, which GitHub runs on the default
 * branch's latest commit at trigger time, not on the triggering run's commit; the
 * triggering commit only reaches the job as `CI_RUN_SHA`. So the monitor's head
 * is never compared to the CI head by equality: it must descend from (or equal)
 * the CI head and be contained in the live default head. The monitor is bound to
 * the CI run by creation time and the single-writer rule (the concurrency group
 * guarantees one report job at any instant), and, once the workflow carries
 * `run-name: Main health for CI run <id>`, by that title as well.
 *
 * Writer side: scripts/ci-nightly-report.js (`MAIN_RED_TITLE`,
 * `mainHealthRecoveryLine`) run by .github/workflows/main-health.yml.
 */
import { MAIN_RED_TITLE } from '../lib/cos/githubActionsIssueAuthor.js';
import { safeJSONParse } from '../lib/fileUtils.js';

const ACTIONS_BOT = 'github-actions';
const CI_WORKFLOW = '.github/workflows/ci.yml';
const MONITOR_WORKFLOW = '.github/workflows/main-health.yml';
const MONITOR_JOB = 'Update the main-is-red issue';
const CI_EVENTS = new Set(['push', 'schedule']);
const RECOVERY_LINE = /^Green again at `([0-9a-f]{7,40})`: https:\/\/([a-z0-9.-]+)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d{0,19})$/;
const RECOVERY_TIER_LINE = /^Required recovery tier:\s*(full|push)$/;
const FULL_CI_GATE_JOB = 'Full CI Gate';
const PUSH_EVIDENCE_JOB = /^Server tests \(/;
const MAX_CI_JOB_PAGES = 5;
// Written by `run-name` in main-health.yml; earlier monitor runs have no such title.
const MONITOR_TITLE = /^Main health for CI run ([1-9]\d{0,19})$/;
const FULL_SHA = /^[a-f0-9]{40,64}$/i;

const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const workflowPath = run => typeof run?.path === 'string' ? run.path.split('@', 1)[0] : null;
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const isoSeconds = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const isActionsBot = user => user?.type === 'Bot' && sameText(user.login, `${ACTIONS_BOT}[bot]`);

function inRepository(run, fullName, defaultBranch) {
  return sameText(run?.repository?.full_name, fullName) && sameText(run?.head_repository?.full_name, fullName)
    && run.head_branch === defaultBranch && FULL_SHA.test(run.head_sha || '');
}

/** The last non-empty body line, which the closing write appends. */
function recoveryPointer(body, target) {
  const last = String(body ?? '').split('\n').map(line => line.trim()).filter(Boolean).at(-1) || '';
  const match = RECOVERY_LINE.exec(last);
  if (!match || !sameText(match[2], target.webHost) || !sameText(match[3], target.fullName)) return null;
  const runId = Number(match[4]);
  return Number.isSafeInteger(runId) ? { shortSha: match[1].toLowerCase(), runId } : null;
}

/**
 * Required recovery tier from the issue body; fails closed to `full` when the
 * marker is absent (legacy issues) or ambiguous.
 */
function requiredRecoveryTier(body) {
  const matches = String(body ?? '')
    .split('\n')
    .map(line => RECOVERY_TIER_LINE.exec(line.trim()))
    .filter(Boolean);
  if (matches.length !== 1) return 'full';
  return matches[0][1];
}

/** Read all jobs across attempts for a verified CI run; fails closed on unreadable or truncated pages. */
async function readVerifiedCiJobs(repo, ci, read) {
  const all = [];
  let totalCount = null;
  for (let page = 1; page <= MAX_CI_JOB_PAGES; page += 1) {
    const suffix = page === 1 ? '' : `&page=${page}`;
    const payload = await read(`${repo}/actions/runs/${ci.id}/jobs?filter=all&per_page=100${suffix}`);
    if (!Array.isArray(payload?.jobs) || !Number.isSafeInteger(payload.total_count)) return null;
    if (totalCount === null) totalCount = payload.total_count;
    else if (payload.total_count !== totalCount) return null;
    all.push(...payload.jobs);
    if (all.length >= totalCount) break;
    if (payload.jobs.length === 0) return null;
  }
  if (totalCount === null || all.length !== totalCount) return null;
  return all.filter(job => job?.run_id === ci.id && sameText(job.head_sha, ci.head_sha)
    && job.status === 'completed' && job.conclusion === 'success');
}

function satisfiesRecoveryTier(verifiedJobs, requiredTier) {
  if (verifiedJobs.some(job => job.name === FULL_CI_GATE_JOB)) return true;
  if (requiredTier === 'push') return verifiedJobs.some(job => PUSH_EVIDENCE_JOB.test(job.name || ''));
  return false;
}

/**
 * @param {object} input
 * @param {number} input.number - the selected issue
 * @param {{fullName: string, apiHost: string, webHost: string}} input.target
 * @param {(args: string[]) => Promise<string>} input.run - read-only `gh` runner
 * @param {{actor?: {login?: string}, createdAt: string}} input.closed - latest ClosedEvent
 * @param {string} input.defaultBranch
 * @param {string} input.defaultCommit - live default-branch head
 * @returns {Promise<{verified: true, ciRun: number, ciCommit: string, monitorRun: number}|{verified: false, reason: string}>}
 */
export async function verifyMainHealthClosure({ number, target, run, closed, defaultBranch, defaultCommit }) {
  const refuse = reason => ({ verified: false, reason });
  const read = async endpoint => safeJSONParse(await run(['api', '--hostname', target.apiHost, '--method', 'GET', endpoint])
    .catch(() => null), null, { logError: false });
  const closedAt = time(closed?.createdAt);
  if (!sameText(closed?.actor?.login, ACTIONS_BOT) || !Number.isFinite(closedAt)) return refuse('main-health-closure-unverified');
  if (typeof defaultBranch !== 'string' || !defaultBranch || !FULL_SHA.test(defaultCommit || '')) {
    return refuse('default-branch-unavailable');
  }
  const repo = `repos/${target.fullName}`;

  const issue = await read(`${repo}/issues/${number}`);
  if (issue?.number !== number || issue.pull_request || issue.state !== 'closed' || issue.state_reason !== 'completed'
    || issue.title !== MAIN_RED_TITLE || !isActionsBot(issue.user) || !isActionsBot(issue.closed_by)
    || time(issue.closed_at) !== closedAt) return refuse('main-health-incident-unverified');
  const pointer = recoveryPointer(issue.body, target);
  if (!pointer) return refuse('main-health-incident-unverified');

  const ci = await read(`${repo}/actions/runs/${pointer.runId}`);
  if (ci?.id !== pointer.runId || workflowPath(ci) !== CI_WORKFLOW || !CI_EVENTS.has(ci.event)
    || !inRepository(ci, target.fullName, defaultBranch) || !ci.head_sha.toLowerCase().startsWith(pointer.shortSha)
    || ci.status !== 'completed' || ci.conclusion !== 'success' || !(time(ci.run_started_at) <= closedAt)) {
    return refuse('main-health-ci-run-unverified');
  }
  const requiredTier = requiredRecoveryTier(issue.body);
  const verifiedCiJobs = await readVerifiedCiJobs(repo, ci, read);
  if (!verifiedCiJobs || !satisfiesRecoveryTier(verifiedCiJobs, requiredTier)) {
    return refuse('main-health-ci-tier-unverified');
  }
  // A green run of a commit later force-pushed away proves nothing about main.
  const contained = await read(`${repo}/compare/${ci.head_sha}...${defaultCommit}`);
  if (!['ahead', 'identical'].includes(contained?.status)) return refuse('main-health-ci-run-unverified');

  // Main health runs share one concurrency group, so at most one report job is
  // writing at any instant; a second window containing the closure is ambiguous.
  // The monitor runs on the default branch's latest commit when it was triggered,
  // so list it by creation time (CI completed .. closure), never by the CI head.
  const ciCompleted = time(ci.updated_at);
  if (!(ciCompleted <= closedAt)) return refuse('main-health-run-unverified');
  const window = `${isoSeconds(ciCompleted)}..${isoSeconds(closedAt)}`;
  const monitors = await read(`${repo}/actions/workflows/main-health.yml/runs?created=${window}&event=workflow_run&per_page=100`);
  const monitorRuns = monitors?.workflow_runs;
  if (!Array.isArray(monitorRuns) || monitors.total_count !== monitorRuns.length) return refuse('main-health-run-unverified');
  const writers = [];
  for (const monitor of monitorRuns) {
    if (!Number.isSafeInteger(monitor?.id) || workflowPath(monitor) !== MONITOR_WORKFLOW || monitor.event !== 'workflow_run'
      || !inRepository(monitor, target.fullName, defaultBranch)
      || !(time(monitor.created_at) <= closedAt) || time(monitor.created_at) < ciCompleted) continue;
    const jobs = await read(`${repo}/actions/runs/${monitor.id}/jobs?filter=all&per_page=100`);
    if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length) return refuse('main-health-run-unverified');
    for (const job of jobs.jobs) {
      if (job?.run_id === monitor.id && job.name === MONITOR_JOB && sameText(job.head_sha, monitor.head_sha)
        && job.status === 'completed' && job.conclusion === 'success'
        && time(job.started_at) <= closedAt && closedAt <= time(job.completed_at)) writers.push(monitor);
    }
  }
  if (writers.length !== 1) return refuse('main-health-run-unverified');
  const [writer] = writers;
  const titled = MONITOR_TITLE.exec(writer.display_title ?? '');
  if (titled && Number(titled[1]) !== ci.id) return refuse('main-health-run-unverified');
  // The monitor's commit must build on the verified CI commit and still be on the live default branch.
  const monitorHead = writer.head_sha;
  const fromCi = await read(`${repo}/compare/${ci.head_sha}...${monitorHead}`);
  const toDefault = await read(`${repo}/compare/${monitorHead}...${defaultCommit}`);
  if (!['ahead', 'identical'].includes(fromCi?.status) || !['ahead', 'identical'].includes(toDefault?.status)) {
    return refuse('main-health-run-unverified');
  }
  return { verified: true, ciRun: ci.id, ciCommit: ci.head_sha, monitorRun: writer.id };
}
