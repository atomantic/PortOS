/**
 * Series Autopilot — pre-arc character foundation preflight and
 * foundation-quality convergence gate (`runCharacterFoundation`, `runFoundationGate`).
 */

import { isRunCanceledError } from '../../../lib/aiToolkit/errorDetection.js';
import { recordDomainUsage } from '../../domainUsage.js';
import {
  judgeFoundation, applyFoundationFix, establishCharacterFoundation,
  residualFindings, snapshotFoundationState, readFoundationCharacterProgress,
  DEFAULT_FOUNDATION_THRESHOLD,
} from '../foundationJudge.js';
import { MAX_FOUNDATION_ROUNDS } from './config.js';
import {
  DIVERGENCE_PATIENCE, foundationPauseReason, foundationDivergenceReason,
} from './convergence.js';
import { createDiscardedBank } from './discardedEvidence.js';
import { broadcast, budgetPause, providerOverrideOpts, roleLlm, seasonPreserveOpts } from './session.js';
import { recordModelOutcome } from './modelPerformance.js';
import { MAX_PLANNING_GATE_HANDOFFS, discardedSet, finishPlanningMutation } from './planningGateShared.js';
import {
  readFoundationVerdict, settleFoundationRepair, advanceDimensionConvergence,
} from './foundationRepair.js';

// A chunked repair can start several calls, or fail local validation before
// the first one. Preserve the single-call fallback for provider failures.
async function billFailedRepair(err, calls) {
  if (!calls && err?.code === 'CHARACTER_REPAIR_INVALID') return;
  await recordDomainUsage('cos', { actions: Math.max(1, calls) });
}

// Character-first preflight. This runs only when a macro arc still needs to be
// generated; the later whole-foundation gate remains the post-arc reconciliation
// pass after the full synopsis plan exists.
export async function runCharacterFoundation(seriesId, record) {
  // Latch before the call so a no-op/skip cannot route back into the same stage
  // forever. A failed call pauses the run; resume starts a fresh record/latch.
  record.runState.characterFoundationEstablished = true;
  const before = await budgetPause();
  if (before) return before;
  const hooks = providerOverrideOpts(record);
  let calls = 0;
  let result;
  try {
    result = await establishCharacterFoundation(seriesId, {
      ...hooks,
      onRunCreated: (runId) => {
        calls += 1;
        hooks.onRunCreated(runId);
      },
    });
  } catch (err) {
    const detail = (err?.message || String(err)).slice(0, 300);
    console.error(`❌ pre-arc character foundation failed — series=${seriesId.slice(0, 12)}: ${detail}`);
    await billFailedRepair(err, calls);
    broadcast(seriesId, {
      type: 'foundation:fix', phase: 'pre-arc', dimension: 'character', applied: false, reason: detail,
    });
    // A Stop (this run's Cancel, a /runs Stop, a host shutdown) killed the call
    // mid-flight. The spend above is real, but the run ended by request — hand
    // the loop a cancellation so it reaches the `canceled` terminal instead of
    // pausing with a "fix the provider" banner nobody asked for.
    if (isRunCanceledError(err)) return { canceled: true };
    if (err?.code === 'CHARACTER_REPAIR_INVALID') {
      return { pause: true, pauseKind: 'inapplicable', reason: detail, residual: [] };
    }
    return {
      pause: true,
      pauseKind: 'providerFailed',
      reason: `The pre-arc character foundation could not complete: ${detail}. Resume after fixing the provider; no plot arc was generated from an unfinished cast.`,
      residual: [],
    };
  }
  if (result?.ran) await recordDomainUsage('cos', { actions: Math.max(1, calls) });
  broadcast(seriesId, {
    type: 'foundation:fix', phase: 'pre-arc', dimension: 'character',
    applied: result?.applied === true, reason: result?.reason || null,
    charactersAdded: result?.charactersAdded || 0,
  });
  if (result?.ran && result?.applied !== true) {
    return {
      pause: true,
      pauseKind: 'inapplicable',
      reason: `The pre-arc character pass returned no usable foundation: ${result?.reason || 'no character changes were applied'}. The run stopped before spending on a plot arc.`,
      residual: [],
    };
  }
  return {};
}

// Foundation-quality convergence loop (#2176). Mirrors runArcVerify but gates on
// a WEIGHTED SCORE (not a blocking-findings count): judge the whole foundation,
// and while it's below the threshold, target the largest weighted deficit, apply the
// fix through the owning service (universe refine / character expand / arc
// resolve — force:false, never a raw write), then re-judge. The re-judge is
// content-hash-cached, so an unchanged foundation short-circuits (no LLM) and
// can't loop. Bounded; pauses with the residual per-dimension findings on
// non-convergence. Each judge + each fix bills one cos action, budget-gated like
// the arc loop. Convergence is tracked PER TARGET DIMENSION: foundation work can
// legitimately expose a different weak layer (a new antagonist can reveal a
// structure gap; a repaired structure can expose missing craft). Comparing all
// of those owned repairs to one global weighted-score high-water mark made a
// newly surfaced dimension look like divergence before its editor ran once.
//
// A repair whose independent re-judge does NOT show its target improving is
// rewound to the checkpoint taken before it — and then RETRIED, not treated as
// terminal: one rejected generative proposal says nothing about whether the
// dimension is repairable, and stopping on it stranded runs after a single fix
// out of a configured 12 rounds. Each retry starts from the verified checkpoint,
// counts against maxFoundationRounds and the per-dimension stall patience, and
// carries a note describing what was reverted so it can change strategy.
export async function runFoundationGate(seriesId, record) {
  // Same one-exit stamping as `runArcVerify` (#3829), for the same reason: every
  // pause the loop can produce owes the next run the whole gate's evidence, and
  // spelling that at each `return` is how the forwarded ones get missed. Keyed
  // by dimension — a rejected character repair says nothing about a structure
  // attempt — and seeded with what a prior pause carried.
  const bank = createDiscardedBank(record.options.priorFoundationAvoidFindings);
  const outcome = await runFoundationRounds(seriesId, record, { bank });
  return outcome?.pause ? { ...outcome, foundationDiscarded: bank.byKey() } : outcome;
}

async function runFoundationRounds(seriesId, record, { bank }) {
  const maxRounds = Number.isInteger(record.options.maxFoundationRounds)
    ? record.options.maxFoundationRounds
    : MAX_FOUNDATION_ROUNDS;
  // 0 rounds (or disabled) means "skip the gate entirely" — accept the
  // foundation as-is. The resolver already routes past a disabled gate, but a
  // dispatch that arrives here with 0 rounds still short-circuits cleanly.
  if (maxRounds === 0 || record.options.foundationGate === false) {
    record.runState.foundationGated = true;
    return {};
  }
  const threshold = Number.isFinite(record.options.foundationThreshold)
    ? record.options.foundationThreshold
    : DEFAULT_FOUNDATION_THRESHOLD;
  const judgeLlm = roleLlm(record, 'judge');
  const creativeLlm = roleLlm(record, 'creative');

  // Each owning editor gets its own convergence history. Invert the target's
  // raw score to a distance below 10 so trackConvergence's fewer-is-better
  // minimum logic applies unchanged. A target seen for the first time always
  // receives at least one repair attempt; repeated no-improvement in that same
  // dimension still trips the bounded divergence guard.
  const convergenceByDimension = new Map();
  // A repair remains provisional until the next independent judge proves that
  // it helped the dimension it was asked to fix. This is narrower than a global
  // score high-water mark: a genuinely improved target may expose another weak
  // layer, but an unchanged target cannot keep edits by moving the problem.
  let pendingRepair = null;
  // What the last REJECTED (and reverted) attempt for a dimension looked like:
  // the strategy note describing what was just reverted, the set that attempt
  // discarded (what the pause renders), plus the rewind notice to report if that
  // dimension ends up exhausting its patience. Deliberately last-only — the note
  // and the rewind notice describe ONE reverted attempt and go stale the moment
  // the dimension keeps a repair. The accumulating evidence a retry must avoid
  // authoring lives in `bank` instead, which is not cleared by an accepted
  // repair: a candidate this gate already rejected is still a candidate it
  // rejected, and the arc gate keeps its history for the same reason (#3835).
  const rejectionByDimension = new Map();
  // A terminal pause for `dimension`, folding in its last rewind when it had
  // one: the state being handed back is that checkpoint, and saying so is the
  // difference between a trustworthy pause and an unexplained rewind.
  // `rejectedKind` overrides the stop kind when the stop cause IS the rewinding.
  const foundationPause = (dimension, pauseKind, reason, judged, rejectedKind) => {
    const rejected = rejectionByDimension.get(dimension);
    return {
      pause: true,
      pauseKind: rejected && rejectedKind ? rejectedKind : pauseKind,
      reason: rejected ? `${reason} ${rejected.rewind}` : reason,
      residual: residualFindings(judged.dimensions),
      ...(rejected ? { discarded: rejected.discarded } : {}),
    };
  };
  const judgeCurrent = async () => {
    let judgeRunId = null;
    const judgeHooks = providerOverrideOpts(record, 'judge');
    const snap = await judgeFoundation(seriesId, {
      providerDefault: judgeLlm.providerOverride,
      modelDefault: judgeLlm.modelOverride,
      effortDefault: judgeLlm.effortOverride,
      onRunCreated: (runId) => {
        judgeRunId = runId;
        judgeHooks.onRunCreated(runId);
      },
      onRunSettled: judgeHooks.onRunSettled,
    });
    // A cached (content-hash unchanged) verdict did no LLM work — don't bill it.
    if (!snap.cached) await recordDomainUsage('cos', { actions: 1 });
    const verdict = readFoundationVerdict(snap, threshold);
    if (!snap.cached && judgeRunId) {
      await recordModelOutcome(judgeRunId, {
        role: 'judge', stage: 'foundationGate', outcome: 'valid',
        target: verdict.weak?.dimension || 'foundation', scoreAfter: verdict.score,
      }).catch(() => {});
    }
    return { snap, ...verdict };
  };
  let changed = false;
  for (let round = 1; round <= maxRounds; round += 1) {
    if (record.cancelRequested) return { canceled: true };
    const beforeJudge = await budgetPause();
    if (beforeJudge) return beforeJudge;
    // Never force: judgeFoundation is content-hash-cached, so an unchanged
    // foundation (a clean verdict from a prior run, or a fix that changed
    // nothing) returns the cached score with no LLM call — this IS the fast-pass
    // that stops an already-clean foundation looping. A real change (any fix, or
    // a user edit) flips the pinned hash and re-judges automatically.
    let { snap, score, gate, weak } = await judgeCurrent();
    broadcast(seriesId, {
      type: 'foundation:round', round, weightedScore: score, threshold,
      dimensionFloor: gate.dimensionFloor, failingDimensions: gate.failingDimensions,
      weakest: weak?.dimension || null,
    });
    if (pendingRepair) {
      const settled = await settleFoundationRepair(seriesId, pendingRepair, {
        snap, score, round, bank, rejectionByDimension,
      });
      pendingRepair = null;
      if (settled.pause) return settled.pause;
      if (settled.needsRejudge) {
        if (record.pauseRequested) {
          return { pause: true, pauseKind: 'manual', reason: 'Paused after preserving concurrent foundation edits. Resume to judge the current foundation.' };
        }
        const beforeRejudge = await budgetPause();
        if (beforeRejudge) return beforeRejudge;
        ({ snap, score, gate, weak } = await judgeCurrent());
      } else if (settled.restoredJudge) {
        snap = settled.restoredJudge;
        ({ score, gate, weak } = readFoundationVerdict(snap, threshold));
      }
    }
    if (gate.passes) {
      record.runState.foundationGated = true;
      if (changed && !finishPlanningMutation(record, 'arcVerified')) {
        return {
          pause: true,
          pauseKind: 'planningOscillation',
          reason: `Foundation and arc verification could not jointly converge after ${MAX_PLANNING_GATE_HANDOFFS} repair handoffs. Review the remaining synopsis-level plan before drafting beats.`,
          residual: residualFindings(snap.dimensions),
        };
      }
      return {};
    }
    // A graceful pause requested while the judge was working lands only after
    // any pending repair has been accepted or rolled back above. That preserves
    // the foundation transaction boundary while preventing another repair call.
    if (record.pauseRequested) {
      return {
        pause: true,
        pauseKind: 'manual',
        reason: 'paused by user after the active foundation judgment completed',
        residual: residualFindings(snap.dimensions),
      };
    }
    if (round === maxRounds || !weak) {
      const floorReason = gate.failingDimensions.length > 0
        ? `Foundation quality left ${gate.failingDimensions.join(', ')} below the ${gate.dimensionFloor} dimension floor after ${maxRounds} round(s). Strengthen those foundations and resume.`
        : foundationPauseReason(maxRounds, score, threshold);
      // The round bound is the stop cause even when the last attempt rewound —
      // that attempt still says what state the user is holding, so it rides the
      // reason rather than relabeling why the loop ended.
      return foundationPause(weak?.dimension, 'maxRounds', floorReason, snap);
    }
    // Divergence guard (#1571): bail only when repeated repairs fail to improve
    // THEIR OWN target. A global weighted high-water mark is not comparable
    // across different targets: improving character can make a previously
    // latent structure or craft gap judgeable and lower the aggregate score.
    const targetConvergence = advanceDimensionConvergence(convergenceByDimension, weak, snap);
    if (targetConvergence.sinceBest >= DIVERGENCE_PATIENCE) {
      const floorReason = gate.failingDimensions.length > 0
        ? `Foundation quality stopped improving with ${gate.failingDimensions.join(', ')} below the ${gate.dimensionFloor} dimension floor. Review those foundations and resume.`
        : foundationDivergenceReason(score, threshold, DIVERGENCE_PATIENCE);
      // A stall whose attempts were all REVERTED is reported as a regression:
      // the pre-#3818 gate raised that kind on the very first rewind, and the
      // state the user is handed — the pre-repair checkpoint — is the same one.
      return foundationPause(weak.dimension, 'divergence', floorReason, snap, 'regression');
    }
    if (record.cancelRequested) return { canceled: true };
    const beforeFix = await budgetPause();
    if (beforeFix) return beforeFix;
    // Deliberate catch (the one in this module): the repair is an LLM call, and
    // an LLM call fails for reasons that have nothing to do with the foundation
    // — a provider timeout, a dead CLI binary, a rate limit. Uncaught, it left
    // the orchestrator's catch to mark the WHOLE run `error` and stop, throwing
    // away every step the run had already completed, even though the failure is
    // transient and the next attempt would very likely succeed. Every other
    // dead end in this gate (locked arc, fully-locked cast, non-convergence)
    // pauses instead — a resumable state that keeps the run's position and
    // names what went wrong. A provider failure is the MOST transient of them,
    // so it gets the same treatment rather than the harshest one. The
    // promptRunner has already walked its full fallback cascade by the time
    // this throws, so there is no retry left to attempt here.
    const repairSnapshot = await snapshotFoundationState(seriesId);
    const repairWrites = { universe: [], series: [], arc: [], episodes: [] };
    // Measured off the checkpoint's own cast so the before/after pair differs
    // only in character content — null for every other dimension, which is what
    // switches the objective check off.
    const characterProgressBefore = weak.dimension === 'character'
      ? await readFoundationCharacterProgress(seriesId, repairSnapshot?.universe?.characters).catch(() => null)
      : null;
    let fix;
    const repairRunIds = [];
    const creativeHooks = providerOverrideOpts(record);
    const repairJudgeHooks = providerOverrideOpts(record, 'judge');
    // A retry after a reverted attempt gets the ORIGINAL judge gap/fix (the
    // foundation is back at that checkpoint) plus what the rejected re-judge
    // said, so it can change strategy instead of re-proposing the same edits.
    const priorRejection = rejectionByDimension.get(weak.dimension);
    const repairFinding = {
      ...(snap.dimensions?.[weak.dimension] || {}),
      ...(priorRejection ? { retryReason: priorRejection.note } : {}),
    };
    // EVERY candidate this dimension has discarded, not just the last one — a
    // dimension that rejected two different repairs used to hand the third
    // evidence of only the second, leaving the repairer free to re-author the
    // first.
    //
    // A rejected attempt banks the whole judged consequence it produced, not
    // just its own dimension's gap — damage it did elsewhere is frequently WHY
    // it was rejected. So the filter is the whole restored state's residual, not
    // just the target's: every gap standing in the checkpoint is something the
    // gate still intends to close, and telling an editor both "this is the
    // state's problem" and "never author this" is contradictory. What survives
    // is what the rejected candidates INTRODUCED.
    const avoidFindings = bank.avoid([], residualFindings(snap.dimensions), weak.dimension);
    try {
      fix = await applyFoundationFix(seriesId, weak.dimension, {
        finding: repairFinding,
        avoidFindings,
        providerOverride: creativeLlm.providerOverride,
        modelOverride: creativeLlm.modelOverride,
        judgeProviderDefault: judgeLlm.providerOverride,
        judgeModelDefault: judgeLlm.modelOverride,
        judgeEffortDefault: judgeLlm.effortOverride,
        judgeOnRunCreated: repairJudgeHooks.onRunCreated,
        judgeOnRunSettled: repairJudgeHooks.onRunSettled,
        ...seasonPreserveOpts(record),
        effortOverride: creativeLlm.effortOverride,
        onRunCreated: (runId) => {
          repairRunIds.push(runId);
          creativeHooks.onRunCreated(runId);
        },
        onRunSettled: creativeHooks.onRunSettled,
        onRepairWrite: (kind, write) => { repairWrites[kind].push(write); },
      });
    } catch (err) {
      const detail = (err?.message || String(err)).slice(0, 300);
      console.error(`❌ foundation repair failed (${weak.dimension}) — series=${seriesId.slice(0, 12)}: ${detail}`);
      await billFailedRepair(err, repairRunIds.length);
      broadcast(seriesId, {
        type: 'foundation:fix', round, dimension: weak.dimension, applied: false, reason: detail,
      });
      // Same rule as the pre-arc pass: an intentional stop is not a provider
      // failure, so end the run as canceled rather than pausing on a defect the
      // user never hit.
      if (isRunCanceledError(err)) return { canceled: true };
      if (err?.code === 'CHARACTER_REPAIR_INVALID') {
        return { pause: true, pauseKind: 'inapplicable', reason: detail, residual: residualFindings(snap.dimensions) };
      }
      return {
        pause: true,
        pauseKind: 'providerFailed',
        reason: `The foundation repair for ${weak.dimension} could not complete: ${detail}. The run kept everything it had finished — resume to retry, or switch the repair provider/model first.`,
        residual: residualFindings(snap.dimensions),
      };
    }
    await recordDomainUsage('cos', { actions: Math.max(1, repairRunIds.length, fix?.actions || 0) });
    const explicitlyRejectedRunIds = new Set(Array.isArray(fix?.rejectedRunIds) ? fix.rejectedRunIds : []);
    await Promise.all([...explicitlyRejectedRunIds].map((runId) => recordModelOutcome(runId, {
      role: 'creative', stage: 'foundationGate', outcome: 'rejected', target: weak.dimension,
    }).catch(() => {})));
    const retainedRepairRunIds = (Array.isArray(fix?.acceptedRunIds) ? fix.acceptedRunIds : repairRunIds)
      .filter((runId) => !explicitlyRejectedRunIds.has(runId));
    broadcast(seriesId, {
      type: 'foundation:fix', round, dimension: weak.dimension, applied: fix?.applied === true, reason: fix?.reason || null,
    });
    // A dimension whose owning service can't apply a fix (no linked universe, a
    // fully-locked cast, nothing left to fill) would loop unproductively — treat
    // an inapplicable fix as immediate non-convergence and pause for human
    // review rather than burning the remaining rounds re-judging an unchanged
    // foundation.
    if (fix?.applied !== true) {
      await Promise.all(retainedRepairRunIds.map((runId) => recordModelOutcome(runId, {
        role: 'creative', stage: 'foundationGate', outcome: fix?.reverted === true ? 'rejected' : 'invalid', target: weak.dimension,
      }).catch(() => {})));
      return {
        pause: true,
        pauseKind: 'inapplicable',
        reason: `Foundation gate can't auto-fix the weakest dimension (${weak.dimension}): ${fix?.reason || 'no change applied'}. Strengthen it manually, or lower the threshold, and resume.`,
        residual: residualFindings(snap.dimensions),
        // A structure repair that verified badly and reverted reports the arc
        // blockers it was judged on — they are not in `residual`, which carries
        // the dimension gaps, so this is the only place they reach the user.
        discarded: Array.isArray(fix?.discarded) ? discardedSet(fix.discarded) : [],
      };
    }
    pendingRepair = {
      dimension: weak.dimension,
      judge: snap,
      snapshot: repairSnapshot,
      repairWrites,
      runIds: retainedRepairRunIds,
      characterProgressBefore,
    };
    changed = true;
  }
  return {};
}
