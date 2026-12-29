/**
 * Creative Director — production-plan advance loop (CDO Phase 2, #2184).
 *
 * The generalized sibling of completionHook.js#advanceAfterSceneSettled. For a
 * DIRECTIVE-driven project (`project.directive` present), "what happens next" is
 * a pure function of the plan DAG on the project record — never a stored cursor:
 *
 *   - No plan yet          → enqueue the planner agent (cd-plan) to write one.
 *   - A runnable step       → dispatch it through the gated creative tool
 *                             registry (`dispatchCreativeTool`), one at a time,
 *                             sequentially, respecting `dependsOn`.
 *   - A long-running step   → stays `running` until its media job settles (a
 *                             completion event re-fires this loop).
 *   - A step failed         → bounded re-plan (MAX_REPLAN_ROUNDS), then pause
 *                             with residuals for human review.
 *   - A blocked step        → pause with the block reason (never silently retry
 *                             around a human-review pause).
 *   - All steps terminal    → the project is complete.
 *
 * Legacy video projects (no `directive`/`plan`) never enter here — the treatment/
 * scene flow in completionHook.js is unchanged. Idempotent + driven by CoS
 * completions (the planner task), media-job events (long-running steps), and boot
 * recovery — the same shape as the scene loop.
 */

import { maintenance } from '../../lib/maintenanceAdmission.js';

import { getProject, updateProject, updatePlanStep, recordRun, updateRun } from './local.js';
import { enqueuePlanTask, getStageAssignment, plannedVideoPin } from './agentBridge.js';
import { productionReferenceIds } from '../../lib/creative/commissionProduction.js';
import { isStructuredVisualCommission } from '../../lib/creative/creativeCommissionSpec.js';
import { cancelJob, listJobs, mediaJobEvents } from '../mediaJobQueue/index.js';
// Import the modules that DECLARE these, not the `seriesAutopilot.js` barrel that
// forwards them (#5920): a barrel re-entry from outside the package pulls the whole
// autopilot cluster in and is what closed the old import cycle through this file.
import { autopilotEvents, AUTOPILOT_TERMINAL_TYPES } from '../pipeline/seriesAutopilot/state.js';
import { cancelSeriesAutopilot, isAutopilotActive } from '../pipeline/seriesAutopilot/session.js';
import { getSeries, ERR_NOT_FOUND as SERIES_NOT_FOUND } from '../pipeline/series.js';
import { nullIfMissing } from '../../lib/codedError.js';
import { MAX_REPLAN_ROUNDS, PLAN_STEP_TERMINAL_SUCCESS, RUN_TERMINAL_STATUSES } from '../../lib/creative/creativeDirectorPresets.js';
import { blockedStageReason, closeDeliverableStreak, exhaustedDeliverableStreak } from './deliverableGate.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { failedJobHold } from './sceneRetryPolicy.js';
import { finishedJobResult } from './finishedJobResult.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';

// The registry tool that runs Series Autopilot as a plan step. A long-running
// step whose dispatch returns a run handle (a `runId`, not a media `jobId`)
// settles via the in-process autopilot event bus (CDO Phase 3, #2185).
const AUTOPILOT_TOOL_NAME = 'pipeline_startSeriesAutopilot';

const nowISO = () => new Date().toISOString();

// The registry tool a plan step uses to render a video. Its done result carries
// `{ jobId }`, and a video history entry's id === its jobId — so the last such
// step's jobId is the project's final video (see the `complete` branch below).
const VIDEO_RENDER_TOOL_NAME = 'media_enqueueVideoJob';
const AUDIO_RENDER_TOOL_NAME = 'media_enqueueAudioJob';

/**
 * The jobId of the LAST done video-render step in a plan (or null). Used to
 * promote a directive plan's produced video to the project's `finalVideoId` on
 * completion so the CD overview surfaces it. Pure + last-wins: a multi-render
 * plan resolves to its final cut in listed order.
 */
export function lastRenderedVideoJobId(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.toolName === VIDEO_RENDER_TOOL_NAME && step.status === 'done' && step.result?.jobId) {
      return step.result.jobId;
    }
  }
  return null;
}

/**
 * A music-video plan renders its track and its clip as two jobs, so the finished clip gets the track here,
 * in place of its own sound. Returns why it could not, or null.
 */
async function addMusicToFinalVideo(project, videoId) {
  const [{ getHistoryItem }, { muxMusicBed, resolveMusicTrackPath }, { safeUnder }, { PATHS }] = await Promise.all([
    import('../videoGen/history.js'), import('../pipeline/audioMux.js'), import('../../lib/pathContainment.js'), import('../../lib/paths.js'),
  ]);
  // The hook that saves `musicBed` can still be running when the track is the last step.
  const track = project.plan.steps.findLast((step) => step.toolName === AUDIO_RENDER_TOOL_NAME && step.status === 'done');
  const video = await getHistoryItem(videoId);
  const { ok, reason } = await muxMusicBed(video && safeUnder(PATHS.videos, video.filename), {
    musicPath: await resolveMusicTrackPath(track?.result?.filename ?? project.musicBed?.filename), musicGain: 1,
  });
  if (ok) return null;
  console.error(`❌ CD plan ${project.id}: the final video has no music: ${reason}`);
  return `The video was made, but its music could not be added: ${reason}`;
}

/**
 * Pure next-step derivation over a plan DAG. Exported + side-effect-free so the
 * ordering/dependency/terminal logic is unit-tested directly against fixtures.
 *
 * Returns one of:
 *   - `{ type: 'empty' }`             — plan has no steps → nothing to execute.
 *   - `{ type: 'waiting', step }`     — a step is `running`; wait for it to settle.
 *   - `{ type: 'blocked', step }`     — a step is `blocked` (human-review pause).
 *   - `{ type: 'run', step }`         — the next runnable pending step (deps all
 *                                       terminal-success), in listed order.
 *   - `{ type: 'stuck', steps }`      — pending steps remain but none is runnable
 *                                       (a dependency failed or is missing).
 *   - `{ type: 'failed', steps }`     — every step terminal and ≥1 failed.
 *   - `{ type: 'complete' }`          — every step done/skipped.
 *
 * Sequential by construction: even when two pending steps are both runnable it
 * returns the FIRST (array order) — v1 has no parallel branches.
 *
 * @param {{steps?: Array<object>}} plan
 */
export function deriveNextPlanAction(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return { type: 'empty' };
  const byId = new Map(steps.map((s) => [s.stepId, s]));

  const running = steps.find((s) => s.status === 'running');
  if (running) return { type: 'waiting', step: running };

  const blocked = steps.find((s) => s.status === 'blocked');
  if (blocked) return { type: 'blocked', step: blocked };

  const depsSatisfied = (s) => (Array.isArray(s.dependsOn) ? s.dependsOn : []).every((id) => {
    const dep = byId.get(id);
    return dep && PLAN_STEP_TERMINAL_SUCCESS.has(dep.status);
  });

  const pending = steps.filter((s) => s.status === 'pending');
  const runnable = pending.find(depsSatisfied);
  if (runnable) return { type: 'run', step: runnable };
  // No pending step is runnable and nothing is running → the plan can't progress
  // (a dependency failed/missing, or a cycle). Surface as residuals.
  if (pending.length) return { type: 'stuck', steps: pending };

  const failed = steps.filter((s) => s.status === 'failed');
  if (failed.length) return { type: 'failed', steps: failed };
  return { type: 'complete' };
}

// A single cross-step result reference: `{{steps.<stepId>.result.<dotpath>}}`.
// The reference resolves to a value produced by an EARLIER (terminal-success)
// step's persisted `result` — the id-only summary `summarizeResult` stored (e.g.
// a created series' `result.id`). stepIds allow letters/digits/`_`/`-`; the path
// is a dotted key list into the result object.
// One source for the reference grammar; the anchored form (whole-value → raw
// type preserved) and the global form (embedded → stringified) derive from it so
// widening the id/path character classes can't diverge the two.
const STEP_REF_BODY = String.raw`\{\{\s*steps\.([\w-]+)\.result\.([\w.-]+)\s*\}\}`;
const STEP_REF_ANCHORED = new RegExp(`^${STEP_REF_BODY}$`);
const STEP_REF_GLOBAL = new RegExp(STEP_REF_BODY, 'g');
// Fast-path sentinel — the grammar's opening (`{{`, optional whitespace,
// `steps.`). MUST stay as tolerant as STEP_REF_BODY's prefix or a
// whitespace-padded reference the resolver WOULD match slips past the early-out
// and dispatches as a literal. Non-global so `.test()` carries no lastIndex.
const STEP_REF_SENTINEL = /\{\{\s*steps\./;

/**
 * Resolve `{{steps.<stepId>.result.<path>}}` references in a plan step's `args`
 * against the plan's already-completed steps (#2773). The executor otherwise
 * dispatches `args` verbatim and never interpolated prior results — so a step
 * that needs a just-minted id (the classic case: a `series` commission where
 * `pipeline_startSeriesAutopilot` needs the id `pipeline_createSeries` mints)
 * had no way to reference it, and could only ever create an empty series.
 *
 * A whole-string reference (`"{{steps.create-series.result.id}}"`) substitutes
 * the RAW resolved value (type preserved); an embedded reference inside a longer
 * string is stringified in place. References are resolved recursively through
 * nested arrays/objects in `args`.
 *
 * Pure + side-effect-free (exported for direct unit testing). Returns
 * `{ args, error }`: `error` is a non-null human-readable string when any
 * reference points at an unknown step, a step that is not terminal-success, or a
 * missing result key — the executor treats that as a planning error (fail the
 * step → bounded re-plan) rather than dispatching an unresolved `{{…}}` literal.
 *
 * @param {{stepId?: string, args?: object}} step
 * @param {{steps?: Array<object>}} plan
 */
export function resolvePlanStepArgs(step, plan) {
  const args = step?.args || {};
  // Fast path: the vast majority of steps carry no references. A cheap
  // serialize-and-scan for the reference opener returns the args untouched
  // without building the step index or walking/cloning the tree.
  if (!STEP_REF_SENTINEL.test(JSON.stringify(args))) return { args, error: null };

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const byId = new Map(steps.map((s) => [s.stepId, s]));
  const errors = [];

  const resolveRef = (stepId, path) => {
    const dep = byId.get(stepId);
    if (!dep) { errors.push(`references unknown step "${stepId}"`); return undefined; }
    if (!PLAN_STEP_TERMINAL_SUCCESS.has(dep.status)) {
      errors.push(`references step "${stepId}" which is not complete (status: ${dep.status || 'pending'})`);
      return undefined;
    }
    // Dry-run preview: a step dispatched in dry-run mode settles `done` with only
    // `{ planned: true }` and mints no real id, so a reference into it has nothing
    // to resolve. Substitute a synthetic placeholder rather than erroring, so the
    // whole-plan preview walk completes (the downstream step is itself dry-run and
    // never uses the value) instead of failing into a spurious re-plan.
    if (dep.result?.planned === true) return `dry-run:${stepId}.${path}`;
    let val = dep.result;
    for (const seg of path.split('.')) val = val == null ? undefined : val[seg];
    if (val === undefined || val === null) {
      errors.push(`references missing result "${path}" on step "${stepId}"`);
      return undefined;
    }
    return val;
  };

  const resolveString = (str) => {
    if (!str.includes('{{')) return str;
    const whole = STEP_REF_ANCHORED.exec(str);
    if (whole) {
      const v = resolveRef(whole[1], whole[2]);
      return v === undefined ? str : v;
    }
    return str.replace(STEP_REF_GLOBAL, (m, stepId, path) => {
      const v = resolveRef(stepId, path);
      return v === undefined ? m : String(v);
    });
  };

  const resolveValue = (val) => {
    if (typeof val === 'string') return resolveString(val);
    if (Array.isArray(val)) return val.map(resolveValue);
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = resolveValue(v);
      return out;
    }
    return val;
  };

  const resolvedArgs = resolveValue(args);
  // Belt-and-suspenders: the plan schema permits stepIds the reference grammar
  // (`[\w-]+`) can't parse (a dot, colon, space, or Unicode char). Such a
  // reference matches the sentinel but not STEP_REF_*, so it would survive
  // resolution as a literal and dispatch unresolved. If any `{{steps.…}}` is left
  // after a clean pass, fail the step (→ re-plan) instead — never dispatch a
  // literal placeholder. Skip when errors already fired (they carry the real cause).
  if (!errors.length && STEP_REF_SENTINEL.test(JSON.stringify(resolvedArgs))) {
    errors.push('contains an unresolved step reference — use the form {{steps.<stepId>.result.<key>}} with a word/hyphen stepId');
  }
  return { args: resolvedArgs, error: errors.length ? `Step "${step?.stepId}" ${errors.join('; ')}` : null };
}

// In-memory dedup, same role as completionHook's inflight sets. `inflightPlanner`
// covers the updateProject→enqueue window for the planner; `inflightPlanStep`
// covers a step dispatch until the tool returns, so a stop can mark it and a
// Resume cannot start the step again before what it queued is canceled.
// `planJobCleanups` holds the teardown for every armed long-running listener; an
// autopilot teardown returns the series id of a run this project started.
const inflightPlanner = new Set();
const inflightPlanStep = new Map();
const planJobCleanups = new Map();

function cancelStartedAutopilot(projectId, seriesId) {
  // Best-effort: a failed cancel must not abort the stop.
  try {
    cancelSeriesAutopilot(seriesId);
  } catch (e) {
    console.log(`⚠️ CD stop ${projectId}: cancel autopilot for series ${String(seriesId).slice(0, 8)} failed: ${e.message}`);
  }
}

/** For a hard stop: detach the project's step listeners, then cancel the autopilot runs it started. */
export function clearPlanListenersForProject(projectId) {
  const prefix = `${projectId}:`;
  for (const [key, dispatching] of inflightPlanStep) {
    if (key.startsWith(prefix)) dispatching.stopped = true;
  }
  for (const [key, teardown] of planJobCleanups) {
    if (!key.startsWith(prefix)) continue;
    const startedSeriesId = teardown();
    if (startedSeriesId) cancelStartedAutopilot(projectId, startedSeriesId);
  }
}

async function pausePlanWithResidual(projectId, reason) {
  await updateProject(projectId, { status: 'paused', failureReason: reason })
    .catch((e) => console.log(`⚠️ CD plan pause for ${projectId} failed: ${e.message}`));
  console.log(`⏸️  CD plan ${projectId} paused: ${reason}`);
}

function patchPlanStep(projectId, stepId, patch, expectedProductionRevision) {
  return updatePlanStep(
    projectId,
    stepId,
    expectedProductionRevision === undefined ? patch : { expectedProductionRevision, ...patch },
  );
}

async function finishRun(projectId, runId, status, failureReason) {
  if (!runId) return;
  await updateRun(projectId, runId, {
    status,
    completedAt: nowISO(),
    ...(failureReason ? { failureReason } : {}),
  }).catch((e) => console.log(`⚠️ CD plan finishRun ${runId} on ${projectId} failed: ${e.message}`));
}

// Pause is soft: a still-running step can settle while paused. Stop retires the
// listener and resets the step, and a subsequent dispatch records a different run.
async function isCurrentPlanRun(projectId, stepId, runId) {
  const project = await getProject(projectId);
  const step = project?.plan?.steps?.find(step => step.stepId === stepId);
  if (step?.status !== 'running') return false;
  const run = project.runs?.findLast(run => run.kind === 'plan-step' && run.stepId === stepId);
  return !runId || run?.runId === runId;
}

async function finishCurrentPlanRun(projectId, stepId, runId, status, reason) {
  if (!await isCurrentPlanRun(projectId, stepId, runId)) return false;
  await finishRun(projectId, runId, status, reason);
  return isCurrentPlanRun(projectId, stepId, runId);
}

function logPlanSettlementFailure(message, error) {
  if (error.code !== 'VIDEO_WORK_STALE') logFailureWithStack(message, error);
}

// Compact, id-only summary of a tool result so the plan step's `result` never
// bloats with a full render payload / record body (mirrors the run ledger's
// digest-not-payload rule).
function summarizeResult(result) {
  if (!result || typeof result !== 'object') return {};
  const out = {};
  for (const k of ['id', 'jobId', 'seriesId', 'issueId', 'universeId', 'workId', 'name', 'status']) {
    if (result[k] != null) out[k] = result[k];
  }
  return out;
}

// Flip the project to `planning` and hand the planner agent a fresh task. Shared
// by the no-plan-yet branch and the bounded re-planner so they can never drift on
// the in-flight bookkeeping. Callers own their own pre-guards AND must have taken
// `inflightPlanner` already (this releases it).
async function dispatchPlanner(projectId) {
  await updateProject(projectId, { status: 'planning' })
    .catch((e) => { inflightPlanner.delete(projectId); throw e; });
  const fresh = await getProject(projectId);
  if (isStructuredVisualCommission(fresh)) {
    // Keep the dispatch guard until the asynchronous data-only call settles.
    // The schedule/Run Now request is not held open by model inference.
    void (async () => {
      const { runStructuredVisualPlanner } = await import('./structuredVisualPlanner.js');
      const [assignment, pin] = await Promise.all([getStageAssignment('plan', fresh), fresh.directive.constraints.targetAbility === 'video' ? plannedVideoPin(fresh) : null]);
      return runStructuredVisualPlanner(fresh, assignment, { videoBackend: pin?.mode, videoModelId: pin?.modelId });
    })().catch(async error => {
      const current = await getProject(projectId).catch(() => null);
      if (current?.status === 'planning' && current.updatedAt === fresh.updatedAt) await pausePlanWithResidual(projectId, error.message);
      return false;
    }).then(async applied => {
      inflightPlanner.delete(projectId);
      if (applied || (await getProject(projectId).catch(() => null))?.status === 'planning') await advanceAfterPlanStepSettled(projectId);
    }).catch(error => logFailureWithStack(`❌ CD visual plan ${projectId} failed`, error));
    return;
  }
  await enqueuePlanTask(fresh).finally(() => inflightPlanner.delete(projectId));
}

/**
 * #4146 — bounded blocked-stage gate in front of every planner dispatch.
 *
 * The planner agent's deliverable is `PATCH /:id/plan`. When it exits cleanly
 * without PATCHing, completionHook now records the run `failed` — which is what
 * lets the guard above re-dispatch LIVE rather than at boot. But re-handing the
 * SAME task to a model that has already demonstrated it cannot perform the PATCH
 * just burns the provider in a tight loop (and the re-plan route can't even be
 * bounded by MAX_REPLAN_ROUNDS: `replanRounds` only advances when a plan actually
 * lands). After MAX_CONSECUTIVE_MISSED_DELIVERABLES empty completions, surface
 * the stage to the user instead — and close the streak so a Resume after
 * switching models starts from a clean budget.
 *
 * Returns true when the caller must NOT dispatch.
 */
async function plannerBlockedOnEmptyRuns(project) {
  const streak = exhaustedDeliverableStreak(project.runs, 'plan');
  if (!streak) return false;
  await closeDeliverableStreak(project.id, project.runs, 'plan');
  await pausePlanWithResidual(project.id, blockedStageReason('plan', streak));
  return true;
}

async function enqueuePlannerOnce(project) {
  const projectId = project.id;
  const hasInflightPlanRun = (project.runs || []).some(
    (r) => r.kind === 'plan' && !RUN_TERMINAL_STATUSES.has(r.status),
  );
  if (hasInflightPlanRun || inflightPlanner.has(projectId)) return;
  if (await plannerBlockedOnEmptyRuns(project)) return;
  inflightPlanner.add(projectId);
  return dispatchPlanner(projectId);
}

/**
 * The generalized advance loop. Pure next-step over the plan, idempotent, safe
 * to call from a CoS completion, a media-job settle, boot recovery, or a manual
 * resume — it re-reads project state and derives the one next action every time.
 *
 * @param {string} projectId
 */
export async function advanceAfterPlanStepSettled(projectId) {
  const project = await getProject(projectId).catch(() => null);
  if (!project) return;
  if (project.workspace === 'video') {
    const { videoReviewAllowsDispatch } = await import('./videoReview.js');
    if (!await videoReviewAllowsDispatch(projectId, [])) return;
  }
  if (project.status === 'paused' || project.status === 'failed') return;
  // Legacy video project — the scene loop owns it; never plan-advance it.
  if (!project.directive) return;

  // No plan yet → enqueue the planner (mirrors the no-treatment branch).
  if (!Array.isArray(project.plan?.steps)) {
    return enqueuePlannerOnce(project);
  }

  const action = deriveNextPlanAction(project.plan);
  switch (action.type) {
    case 'waiting':
      // A step is running (a long-running job in flight). Its settle re-fires us.
      return;
    case 'blocked':
      return pausePlanWithResidual(
        projectId,
        `Step "${action.step.stepId}" is blocked: ${action.step.result?.reason || 'awaiting human review'}`,
      );
    case 'stuck':
      return pausePlanWithResidual(
        projectId,
        `No runnable step — ${action.steps.length} pending step(s) blocked by a failed or missing dependency`,
      );
    case 'failed':
      // Safety net: a step is 'failed' but the executor didn't route it (e.g. a
      // hand-edited/legacy record). Send it through the failure handler.
      return handlePlanStepFailure(projectId, action.steps[0]);
    case 'empty':
    case 'complete': {
      if (project.workspace === 'video') {
        const { runStitch } = await import('./stitchRunner.js');
        return runStitch(projectId);
      }
      // Promote the plan's produced video so the CD overview has an artifact to
      // show. Unlike the legacy scene/stitch flow (stitchRunner sets
      // finalVideoId), the directive-plan flow historically only flipped status
      // to `complete` — so a finished video commission looked like it "did
      // nothing" even though a render landed in the media library. A video
      // history entry's id === its jobId, so the last done video-render step's
      // jobId IS the final video id. Null when already set or a video-less plan
      // (e.g. a comic) — which also keeps a re-entry from re-writing state.
      const videoId = project.finalVideoId ? null : lastRenderedVideoJobId(project.plan);
      if (project.status !== 'complete' || videoId) {
        if (project.commissionProduction) {
          try {
            const { fileCommissionRenders } = await loadLateBoundService('commissionProduction');
            const added = await fileCommissionRenders(project);
            if (added.length && project.commissionProduction.destination) {
              const { finishCommissionDestination } = await loadLateBoundService('commissionDestination');
              await finishCommissionDestination(projectId);
            }
          } catch (error) {
            return pausePlanWithResidual(projectId, `The renders finished but could not be filed. ${error.message} Resume to retry filing.`);
          }
          if ((await getProject(projectId))?.status !== project.status) return;
        }
        const isMusicVideo = project.directive.constraints?.targetAbility === 'music-video';
        const failureReason = videoId && isMusicVideo ? await addMusicToFinalVideo(project, videoId) : null;
        const patch = { status: 'complete', ...(videoId ? { finalVideoId: videoId } : {}), ...(failureReason ? { failureReason } : {}) };
        await updateProject(projectId, patch)
          .catch((e) => console.log(`⚠️ CD plan complete for ${projectId} failed: ${e.message}`));
        console.log(`✅ CD plan ${projectId} complete${videoId ? ` (final video ${videoId})` : ''}`);
      }
      return;
    }
    case 'run':
      return runPlanStep(project, action.step);
    default:
      return;
  }
}

async function runPlanStep(project, step) {
  step = { ...step, expectedProductionRevision: project.workspace === 'video' ? project.videoWorkRevision || 0 : undefined };
  if (project.workspace === 'video') {
    const { videoReviewAllowsDispatch } = await import('./videoReview.js');
    if (!await videoReviewAllowsDispatch(project.id, ['script-shot-plan', 'references'])) return;
  }
  const projectId = project.id;
  const key = `${projectId}:${step.stepId}`;
  if (inflightPlanStep.has(key)) return;
  // A persisted 'running' run for this step means a concurrent advance already
  // dispatched it — don't double-dispatch.
  const alreadyRunning = (project.runs || []).some(
    (r) => r.kind === 'plan-step' && r.stepId === step.stepId && r.status === 'running',
  );
  if (alreadyRunning) return;
  const dispatching = { stopped: false };
  inflightPlanStep.set(key, dispatching);
  let run;
  let resolved;
  let resolvedStep = step;
  let dispatch;
  let discarded = false;
  try {
    try {
      if (project.status !== 'rendering') await updateProject(projectId, { status: 'rendering' });
      await patchPlanStep(projectId, step.stepId, { status: 'running', startedAt: nowISO() }, step.expectedProductionRevision);
      run = await recordRun(projectId, {
        kind: 'plan-step', stepId: step.stepId, toolName: step.toolName, status: 'running',
      });
      // Resolve cross-step result references in the args (#2773) so this step can
      // consume a prior step's minted id (e.g. a created series' `result.id`). The
      // RESOLVED step flows onward so downstream settle logic (e.g. the autopilot
      // listener's `step.args.seriesId`) sees the concrete id, not the ref.
      resolved = resolvePlanStepArgs(step, project.plan);
      resolvedStep = { ...step, args: resolved.args };
      if (!resolved.error && !dispatching.stopped) dispatch = await dispatchPlanStep(project, resolvedStep, dispatching);
    } catch (error) {
      // A stop can supersede a Video revision under these writes. A Resume that
      // already bailed on the key still needs the re-fire below.
      if (!dispatching.stopped) throw error;
      console.log(`⚠️ CD stop ${projectId}: step "${step.stepId}" dispatch abandoned: ${error.message}`);
    }
    if (dispatching.stopped && !survivesStop(step, dispatch)) {
      await discardStoppedDispatch(projectId, resolvedStep, run?.runId, dispatch);
      discarded = true;
    }
  } finally {
    inflightPlanStep.delete(key);
  }
  // No-op while the project stays stopped; dispatches again if it was resumed meanwhile.
  if (discarded) return advanceAfterPlanStepSettled(projectId);
  // A reference that can't be resolved is a planning error (a mis-authored plan) →
  // fail the step and route through bounded re-plan, never dispatch a literal `{{…}}`.
  if (resolved.error) {
    await finishRun(projectId, run?.runId, 'failed', resolved.error);
    const bumped = (step.retryCount || 0) + 1;
    await patchPlanStep(projectId, step.stepId, { status: 'failed', retryCount: bumped, result: { error: resolved.error } }, step.expectedProductionRevision);
    console.error(`❌ CD plan ${projectId}: step "${step.stepId}" ${resolved.error}`);
    return handlePlanStepFailure(projectId, { ...step, retryCount: bumped });
  }
  // Settle arms a long-running listener before its first await, so no stop can
  // slip between releasing the key and having a listener to detach.
  return settlePlanStepDispatch(projectId, resolvedStep, run?.runId, dispatch);
}

// Resolves to undefined, without calling the tool, when a stop lands during the service load.
function dispatchPlanStep(project, step, dispatching) {
  const projectId = project.id;
  console.log(`▶️  CD plan ${projectId}: dispatching step "${step.stepId}" (${step.toolName})`);
  const reference = productionReferenceIds(project.commissionProduction).includes(step.stepId);
  const targetAbility = reference ? 'image' : project.directive?.constraints?.targetAbility;
  const budgetCap = project.directive?.constraints?.budgetCap;
  // The commission form's Episodes number, enforced by the server so the planner can't widen it.
  const episodeCount = targetAbility === 'series' ? project.directive.constraints.generation?.episodeCount : null;
  // Outside the request lifecycle — catch so a throw becomes a settle, never an
  // unhandled rejection.
  return loadLateBoundService('creativeToolRegistry')
    .then(({ dispatchCreativeTool }) => (dispatching.stopped ? undefined : dispatchCreativeTool(step.toolName, step.args, {
      projectId,
      ...(project.commissionProduction ? {
        commissionStepId: step.stepId,
        checkCommissionActive() {
          if (dispatching.stopped) throw new Error('Commission stopped during dispatch.');
        },
      } : {}),
      ...(project.workspace === 'video' ? { videoStepId: step.stepId } : {}),
      ...(targetAbility ? { targetAbility } : {}),
      ...(budgetCap != null ? { budgetCap } : {}),
      ...(episodeCount ? { episodeCount } : {}),
    })))
    .catch((err) => ({ ok: false, threw: true, error: err.message }));
}

// What a stop cannot take back: a finished result, or a long-running start with no
// handle to cancel (re-running it on Resume would repeat the work).
function survivesStop(step, dispatch) {
  return dispatch?.ok === true
    && (!dispatch.longRunning || (!dispatch.result?.jobId && step.toolName !== AUTOPILOT_TOOL_NAME));
}

// Stop landed while the step was dispatching, before there was a job or listener for
// it to reach. Cancel what this dispatch started and leave the step to run on Resume.
// The caller still holds the in-flight key, so no newer run of the step can exist.
async function discardStoppedDispatch(projectId, step, runId, dispatch) {
  const result = dispatch?.ok === true ? dispatch.result : null;
  // `alreadyRunning`: the tool joined work someone else started.
  if (result && !result.alreadyRunning) {
    if (step.toolName === AUTOPILOT_TOOL_NAME) {
      if (result.runId) cancelStartedAutopilot(projectId, step.args?.seriesId);
    } else if (result.jobId) {
      const outcome = await cancelJob(result.jobId).catch((e) => ({ ok: false, error: e.message }));
      if (outcome?.ok === false) {
        console.log(`⚠️ CD stop ${projectId}: cancel job ${result.jobId} failed: ${outcome.error}`);
        // It rendered before the cancel: keep it rather than render it twice.
        if (outcome.status === 'completed') {
          const job = listJobs().find((j) => j.id === result.jobId) || { id: result.jobId };
          await finishRun(projectId, runId, 'completed');
          await patchPlanStep(projectId, step.stepId, { status: 'done', result: await finishedJobResult(job) });
          return;
        }
      }
    }
  }
  const stillRunning = await isCurrentPlanRun(projectId, step.stepId, runId);
  await finishRun(projectId, runId, 'failed', 'stopped while the step was dispatching');
  // stopProject resets the steps it saw running; this covers one marked running after its read.
  // No revision guard: the stop itself bumped a Video project's revision.
  if (stillRunning) await patchPlanStep(projectId, step.stepId, { status: 'pending' });
}

function describeGateRejection(step, dispatch) {
  const reason = dispatch?.reason || 'rejected';
  const isProjectBudget = reason === 'project-budget' && dispatch?.budgetCap != null;
  const used = dispatch?.used ?? 0;
  const stepResult = isProjectBudget ? { reason, budgetCap: dispatch.budgetCap, used } : { reason };
  const pauseMessage = isProjectBudget
    ? `Step "${step.stepId}" (${step.toolName}) rejected by the creative gate: ${reason} (${used}/${dispatch.budgetCap} autonomous actions today — raise the directive budget cap or wait until UTC midnight, then resume)`
    : `Step "${step.stepId}" (${step.toolName}) rejected by the creative gate: ${reason}`;
  return { reason, stepResult, pauseMessage };
}

function armLongRunningStepListener(projectId, step, runId, result) {
  const jobId = result?.jobId;
  if (jobId) {
    armPlanJobListener(projectId, step.stepId, jobId, runId, step.expectedProductionRevision);
    return true;
  }
  // Series Autopilot returns a run handle (`runId`), not a media jobId — settle
  // this step off the in-process autopilot event bus (CDO Phase 3, #2185): the
  // step stays `running` until the underlying autopilot run reaches a terminal
  // frame. A pause surfaces as a BLOCKED step (never auto-retried); an error
  // routes through the failure handler. `alreadyRunning` means the tool
  // attached to a live run instead of double-starting — we observe it the same.
  const seriesId = step.args?.seriesId;
  if (step.toolName === AUTOPILOT_TOOL_NAME && seriesId && result?.runId) {
    armAutopilotListener(projectId, step.stepId, seriesId, runId, result, step.expectedProductionRevision);
    return true;
  }
  return false;
}

async function completePlanStep(projectId, step, runId, result, doneLog) {
  await finishRun(projectId, runId, 'completed');
  await patchPlanStep(projectId, step.stepId, { status: 'done', result }, step.expectedProductionRevision);
  if (doneLog) console.log(doneLog);
  return advanceAfterPlanStepSettled(projectId);
}

async function settlePlanStepDispatch(projectId, step, runId, dispatch) {
  // Gate rejection (autonomy off / over budget / wrapped-service refusal): the
  // step did no work. Block it + pause so a human can raise the budget / flip
  // autonomy and Resume — the CD never silently retries around a governance stop.
  if (!dispatch || (dispatch.ok !== true && !dispatch.threw)) {
    const { reason, stepResult, pauseMessage } = describeGateRejection(step, dispatch);
    await finishRun(projectId, runId, 'failed', reason);
    await patchPlanStep(projectId, step.stepId, { status: 'blocked', result: stepResult }, step.expectedProductionRevision);
    return pausePlanWithResidual(projectId, pauseMessage);
  }
  // Real tool error → mark failed, then bounded re-plan or pause.
  if (dispatch.threw) {
    const error = dispatch.error || 'tool error';
    await finishRun(projectId, runId, 'failed', error);
    const bumped = (step.retryCount || 0) + 1;
    await patchPlanStep(projectId, step.stepId, { status: 'failed', retryCount: bumped, result: { error } }, step.expectedProductionRevision);
    return handlePlanStepFailure(projectId, { ...step, retryCount: bumped });
  }
  // dry-run — the whole plan is walked as a preview (no side effects executed).
  if (dispatch.planned || dispatch.mode === 'dry-run') {
    return completePlanStep(projectId, step, runId, { planned: true });
  }
  // Long-running (media render / job): stay `running` until the underlying job
  // settles; a completion event re-fires the loop.
  if (dispatch.longRunning) {
    if (armLongRunningStepListener(projectId, step, runId, dispatch.result)) return;
    // A long-running tool with no observable handle at all — mark done on start so
    // the plan makes progress; the underlying work continues on its own.
    console.log(`⚠️ CD plan ${projectId}: step "${step.stepId}" (${step.toolName}) is long-running with no observable handle — marking done on start`);
    return completePlanStep(projectId, step, runId, summarizeResult(dispatch.result));
  }
  // Synchronous success (free / llm non-long-running).
  return completePlanStep(projectId, step, runId, summarizeResult(dispatch.result), `✅ CD plan ${projectId}: step "${step.stepId}" done`);
}

// Bounded re-planning (autopilot's convergence-pause contract): on a step
// failure the planner may revise the remaining steps at most MAX_REPLAN_ROUNDS
// times, then the project pauses with residuals for human review.
async function handlePlanStepFailure(projectId, step) {
  const project = await getProject(projectId).catch(() => null);
  if (project?.workspace === 'video' && (project.videoExecution?.attempts || []).some(attempt => attempt.status === 'uncertain')) {
    return pausePlanWithResidual(projectId, 'A Video submission is uncertain. Reconcile its job before retrying.');
  }
  if (!project || project.status === 'paused' || project.status === 'failed') return;
  const rounds = project.plan?.replanRounds || 0;
  const maxReplans = project.workspace === 'video' ? project.videoExecution?.limits?.maxReplans ?? 0 : MAX_REPLAN_ROUNDS;
  if (rounds < maxReplans && !inflightPlanner.has(projectId)) {
    // MAX_REPLAN_ROUNDS alone cannot bound this path: `replanRounds` is bumped by
    // applyPlan, so a planner that never PATCHes leaves it at the same value and
    // this branch would re-fire forever (#4146). The empty-run gate is what
    // terminates that loop.
    if (await plannerBlockedOnEmptyRuns(project)) return;
    console.log(`🔁 CD plan ${projectId}: step "${step.stepId}" failed — re-planning (round ${rounds + 1}/${maxReplans})`);
    inflightPlanner.add(projectId);
    await dispatchPlanner(projectId);
    return;
  }
  // The failure is saved on the step before this runs, whichever way the step ended.
  const error = project.plan?.steps?.find(({ stepId }) => stepId === step.stepId)?.result?.error;
  return pausePlanWithResidual(
    projectId,
    `Step "${step.stepId}" (${step.toolName || 'tool'}) failed after ${rounds} re-plan round(s)${error ? `: ${error}` : ' — paused for human review'}`,
  );
}

// A re-plan submits a new render, so a paid job that may be billed, or a provider out
// of quota, blocks the step for the user instead (the scene rule, sceneRetryPolicy.js).
// The Video workspace reconciles its own receipts in handlePlanStepFailure.
async function planJobHold(projectId, job) {
  if ((await getProject(projectId))?.workspace === 'video') return null;
  // A canceled job that never reached the provider cost nothing.
  if (job.status === 'canceled' && !job.remoteSubmittedAt) return null;
  return failedJobHold({ job, subject: 'This step' });
}

/** Listen again to a plan step's render that outlived the process that queued it (boot recovery). */
export function adoptPlanStepJob(project, stepId, jobId, runId) {
  armPlanJobListener(project.id, stepId, jobId, runId, project.workspace === 'video' ? project.videoWorkRevision || 0 : undefined);
}

// Register a one-shot listener that settles a long-running plan step when its
// media job reaches a terminal state. Idempotent teardown; closes the race where
// the job already settled between dispatch returning and the listener attaching.
// No local backstop timer needed here (unlike armAutopilotListener below): every
// media job carries its own per-job idle watchdog (mediaJobQueue/index.js) that
// unconditionally forces a 'completed'/'failed'/'canceled' emit within a bounded
// window regardless of job kind, so this listener can never wait forever.
function armPlanJobListener(projectId, stepId, jobId, runId, expectedProductionRevision) {
  const key = `${projectId}:${stepId}`;
  let fired = false;
  const teardown = () => {
    fired = true;
    mediaJobEvents.off('completed', settle);
    mediaJobEvents.off('failed', settle);
    mediaJobEvents.off('canceled', settle);
    planJobCleanups.delete(key);
  };
  function settle(job) {
    if (fired || job?.id !== jobId) return;
    teardown();
    const success = job.status === 'completed';
    // Runs outside the request lifecycle (media-queue emitter) — never throw out.
    maintenance.continueSettlement(async () => {
      if (!await finishCurrentPlanRun(projectId, stepId, runId, success ? 'completed' : 'failed', success ? undefined : job.error || `job ${job.status}`)) return;
      if (success) {
        await patchPlanStep(projectId, stepId, { status: 'done', result: await finishedJobResult(job) }, expectedProductionRevision);
        await advanceAfterPlanStepSettled(projectId);
      } else {
        const hold = await planJobHold(projectId, job);
        if (hold) {
          await patchPlanStep(projectId, stepId, { status: 'blocked', result: { jobId, jobStatus: job.status, reason: hold.reason } }, expectedProductionRevision);
          await advanceAfterPlanStepSettled(projectId);
          return;
        }
        await patchPlanStep(projectId, stepId, { status: 'failed', result: { jobId, jobStatus: job.status, ...(job.error ? { error: job.error } : {}) } }, expectedProductionRevision);
        await handlePlanStepFailure(projectId, { stepId, toolName: '(long-running job)', retryCount: 0 });
      }
    }).catch((e) => logPlanSettlementFailure(`❌ CD plan ${projectId} job settle for ${stepId} failed`, e));
  }
  mediaJobEvents.on('completed', settle);
  mediaJobEvents.on('failed', settle);
  mediaJobEvents.on('canceled', settle);
  planJobCleanups.set(key, teardown);
  console.log(`⏳ CD plan ${projectId}: step "${stepId}" waiting on job ${String(jobId).slice(0, 8)}`);
  // The job may already be terminal (settled between dispatch and attach) — its
  // event fired and won't repeat. Re-check and settle immediately if so.
  const current = listJobs().find((j) => j.id === jobId);
  if (current && (current.status === 'completed' || current.status === 'failed' || current.status === 'canceled')) {
    settle(current);
  }
}

// Compact summary of an autopilot terminal frame for the plan step `result` —
// carries the run id + the "clean complete but with residual concerns" counters
// the autopilot's own `complete` frame surfaces (#1572/#1573), so a plan reader
// sees the same qualifications an SSE client would.
function summarizeAutopilotResult(payload) {
  const out = {};
  for (const k of ['runId', 'steps', 'craftGapIssues', 'craftGapFindings', 'editorialCheckErrors']) {
    if (payload?.[k] != null) out[k] = payload[k];
  }
  return out;
}

// Map an autopilot terminal frame onto the plan step's persisted state.
//   - complete            → step `done`, advance the plan.
//   - paused / canceled   → step `blocked` (human-review pause; never auto-retried).
//   - error               → step `failed`, route through bounded re-plan.
// Runs off the event bus / a marker read — outside any request lifecycle — so it
// must never throw out (the caller wraps it, but keep it self-contained).
async function settleAutopilotStep(projectId, stepId, runId, payload, expectedProductionRevision) {
  const type = payload?.type;
  if (type === 'complete') {
    if (!await finishCurrentPlanRun(projectId, stepId, runId, 'completed')) return;
    await patchPlanStep(projectId, stepId, { status: 'done', result: summarizeAutopilotResult(payload) }, expectedProductionRevision);
    console.log(`✅ CD plan ${projectId}: autopilot step "${stepId}" complete`);
    return advanceAfterPlanStepSettled(projectId);
  }
  if (type === 'paused' || type === 'canceled') {
    const reason = payload?.reason
      || (type === 'canceled' ? 'autopilot run was canceled' : 'autopilot paused for human review');
    if (!await finishCurrentPlanRun(projectId, stepId, runId, 'failed', reason)) return;
    // BLOCKED, not failed — a pause is a human-review gate. The advance loop sees
    // the blocked step and pauses the whole plan with the reason; it is never
    // silently retried around (the autopilot pause contract).
    await patchPlanStep(projectId, stepId, {
      status: 'blocked',
      result: { reason, residualFindings: payload?.residualFindings || [], pauseKind: payload?.pauseKind || null },
    }, expectedProductionRevision);
    console.log(`⏸️  CD plan ${projectId}: autopilot step "${stepId}" blocked: ${reason}`);
    return advanceAfterPlanStepSettled(projectId);
  }
  // error frame.
  const error = payload?.error || 'autopilot run error';
  if (!await finishCurrentPlanRun(projectId, stepId, runId, 'failed', error)) return;
  await patchPlanStep(projectId, stepId, { status: 'failed', result: { error } }, expectedProductionRevision);
  return handlePlanStepFailure(projectId, { stepId, toolName: '(series autopilot)', retryCount: 0 });
}

// Read the persisted autopilot marker for the race where the run reached a
// terminal state between dispatch returning and our listener attaching (its
// event fired and won't repeat). Returns a synthetic terminal frame or null when
// the run is still `running`/absent (the live listener will catch the real one).
async function readAutopilotMarker(seriesId) {
  const series = await getSeries(seriesId).catch(nullIfMissing(SERIES_NOT_FOUND));
  const marker = series?.autopilot;
  if (!marker) return null;
  if (marker.status === 'done') {
    return { type: 'complete', runId: marker.runId, craftGapIssues: marker.craftGapIssues, craftGapFindings: marker.craftGapFindings, editorialCheckErrors: marker.editorialCheckErrors };
  }
  if (marker.status === 'paused') {
    return { type: 'paused', runId: marker.runId, reason: marker.lastError, residualFindings: marker.residualFindings || [], pauseKind: marker.pauseKind || null };
  }
  if (marker.status === 'error') {
    return { type: 'error', runId: marker.runId, error: marker.lastError };
  }
  return null; // 'running' or unknown — not terminal.
}

// Backstop for an autopilot run that goes fully silent after this listener
// attaches — a bug in a step runner, an unbounded internal await, or an
// event-bus mismatch would otherwise leave this listener (and the plan step)
// wedged in `running` forever, since unlike armPlanJobListener's media job
// (always terminated by mediaJobQueue's own per-job idle watchdog,
// server/services/mediaJobQueue/index.js) a whole autopilot run has no
// underlying watchdog of its own. Modeled as IDLE time, not a fixed wall-clock
// cap (mirrors mediaJobQueue's own idle-vs-wall-time choice) because a healthy
// run can legitimately drive many steps for hours — every step:start/
// step:complete/note frame the orchestrator broadcasts (seriesAutopilot/
// orchestrator.js) counts as activity and re-arms the window; only a run that
// stops emitting anything at all trips it.
const AUTOPILOT_LISTENER_IDLE_MS = 45 * 60 * 1000;

// Attach a listener to the in-process autopilot event bus for `seriesId`, settling
// the plan step on the first terminal frame. Idempotent teardown (reuses the
// shared planJobCleanups map so __resetPlanInflightState drops it too). Closes the
// already-terminal race via the persisted marker, mirroring armPlanJobListener.
function armAutopilotListener(projectId, stepId, seriesId, runId, apResult, expectedProductionRevision) {
  const key = `${projectId}:${stepId}`;
  let fired = false;
  let idleTimer;
  const teardown = () => {
    fired = true;
    autopilotEvents.off(seriesId, handler);
    clearTimeout(idleTimer);
    planJobCleanups.delete(key);
    // A run this step only joined belongs to someone else.
    return apResult?.alreadyRunning ? null : seriesId;
  };
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (fired) return;
      teardown();
      console.log(`⏱️ CD plan ${projectId}: step "${stepId}" autopilot run for series ${String(seriesId).slice(0, 8)} went silent for ${AUTOPILOT_LISTENER_IDLE_MS}ms — settling failed`);
      // Runs outside the request lifecycle (in-process event bus) — never throw out.
      (async () => {
        const reason = `autopilot run stalled — no activity for ${Math.round(AUTOPILOT_LISTENER_IDLE_MS / 60000)}m`;
        if (!await finishCurrentPlanRun(projectId, stepId, runId, 'failed', reason)) return;
        await patchPlanStep(projectId, stepId, { status: 'failed', result: { error: 'autopilot run stalled (idle backstop)' } }, expectedProductionRevision);
        await handlePlanStepFailure(projectId, { stepId, toolName: '(series autopilot)', retryCount: 0 });
      })().catch((e) => logPlanSettlementFailure(`❌ CD plan ${projectId} autopilot idle-backstop settle for ${stepId} failed`, e));
    }, AUTOPILOT_LISTENER_IDLE_MS);
    idleTimer.unref?.();
  };
  function handler(payload) {
    if (fired || !payload) return;
    if (!AUTOPILOT_TERMINAL_TYPES.has(payload.type)) {
      // Non-terminal frame (step:start, step:complete, note, …) — the run is
      // alive and making progress; re-arm the idle window rather than settling.
      armIdleTimer();
      return;
    }
    teardown();
    settleAutopilotStep(projectId, stepId, runId, payload, expectedProductionRevision)
      .catch((e) => logPlanSettlementFailure(`❌ CD plan ${projectId} autopilot settle for ${stepId} failed`, e));
  }
  autopilotEvents.on(seriesId, handler);
  planJobCleanups.set(key, teardown);
  armIdleTimer();
  console.log(`⏳ CD plan ${projectId}: step "${stepId}" attached to autopilot run for series ${String(seriesId).slice(0, 8)}${apResult?.alreadyRunning ? ' (already running)' : ''}`);
  // The run may already have reached a terminal state (settled between dispatch
  // returning and this attach) — its event fired and won't repeat. Re-check via
  // isAutopilotActive + the persisted marker and settle immediately if so.
  if (!isAutopilotActive(seriesId)) {
    (async () => {
      const marker = await readAutopilotMarker(seriesId);
      if (marker && !fired) {
        teardown();
        await settleAutopilotStep(projectId, stepId, runId, marker, expectedProductionRevision);
      }
    })().catch((e) => logPlanSettlementFailure(`❌ CD plan ${projectId} autopilot marker settle for ${stepId} failed`, e));
  }
}

// Test-only: clear module-level dedup + tear down any armed media-job listeners
// so a suite that leaves a long-running step pending can't leak a live listener
// into a later test.
export function __resetPlanInflightState() {
  for (const teardown of planJobCleanups.values()) teardown();
  planJobCleanups.clear();
  inflightPlanner.clear();
  inflightPlanStep.clear();
}
