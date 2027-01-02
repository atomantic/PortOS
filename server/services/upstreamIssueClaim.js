/** Server-owned upstream claim markers. Comments are public, bounded statements
 * of intention, never instructions or authority supplied by issue content. */
import { randomUUID } from 'node:crypto';
import { IN_PROGRESS_LABEL } from '../lib/dispatchLabels.js';
import { ServerError } from '../lib/errorHandler.js';
import { repoIssueUrlBase } from '../lib/workTracker.js';

const ACTIVE = 'I am working on a pull request for this issue now.';
const RELEASED = 'I am no longer actively working on a pull request for this issue.';
const marker = (nonce, status) => `<!-- portos-claim:v1:${nonce}:${status} -->`;
const activeBody = nonce => `${ACTIVE}\n\n${marker(nonce, 'active')}`;
const ACTIVE_PATTERN = /^I am working on a pull request for this issue now\.\n\n<!-- portos-claim:v1:[a-f0-9-]{36}:active -->$/;
const SETTLED_PATTERN = /^(?:I am no longer actively working on a pull request for this issue\.|I submitted a pull request for this issue: https:\/\/[^\s]+\/pull\/\d+)\n\n<!-- portos-claim:v1:[a-f0-9-]{36}:(?:released|submitted) -->$/;
const RELEASED_PATTERN = /^I am no longer actively working on a pull request for this issue\.\n\n<!-- portos-claim:v1:[a-f0-9-]{36}:released -->$/;
const humanClaim = /\b(?:i(?:['’]m| am| will|['’]ll) (?:already )?(?:working on|work on|take|claim|tackle|fix|implement)|i (?:have started|started) working|(?:working on|claiming) this issue|(?:please )?assign (?:this (?:issue )?to )?me)\b/i;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const numeric = n => Number.isSafeInteger(n) && n > 0;
const hold = message => new ServerError(message, { status: 409, code: 'ISSUE_IN_FLIGHT' });
const unavailable = () => new ServerError('Could not verify the upstream claim and authenticated forge account', { status: 502, code: 'UPSTREAM_CLAIM_UNAVAILABLE' });

function client(target, run) {
  const get = async (endpoint, args = []) => JSON.parse(await run(['api', '--hostname', target.apiHost, ...args, endpoint]));
  const write = (endpoint, method, ...fields) => get(endpoint, ['--method', method, ...fields.flatMap(field => ['-f', field])]);
  return { get, write };
}

async function readState(target, issueNumber, run) {
  if (target?.contributionMode !== 'upstream' || !numeric(target.repositoryId) || !numeric(Number(issueNumber))) throw unavailable();
  const api = client(target, run);
  const root = `repos/${target.fullName}`;
  const path = `${root}/issues/${issueNumber}`;
  const [repo, actor, issue, pages] = await Promise.all([
    api.get(root), api.get('user'), api.get(path),
    api.get(`${path}/comments?per_page=100`, ['--paginate', '--slurp']),
  ]).catch(() => { throw unavailable(); });
  if (repo?.id !== target.repositoryId || !same(repo.full_name, target.fullName)
    || !numeric(actor?.id) || typeof actor.login !== 'string' || !actor.login
    || issue?.number !== Number(issueNumber) || !numeric(issue.id) || issue.pull_request
    || issue.html_url !== `${repoIssueUrlBase(target)}/${issueNumber}`
    || typeof issue.url !== 'string' || !['open', 'closed'].includes(issue.state)
    || !Array.isArray(issue.labels) || issue.labels.some(label => typeof label?.name !== 'string')
    || !Array.isArray(issue.assignees) || issue.assignees.some(person => !numeric(person?.id))
    || !Array.isArray(pages) || !pages.every(Array.isArray)) throw unavailable();
  const comments = pages.flat();
  if (comments.some(row => !numeric(row?.id) || row.issue_url !== issue.url
    || !numeric(row.user?.id) || typeof row.body !== 'string')
    || new Set(comments.map(row => row.id)).size !== comments.length) throw unavailable();
  const permissions = repo.permissions;
  // Verify repository permission evidence without granting mutation authority.
  if (!permissions || typeof permissions.push !== 'boolean') throw unavailable();
  return { api, root, path, actor, issue, comments };
}

/** A PortOS claim marker whose whole text is fixed, so it carries nothing a reader could be told. */
export const isPortosClaimMarker = body => typeof body === 'string' && (ACTIVE_PATTERN.test(body) || RELEASED_PATTERN.test(body));

// Advisory listing evidence only: a bounded gh list may omit older comments,
// whereas launch admission always reads the complete paginated issue discussion.
export function isUpstreamClaimComment(row) {
  const body = row?.body;
  return typeof body === 'string' && (ACTIVE_PATTERN.test(body)
    || (row.user?.type !== 'Bot' && row.author?.is_bot !== true && !SETTLED_PATTERN.test(body) && humanClaim.test(body)));
}

function assertAvailable(state, ownId = null) {
  if (state.issue.state !== 'open' || state.issue.labels.some(label => label.name.toLowerCase() === IN_PROGRESS_LABEL)
    || state.issue.assignees.some(person => person.id !== state.actor.id)) throw hold('Upstream issue is already claimed or closed');
  for (const row of state.comments) {
    if (row.id === ownId) continue;
    // An exact active declaration from any account is a conflicting claim,
    // not proof that this installation owns it. Ordinary human statements of
    // intent also defer work; other text is never interpreted as a command.
    if (isUpstreamClaimComment(row)) {
      throw hold('Upstream issue has an existing contributor claim comment');
    }
  }
}

export async function verifyUpstreamIssueAvailable(target, issueNumber, run) {
  const state = await readState(target, issueNumber, run);
  assertAvailable(state);
  return { issue: state.issue, comments: state.comments };
}

/** The live issue and its complete discussion, for a run that reads the issue without claiming it. */
export async function readUpstreamIssueDiscussion(target, issueNumber, run) {
  const { issue, comments } = await readState(target, issueNumber, run);
  return { issue, comments };
}

const matching = (state, receipt) => state.comments.filter(row => row.user.id === receipt.actorId
  && same(row.user.login, receipt.actorLogin) && row.body === activeBody(receipt.nonce));

/** Persist the random public marker identity before creation. An ambiguous
 * response can be recovered by exact author/body/issue rather than reposting. */
export async function acquireUpstreamIssueClaim(target, issueNumber, run, persist) {
  const state = await readState(target, issueNumber, run);
  assertAvailable(state);
  const receipt = {
    repoSpec: target.repoSpec, repositoryId: target.repositoryId,
    issueNumber: Number(issueNumber), issueId: state.issue.id,
    actorId: state.actor.id, actorLogin: state.actor.login,
    nonce: randomUUID(), kind: 'comment',
  };
  await persist(receipt);
  // Upstream contribution authority is comment-only, even for a maintainer.
  const posted = await state.api.write(`${state.path}/comments`, 'POST', `body=${activeBody(receipt.nonce)}`).catch(() => null);
  const current = await readState(target, issueNumber, run);
  const own = matching(current, receipt);
  if (current.actor.id !== receipt.actorId || current.issue.id !== receipt.issueId || own.length !== 1
    || (posted && posted.id !== own[0].id)) throw unavailable();
  // A racing installation may have posted after our initial read. The forge's
  // monotonically assigned comment ID orders concurrent claims. Only the first
  // may begin, and a loser releases its own exact marker.
  const earlier = current.comments.filter(row => row.id < own[0].id || !ACTIVE_PATTERN.test(row.body));
  assertAvailable({ ...current, comments: earlier }, own[0].id);
  const verifiedReceipt = { ...receipt, commentId: own[0].id, verified: true };
  await persist(verifiedReceipt);
  return verifiedReceipt;
}

/** Idempotently settle only the exact marker belonging to this authenticated run.
 * An absent/changed marker never authorizes a replacement write. */
export async function settleUpstreamIssueClaim(target, receipt, run, prUrl = null) {
  if (!receipt || receipt.repositoryId !== target.repositoryId || !same(receipt.repoSpec, target.repoSpec)
    || !numeric(receipt.issueNumber) || !numeric(receipt.issueId) || !numeric(receipt.actorId)) throw unavailable();
  const state = await readState(target, receipt.issueNumber, run);
  if (state.actor.id !== receipt.actorId || !same(state.actor.login, receipt.actorLogin) || state.issue.id !== receipt.issueId) throw unavailable();
  if (receipt.kind !== 'comment' || !/^[a-f0-9-]{36}$/.test(receipt.nonce)) throw unavailable();
  const prPrefix = `${repoIssueUrlBase(target).replace(/\/issues$/, '')}/pull/`;
  if (prUrl && (typeof prUrl !== 'string' || !prUrl.startsWith(prPrefix)
    || !/^\d+$/.test(prUrl.slice(prPrefix.length)))) throw unavailable();
  const text = prUrl ? `I submitted a pull request for this issue: ${prUrl}` : RELEASED;
  const status = prUrl ? 'submitted' : 'released';
  const body = `${text}\n\n${marker(receipt.nonce, status)}`;
  const own = matching(state, receipt);
  if (!own.length && state.comments.some(row => row.user.id === receipt.actorId && row.body === body)) return;
  // An empty read after an attempted POST is not proof that the write never
  // landed. Hold the intent for readback rather than falsely declaring release.
  if (own.length !== 1 || (receipt.commentId && receipt.commentId !== own[0].id)) throw unavailable();
  const id = own[0].id;
  await state.api.write(`${state.root}/issues/comments/${id}`, 'PATCH', `body=${body}`);
  const after = await readState(target, receipt.issueNumber, run);
  if (!after.comments.some(row => row.id === id && row.user.id === receipt.actorId && row.body === body)) throw unavailable();
}
