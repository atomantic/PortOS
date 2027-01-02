/**
 * Check an issue other people wrote before an agent works on it.
 *
 * Claim agents run with permission prompts off, so the title, body and every comment go through the
 * abuse guard and the security-model assessment that external issue intake uses. A held issue is shown
 * to the operator, who can allow it. The decision is stored on the local app record by finding key,
 * which covers the exact text, so a changed discussion is asked about again.
 */

import { ServerError } from '../lib/errorHandler.js';
import { createBoundedStateMap } from '../lib/boundedStateMap.js';
import { flattenSlurpedPages } from '../lib/issueClaimEvidence.js';
import { safeJSONParse, sha256Text } from '../lib/fileUtils.js';
import { heldFindings, screeningFinding } from '../lib/upstreamRepoChecks.js';
import { getAppById } from './apps.js';
import { isPortosClaimMarker } from './upstreamIssueClaim.js';

export const UPSTREAM_SCREEN_HELD = 'UPSTREAM_SCREEN_HELD';
export const UPSTREAM_SCREEN_UNAVAILABLE = 'UPSTREAM_SCREEN_UNAVAILABLE';

export const holdError = (message, context) => new ServerError(message, { status: 409, code: UPSTREAM_SCREEN_HELD, context });
export const unavailableError = (what, error) => new ServerError(`PortOS could not check the ${what}: ${error.message}`, { status: 503, code: UPSTREAM_SCREEN_UNAVAILABLE });

// Conditions of this one issue. Any other failure would meet every issue, so a scheduled scan stops there.
const ISSUE_SPECIFIC_CODES = new Set(['security-model-uncertain', 'untrusted-content-too-large', 'untrusted-content-context-too-small']);

const results = createBoundedStateMap({ maxSize: 500 });

/** Comments by author and text, without PortOS's own claim markers. */
const readableComments = comments => comments.filter(({ body }) => !isPortosClaimMarker(body)).map(({ user, body }) => ({ author: user?.login ?? null, body }));

/** Everything in the issue a claim agent can read. */
const issueEvidence = ({ issue, comments }) => JSON.stringify({
  title: issue.title ?? '', author: issue.user?.login ?? null, body: issue.body ?? '', comments: readableComments(comments),
});

/** The discussion that was checked, for an agent that works from this copy instead of the live issue. */
export const checkedDiscussion = ({ issue, comments }) => ({
  title: issue.title ?? '', body: issue.body ?? '', state: issue.state ?? null,
  labels: (issue.labels || []).map(label => label?.name ?? label), comments: readableComments(comments),
});

/**
 * Refuse when the issue text did not pass the checks and the operator has not allowed it.
 * `guardOptional` lets an install that never set up the abuse guard continue on the deterministic
 * rules, which ran and passed. An installed guard that fails to run always refuses.
 */
export async function assertIssueClear({ app, issue, comments, guardOptional = false, readAllowed = async () => (await getAppById(app.id))?.upstreamAllowedFindings }) {
  const content = issueEvidence({ issue, comments });
  const cacheKey = sha256Text(content);
  let result = results.get(cacheKey);
  if (!result) {
    const { screenUntrustedContent } = await import('./untrustedContent.js');
    const screened = await screenUntrustedContent({ content, source: 'github-issue' });
    const passed = screened.ok === true && screened.safe === true;
    const settled = passed || screened.screening?.ok === true || ISSUE_SPECIFIC_CODES.has(screened.code);
    result = {
      passed, settled, code: screened.code || 'untrusted-content-screening-failed', message: screened.message,
      guardMissing: screened.screening?.layers?.classifier === 'not-installed',
    };
    if (settled) results.set(cacheKey, result);
  }
  if (result.passed) return;
  if (guardOptional && result.guardMissing) {
    console.log(`🛡️ Issue #${issue.number} got only the basic text rules: the Abuse Guard is not set up on this machine`);
    return;
  }
  const finding = screeningFinding('hold', result.code, `Issue #${issue.number}`, result.message, content);
  if (!heldFindings([finding], await readAllowed()).length) return;
  throw holdError(`Issue #${issue.number} needs your review before an agent works on it: ${result.message} Claim it from the app's Issues tab to review it.`,
    { scope: result.settled ? 'issue' : 'guard', findings: [finding] });
}

const parse = (raw, valid) => {
  const value = safeJSONParse(raw, null, { logError: false });
  if (!valid(value)) throw new Error('The issue could not be read.');
  return value;
};
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

async function readDiscussion({ tracker, host, fullName, issueNumber, run }) {
  if (tracker === 'gitlab') {
    const path = `projects/:id/issues/${issueNumber}`;
    const issue = parse(await run(['api', path]), isObject);
    const notes = flattenSlurpedPages(parse(await run(['api', '--paginate', `${path}/notes?per_page=100`]), Array.isArray));
    const login = author => ({ login: author?.username });
    return {
      issue: { number: Number(issueNumber), title: issue.title, body: issue.description, user: login(issue.author), state: issue.state === 'opened' ? 'open' : issue.state, labels: issue.labels },
      comments: notes.filter(note => note?.system !== true).map(note => ({ user: login(note?.author), body: note?.body })),
    };
  }
  const path = `repos/${fullName}/issues/${issueNumber}`;
  const issue = parse(await run(['api', '--hostname', host, path]), isObject);
  const comments = flattenSlurpedPages(parse(await run(['api', '--hostname', host, '--paginate', '--slurp', `${path}/comments?per_page=100`]), Array.isArray));
  return { issue, comments };
}

/**
 * The check for an app whose issues are its own tracker's: refuse unless the connected forge account
 * filed the issue, or the whole discussion passes. An unknown account or author is treated as someone
 * else. `run` executes the tracker's CLI and resolves its stdout.
 * @returns {Promise<object|null>} the exact discussion that was checked (`checkedDiscussion`), or null
 *   when the connected account filed the issue
 */
export async function assertOthersIssueClear({ account, author, ...source }) {
  if (account && typeof author === 'string' && author.toLowerCase() === account.toLowerCase()) return null;
  const discussion = await readDiscussion(source).catch(error => { throw unavailableError('issue', error); });
  await assertIssueClear({ ...source, ...discussion, guardOptional: true });
  return checkedDiscussion(discussion);
}

export const __resetIssueScreening = () => results.clear();
