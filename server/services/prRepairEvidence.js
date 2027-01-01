/** Read forge-controlled PR repair evidence by pinned request/check identity. No
 * downloads of external check URLs, no checkout, and no raw transport errors. */
import { ServerError } from '../lib/errorHandler.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { scrubSecretTokens } from '../lib/secretText.js';
import { stripAnsi } from '../lib/ansiStrip.js';

const SHA = /^[a-f0-9]{40}$/i;
const FAILED = new Set(['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED', 'TIMED_OUT', 'ACTION_REQUIRED']);
const MAX_LOG_CHARS = 40_000;
const MAX_CHECKS = 10;
const GH_CONCURRENCY = 4;
const BOUNDED_RUNNER = Symbol('boundedGhRunner');
const problem = message => { throw new ServerError(message, { status: 409, code: 'PR_REPAIR_UNAVAILABLE' }); };
const json = raw => safeJSONParse(raw, null, { logError: false });
const redact = raw => scrubSecretTokens(stripAnsi(raw).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''));

/** Bound actual `runGh` invocations to a fixed concurrency cap with cooperative
 * queue cancellation and in-flight draining. Idempotent when already wrapped. */
export function createBoundedGhRunner(runGh, { concurrency = GH_CONCURRENCY } = {}) {
  if (runGh?.[BOUNDED_RUNNER]) return runGh;
  const limit = Math.max(1, Math.floor(concurrency));
  const pending = [];
  const inFlight = new Set();
  let cancelled = false;
  let cancelError = null;

  const pump = () => {
    while (!cancelled && inFlight.size < limit && pending.length > 0) {
      const task = pending.shift();
      let started;
      try { started = Promise.resolve(task.exec()); }
      catch (error) { started = Promise.reject(error); }
      const tracked = started.then(
        value => { inFlight.delete(tracked); pump(); task.resolve(value); },
        error => { inFlight.delete(tracked); pump(); task.reject(error); },
      );
      inFlight.add(tracked);
    }
  };

  const bounded = (args, label) => {
    if (cancelled) return Promise.reject(cancelError);
    return new Promise((resolve, reject) => {
      pending.push({ exec: () => runGh(args, label), resolve, reject });
      pump();
    });
  };

  bounded[BOUNDED_RUNNER] = true;
  bounded.cancel = (error = new ServerError('Repair evidence collection was cancelled.', { status: 409, code: 'PR_REPAIR_UNAVAILABLE' })) => {
    if (cancelled) return;
    cancelled = true;
    cancelError = error;
    while (pending.length > 0) pending.shift().reject(error);
  };
  bounded.drain = async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  return bounded;
}

/** Await all concurrent branches to settle before rethrowing the first failure. */
export async function awaitAllSettled(promises, onFailure) {
  let failed = false;
  let firstError;
  const wrapped = promises.map(promise => Promise.resolve(promise).catch(error => {
    if (!failed) {
      failed = true;
      firstError = error;
      onFailure?.(error);
    }
    throw error;
  }));
  const results = await Promise.allSettled(wrapped);
  if (failed) throw firstError;
  return results.map(result => result.value);
}

// Select the diagnostic tail and earlier errors from a bounded captured log.
// The model receives an explicit omitted-count marker, never a claim of a
// complete log. Never attempt an unbounded fetch if the transport caps out.
function logExcerpt(raw, budget) {
  const clean = redact(raw);
  if (clean.length <= budget) return { log: clean, truncated: false };
  const tailBudget = Math.floor(budget * 0.7);
  const tail = clean.slice(-tailBudget);
  const earlier = clean.slice(0, -tailBudget).split('\n')
    .filter(line => /(?:##\[error\]|error:|failed|failure|assertion|exception|traceback)/i.test(line)).join('\n');
  const prefix = earlier.slice(-Math.floor(budget * 0.2));
  return { log: `[Log excerpt: ${clean.length} characters; selected earlier diagnostic lines and final tail. Other context omitted.]\n${prefix}\n[Final log tail]\n${tail}`, truncated: true };
}
const positiveId = value => Number.isSafeInteger(value) && value > 0;

function actionJobUrl(raw, host, repo) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.host.toLowerCase() !== host.toLowerCase() || url.username || url.password) return null;
    const [owner, name, actions, runs, runId, job, jobId, extra] = url.pathname.split('/').slice(1);
    if (`${owner}/${name}`.toLowerCase() !== repo.toLowerCase() || actions !== 'actions' || runs !== 'runs' || job !== 'job' || extra
      || !/^\d+$/.test(runId) || !/^\d+$/.test(jobId) || !positiveId(Number(runId)) || !positiveId(Number(jobId))) return null;
    return { runId: Number(runId), jobId: Number(jobId) };
  } catch { return null; }
}

/** A pull_request check may execute the synthetic merge ref. Accept it only when
 * the forge's current open PR identifies that exact SHA and both parents match
 * the screened base and head. A stale merge ref is never repair evidence. */
async function verifiedCheckSha(api, repo, number, head, base, candidate) {
  if (candidate === head) return true;
  if (!SHA.test(candidate || '') || !SHA.test(base || '')) return false;
  const [prResult, commitResult] = await Promise.allSettled([
    api(`repos/${repo}/pulls/${number}`, 'the PR merge revision'),
    api(`repos/${repo}/git/commits/${candidate}`, 'the synthetic merge commit'),
  ]);
  if (prResult.status === 'rejected') throw prResult.reason;
  const pr = prResult.value;
  if (pr?.state !== 'open' || pr.number !== number || pr.head?.sha !== head || pr.base?.sha !== base || pr.merge_commit_sha !== candidate) return false;
  if (commitResult.status === 'rejected') throw commitResult.reason;
  const commit = commitResult.value;
  return commit?.sha === candidate && commit.parents?.length === 2 && commit.parents[0]?.sha === base && commit.parents[1]?.sha === head;
}

export async function collectRepairLogs({ runGh, parsed, repo, number, head, base, checks }) {
  const failed = (checks || []).filter(check => FAILED.has(check.status?.toUpperCase()));
  if (!failed.length) return [];
  if (failed.length > MAX_CHECKS) problem('Too many failing checks to take a complete, bounded repair snapshot. Inspect the checks directly.');
  const boundedRunGh = createBoundedGhRunner(runGh);
  const api = async (path, label) => {
    const raw = await boundedRunGh(['api', '--hostname', parsed.host, path], label);
    return json(raw);
  };
  const repoSpec = `${parsed.host}/${repo}`;
  const logs = [];
  let chars = 0;
  const append = (entry, raw) => {
    const { log, truncated } = logExcerpt(raw, Math.floor(MAX_LOG_CHARS / failed.length));
    chars += log.length;
    if (!log.trim() || chars > MAX_LOG_CHARS) problem('The failing logs are unavailable or exceed the repair evidence limit. Inspect the failing checks directly.');
    logs.push({ ...entry, log, truncated });
  };
  // Use the check rollup's job URL when available; `gh run list --commit`
  // alone misses PR merge-ref jobs, fork workflows and individual check status.
  const jobs = failed.map(check => actionJobUrl(check.url, parsed.host, repo));
  if (jobs.every(Boolean)) {
    const seen = new Set();
    for (const job of jobs) {
      if (seen.has(job.jobId)) problem('The failing checks did not identify distinct GitHub Actions jobs.');
      seen.add(job.jobId);
    }
    const shaChecks = new Map();
    const verifySha = candidate => {
      if (candidate === head) return Promise.resolve(true);
      if (!SHA.test(candidate || '') || !SHA.test(base || '')) return Promise.resolve(false);
      if (!shaChecks.has(candidate)) shaChecks.set(candidate, verifiedCheckSha(api, repo, number, head, base, candidate));
      return shaChecks.get(candidate);
    };
    let aborted = false;
    const rawLogs = await mapWithConcurrency(jobs, GH_CONCURRENCY, async (job, index) => {
      if (aborted) return null;
      try {
        const detail = await api(`repos/${repo}/actions/jobs/${job.jobId}`, 'the failed Actions job');
        if (aborted) return null;
        if (detail?.id !== job.jobId || detail.run_id !== job.runId || detail.status !== 'completed'
          || !FAILED.has(detail.conclusion?.toUpperCase()) || detail.name !== failed[index].name
          || !await verifySha(detail.head_sha)) {
          problem('A failing Actions job could not be tied to the current PR head or verified synthetic merge revision. Refresh and inspect its check.');
        }
        if (aborted) return null;
        const raw = await boundedRunGh(['run', 'view', String(job.runId), '--repo', repoSpec, '--job', String(job.jobId), '--log-failed'], 'the failed Actions job log');
        return { entry: job, raw };
      } catch (error) {
        aborted = true;
        throw error;
      }
    });
    for (const { entry, raw } of rawLogs) append(entry, raw);
    return logs;
  }
  // Older rollups sometimes lack URLs. Do not silently substitute unrelated
  // workflow logs for external checks or a mixture of identifiable jobs.
  if (failed.some(check => check.url)) problem('One or more failing checks do not identify an accessible Actions job in this repository. Inspect the check provider directly.');
  const listed = json(await boundedRunGh(['run', 'list', '--repo', repoSpec, '--commit', head,
    '--status', 'failure', '--limit', '11', '--json', 'databaseId,headSha,conclusion'], 'failed Actions runs'));
  if (!Array.isArray(listed) || !listed.length || listed.length > MAX_CHECKS
    || listed.some(run => !positiveId(run.databaseId) || run.headSha !== head || run.conclusion !== 'failure')) {
    problem('Could not identify failing GitHub Actions runs at this exact commit. Open the failed checks to inspect their logs.');
  }
  const rawRuns = await mapWithConcurrency(listed, GH_CONCURRENCY, async run => ({
    entry: { runId: run.databaseId },
    raw: await boundedRunGh(['run', 'view', String(run.databaseId), '--repo', repoSpec, '--log-failed'], 'failed Actions run logs'),
  }));
  for (const { entry, raw } of rawRuns) append(entry, raw);
  return logs;
}

const THREAD_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){number headRefOid reviewThreads(first:50){pageInfo{hasNextPage} nodes{id isResolved isOutdated path line comments(first:30){pageInfo{hasNextPage} nodes{body author{login} commit{oid}}}}}}}}`;

/** Read unresolved threads (including older-head requests that still apply),
 * and the latest decisive review per author. Never imply pagination succeeded. */
export async function collectRepairFeedback({ runGh, parsed, repo, number, head, required }) {
  const boundedRunGh = createBoundedGhRunner(runGh);
  const [rawReviews, rawThreads] = await awaitAllSettled([
    boundedRunGh(['api', '--hostname', parsed.host, `repos/${repo}/pulls/${number}/reviews?per_page=100`], 'pull request review summaries'),
    boundedRunGh(['api', 'graphql', '--hostname', parsed.host,
      '-f', `query=${THREAD_QUERY}`, '-f', `owner=${parsed.owner}`, '-f', `repo=${parsed.repo}`, '-F', `number=${number}`], 'unresolved review threads'),
  ]);
  const reviews = json(rawReviews);
  if (!Array.isArray(reviews) || reviews.length >= 100) problem('The complete review summaries could not be read within the repair evidence bound.');
  const data = json(rawThreads);
  const repository = data?.data?.repository;
  const pr = repository?.pullRequest;
  const threads = pr?.reviewThreads;
  if (data?.errors?.length || repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() || pr?.number !== number || pr.headRefOid !== head
    || threads?.pageInfo?.hasNextPage !== false || !Array.isArray(threads.nodes)) problem('The complete exact-head review thread list could not be verified.');
  const feedback = [];
  const latest = new Map();
  for (const review of reviews) {
    if (!review?.user?.login || !['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(review.state)) continue;
    latest.set(review.user.login.toLowerCase(), review);
  }
  for (const review of latest.values()) {
    if (review.state === 'CHANGES_REQUESTED' && typeof review.body === 'string' && review.body.trim()) {
      feedback.push({ kind: 'review', author: review.user.login, commit: review.commit_id, text: redact(review.body) });
    }
  }
  for (const thread of threads.nodes) {
    if (thread?.isResolved === true) continue;
    if (thread?.isResolved !== false || !thread.id || typeof thread.path !== 'string' || thread.comments?.pageInfo?.hasNextPage !== false
      || !Array.isArray(thread.comments.nodes) || !thread.comments.nodes.length || thread.comments.nodes.some(comment => typeof comment?.body !== 'string')) {
      problem('An unresolved review thread could not be read completely. Inspect its discussion directly.');
    }
    feedback.push({ kind: 'thread', id: thread.id, path: thread.path, line: thread.line, outdated: thread.isOutdated === true,
      comments: thread.comments.nodes.map(comment => ({ author: comment.author?.login, commit: comment.commit?.oid, text: redact(comment.body) })) });
  }
  if (required && !feedback.length) problem('GitHub reports requested changes but returned no actionable review evidence. Inspect the review directly.');
  return feedback;
}
