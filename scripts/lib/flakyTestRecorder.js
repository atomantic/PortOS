/**
 * Read which tests failed in a CI run on `main`, and keep a tracking issue per file for the flaky ones (#23029).
 *
 * A test is flaky when it failed and then passed as the same job ran it again (scripts/lib/ownFailures.js).
 *
 * Everything written lands in a PUBLIC tracker, and a CI log is untrusted text (a test name or
 * assertion message can hold Markdown, mentions, closing keywords or a runner path). So the only
 * values posted are a validated test-file path, test names and the first line of each message,
 * each length-capped and rendered inside an inline code span; the run link is built from the
 * numeric run id. Nothing here reaches a shell.
 *
 * Builtins only: main-health checks out `scripts/` alone and installs nothing.
 */

import { stripVTControlCharacters } from 'node:util';

import { githubJson, githubRequest, isSuccess } from './githubActionsApi.js';

const FLAKY_TITLE_PREFIX = 'Flaky on main: ';
/** ci.yml runs a step with this name when a job passed only because its failed tests passed in a second run. */
export const FLAKY_STEP = 'Some tests passed only when run again';
// Labels from MANDATORY_DISPATCH_HINT_GUIDANCE (server/lib/dispatchLabels.js), which this
// builtin-only script cannot import.
const FLAKY_LABELS = ['tests', 'area:testing', 'model:medium', 'effort:low'];
const MAX_CREATED_PER_RUN = 5;
const MAX_FILES_PER_RUN = 40;
const MAX_NAMES_PER_FILE = 10;
const MAX_NAME_CHARS = 200;
const MAX_MESSAGE_CHARS = 300;
const MAX_LOG_LINES = 400_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const TIMEOUT_MS = 30_000;

// A failed step in one of these means the runner or registry broke, not a test.
const INFRA_STEP = /^(set up job|initialize containers|complete job|pull |build container|post )/i;
const TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/;
// Vitest's terminal `FAIL  <project> <path> > suite > test` (hosted CI colours the project, which
// prints as a bare word once control characters are stripped; `|project|` and `[project]` also
// occur), the file-level `FAIL  <path> [ <path> ]`, and run-ci-tests' structured `FAIL <path> > name`.
// Only the structured form has exactly one space after FAIL (the first capture); its path is absolute
// or, for suite errors, relative to the repository, where Vitest's is relative to its workspace.
const FAIL_LINE = /^FAIL(\s+)(?:(?:\|[^|]*\||\[[^\]]*\]|[A-Za-z][\w-]*)\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>\s+(.*)|\s+\[.*\])?$/;
const CHECKOUT_PREFIX = /^(?:[A-Za-z]:)?\/(?:(?:home|Users)\/runner\/work|a|__w)\/[^/]+\/[^/]+\//;

/**
 * The workspace Vitest runs from, per CI job, because it prints workspace-relative paths. Rows
 * are tested against the job names in ci.yml (ci-nightly-report.test.js), so a renamed or new job
 * fails there instead of silently dropping its flakes. `null`: no Vitest run, or a job that runs
 * more than one workspace, so a relative path cannot be placed.
 */
export const JOB_WORKSPACES = [
  [/^Server tests \(/, 'server'],
  [/^Client tests \(/, 'client'],
  [/^DB tests$/, 'server'],
  [/^Browser suites \(/, 'server'],
  [/^Node minimum compatibility$/, 'server'],
  [/^Linux worker containment$/, 'server'],
  [/^Docker containment live$/, 'server'],
  [/^macOS native release-agent supervision$/, 'server'],
  [/^SuperCollider native /, 'server'],
  [/^Windows native contracts$/, null],
  [/^(Plan test impact|Build client|Lint client|Lint & build|CI Gate|Full CI Gate|Publish merged test memo \()/, null],
];
export const workspaceForJob = (jobName) => JOB_WORKSPACES.find(([pattern]) => pattern.test(String(jobName)))?.[1] ?? null;
const SAFE_PATH = /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/;
const ABSOLUTE_PATH = /(?:[A-Za-z]:)?[\\/](?:home|Users|a|__w|runner|opt)[\\/]\S*/g;
const TOKEN_LIKE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+\S+)/g;

export const isFailingJob = (job) => job?.conclusion === 'failure' || job?.conclusion === 'timed_out'
  || (Array.isArray(job?.steps) && job.steps.some((step) => step?.conclusion === 'failure'));
/** Every failed step belongs to the runner or container setup, so no test or build ran to a verdict. */
export const onlyInfraSteps = (job) => {
  const failed = (Array.isArray(job?.steps) ? job.steps : []).filter((step) => step?.conclusion === 'failure');
  return failed.length > 0 && failed.every((step) => INFRA_STEP.test(String(step?.name || '')));
};

/** The job is green, but some of its tests failed first. */
const hasFlakyTests = (job) => job?.conclusion === 'success'
  && Array.isArray(job.steps) && job.steps.some((step) => step?.name === FLAKY_STEP && step.conclusion === 'success');

/**
 * A repo-relative test path, or null when it cannot be placed: unsafe characters, an escape from
 * the repo, or a workspace-relative path printed by a job whose workspace is unknown.
 */
function repoRelativeTestPath(printed, jobName, structured) {
  let path = String(printed || '').replace(/\\/g, '/');
  const absolute = CHECKOUT_PREFIX.test(path);
  path = path.replace(CHECKOUT_PREFIX, '');
  // `../scripts/x.test.js` printed from the server workspace is repo-relative once the climb is dropped.
  const climbed = path.startsWith('../');
  path = path.replace(/^(?:\.\.\/|\.\/)/, '');
  if (path.startsWith('/') || path.split('/').includes('..') || !SAFE_PATH.test(path)) return null;
  // `server/scripts/` and `server/lib/` hold tests too, so the printed form decides what a root prefix means.
  if (absolute || /^(server|client)\//.test(path) || ((climbed || structured) && /^(scripts|lib|autofixer|browser|docs)\//.test(path))) return path;
  const workspace = workspaceForJob(jobName);
  return workspace ? `${workspace}/${path}` : null;
}

/** Strip control characters, runner paths and token-like strings, collapse to one line and cap. */
export function sanitizeLogText(value, limit) {
  return stripVTControlCharacters(String(value ?? ''))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(ABSOLUTE_PATH, '<path>')
    .replace(TOKEN_LIKE, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/** Untrusted text as an inline code span: no mention, link, HTML or closing keyword is live inside one. */
const codeSpan = (text) => `\`${String(text).replace(/`/g, "'")}\``;

/** The comparison form of a test name: the terminal `a > b > c` and the structured `a b c` agree. */
export const nameKey = (name) => name.replace(/\s*>\s*/g, ' ').replace(/\s+/g, ' ');

/**
 * The failing tests in one job's log, grouped by file; `unplaced` is true when a failing file's
 * path could not be made repo-relative.
 * @returns {{files: Map<string, Array<{name: string, message: string}>>, unplaced: boolean}}
 */
export function extractFailingTests(log, jobName) {
  const found = new Map();
  let unplaced = false;
  const lines = String(log || '').split('\n', MAX_LOG_LINES);
  for (let index = 0; index < lines.length; index += 1) {
    const text = stripVTControlCharacters(lines[index]).replace(TIMESTAMP_PREFIX, '').trim();
    const match = FAIL_LINE.exec(text);
    if (!match) continue;
    const [, gap, printed, title] = match;
    const file = repoRelativeTestPath(printed, jobName, gap === ' ');
    if (!file) {
      unplaced = true;
      continue;
    }
    const name = sanitizeLogText(title, MAX_NAME_CHARS);
    let message = '';
    for (let next = index + 1; next < Math.min(lines.length, index + 12); next += 1) {
      const candidate = stripVTControlCharacters(lines[next]).replace(TIMESTAMP_PREFIX, '').trim();
      if (FAIL_LINE.test(candidate)) break;
      if (candidate && !/^[-_=⎯\s]+$/.test(candidate) && !/^(FAIL|RUN|Test Files|Tests)\b/.test(candidate)) {
        message = sanitizeLogText(candidate, MAX_MESSAGE_CHARS);
        break;
      }
    }
    const entries = found.get(file) || [];
    const twin = entries.find((entry) => nameKey(entry.name) === nameKey(name));
    // Keep the terminal `a > b` spelling of a test the structured block also listed.
    if (!twin) entries.push({ name, message });
    else if (name.includes(' > ') && !twin.name.includes(' > ')) Object.assign(twin, { name, message: message || twin.message });
    found.set(file, entries);
  }
  return { files: found, unplaced };
}

export function renderTests(tests) {
  const shown = tests.slice(0, MAX_NAMES_PER_FILE).map(({ name, message }) => {
    const label = name ? codeSpan(name) : '(file-level failure)';
    return message ? `- ${label}: ${codeSpan(message)}` : `- ${label}`;
  });
  if (tests.length > shown.length) shown.push(`- and ${tests.length - shown.length} more`);
  return shown.join('\n');
}

function buildFlakyIssueBody({ file, tests, runUrl }) {
  return [
    `\`${file}\` failed in a CI run on \`main\` and passed when the same job ran it again, so it is flaky on hosted CI.`,
    '',
    `Run: ${runUrl}`,
    '',
    'Tests that failed first:',
    renderTests(tests),
    '',
    'Verify any fix in hosted CI, or by running the file alone on an idle host: a run on a loaded machine proves nothing about this failure.',
    '',
    'Each further flake of this file adds a comment here.',
  ].join('\n');
}

const buildFlakyComment = ({ tests, runUrl }) => [
  'Flaked again: it failed, then passed in the second run.',
  '',
  `Run: ${runUrl}`,
  '',
  renderTests(tests),
].join('\n');

async function listPages(fetchImpl, target, path, logger) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const items = await githubJson(fetchImpl, `${target.repoPath}${path}${separator}per_page=${PAGE_SIZE}&page=${page}`, target.token, { timeoutMs: TIMEOUT_MS, logger });
    if (!Array.isArray(items)) return null;
    all.push(...items);
    if (items.length < PAGE_SIZE) break;
  }
  return all;
}

async function post(fetchImpl, target, logger, path, payload) {
  try {
    const response = await githubRequest(fetchImpl, `${target.repoPath}${path}`, target.token, {
      method: 'POST', timeoutMs: TIMEOUT_MS, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (isSuccess(response)) return true;
    logger.error?.(`⚠️ POST ${path.replace(/\d+/g, 'N')} returned ${response?.status}`);
  } catch (error) {
    logger.error?.(`⚠️ POST ${path.replace(/\d+/g, 'N')} failed: ${error?.message || 'network request failed'}`);
  }
  return false;
}

/**
 * The failed tests per file in the logs of one run attempt's jobs that `isWanted` picks; null when unreadable.
 * @returns {Promise<{files: Map<string, Array<{name: string, message: string}>>, unplacedJobs: string[]}|null>}
 */
async function readFailedTests(isWanted, { fetchImpl, target, runId, runAttempt, logger }) {
  const body = await githubJson(fetchImpl, `${target.repoPath}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=${PAGE_SIZE}`, target.token, { timeoutMs: TIMEOUT_MS, logger });
  if (!Array.isArray(body?.jobs)) return null;
  const files = new Map();
  const unplacedJobs = [];
  for (const job of body.jobs) {
    if (!isWanted(job) || !Number.isSafeInteger(job.id)) continue;
    let log;
    try {
      const response = await githubRequest(fetchImpl, `${target.repoPath}/actions/jobs/${job.id}/logs`, target.token, { timeoutMs: TIMEOUT_MS });
      if (!isSuccess(response)) return null;
      log = await response.text();
    } catch (error) {
      logger.error?.(`⚠️ Could not read a job log: ${error?.message || 'network request failed'}`);
      return null;
    }
    const extracted = extractFailingTests(log, String(job.name || ''));
    if (extracted.unplaced) unplacedJobs.push(sanitizeLogText(job.name, 80));
    for (const [file, tests] of extracted.files) {
      const merged = files.get(file) || [];
      for (const test of tests) if (!merged.some((entry) => nameKey(entry.name) === nameKey(test.name))) merged.push(test);
      files.set(file, merged);
    }
  }
  return { files, unplacedJobs };
}

/** The failed tests in a run's red jobs. */
export const readRedTests = (input) => readFailedTests((job) => isFailingJob(job) && !onlyInfraSteps(job), input);

/**
 * Create or comment on one tracking issue per flaky file. Idempotent: an issue or comment that
 * already names this run is left alone, so a re-triggered workflow adds nothing.
 *
 * @returns {Promise<{ok: boolean, created: string[], commented: string[], unfiled: string[], summary: string}>}
 */
export async function recordFlakyTests({ fetchImpl, target, runId, runAttempt, runUrl, logger = console }) {
  const result = { ok: true, created: [], commented: [], unfiled: [], summary: '' };
  const read = await readFailedTests(hasFlakyTests, { fetchImpl, target, runId, runAttempt, logger });
  if (read === null) {
    logger.error?.('⚠️ Flaky-test recorder could not read the run.');
    return { ...result, ok: false, summary: 'Flaky tests were not recorded: the jobs or a job log could not be read.' };
  }
  const { files: failures, unplacedJobs } = read;
  const skippedNote = unplacedJobs.length
    ? `Flaky test failures in ${unplacedJobs.map(codeSpan).join(', ')} were not filed: the job prints workspace-relative paths and its workspace is unknown, so the file cannot be placed.`
    : '';
  result.summary = skippedNote;
  if (!failures.size) return result;
  const open = await listPages(fetchImpl, target, `/issues?state=open&labels=${encodeURIComponent(FLAKY_LABELS[0])}`, logger);
  if (open === null) {
    logger.error?.('⚠️ Flaky-test recorder could not list open issues.');
    return { ...result, ok: false, summary: 'Flaky tests were not recorded: the open issue list could not be read.' };
  }
  const byTitle = new Map(open.filter((issue) => !issue?.pull_request).map((issue) => [issue.title, issue]));
  const runMarker = new RegExp(`/actions/runs/${runId}(?!\\d)`);

  for (const file of [...failures.keys()].sort().slice(0, MAX_FILES_PER_RUN)) {
    const tests = failures.get(file);
    const existing = byTitle.get(`${FLAKY_TITLE_PREFIX}${file}`);
    if (existing) {
      if (runMarker.test(String(existing.body || ''))) continue;
      const comments = await listPages(fetchImpl, target, `/issues/${existing.number}/comments`, logger);
      if (comments === null) { result.ok = false; continue; }
      if (comments.some((comment) => runMarker.test(String(comment?.body || '')))) continue;
      if (await post(fetchImpl, target, logger, `/issues/${existing.number}/comments`, { body: buildFlakyComment({ tests, runUrl }) })) result.commented.push(file);
      else result.ok = false;
      continue;
    }
    if (result.created.length >= MAX_CREATED_PER_RUN) { result.unfiled.push(file); continue; }
    const created = await post(fetchImpl, target, logger, '/issues', {
      title: `${FLAKY_TITLE_PREFIX}${file}`,
      body: buildFlakyIssueBody({ file, tests, runUrl }),
      labels: FLAKY_LABELS,
    });
    if (created) result.created.push(file);
    else result.ok = false;
  }
  const dropped = failures.size - MAX_FILES_PER_RUN;
  if (dropped > 0) result.summary = `${result.summary ? `${result.summary}\n\n` : ''}${dropped} more failing file(s) beyond the ${MAX_FILES_PER_RUN}-file cap were not examined.`;
  if (result.unfiled.length) {
    const list = result.unfiled.map((file) => `- ${codeSpan(file)}`).join('\n');
    result.summary = `${result.summary ? `${result.summary}\n\n` : ''}Flaky files not filed (per-run cap of ${MAX_CREATED_PER_RUN} new issues):\n${list}`;
  }
  logger.log(`📋 Flaky-test recorder: ${result.created.length} created, ${result.commented.length} commented, ${result.unfiled.length} left unfiled.`);
  return result;
}
