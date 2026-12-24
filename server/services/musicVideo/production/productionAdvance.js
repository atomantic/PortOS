/** Advance a Music Video production run through its planned operations. */

import { prepareProductionReview, attachProductionPilotProof } from './productionReviewService.js';
import { productionReadiness, productionProofNeedsRender } from '../productionReview.js';
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { requireProject } from '../requireProject.js';
import { isFreeProvider } from '../../../lib/modelPricing.js';
import { isAuthoringOneShotProvider } from '../../../lib/provider/providerVendors.js';
import { beginNextAttempt } from './autoReview.js';
import { currentPilotPass } from './productionPilot.js';
import { PRODUCTION_PROCESS_ID as PROCESS_ID } from '../processPins.js';
import { attachProductionReview, attachProductionPilotReview, planProductionPilots, refreshProductionPilot, attachProductionDocument, assertProductionActive, recordProductionDocumentRevision, setProductionRender, findProductionRun, markProductionCastAndSets, markProductionPlanned, remainingProductionGenerations } from './productionRun.js';
import { assertProductionStepOpen, nextProductionStep, retryRenderedProductionClip } from './productionPlan.js';
import { reserveProductionStep, settleProductionStep } from './productionSteps.js';
import {
  deps,
  mutateProjectRecord,
  halt,
  liveJobs,
  short,
  publish,
  stopOwnedReviews,
  LIMIT_CODES,
} from './productionRunContext.js';
import { dispatchSlot } from './productionSlotDispatch.js';

// One id per server process: a run records the process that may dispatch for it.
const MAX_STEPS_PER_ADVANCE = 32;
// The review's revision budget is bounded by the auto-review run's own limit.
export const AUTO_REVIEW_MAX_GENERATIONS = 100;

const advancing = new Map();

/** Author only the failed song sections, preserving every approved asset and medium. */
async function authorDocument(projectId, runId, action) {
  const project = await requireProject(projectId);
  const run = assertProductionActive(project, runId, PROCESS_ID);
  const documents = await deps.documents();
  const revise = action.type === 'revise-document';
  const review = revise ? project.autoReviews.find((entry) => entry.id === action.reviewRunId) : null;
  const attempt = review?.attempts?.[review.attempts.length - 1];
  if (revise && (!attempt || attempt.n !== action.attemptN || review.status !== 'running')) return;
  const revisionId = revise ? `${review.id}:${attempt.n}` : null;
  const progress = run.documentRevision?.revisionId === revisionId ? run.documentRevision : null;
  const verifyReviewCurrent = (current, acceptedDirectory = null) => {
    assertProductionActive(current, runId, PROCESS_ID);
    if (!revise) return;
    const liveReview = current.autoReviews.find((entry) => entry.id === review.id);
    if (liveReview?.status !== 'running' || liveReview.attempts.at(-1)?.n !== attempt.n) throw new ServerError('This document review was stopped or changed', { status: 409, code: 'PRODUCTION_STEP_CLOSED' });
    if (current.composition?.document?.directory !== (acceptedDirectory || run.documentCheckpoint?.directory)) throw new ServerError('The reviewed document changed during revision', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
  };
  const context = revise ? await documents.readMixedMediaCandidate(projectId) : null;
  if (revise && (context.stale || !context.sections.length || context.source?.directory !== (progress?.directory || run.documentCheckpoint?.directory))) throw new ServerError('The reviewed document changed — author and review a fresh candidate', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
  const findings = attempt?.review?.findings?.filter((finding) => finding.severity === 'blocking') || [];
  const sections = revise ? context.sections.filter((section) => findings.some((finding) => {
    const time = review.startSec + finding.atSec;
    return time >= section.startSec && time < section.endSec;
  })).map((section) => section.id) : [null];
  if (revise && !sections.length) throw new ServerError('The review has no failed document section to revise — inspect the plan', { status: 409, code: 'PRODUCTION_MEDIUM_CONFLICT' });
  if (progress && progress.directory !== (project.composition.documentDraft || project.composition.document)?.directory) throw new ServerError('The revision candidate changed — review the current document', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
  const completed = new Set(progress?.completed || []);
  let directory = progress?.directory || project.composition.document?.directory || null;
  for (const sectionId of sections) {
    if (completed.has(sectionId)) continue;
    let key = null;
    const sceneId = sectionId || 'document';
    const verifyCurrent = (current) => {
      verifyReviewCurrent(current);
      if (key) assertProductionStepOpen(current, runId, key, { sceneId, kind: 'code', processId: PROCESS_ID });
    };
    const input = {
      ...run.authoring,
      ...(revise ? { expectedDraft: directory, feedback: findings.map((finding) => `${finding.atSec}s: ${finding.note}`).join('\n') } : {}),
      verifyCurrent,
      beforeSubmit: async ({ provider, model }) => {
        if (provider.id !== run.authoring.providerId || model !== run.authoring.model) throw new ServerError('The authoring provider/model changed; no fallback is allowed', { status: 409, code: 'PRODUCTION_AUTHORING_UNAVAILABLE' });
        if (!isAuthoringOneShotProvider(provider)) throw new ServerError('This code authoring provider cannot run without tools', { status: 422, code: 'PRODUCTION_AUTHORING_UNAVAILABLE' });
        // Local API authoring keeps its existing one-step document reservation. Each CLI
        // submission is a separate metered attempt, so settle the previous batch and
        // reserve the next before dispatching it under the generation limit.
        if (key) {
          if (provider.type !== 'cli') {
            verifyCurrent(await requireProject(projectId));
            return;
          }
          await mutateProjectRecord(projectId, (current) => {
            verifyCurrent(current);
            return settleProductionStep(current, runId, key, { status: 'completed' });
          });
          key = null;
        }
        const costUsd = isFreeProvider(provider) ? 0 : null;
        const reserved = await mutateProjectRecord(projectId, (current) => {
          verifyCurrent(current);
          return reserveProductionStep(current, runId, { kind: 'author', sceneId, revisionId,
            route: { kind: 'code', mode: provider.id, model }, costUsd,
            rationale: revise ? 'Revise this failed document section without changing the medium plan' : 'Author the approved mixed-media document', processId: PROCESS_ID });
        });
        key = reserved.step.key;
      },
    };
    const result = await (revise ? documents.regenerateMixedMediaSection(projectId, sectionId, input) : documents.generateMixedMediaDocument(projectId, input))
      .catch(async (error) => {
        if (key) await mutateProjectRecord(projectId, (current) => settleProductionStep(current, runId, key, { status: 'failed', error: error.message }));
        throw error;
      });
    directory = result.document.directory;
    completed.add(sectionId);
    await mutateProjectRecord(projectId, (current) => {
      verifyCurrent(current);
      const settled = settleProductionStep(current, runId, key, { status: 'completed' });
      return recordProductionDocumentRevision(settled.project, runId, { revisionId, completed: [...completed], directory });
    });
  }
  await documents.acceptMixedMediaDocument(projectId, directory, { verifyCurrent: verifyReviewCurrent });
  await mutateProjectRecord(projectId, (current) => {
    verifyReviewCurrent(current, directory);
    if (current.composition.document?.directory !== directory) throw new ServerError('The selected document changed', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
    const attached = attachProductionDocument(current, runId, directory);
    if (!revise) return attached;
    const liveReview = attached.project.autoReviews.find((entry) => entry.id === review.id);
    if (liveReview?.status !== 'running' || liveReview.attempts.at(-1)?.n !== attempt.n) throw new ServerError('The review stopped during authoring', { status: 409, code: 'PRODUCTION_STEP_CLOSED' });
    return { ...attached, project: beginNextAttempt(attached.project, review.id, null).project };
  });
  if (revise) {
    const { resumeAutoReview } = await deps.autoReview();
    await resumeAutoReview(projectId, review.id);
  }
}

// ---- the step loop --------------------------------------------------------------

async function takeSteps(projectId, runId) {
  const missingClipTakes = new Set();
  for (let i = 0; i < MAX_STEPS_PER_ADVANCE; i += 1) {
    const project = await requireProject(projectId);
    const run = findProductionRun(project, runId);
    if (run.status !== 'running' || run.processId !== PROCESS_ID) return { project, run, action: { type: 'idle' } };
    const readiness = productionReadiness(project);
    if (!readiness.storyboard.approved) {
      await prepareProductionReview(projectId);
      return halt(projectId, runId, { status: 'blocked', reason: 'Production review needs human approval of the current visual guide and lyric-timed storyboard.', code: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });
    }
    const { canCheckAgain } = await deps.queue();
    const step = nextProductionStep(project, run, { jobs: await liveJobs(), processId: PROCESS_ID, missingClipTakes, canCheckAgain });
    if (!readiness.proof.approved && run.pilot?.scenes?.length
      && run.pilot.scenes.every(pilot => currentPilotPass(project, pilot)) && step.type === 'dispatch') {
      if (productionProofNeedsRender(project, readiness.basis.proof)) {
        const pilot = run.pilot.scenes[0];
        const reviewed = project.autoReviews.find(review => review.id === pilot.reviewRunId);
        await attachProductionPilotProof(projectId, reviewed.attempts.at(-1).excerptId);
      }
      return halt(projectId, runId, { status: 'blocked', reason: 'Watch and approve the rendered pilot in Production review before bulk generation.' });
    }

    if (step.type === 'idle' || step.type === 'wait') return { project, run, action: step };
    if (step.type === 'plan-pilots') {
      await mutateProjectRecord(projectId, (current) => planProductionPilots(current, runId));
      continue;
    }
    if (step.type === 'refresh-pilot') {
      await mutateProjectRecord(projectId, (current) => refreshProductionPilot(current, runId, step.sceneId));
      console.log(`🔁 Music Video production ${short(runId)} makes pilot ${step.sceneId} again from its changed inputs`);
      continue;
    }

    if (step.type === 'halt') {
      const out = await halt(projectId, runId, { status: step.status, reason: step.reason });
      return { ...out, action: { type: 'idle' } };
    }

    if (step.type === 'cast-and-sets') {
      // Marked first, like the plan: a failed start halts instead of looping.
      await mutateProjectRecord(projectId, (current) => markProductionCastAndSets(current, runId));
      // The reviewer pick steers the direction call only when the brief pins no LLM of its
      // own — a saved brief pin (direction or Cast & Sets stage) is the deliberate choice
      // (castAndSetsService resolves it).
      const briefPinned = project.automation?.llm?.providerId || project.automation?.llmStages?.castAndSets?.providerId;
      const reviewerPin = project.mode !== 'autonomous' && !briefPinned && run.reviewer?.providerId;
      const started = await deps.startCastAndSets(projectId, {
        productionRunId: runId,
        ...(reviewerPin ? { providerId: run.reviewer.providerId } : {}),
        ...(reviewerPin && run.reviewer?.model ? { model: run.reviewer.model } : {}),
      }).catch((err) => ({ error: err }));
      if (started.error) {
        const out = await halt(projectId, runId, { status: 'blocked', reason: `The Cast & Sets check-in could not start: ${started.error.message}` });
        return { ...out, action: { type: 'idle' } };
      }
      console.log(`🎭 Music Video production ${short(runId)} started the Cast & Sets check-in`);
      continue;
    }

    if (step.type === 'plan') {
      // Marked first: a crash mid-plan must not re-plan (and re-pay) on resume.
      await mutateProjectRecord(projectId, (current) => markProductionPlanned(current, runId));
      const planned = await deps.planProject(projectId, { seedPrompts: true, directive: run.directive }).catch((err) => ({ error: err }));
      if (planned.error) {
        const out = await halt(projectId, runId, { status: 'blocked', reason: `Planning failed: ${planned.error.message}` });
        return { ...out, action: { type: 'idle' } };
      }
      console.log(`🪄 Music Video production ${short(runId)} planned ${planned.scenesAdded} scene(s)`);
      continue;
    }

    if (step.type === 'retry-clip-review') {
      try {
        if (await deps.resolveClipFile(step.assetId)) {
          const out = await mutateProjectRecord(projectId, (current) => retryRenderedProductionClip(current, runId, {
            ...step, processId: PROCESS_ID, missingClipTakes,
          }));
          publish(projectId, out.project, out.run, step);
          continue;
        }
      } catch (error) {
        // A deleted asset can disappear between the file check and selection.
        if (error.code !== 'TAKE_ASSET_NOT_FOUND') {
          return halt(projectId, runId, { status: 'blocked', reason: `The rendered clip could not be prepared for review: ${error.message}` });
        }
      }
      missingClipTakes.add(step.takeId);
      continue;
    }

    if (step.type === 'dispatch') {
      const res = await dispatchSlot(projectId, runId, { stepKind: step.kind, sceneId: step.sceneId });
      if (res.halt) {
        const out = await halt(projectId, runId, res.halt);
        return { ...out, action: { type: 'idle' } };
      }
      if (!res.ok) {
        const fresh = await requireProject(projectId);
        return { project: fresh, run: findProductionRun(fresh, runId), action: { type: 'wait', on: 'generation' } };
      }
      continue;
    }

    if (step.type === 'author-document' || step.type === 'revise-document') {
      const failure = await authorDocument(projectId, runId, step).then(() => null, (error) => error);
      if (failure) {
        const fresh = await requireProject(projectId);
        const active = findProductionRun(fresh, runId);
        if (active.status !== 'running') return { project: fresh, run: active, action: { type: 'idle' } };
        const out = await halt(projectId, runId, { status: LIMIT_CODES.has(failure.code) ? 'limit-reached' : 'blocked', reason: `Document authoring stopped: ${failure.message}` });
        return { ...out, action: { type: 'idle' } };
      }
      continue;
    }

    if (step.type === 'render-document') {
      const attemptId = randomUUID();
      await mutateProjectRecord(projectId, (current) => {
        assertProductionActive(current, runId, PROCESS_ID);
        return setProductionRender(current, runId, { status: 'reserved', jobId: null, attemptId });
      });
      const { renderMusicVideo } = await deps.render();
      const rendered = await renderMusicVideo(projectId, {
        productionRunId: runId,
        productionRenderAttemptId: attemptId,
        verifyCurrent: (current) => {
          const active = assertProductionActive(current, runId, PROCESS_ID);
          if (active.documentCheckpoint?.directory !== current.composition?.document?.directory) throw new ServerError('The reviewed document changed before final render', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
        },
      }).catch((error) => ({ error }));
      if (rendered.error) {
        await mutateProjectRecord(projectId, (current) => setProductionRender(current, runId, { status: 'failed', jobId: null, attemptId, error: rendered.error.message }));
      } else {
        const out = await mutateProjectRecord(projectId, (current) => setProductionRender(current, runId, { status: 'queued', jobId: rendered.jobId, attemptId }));
        if (out.run.status !== 'running') (await deps.render()).cancelRender(rendered.jobId);
      }
      continue;
    }

    if (step.type === 'review' || step.type === 'pilot-review') {
      const reviewsSpent = run.steps.filter((s) => s.kind === 'review').length;
      if (reviewsSpent >= run.limits.maxReviewAttempts) {
        const out = await halt(projectId, runId, { status: 'limit-reached', reason: 'The production review budget is exhausted; raise it and resume' });
        return { ...out, action: { type: 'idle' } };
      }
      const { startAutoReview } = await deps.autoReview();
      const started = await startAutoReview(projectId, {
        startSec: step.startSec,
        endSec: step.endSec,
        limits: {
          maxAttempts: step.type === 'pilot-review' ? 1 : run.limits.maxReviewAttempts - reviewsSpent,
          maxGenerations: Math.min(AUTO_REVIEW_MAX_GENERATIONS, remainingProductionGenerations(run)),
        },
        reviewer: run.reviewer,
        productionRunId: runId,
        ...(step.type === 'pilot-review' ? { productionPilotSceneId: step.sceneId } : {}),
        ...(run.authoring && step.type !== 'pilot-review' ? { documentRevisions: true } : {}),
      }).catch((err) => ({ error: err }));
      if (started.error) {
        const out = await halt(projectId, runId, { status: 'blocked', reason: `The draft review could not start: ${started.error.message}` });
        return { ...out, action: { type: 'idle' } };
      }
      await mutateProjectRecord(projectId, (current) => step.type === 'pilot-review'
        ? attachProductionPilotReview(current, runId, step.sceneId, started.run.id)
        : attachProductionReview(current, runId, started.run.id));
      console.log(`🔎 Music Video production ${short(runId)} handed the draft [${step.startSec}, ${step.endSec}]s to review ${short(started.run.id)}`);
      continue;
    }
    throw new Error(`Unknown production step ${step.type}`);
  }
  const project = await requireProject(projectId);
  return { project, run: findProductionRun(project, runId), action: { type: 'wait', on: 'step-budget' } };
}

/**
 * Advance a run as far as it can go right now. Concurrent calls for one run
 * coalesce onto the in-flight advance, which then takes one more pass.
 * Returns `{ project, run, action }`.
 */
export function advanceProduction(projectId, runId) {
  const live = advancing.get(runId);
  if (live) {
    live.again = true;
    return live.promise;
  }
  const entry = { again: false, promise: null };
  entry.promise = (async () => {
    try {
      let result;
      do {
        entry.again = false;
        result = await takeSteps(projectId, runId);
      } while (entry.again);
      publish(projectId, result.project, result.run, result.action);
      return result;
    } finally {
      advancing.delete(runId);
    }
  })();
  advancing.set(runId, entry);
  return entry.promise;
}

// One failed advance can be shared by every caller coalesced onto it; halt once.
const haltedFailures = new WeakSet();

/**
 * Advance from a background continuation (a director action's tail or a
 * completion event). Nothing at boot advances a run again, so an unexpected
 * step throw stops the run — resumable — instead of leaving it `running` with
 * nothing in flight. Never rejects.
 */
export function advanceProductionSafely(projectId, runId) {
  return advanceProduction(projectId, runId).catch(async (err) => {
    if (err && typeof err === 'object') {
      if (haltedFailures.has(err)) return null;
      haltedFailures.add(err);
    }
    const message = err?.message || String(err);
    console.error(`❌ Music Video production ${short(runId)} step failed: ${message}`);
    try {
      const out = await halt(projectId, runId, { status: 'stopped', reason: `A step failed: ${message}`, error: message });
      publish(projectId, out.project, out.run, { type: 'idle' });
      // Like a director Stop: a review left running would hand its sections to a stopped run.
      await stopOwnedReviews(projectId, out.project, out.run);
    } catch (haltErr) {
      console.error(`❌ Music Video production ${short(runId)} could not halt project ${projectId} after the step failure: ${haltErr.message}`);
    }
    return null;
  });
}
