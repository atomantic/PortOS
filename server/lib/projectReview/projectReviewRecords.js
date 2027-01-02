/**
 * Pure record transforms for director reviews of Film and Music Video projects: start, report, finding decisions and settling.
 *
 * A director review is one agent run over a whole project, kept on the
 * project's own record (`directorReviews`, newest first). A `review` run
 * reports findings for the director to accept, dismiss or hand to an agent; an
 * `action` run makes the edits itself and reports what it changed. A run's
 * `scope` (projectReviewScope.js) can narrow it to the project's code. A
 * review with `origin: 'session'` had no run: a session the director was
 * already in filed it finished. Every transform takes the stored list and
 * returns a new one, so the owning store applies it under its own write
 * serialization.
 *
 * Peer sync: `directorReviews` is an additive field on the whole-record
 * project body. An older peer stores it verbatim, and shows a finding whose
 * edit type it does not know without Accept, so no schema bump is needed.
 * Retention keeps the newest `MAX_DIRECTOR_REVIEWS` runs on the whole project,
 * `MAX_CODE_REVIEWS` on its code and `MAX_SESSION_REVIEWS` filed by sessions,
 * and never drops one that is still open.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../errorHandler.js';
import { blockingReview, isOpenReview } from './projectReviewScope.js';

export const DIRECTOR_REVIEW_MODES = Object.freeze(['review', 'action']);
export const DIRECTOR_REVIEW_KINDS = Object.freeze(['music-video', 'film']);
export const FINDING_AREAS = Object.freeze([
  'story', 'script', 'shots', 'pacing', 'edit', 'camera', 'performance', 'continuity', 'visual', 'sound', 'titles', 'prompts', 'code', 'workflow',
]);
export const FINDING_SEVERITIES = Object.freeze(['high', 'medium', 'low']);
// Edits PortOS applies itself when the director accepts a finding. Anything
// else (a render, a recut, a larger code change) goes to an agent the director approves.
export const DIRECT_EDIT_TYPES = Object.freeze({
  'music-video': ['shot-text', 'retime-shot', 'remove-shot', 'reorder-shots', 'code-replace'],
  film: ['script-replace', 'shot-settings'],
});
export const SHOT_TEXT_FIELDS = Object.freeze(['prompt', 'framePrompt', 'endFramePrompt', 'visualIntent', 'label']);

export const MAX_DIRECTOR_REVIEWS = 6;
// Asked for one shot at a time, so they get room of their own.
export const MAX_CODE_REVIEWS = 24;
// A talkative session must not push out a review the director asked for.
export const MAX_SESSION_REVIEWS = 6;
export const MAX_REVIEW_FINDINGS = 30;
export const MAX_REVIEW_CHANGES = 40;
export const MAX_REVIEW_LINKS = 20;

// A run whose agent stopped without reporting can still take its report from a
// retried agent; a canceled or reported run cannot.
const isRetryable = (review) => review?.status === 'failed' && review.failure === 'agent';

const reviewError = (status, code, message) => new ServerError(message, { status, code });

/** The stored list, tolerating a record that has none. */
export const directorReviews = (record) => (Array.isArray(record?.directorReviews) ? record.directorReviews : []);

function findReview(list, reviewId) {
  const review = list.find((entry) => entry.id === reviewId);
  if (!review) throw reviewError(404, 'NOT_FOUND', 'Review not found');
  return review;
}

const replaceReview = (list, next) => list.map((entry) => (entry.id === next.id ? next : entry));

// Newest first; drop the oldest settled runs past each cap, never an open one.
function retain(list) {
  const room = { project: MAX_DIRECTOR_REVIEWS, code: MAX_CODE_REVIEWS, session: MAX_SESSION_REVIEWS };
  const group = (review) => (review.origin === 'session' ? 'session' : review.scope ? 'code' : 'project');
  for (const review of list) if (isOpenReview(review)) room[group(review)] -= 1;
  return list.filter((review) => isOpenReview(review) || room[group(review)]-- > 0);
}

const newReview = ({ id, mode, now, providerId = '', model = '', effort = '', note = '', ...more }) => ({
  id,
  mode,
  status: 'queued',
  createdAt: now,
  updatedAt: now,
  providerId,
  model,
  effort,
  note,
  taskId: null,
  ...more,
  prompt: '',
  summary: '',
  findings: [],
  changes: [],
  links: [],
});

/**
 * Add a queued run to the front of `list`. `findingIds` with `sourceReviewId`
 * limits an action run to findings of an earlier review, in that review's
 * scope, and marks them queued. Returns `{ list, review }`.
 */
export function startReviewOnList(list, input, { now = new Date().toISOString(), id = `prv-${randomUUID()}` } = {}) {
  const { mode, providerId, model, effort, note, sourceReviewId = null, findingIds = null } = input;
  if (!DIRECTOR_REVIEW_MODES.includes(mode)) throw reviewError(400, 'VALIDATION_ERROR', `Unknown review mode: ${mode}`);
  let scope = input.scope || null;
  if (!sourceReviewId && blockingReview(list, mode, scope)) {
    throw reviewError(409, 'DIRECTOR_REVIEW_RUNNING', mode === 'review'
      ? `A review of this ${scope ? 'code' : 'project'} is already running. Wait for its report or cancel it.`
      : 'An agent is already working on this project. Wait for it to finish or cancel it.');
  }
  let next = list;
  if (sourceReviewId) {
    if (mode !== 'action') throw reviewError(400, 'VALIDATION_ERROR', 'Only an action run can apply findings');
    const source = findReview(list, sourceReviewId);
    scope = source.scope || null;
    const ids = new Set(findingIds || []);
    const picked = (source.findings || []).filter((finding) => ids.has(finding.id));
    if (!picked.length || picked.length !== ids.size) throw reviewError(400, 'VALIDATION_ERROR', 'Pick findings from this review');
    const busy = picked.find((finding) => finding.status !== 'open');
    if (busy) throw reviewError(409, 'FINDING_NOT_OPEN', `Finding "${busy.title}" is already ${busy.status}`);
    next = replaceReview(list, {
      ...source,
      updatedAt: now,
      findings: source.findings.map((finding) => (ids.has(finding.id) ? { ...finding, status: 'queued', actionReviewId: id } : finding)),
    });
  }
  const review = newReview({
    id, mode, now, providerId, model, effort, note,
    ...(scope ? { scope } : {}),
    ...(sourceReviewId ? { sourceReviewId, findingIds: [...findingIds] } : {}),
  });
  return { list: retain([review, ...next]), review };
}

/** Add a finished review that a session outside any run filed. Returns `{ list, review }`. */
export function addSessionReview(list, report, { now = new Date().toISOString(), id = `prv-${randomUUID()}` } = {}) {
  const filed = recordReviewReport([newReview({ id, mode: 'review', now, origin: 'session' }), ...list], id, report, { now });
  return { ...filed, list: retain(filed.list) };
}

/** Record the exact prompt and the CoS task that runs it. */
export function attachReviewTask(list, reviewId, { taskId, prompt }, { now = new Date().toISOString() } = {}) {
  const review = findReview(list, reviewId);
  const next = { ...review, taskId, prompt, updatedAt: now };
  return { list: replaceReview(list, next), review: next };
}

/**
 * The agent's process started: queued → running, recording its agent id. A run
 * that failed because its agent stopped comes back when Chief of Staff retries
 * the same task. A stopping run only records the id, so it can be stopped.
 */
export function markReviewRunning(list, reviewId, { now = new Date().toISOString(), agentId = null } = {}) {
  const review = list.find((entry) => entry.id === reviewId);
  if (review?.status === 'stopping' && agentId && review.agentId !== agentId) {
    const next = { ...review, agentId, updatedAt: now };
    return { list: replaceReview(list, next), review: next, changed: true };
  }
  if (!review || !(review.status === 'queued' || isRetryable(review))) return { list, review: review || null, changed: false };
  const { error: _error, settledAt: _settledAt, ...rest } = review;
  const next = { ...rest, status: 'running', updatedAt: now, ...(agentId ? { agentId } : {}) };
  return { list: replaceReview(list, next), review: next, changed: true };
}

/**
 * The director canceled an open run: queued or running → stopping. The run
 * stays open (no second run of its mode, its findings stay queued) until the
 * agent is confirmed gone and `settleReview` closes it as canceled. Asking
 * again while stopping returns it unchanged, so the caller can re-check.
 */
export function requestReviewStop(list, reviewId, { now = new Date().toISOString() } = {}) {
  const review = findReview(list, reviewId);
  if (review.status === 'stopping') return { list, review, changed: false };
  if (!isOpenReview(review)) throw reviewError(409, 'DIRECTOR_REVIEW_CLOSED', `This review is already ${review.status}`);
  const next = { ...review, status: 'stopping', updatedAt: now };
  return { list: replaceReview(list, next), review: next, changed: true };
}

// Findings of the source review that an action run was handed go back to open
// (`results` absent) or take the run's per-finding result.
function settleSourceFindings(list, run, results, now) {
  if (!run.sourceReviewId) return list;
  const source = list.find((entry) => entry.id === run.sourceReviewId);
  if (!source) return list;
  const byId = new Map((results || []).map((result) => [result.id, result]));
  const findings = source.findings.map((finding) => {
    if (finding.actionReviewId !== run.id) return finding;
    // A report settles what the run was handed, including findings a failed
    // attempt released before Chief of Staff retried it.
    if (finding.status !== 'queued' && !(results && finding.status === 'open')) return finding;
    const result = byId.get(finding.id);
    if (!result) return { ...finding, status: 'open' };
    return { ...finding, status: result.status, ...(result.note ? { resolution: result.note } : {}) };
  });
  return replaceReview(list, { ...source, findings, updatedAt: now });
}

/**
 * Store the agent's report on an open run. Finding ids are assigned here, so
 * the agent cannot collide with or overwrite another review's findings.
 */
export function recordReviewReport(list, reviewId, report, { now = new Date().toISOString() } = {}) {
  const review = findReview(list, reviewId);
  if (review.status === 'stopping' || (!isOpenReview(review) && !isRetryable(review))) {
    throw reviewError(409, 'DIRECTOR_REVIEW_CLOSED', `This review is ${review.status === 'stopping' ? 'canceled' : review.status}; it no longer takes a report`);
  }
  if (review.mode === 'review' && !report.findings?.length && !report.summary) {
    throw reviewError(400, 'VALIDATION_ERROR', 'A review report needs a summary or findings');
  }
  const findings = review.mode === 'review'
    ? (report.findings || []).slice(0, MAX_REVIEW_FINDINGS).map((finding, index) => ({ ...finding, id: `f${index + 1}`, status: 'open' }))
    : [];
  const { error: _error, failure: _failure, ...rest } = review;
  const next = {
    ...rest,
    status: 'reported',
    updatedAt: now,
    settledAt: now,
    summary: report.summary || '',
    findings,
    changes: (report.changes || []).slice(0, MAX_REVIEW_CHANGES),
    links: (report.links || []).slice(0, MAX_REVIEW_LINKS),
  };
  return { list: settleSourceFindings(replaceReview(list, next), next, report.findingResults, now), review: next };
}

/**
 * Close an open run as failed or canceled; a settled run is returned unchanged.
 * `failure: 'agent'` marks a failure a retried agent may still recover.
 */
export function settleReview(list, reviewId, { status, error = '', failure = null }, { now = new Date().toISOString() } = {}) {
  const review = list.find((entry) => entry.id === reviewId);
  if (!review || !isOpenReview(review)) return { list, review: review || null, changed: false };
  const next = {
    ...review, status, updatedAt: now, settledAt: now,
    ...(error ? { error: String(error).slice(0, 300) } : {}),
    ...(failure ? { failure } : {}),
  };
  return { list: settleSourceFindings(replaceReview(list, next), next, null, now), review: next, changed: true };
}

/** The finding, after checking the director may decide it now. */
export function decidableFinding(list, reviewId, findingId) {
  const review = findReview(list, reviewId);
  const finding = (review.findings || []).find((entry) => entry.id === findingId);
  if (!finding) throw reviewError(404, 'NOT_FOUND', 'Finding not found');
  return { review, finding };
}

/**
 * Set a finding's status: `applied` after its edit landed, `dismissed`, or
 * back to `open` (undo a dismissal). A queued finding belongs to its agent run.
 */
export function setFindingStatus(list, reviewId, findingId, status, { now = new Date().toISOString(), resolution = '' } = {}) {
  const { review, finding } = decidableFinding(list, reviewId, findingId);
  if (finding.status === 'queued') throw reviewError(409, 'FINDING_NOT_OPEN', 'An agent is working on this finding');
  if (status === 'open' && finding.status !== 'dismissed') throw reviewError(409, 'FINDING_NOT_OPEN', 'Only a dismissed finding can be reopened');
  if (status !== 'open' && finding.status !== 'open') throw reviewError(409, 'FINDING_NOT_OPEN', `This finding is already ${finding.status}`);
  const updated = { ...finding, status, ...(resolution ? { resolution } : {}) };
  const next = { ...review, updatedAt: now, findings: review.findings.map((entry) => (entry.id === findingId ? updated : entry)) };
  return { list: replaceReview(list, next), review: next, finding: updated };
}

/** `text` with an accepted edit's passage replaced, which must still be in it exactly once. `where` names the text for the director. */
export function replaceOnce(text, { find, replace }, where) {
  const matches = text.split(find).length - 1;
  if (matches === 0) throw reviewError(409, 'DIRECTOR_REVIEW_EDIT_STALE', `The text this edit replaces is no longer in ${where}. Edit it by hand or hand it to an agent.`);
  if (matches > 1) throw reviewError(409, 'DIRECTOR_REVIEW_EDIT_AMBIGUOUS', `The text this edit replaces appears more than once in ${where}. Edit it by hand or hand it to an agent.`);
  return text.replace(find, () => replace);
}

/** Where an open run's task belongs, for the completion listener. */
export const reviewForTask = (list, taskId) => list.find((entry) => entry.taskId === taskId) || null;
