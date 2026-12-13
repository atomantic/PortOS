/**
 * Record the test files that failed a `main` CI run's first attempt but passed its automatic
 * re-run, so a hosted flake leaves a durable tracking issue per file (#23029).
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

export const FLAKY_TITLE_PREFIX = 'Flaky on main: ';
// Labels from MANDATORY_DISPATCH_HINT_GUIDANCE (server/lib/dispatchLabels.js), which this
// builtin-only script cannot import.
export const FLAKY_LABELS = ['tests', 'area:testing', 'model:medium', 'effort:low'];
export const MAX_CREATED_PER_RUN = 5;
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
// `FAIL  [project] path > suite > test`, with an optional `|project|` or `[project]` prefix.
const FAIL_LINE = /^FAIL\s+(?:(?:\|[^|]*\||\[[^\]]*\])\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>\s+(.*))?$/;
const SAFE_PATH = /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/;
const ABSOLUTE_PATH = /(?:[A-Za-z]:)?[\\/](?:home|Users|a|__w|runner|opt)[\\/]\S*/g;
const TOKEN_LIKE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+\S+)/g;

const isFailingJob = (job) => job?.conclusion === 'failure' || job?.conclusion === 'timed_out'
  || (Array.isArray(job?.steps) && job.steps.some((step) => step?.conclusion === 'failure'));
const onlyInfraSteps = (job) => {
  const failed = (Array.isArray(job?.steps) ? job.steps : []).filter((step) => step?.conclusion === 'failure');
  return failed.length > 0 && failed.every((step) => INFRA_STEP.test(String(step?.name || '')));
};

/** A repo-relative test path, or null when the printed path is not a plain relative one. */
export function repoRelativeTestPath(printed, jobName) {
  let path = String(printed || '').replace(/\\/g, '/');
  const anchored = /\/(server|client)\/(.+)$/.exec(path);
  if (anchored) path = `${anchored[1]}/${anchored[2]}`;
  // `../scripts/x.test.js` printed from the server workspace is already repo-relative once the climb is dropped.
  const climbed = path.startsWith('../');
  path = path.replace(/^(?:\.\.\/|\.\/)/, '');
  if (path.startsWith('/') || path.split('/').includes('..') || !SAFE_PATH.test(path)) return null;
  if (/^(server|client)\//.test(path) || (climbed && /^(scripts|lib|autofixer|browser|docs)\//.test(path))) return path;
  // Vitest prints paths relative to its workspace; the job name says which one ran.
  const workspace = /client/i.test(jobName) ? 'client' : /server/i.test(jobName) ? 'server' : null;
  return workspace ? `${workspace}/${path}` : path;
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

/**
 * The failing tests in one job's log, grouped by file.
 * @returns {Map<string, Array<{name: string, message: string}>>}
 */
export function extractFailingTests(log, jobName) {
  const found = new Map();
  const lines = String(log || '').split('\n', MAX_LOG_LINES);
  for (let index = 0; index < lines.length; index += 1) {
    const text = stripVTControlCharacters(lines[index]).replace(TIMESTAMP_PREFIX, '').trim();
    const match = FAIL_LINE.exec(text);
    if (!match) continue;
    const file = repoRelativeTestPath(match[1], jobName);
    if (!file) continue;
    const name = sanitizeLogText(match[2], MAX_NAME_CHARS);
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
    if (!entries.some((entry) => entry.name === name)) entries.push({ name, message });
    found.set(file, entries);
  }
  return found;
}

function renderTests(tests) {
  const shown = tests.slice(0, MAX_NAMES_PER_FILE).map(({ name, message }) => {
    const label = name ? codeSpan(name) : '(file-level failure)';
    return message ? `- ${label}: ${codeSpan(message)}` : `- ${label}`;
  });
  if (tests.length > shown.length) shown.push(`- and ${tests.length - shown.length} more`);
  return shown.join('\n');
}

export function buildFlakyIssueBody({ file, tests, runUrl, runAttempt }) {
  return [
    `\`${file}\` failed on the first attempt of a \`main\` CI run and passed on the automatic re-run (attempt ${runAttempt}), so it is flaky on hosted CI.`,
    '',
    `Run: ${runUrl}`,
    '',
    'Failing tests (first attempt):',
    renderTests(tests),
    '',
    'Verify any fix in hosted CI, or by running the file alone on an idle host: a run on a loaded machine proves nothing about this failure.',
    '',
    'Each further flake of this file adds a comment here.',
  ].join('\n');
}

export const buildFlakyComment = ({ tests, runUrl, runAttempt }) => [
  `Flaked again: first attempt failed, attempt ${runAttempt} passed.`,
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

/** Failing tests per file from the first attempt's non-infrastructure failed jobs; null when unreadable. */
async function readFirstAttemptFailures(fetchImpl, target, runId, logger) {
  const body = await githubJson(fetchImpl, `${target.repoPath}/actions/runs/${runId}/attempts/1/jobs?per_page=${PAGE_SIZE}`, target.token, { timeoutMs: TIMEOUT_MS, logger });
  if (!Array.isArray(body?.jobs)) return null;
  const files = new Map();
  for (const job of body.jobs) {
    if (!isFailingJob(job) || onlyInfraSteps(job) || !Number.isSafeInteger(job.id)) continue;
    let log;
    try {
      const response = await githubRequest(fetchImpl, `${target.repoPath}/actions/jobs/${job.id}/logs`, target.token, { timeoutMs: TIMEOUT_MS });
      if (!isSuccess(response)) return null;
      log = await response.text();
    } catch (error) {
      logger.error?.(`⚠️ Flaky-test recorder could not read a job log: ${error?.message || 'network request failed'}`);
      return null;
    }
    for (const [file, tests] of extractFailingTests(log, String(job.name || ''))) {
      const merged = files.get(file) || [];
      for (const test of tests) if (!merged.some((entry) => entry.name === test.name)) merged.push(test);
      files.set(file, merged);
    }
  }
  return files;
}

/**
 * Create or comment on one tracking issue per flaky file. Idempotent: an issue or comment that
 * already names this run is left alone, so a re-triggered workflow adds nothing.
 *
 * @returns {Promise<{ok: boolean, created: string[], commented: string[], unfiled: string[], summary: string}>}
 */
export async function recordFlakyTests({ fetchImpl, target, runId, runAttempt, runUrl, logger = console }) {
  const result = { ok: true, created: [], commented: [], unfiled: [], summary: '' };
  const failures = await readFirstAttemptFailures(fetchImpl, target, runId, logger);
  if (failures === null) {
    logger.error?.('⚠️ Flaky-test recorder could not read the first attempt logs.');
    return { ...result, ok: false, summary: 'Flaky tests were not recorded: the first attempt logs could not be read.' };
  }
  if (!failures.size) {
    logger.log('⏭️ Flaky-test recorder: no test failures in the first attempt (capacity, registry or container-start failures are not recorded).');
    return result;
  }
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
      if (await post(fetchImpl, target, logger, `/issues/${existing.number}/comments`, { body: buildFlakyComment({ tests, runUrl, runAttempt }) })) result.commented.push(file);
      else result.ok = false;
      continue;
    }
    if (result.created.length >= MAX_CREATED_PER_RUN) { result.unfiled.push(file); continue; }
    const created = await post(fetchImpl, target, logger, '/issues', {
      title: `${FLAKY_TITLE_PREFIX}${file}`,
      body: buildFlakyIssueBody({ file, tests, runUrl, runAttempt }),
      labels: FLAKY_LABELS,
    });
    if (created) result.created.push(file);
    else result.ok = false;
  }
  const dropped = failures.size - MAX_FILES_PER_RUN;
  if (dropped > 0) result.summary = `${dropped} more failing file(s) beyond the ${MAX_FILES_PER_RUN}-file cap were not examined.`;
  if (result.unfiled.length) {
    const list = result.unfiled.map((file) => `- ${codeSpan(file)}`).join('\n');
    result.summary = `${result.summary ? `${result.summary}\n\n` : ''}Flaky files not filed (per-run cap of ${MAX_CREATED_PER_RUN} new issues):\n${list}`;
  }
  logger.log(`📋 Flaky-test recorder: ${result.created.length} created, ${result.commented.length} commented, ${result.unfiled.length} left unfiled.`);
  return result;
}
