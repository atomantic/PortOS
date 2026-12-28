/**
 * Music Video — server-owned production run (#9066): pure record transforms.
 *
 * A production run is an install-local checkpoint on the project
 * (`project.productionRuns[]`) that exists only because the director pressed
 * Start with:
 *
 *   - a free-text `directive` (steers the plan when the board is empty);
 *   - an allowlist `pool` of image/video `{ kind, mode, model }` routes — the
 *     only routes any step may dispatch to (re-checked at dispatch, see
 *     productionPool.js; there is never a silent fallback to another route);
 *   - `limits`: `maxGenerations` (paid scene-generation jobs, including the
 *     review's revisions), `maxReviewAttempts` (reviewer calls on the
 *     continuous excerpt) and an optional `spendCapUsd`, accepted only when
 *     every metered route in the pool has a known price.
 *
 * The run records a `basis` — a checksum of the creative setup (concept,
 * visual spec, treatment brief, automation brief, audio analysis, pacing,
 * composition) — at Start. Any later change halts the run `needs-replan`;
 * only an explicit resume that accepts the new basis continues.
 *
 * Every dispatch is a STEP with a stable key, reserved (and charged) in one
 * serialized write BEFORE the job is enqueued, then linked to its job id.
 * The queue (not the record) is the in-flight truth: a scene with a live job
 * for its slot — ours or the director's — is never dispatched again, so a
 * lost write between enqueue and link cannot cause a duplicate job. A step
 * settles exactly once (duplicate completion events are no-ops), and only a
 * step whose job provably never reached the queue is refunded.
 *
 * `processId` pins a running run to the server process that started or
 * resumed it: after a restart the checkpoint loads, completion events of
 * already-queued jobs still settle their steps, but nothing is dispatched
 * until the director explicitly resumes.
 *
 * Peer sync: `productionRuns` is WIRE-LOCAL (lib/syncWire.js) — the pool names
 * this install's providers, and a peer must never execute another machine's
 * run. `mergeProjectRecord` restores the local runs over a newer remote copy.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { canonicalSnapshotChecksum } from '../../../lib/snapshotChecksum.js';
import { isNonBlankStr, trimTo } from '../../../lib/textUtils.js';
import { codeFirstProductionAssets, normalizeMusicVideoProductionPolicy } from '../../../lib/musicVideo/musicVideoMediumPlan.js';
import { projectAutoReviews } from './autoReview.js';
import { projectRevisions } from '../revision.js';
import {
  pilotAcceptable,
  pilotInputBasis,
  selectProductionPilots,
  stalePilotSlot,
} from './productionPilot.js';
import { songTakeRef } from '../../../lib/musicVideo/musicVideoSongSource.js';

const PRODUCTION_LIMIT_BOUNDS = Object.freeze({
  maxGenerations: Object.freeze({ min: 1, max: 500 }),
  maxReviewAttempts: Object.freeze({ min: 1, max: 10 }),
  spendCapUsd: Object.freeze({ min: 0, max: 100000 }),
});
const PRODUCTION_DIRECTIVE_MAX = 4000;
const PRODUCTION_POOL_MAX = 12;
const PRODUCTION_STATUSES = Object.freeze([
  'running', 'stopped', 'limit-reached', 'blocked', 'needs-replan', 'awaiting-video', 'completed', 'needs-human', 'failed', 'canceled',
]);
// `awaiting-video`: a stills-only run (`stopBefore: 'clips'`) made every frame; Resume goes on to the clips.
const RESUMABLE = new Set(['running', 'stopped', 'limit-reached', 'blocked', 'needs-replan', 'awaiting-video']);
const STOP_BEFORE = new Set(['clips']);
/** Statuses Resume accepts. */
export const PRODUCTION_RESUMABLE_STATUSES = RESUMABLE;
export const LIVE_STEP = new Set(['reserved', 'queued']);
export const LIVE_JOB = new Set(['queued', 'running']);
// A reserved step whose job never showed up in the queue after this long did
// not reach it (enqueue persists synchronously before returning).
export const RESERVATION_LEASE_MS = 60_000;
const MAX_PROJECT_RUNS = 10;
export const MAX_RUN_STEPS = 1000;
export const MAX_ERROR_LEN = 500;

/** Halt reason for a shot whose plate (or the clip made from it) no longer matches the shot. */
export const stalePlateReason = (scene) => `"${scene.label || scene.sceneId}": This shot's frame changed since its plate was made; make a new plate or revert the prompt.`;

export const productionError = (status, code, message, context) =>
  new ServerError(message, { status, code, ...(context ? { context } : {}) });

/** The run array on a project, tolerating a legacy record with none. */
export const projectProductionRuns = (project) => (Array.isArray(project?.productionRuns) ? project.productionRuns : []);

/** The run that is still live (running or resumable), if any. */
const activeProductionRun = (project) => projectProductionRuns(project).find((r) => RESUMABLE.has(r.status)) || null;

export function findProductionRun(project, runId) {
  const run = projectProductionRuns(project).find((r) => r.id === runId);
  if (!run) throw productionError(404, 'NOT_FOUND', 'Production run not found');
  return run;
}

function replaceRun(project, run) {
  return { ...project, productionRuns: projectProductionRuns(project).map((r) => (r.id === run.id ? run : r)) };
}

export function mutateRun(project, runId, fn, now) {
  const run = findProductionRun(project, runId);
  const next = { ...run, ...fn(run), updatedAt: now };
  return { project: replaceRun(project, next), run: next };
}

function pruneRuns(runs) {
  const next = runs.slice();
  for (let i = 0; i < next.length && next.length > MAX_PROJECT_RUNS;) {
    if (RESUMABLE.has(next[i].status)) i += 1;
    else next.splice(i, 1);
  }
  return next;
}

/**
 * The creative inputs a run was planned against. Scenes are deliberately NOT
 * part of it: the run itself seeds and fills them, and a director editing one
 * scene's prompt mid-run changes only what that scene generates next.
 */
export function productionBasisRevision(project, version = 1) {
  const pick = (value) => value ?? null;
  return canonicalSnapshotChecksum({
    concept: pick(project?.concept),
    visualSpec: pick(project?.visualSpec),
    ...(project?.styleReferences?.length ? { styleReferences: project.styleReferences } : {}),
    brief: pick(project?.treatment?.brief),
    automation: pick(project?.automation),
    audio: {
      trackId: pick(project?.trackId),
      ...songTakeRef(project),
      uploadedAudioFilename: pick(project?.uploadedAudioFilename),
      sections: pick(project?.audioAnalysis?.sections),
      durationSec: pick(project?.audioAnalysis?.durationSec),
    },
    pacing: pick(project?.pacing),
    composition: pick(project?.composition?.mode),
    ...(version >= 2 ? {
      productionPolicy: normalizeMusicVideoProductionPolicy(project?.productionPolicy),
      ...(normalizeMusicVideoProductionPolicy(project?.productionPolicy).strategy === 'code-first'
        ? { shotDirections: pick(project?.treatment?.shotDirections) } : {}),
      ...(version >= 3 ? {
        sceneTiming: (project?.scenes || []).map(({ sceneId, startSec, endSec, shotMode }) => ({ sceneId, startSec, endSec, shotMode: shotMode || 'cutaway' })),
        videoSettings: pick(project?.videoSettings),
        treatment: pick(project?.treatment),
        audioAnalysis: pick(project?.audioAnalysis),
        lyricCues: pick(project?.lyricCues),
        lyricMarkers: pick(project?.lyricMarkers),
        compositionStyle: pick(project?.composition?.style),
      } : {}),
    } : {}),
  });
}

const intIn = (value, { min, max }, name) => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw productionError(422, 'VALIDATION_ERROR', `${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
};

/** Every limit but the dollar cap is REQUIRED — a run never picks its own budget. */
function normalizeProductionLimits(limits) {
  const cap = limits?.spendCapUsd;
  if (cap != null && !(typeof cap === 'number' && cap >= PRODUCTION_LIMIT_BOUNDS.spendCapUsd.min && cap <= PRODUCTION_LIMIT_BOUNDS.spendCapUsd.max)) {
    throw productionError(422, 'VALIDATION_ERROR', `spendCapUsd must be a number from 0 to ${PRODUCTION_LIMIT_BOUNDS.spendCapUsd.max}, or null`);
  }
  return {
    maxGenerations: intIn(limits?.maxGenerations, PRODUCTION_LIMIT_BOUNDS.maxGenerations, 'maxGenerations'),
    maxReviewAttempts: intIn(limits?.maxReviewAttempts, PRODUCTION_LIMIT_BOUNDS.maxReviewAttempts, 'maxReviewAttempts'),
    spendCapUsd: cap == null ? null : cap,
  };
}

/** A pool route's identity: the same backend + model always compares equal. */
export const routeKey = (route) => `${route.kind}:${route.mode}:${route.model || ''}`;

/** De-duplicate a validated pool, keeping the director's order (it is the preference order). */
export function normalizeProductionPool(pool, { allowEmpty = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(pool) ? pool : []) {
    if (!entry || (entry.kind !== 'image' && entry.kind !== 'video') || !isNonBlankStr(entry.mode)) continue;
    const route = { kind: entry.kind, mode: entry.mode.trim(), model: isNonBlankStr(entry.model) ? entry.model.trim() : null };
    // A local video route may carry each shot's song window (Supplied song audio).
    if (route.kind === 'video' && route.mode === 'local' && entry.audio === 'supplied') route.audio = 'supplied';
    // ...or send the shot's clip references to LTX 2.5 (References mode, #15482).
    if (route.kind === 'video' && route.mode === 'local' && entry.references === 'ltx') route.references = 'ltx';
    if (seen.has(routeKey(route))) continue;
    seen.add(routeKey(route));
    out.push(route);
  }
  if (!out.length && !allowEmpty) throw productionError(422, 'VALIDATION_ERROR', 'The allowed pool needs at least one image or video route');
  if (out.length > PRODUCTION_POOL_MAX) throw productionError(422, 'VALIDATION_ERROR', `The allowed pool holds at most ${PRODUCTION_POOL_MAX} routes`);
  return out;
}

/** The pool's per-route prices (null when unknown); a dollar cap needs every route priced. */
function boundPoolPricing(pool, pricing, spendCapUsd) {
  const unpriced = spendCapUsd === null ? [] : pool.filter((r) => typeof pricing[routeKey(r)] !== 'number');
  if (unpriced.length) {
    throw productionError(409, 'PRODUCTION_COST_UNKNOWN',
      `A dollar cap needs a known price for every route; ${unpriced.map((r) => `${r.kind} ${r.mode}${r.model ? ` (${r.model})` : ''}`).join(', ')} has none. Remove the cap (the generation limit still applies) or remove those routes.`);
  }
  return Object.fromEntries(pool.map((r) => [routeKey(r), typeof pricing[routeKey(r)] === 'number' ? pricing[routeKey(r)] : null]));
}

/** Is `route` literally a member of the run's allowlist? */
export const poolHasRoute = (run, route) => !!route && run.pool.some((r) => routeKey(r) === routeKey(route));

/**
 * Start a run. Refuses while another production run, an auto-review run, or
 * a manual revision is live — the run needs those slots for its own review.
 * `pricing` maps routeKey → price per generation in USD (0 for local, null
 * when unknown); a dollar cap requires every route to have a known price.
 */
export function startProductionOnProject(project, {
  directive = '', pool, limits, reviewer = {}, authoring = null, processId, pricing = {}, stopBefore = null,
}, now = new Date().toISOString()) {
  const live = activeProductionRun(project);
  if (live) throw productionError(409, 'PRODUCTION_IN_PROGRESS', 'Finish, cancel or resume the existing production run first', { runId: live.id });
  const liveReview = projectAutoReviews(project).find((r) => ['running', 'stopped', 'limit-reached'].includes(r.status));
  if (liveReview) throw productionError(409, 'AUTO_REVIEW_IN_PROGRESS', 'Finish or cancel the auto-review run before starting production', { runId: liveReview.id });
  const openRevision = projectRevisions(project).find((r) => r.status === 'open' || r.status === 'rendering');
  if (openRevision) throw productionError(409, 'REVISION_IN_PROGRESS', 'Finish or cancel the open revision before starting production', { revisionId: openRevision.id });
  const codeFirst = normalizeMusicVideoProductionPolicy(project?.productionPolicy).strategy === 'code-first';
  if (codeFirst) {
    if (project?.composition?.mode !== 'document') throw productionError(409, 'PRODUCTION_UNSUPPORTED', 'Code-first production needs document composition mode');
    const assets = codeFirstProductionAssets(project);
    if (!project.scenes?.length || assets.conflicts.length) throw productionError(409, 'PRODUCTION_MEDIUM_CONFLICT', assets.conflicts.join(' ') || 'Approve a timed medium plan before starting production');
    if (!authoring?.providerId || !authoring?.model) throw productionError(422, 'PRODUCTION_AUTHORING_REQUIRED', 'Select a separate code-authoring provider and model');
  }
  if (!codeFirst && project?.composition?.mode === 'blender') {
    throw productionError(409, 'PRODUCTION_UNSUPPORTED', 'A Blender film is made from its own scripts: sync its shots, render them and assemble cuts from the Blender film panel. Asset autopilot requires document composition.');
  }
  if (!codeFirst && ['code', 'eidoverse'].includes(project?.composition?.mode)) {
    throw productionError(409, 'PRODUCTION_UNSUPPORTED', 'Use Shots and Production review for a standalone scene project: approve the storyboard, author the animation, then approve its chorus proof for unattended production. Asset autopilot requires document composition.');
  }
  if (!Array.isArray(project?.audioAnalysis?.sections) || !project.audioAnalysis.sections.length) {
    throw productionError(409, 'NOT_ANALYZED', 'Analyze the song before starting production');
  }
  const normalizedPool = normalizeProductionPool(pool, { allowEmpty: codeFirst });
  const normalizedLimits = normalizeProductionLimits(limits);
  if (normalizedLimits.spendCapUsd !== null) {
    if (codeFirst && authoring.costUsd == null) throw productionError(409, 'PRODUCTION_COST_UNKNOWN', 'Code-authoring has no bounded dollar price. Choose a free/local authoring provider or remove the dollar cap; every authoring call still consumes the generation limit.');
  }
  const run = {
    id: `mvpr-${randomUUID()}`,
    status: 'running',
    directive: trimTo(typeof directive === 'string' ? directive : '', PRODUCTION_DIRECTIVE_MAX) || '',
    pool: normalizedPool,
    pricing: boundPoolPricing(normalizedPool, pricing, normalizedLimits.spendCapUsd),
    limits: normalizedLimits,
    ...(codeFirst ? { authoring: { ...authoring }, documentCheckpoint: null, finalRender: null } : {}),
    reviewer: {
      providerId: isNonBlankStr(reviewer.providerId) ? reviewer.providerId : null,
      model: isNonBlankStr(reviewer.model) ? reviewer.model : null,
    },
    basis: { version: codeFirst ? 3 : 2, revision: productionBasisRevision(project, codeFirst ? 3 : 2), capturedAt: now },
    usage: { generations: 0, spentUsd: 0 },
    planned: false,
    reviewRunId: null,
    // A stills-only run makes no clip, so it has no clip pilot to prove first.
    stopBefore: STOP_BEFORE.has(stopBefore) ? stopBefore : null,
    pilot: STOP_BEFORE.has(stopBefore) ? null : { scenes: null },
    steps: [],
    processId: processId || null,
    stopReason: null,
    error: null,
    createdAt: now,
    resumedAt: now,
    updatedAt: now,
  };
  return { project: { ...project, productionRuns: pruneRuns([...projectProductionRuns(project), run]), updatedAt: now }, run };
}

/** All code-first work stays tied to the process and approved plan that reserved it. */
export function assertProductionActive(project, runId, processId) {
  const run = findProductionRun(project, runId);
  if (run.status !== 'running' || run.processId !== processId) throw productionError(409, 'PRODUCTION_NOT_RUNNING', 'Resume this production run before dispatching more work');
  if (productionBasisRevision(project, run.basis.version || 1) !== run.basis.revision) throw productionError(409, 'PRODUCTION_BASIS_CHANGED', 'The approved setup changed — review it and resume');
  if (run.documentCheckpoint?.scenesRevision && run.documentCheckpoint.scenesRevision !== canonicalSnapshotChecksum(project.scenes || [])) throw productionError(409, 'PRODUCTION_BASIS_CHANGED', 'The selected media changed since the document was authored — replan and review it');
  if (run.authoring && codeFirstProductionAssets(project)?.conflicts.length) throw productionError(409, 'PRODUCTION_MEDIUM_CONFLICT', codeFirstProductionAssets(project).conflicts.join(' '));
  return run;
}

// ---- lifecycle ---------------------------------------------------------------

/** Mark the Cast & Sets check-in as started by this run (so a failed start halts instead of looping). */
export const markProductionCastAndSets = (project, runId, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ castAndSetsStarted: true }), now);

/**
 * An approved (or skipped) Cast & Sets check-in writes the visual spec and
 * concept subjects a run's creative-setup checksum covers. A running run that
 * has not planned yet was waiting on exactly that change, so its basis is
 * re-captured in the same write instead of halting it `needs-replan`.
 * Returns `{ project }`.
 */
export function rebaseProductionAfterCheckin(project, now = new Date().toISOString()) {
  const runs = projectProductionRuns(project);
  if (!runs.some((r) => r.status === 'running' && !r.planned)) return { project };
  return {
    project: {
      ...project,
      productionRuns: runs.map((r) => (r.status === 'running' && !r.planned
        ? { ...r, basis: { ...r.basis, revision: productionBasisRevision(project, r.basis.version || 1), capturedAt: now }, updatedAt: now } : r)),
    },
  };
}

/** Mark the board as planned by this run (so an empty plan halts instead of looping). */
export const markProductionPlanned = (project, runId, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ planned: true }), now);

/** Link the auto-review run this production handed its draft to. */
export const attachProductionReview = (project, runId, reviewRunId, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ reviewRunId }), now);

export const planProductionPilots = (project, runId, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ pilot: { scenes: selectProductionPilots(project) } }), now);

/** Clear a stale pilot take (see stalePilotSlot); the take stays in the scene's history. */
export function refreshProductionPilot(project, runId, sceneId, now = new Date().toISOString()) {
  const run = findProductionRun(project, runId);
  const pilot = run.pilot?.scenes?.find((p) => p.sceneId === sceneId);
  const slot = pilot && stalePilotSlot(project, pilot);
  if (!slot) return { project, run };
  return mutateRun({ ...project, scenes: project.scenes.map((scene) => (scene.sceneId === sceneId ? { ...scene, [slot]: null } : scene)) },
    runId, () => ({}), now);
}

/**
 * A reviewer accepts a pilot's reviewed take: a director who watched it, or the
 * run's orchestrator once its repairs are spent. `by` is that reviewer (the
 * director's audit identity, or `'orchestrator'`). Bound to that review, so new
 * media or inputs need a new review.
 */
export const acceptProductionPilot = (project, runId, sceneId, { by, note }, now = new Date().toISOString()) =>
  mutateRun(project, runId, (run) => {
    const pilot = run.pilot?.scenes?.find((p) => p.sceneId === sceneId);
    if (!pilot?.reviewRunId) throw productionError(409, 'PRODUCTION_PILOT_REQUIRED', 'This pilot has no review to accept');
    return {
      // A halt that named this pilot's failed review is answered now.
      ...(run.stopReason?.startsWith(`Pilot ${sceneId}: `) ? { stopReason: `Pilot ${sceneId} was accepted. Resume to continue.` } : {}),
      pilot: { ...run.pilot, scenes: run.pilot.scenes.map((p) => (p.sceneId === sceneId
        ? { ...p, accepted: { reviewRunId: p.reviewRunId, by, note: note || null, at: now } } : p)) },
    };
  }, now);

/**
 * A director may accept only the review they watched, while it still describes
 * the pilot's inputs and media and its render is there to watch.
 */
export function assertProductionPilotAcceptable(project, runId, sceneId, reviewRunId) {
  const run = findProductionRun(project, runId);
  if (!RESUMABLE.has(run.status)) throw productionError(409, 'PRODUCTION_CLOSED', `This run is ${run.status} — start a new run instead`);
  const pilot = run.pilot?.scenes?.find((p) => p.sceneId === sceneId);
  if (!pilot) throw productionError(404, 'NOT_FOUND', 'Production pilot not found');
  if (pilot.reviewRunId !== reviewRunId || !pilotAcceptable(project, pilot)) {
    throw productionError(409, 'MUSIC_VIDEO_REVIEW_STALE', 'This pilot has no current reviewed render — its review, inputs or media changed. Resume to review it again, then watch the new pilot.');
  }
}

export const attachProductionPilotReview = (project, runId, sceneId, reviewRunId, now = new Date().toISOString()) =>
  mutateRun(project, runId, (run) => ({ pilot: { ...run.pilot, scenes: run.pilot.scenes.map((pilot) =>
    pilot.sceneId === sceneId ? { ...pilot, reviewRunId, inputBasis: pilotInputBasis(project, sceneId) } : pilot) } }), now);

export const quoteProductionSpend = (project, runId, nextSpend, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ nextSpend }), now);

/** Shared review budget, charged before the call; interrupted calls stay spent. */
export function reserveProductionReview(project, runId, { reviewRunId, attemptN, costUsd, processId }, now = new Date().toISOString()) {
  assertProductionActive(project, runId, processId);
  const run = findProductionRun(project, runId);
  const reviews = run.steps.filter((s) => s.kind === 'review').length;
  if (reviews >= run.limits.maxReviewAttempts) throw productionError(409, 'PRODUCTION_REVIEW_LIMIT', 'The production review budget is exhausted; raise it and resume');
  if (run.limits.spendCapUsd !== null && (costUsd == null || run.usage.spentUsd + costUsd > run.limits.spendCapUsd + 1e-9)) {
    throw productionError(409, costUsd == null ? 'PRODUCTION_COST_UNKNOWN' : 'PRODUCTION_BUDGET_EXHAUSTED', 'The next review cannot fit the authorized dollar budget');
  }
  return mutateRun(project, runId, (r) => ({ nextSpend: null, usage: { ...r.usage, spentUsd: r.usage.spentUsd + (costUsd || 0) },
    steps: [...r.steps, { key: `review:${reviewRunId}:${attemptN}:${reviews + 1}`, kind: 'review', sceneId: 'review',
      route: { kind: 'review', mode: r.reviewer.providerId || 'default', model: r.reviewer.model }, costUsd,
      status: 'completed', rationale: 'Reserved reviewer call; interruption does not refund provider work',
      reservedAt: now, settledAt: now }] }), now);
}

/** Stop the run with a status/reason. */
export function haltProduction(project, runId, { status, reason = null, error = null, code = null }, now = new Date().toISOString()) {
  if (!PRODUCTION_STATUSES.includes(status) || status === 'running') throw new Error(`haltProduction: invalid status ${status}`);
  return mutateRun(project, runId, (run) => {
    if (!RESUMABLE.has(run.status)) throw productionError(409, 'PRODUCTION_CLOSED', `This production run is already ${run.status}`);
    return { status, stopReason: reason, stopCode: code, error: error ? trimTo(String(error), MAX_ERROR_LEN) : null };
  }, now);
}

/** Director Stop: nothing new is dispatched; work in flight keeps its evidence. */
export function stopProductionOnProject(project, runId, now = new Date().toISOString()) {
  const run = findProductionRun(project, runId);
  if (!RESUMABLE.has(run.status)) throw productionError(409, 'PRODUCTION_CLOSED', `This production run is already ${run.status}`);
  return haltProduction(project, runId, { status: 'stopped', reason: 'Stopped by the director' }, now);
}

/**
 * Explicit resume: re-pins the run to this process. `limits` may only RAISE a
 * budget. A run halted on a changed creative setup continues only when the
 * director accepts the new basis (`acceptBasis`), which re-snapshots it.
 */
export function resumeProductionOnProject(project, runId, { limits, acceptBasis = false, processId, pool = null, pricing = {}, stopBefore, directive, reviewer } = {}, now = new Date().toISOString()) {
  return mutateRun(project, runId, (run) => {
    if (!RESUMABLE.has(run.status)) throw productionError(409, 'PRODUCTION_CLOSED', `This production run is ${run.status} — start a new run instead`);
    if (normalizeMusicVideoProductionPolicy(project?.productionPolicy).strategy === 'code-first' && !run.authoring) throw productionError(409, 'PRODUCTION_AUTHORING_REQUIRED', 'Cancel this legacy run and start a code-first run with an authoring model');
    const basisChanged = productionBasisRevision(project, run.basis.version || 1) !== run.basis.revision
      || (run.authoring && run.documentCheckpoint && (run.documentCheckpoint.directory !== project.composition?.document?.directory
        || run.documentCheckpoint.scenesRevision !== canonicalSnapshotChecksum(project.scenes || [])));
    if (basisChanged && !acceptBasis) {
      throw productionError(409, 'PRODUCTION_BASIS_CHANGED', 'The creative setup changed since Start — resume with the new setup accepted, or cancel');
    }
    const nextLimits = limits ? normalizeProductionLimits({ ...run.limits, ...limits }) : run.limits;
    const lowered = nextLimits.maxGenerations < run.limits.maxGenerations
      || nextLimits.maxReviewAttempts < run.limits.maxReviewAttempts
      || (run.limits.spendCapUsd !== null && (nextLimits.spendCapUsd === null ? false : nextLimits.spendCapUsd < run.limits.spendCapUsd));
    if (lowered) throw productionError(422, 'VALIDATION_ERROR', 'Resuming can only raise a limit, never lower it');
    if (run.limits.spendCapUsd === null && nextLimits.spendCapUsd !== null) {
      throw productionError(422, 'VALIDATION_ERROR', 'A dollar cap can only be set at Start');
    }
    // A replacement pool (a swapped model, #10473) is checked like Start; the
    // caller has already proven every route eligible on this install.
    const nextPool = pool ? normalizeProductionPool(pool, { allowEmpty: !!run.authoring }) : null;
    // Resuming a finished stills-only run goes on to the clips unless the caller keeps the stop.
    const nextStop = stopBefore !== undefined ? (STOP_BEFORE.has(stopBefore) ? stopBefore : null)
      : run.status === 'awaiting-video' ? null : run.stopBefore || null;
    return {
      status: 'running',
      limits: nextLimits,
      ...(reviewer ? { reviewer } : {}),
      ...(nextPool ? { pool: nextPool, pricing: boundPoolPricing(nextPool, pricing, nextLimits.spendCapUsd) } : {}),
      processId,
      resumedAt: now,
      // Failed steps may repeat, and a clip that landed stale may be rendered again.
      retryAcknowledged: run.steps.filter((step) => step.status === 'failed' || (step.kind === 'clip' && step.status === 'completed')).map((step) => step.key),
      // The director changed course: later shot planning follows the new direction.
      ...(typeof directive === 'string' ? { directive: trimTo(directive, PRODUCTION_DIRECTIVE_MAX) } : {}),
      stopBefore: nextStop,
      // A stills-only run makes no clip, so it drops any pending clip pilot.
      ...(nextStop ? { pilot: null } : !run.pilot && !run.reviewRunId ? { pilot: { scenes: null } } : {}),
      stopReason: null,
      stopCode: null,
      error: null,
      ...(run.finalRender?.status === 'failed' || (run.finalRender && run.processId !== processId) ? { finalRender: null } : {}),
      ...(basisChanged && run.authoring ? { documentCheckpoint: null, documentRevision: null, reviewRunId: null, finalRender: null } : {}),
      ...(basisChanged ? { basis: { ...run.basis, revision: productionBasisRevision(project, run.basis.version || 1), capturedAt: now } } : {}),
    };
  }, now);
}

/** Cancel (terminal). The caller cancels the run's queued jobs and review. */
export function cancelProductionOnProject(project, runId, now = new Date().toISOString()) {
  return haltProduction(project, runId, { status: 'canceled', reason: 'Cancelled by the director' }, now);
}

/** Generations still affordable before the limit. */
export const remainingProductionGenerations = (run) => Math.max(0, run.limits.maxGenerations - run.usage.generations);

/** Persist the exact authored/selected version, never a free-form model decision. */
export const attachProductionDocument = (project, runId, directory, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ documentCheckpoint: { directory, scenesRevision: canonicalSnapshotChecksum(project.scenes || []) } }), now);

/** Final render checkpoint; late link writes must preserve terminal evidence. */
export const setProductionRender = (project, runId, render, now = new Date().toISOString()) =>
  mutateRun(project, runId, (run) => ({ finalRender: run.finalRender && render.status !== 'reserved'
    && (render.attemptId !== run.finalRender.attemptId || (['completed', 'failed'].includes(run.finalRender.status) && render.status === 'queued'))
    ? run.finalRender : render }), now);

export const recordProductionDocumentRevision = (project, runId, checkpoint, now = new Date().toISOString()) =>
  mutateRun(project, runId, () => ({ documentRevision: checkpoint }), now);
