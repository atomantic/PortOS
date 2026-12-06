/**
 * Series Autopilot — arc-verify convergence gate (`runArcVerify`).
 */

import { snapshotArcState, resolvedEpisodeEdits } from '../arcPlanner.js';
import { createArcMutationLedger } from '../arcMutationLedger.js';
import {
  MAX_ARC_VERIFY_ROUNDS, MAX_ARC_RESOLVE_RETRIES, resolveArcIsolationAttempts,
} from './config.js';
import {
  DIVERGENCE_PATIENCE, trackConvergence, convergencePauseReason, divergencePauseReason,
  regressionPauseReason, sameFinding, isBlockingSetRegression, isTargetedPatchRegression,
} from './convergence.js';
import { createDiscardedBank } from './discardedEvidence.js';
import { broadcast, budgetPause } from './session.js';
import { MAX_PLANNING_GATE_HANDOFFS, discardedSet, finishPlanningMutation } from './planningGateShared.js';
import {
  resolveArcFindings, resolveOutcome, arcResolveRunIds, recordArcResolveOutcome,
  verifyArcBlocking, restoreArcCheckpoint, isolateArcFindings,
} from './arcVerifyIsolate.js';

// Effective corrective-pass budget for the arc-verify gate this run: a per-run
// `maxArcResolveRetries` option wins, else the module default. Negative values
// clamp to 0 (revert and pause on the first regression). Mirrors
// `childRetryBudget` in childRuns.js.
function arcResolveRetryBudget(record) {
  const v = record.options.maxArcResolveRetries;
  return Number.isInteger(v) ? Math.max(0, v) : MAX_ARC_RESOLVE_RETRIES;
}

/**
 * The arc-verify gate. Thin wrapper over the round loop so the accumulator has
 * exactly ONE exit to be stamped onto (#3829): every pause the loop can produce
 * — regression, maxRounds, divergence, manual, and the budget/provider ones it
 * merely forwards — owes the next run the whole gate's history, not just the set
 * the final rollback threw away. Stamping it at each `return` instead put the
 * invariant in six places and missed the forwarded ones.
 *
 * It rides its own `runDiscarded` rather than widening `discarded`, because the
 * panel labels that field "what the reverted round produced" and it stops being
 * true once it carries the run. A run that reverted two different rewrites used
 * to hand its resume only the second, so the resumed resolver could re-author
 * the first.
 */
export async function runArcVerify(seriesId, record, opts = {}) {
  // Every blocker set THIS gate has discarded, newest first (see
  // `createDiscardedBank`). A rollback's evidence used to reach only the
  // corrective retry that immediately followed it: the next ordinary resolve
  // rebuilt its avoid list from scratch, so once a retry landed on a non-worse
  // but still-blocked state the resolver was free to re-author the exact rewrite
  // the gate had just reverted — the observed 2 → 1 → 5 (revert) → 1 → 2
  // (revert, out of retries) stall. Seeded with whatever a prior pause carried,
  // so a gate resumed twice still stamps the WHOLE history rather than only what
  // this run threw away.
  const bank = createDiscardedBank(Array.isArray(record.options.priorArcAvoidFindings)
    ? record.options.priorArcAvoidFindings
    : []);
  const outcome = await runArcVerifyRounds(seriesId, record, { ...opts, bank });
  return outcome?.pause ? { ...outcome, runDiscarded: bank.all() } : outcome;
}

async function runArcVerifyRounds(seriesId, record, { spineOnly = false, bank }) {
  const maxRounds = Number.isInteger(record.options.maxArcVerifyRounds)
    ? record.options.maxArcVerifyRounds
    : MAX_ARC_VERIFY_ROUNDS;
  // maxRounds === 0 means "skip verification entirely" — accept the arc as-is.
  if (maxRounds === 0) {
    record.runState[spineOnly ? 'arcSpineVerified' : 'arcVerified'] = true;
    return {};
  }
  // One label for every frame this gate emits. The two gates now RESOLVE
  // differently, not just verify differently, so a resolve frame labelled `arc`
  // from a spine round misreports the failure to both the status line and the
  // stall-diagnosis prompt that replays these frames.
  const scope = spineOnly ? 'arcSpine' : 'arc';
  // Which episode synopses each rollback is allowed to put back: the ones the
  // resolver reported writing after that checkpoint was taken, and nothing else
  // (see `createArcMutationLedger`). Shared with the isolation pass below, whose
  // retained patches a later rewind to an older checkpoint also has to undo.
  const ledger = createArcMutationLedger();
  const takeSnapshot = async () => ledger.hold(await snapshotArcState(seriesId));
  const restoreTo = (snapshot) => restoreArcCheckpoint(seriesId, ledger, snapshot);
  let convergence = { best: null, sinceBest: 0 };
  let changed = false;
  // Best verified checkpoint seen in this gate, paired with the exact arc /
  // volume / planning-synopsis state that produced it. Legacy whole-field
  // candidates are ordered by total blockers. A bounded exact patch that closes
  // its authorized targets may promote a larger newly exposed set instead—the
  // verifier's earlier smaller set was incomplete, not a better draft.
  let bestVerified = null;
  // The findings the previous round's auto-resolve was handed, plus the state of
  // the arc just before it ran — the two halves the regression guard below needs
  // to decide whether that round earned its edits.
  let lastResolve = null;
  // How many corrective passes the regression guard may still spend (#3781).
  // Reverting a bad candidate is not the same as being unable to try again: on a
  // regression the gate restores the best state and re-runs the resolver from
  // there with the rejected attempt's own findings attached as "do not author
  // these", and only pauses once that budget is gone. Without it the first bad
  // candidate ends the run, and resuming re-runs the identical prompt against
  // the identical state — so the gate could never clear itself unattended.
  let retriesLeft = arcResolveRetryBudget(record);
  // Single-finding attempts the isolation pass may still spend (#3780). Counted
  // across the whole gate, not per rollback, so a resolver that keeps trading
  // blockers can't turn every regression into another fan-out of provider calls.
  // Resolved on first use, when the round's own verification has said what a
  // verification costs on this series.
  let isolationLeft = null;
  // A verification already run against the state now in the store — the last one
  // the isolation pass billed. The next round is a re-confirmation of exactly
  // that state (nothing edits it in between), so re-running the gate's verifier
  // would buy the same answer for another 1 + volumes provider calls.
  let seededVerify = null;
  for (let round = 1; round <= maxRounds; round += 1) {
    if (record.cancelRequested) return { canceled: true };
    const verified = seededVerify || await verifyArcBlocking(seriesId, record, { spineOnly });
    seededVerify = null;
    if (verified.outcome) return verified.outcome;
    const { findings, blocking } = verified;
    broadcast(seriesId, {
      type: 'verify:round', scope, round, findings: findings.length,
      blocking: blocking.length, volumesChecked: verified.volumesChecked,
    });
    if (blocking.length === 0) {
      await recordArcResolveOutcome(lastResolve, record, { outcome: 'accepted', after: blocking, target: scope });
      record.runState[spineOnly ? 'arcSpineVerified' : 'arcVerified'] = true;
      if (!spineOnly && changed && !finishPlanningMutation(record, 'foundationGated')) {
        return {
          pause: true,
          pauseKind: 'planningOscillation',
          reason: `Foundation and arc verification could not jointly converge after ${MAX_PLANNING_GATE_HANDOFFS} repair handoffs. Review the remaining synopsis-level plan before drafting beats.`,
          residual: [],
        };
      }
      return {};
    }
    // Legacy whole-field candidates keep the strict total-count ordering that
    // prevents runaway rewrites. Finding-keyed exact patches own only their
    // targets: a larger set of unrelated findings can be an exhaustive judge
    // exposing pre-existing work, so only a surviving/escalated target proves
    // that bounded patch regressed. Checked before maxRounds/divergence so a
    // demonstrated regression never becomes the live checkpoint.
    // Reverting is unconditional; PAUSING is not — see the corrective pass below.
    const regressed = lastResolve && (lastResolve.exactTextMode
      ? isTargetedPatchRegression(lastResolve.blocking, blocking)
      : isBlockingSetRegression(lastResolve.blocking, blocking));
    if (regressed) {
      await recordArcResolveOutcome(lastResolve, record, { outcome: 'rejected', after: blocking, target: scope });
      const rollbackTarget = bestVerified || lastResolve;
      const rollback = await restoreTo(rollbackTarget.snapshot);
      const discarded = discardedSet(blocking);
      bank.record(discarded);
      // Neither second chance is worth its LLM call without a round left to
      // VERIFY what it wrote: spending one on the final round would bill a
      // rewrite nothing ever checks, and would fall out of the loop past every
      // `return` below.
      const roundLeftToVerify = round < maxRounds;
      const mixed = rollback.checkpointMatched === false;
      const canRetry = !mixed && retriesLeft > 0 && roundLeftToVerify;
      if (isolationLeft === null) {
        isolationLeft = resolveArcIsolationAttempts(record.options, verified.volumesChecked);
      }
      // Escalation after the whole-set corrective passes are spent: split the
      // residual and try its findings one at a time (#3780). Only worth its spend
      // on a residual that can actually be taken apart — isolating a lone finding
      // re-issues the exact call the corrective pass just made.
      const canIsolate = !mixed && isolationLeft > 0 && roundLeftToVerify && rollbackTarget.blocking.length > 1;
      broadcast(seriesId, {
        type: 'resolve:rollback', scope, round,
        before: lastResolve.blocking.length, after: blocking.length,
        best: rollbackTarget.blocking.length,
        reverted: rollback.restored,
        episodesReverted: rollback.episodesRestored,
        skippedFields: rollback.skippedFields,
        checkpointMatched: rollback.checkpointMatched,
        retrying: canRetry || canIsolate,
      });
      // Pause is graceful at the verifier transaction boundary: the candidate
      // has now been independently judged and the regressive edit restored, so
      // the store is safe to hand back. Do not spend a corrective or isolation
      // call after the user has asked this convergence loop to stop.
      if (record.pauseRequested) {
        return {
          pause: true,
          pauseKind: 'manual',
          reason: 'paused by user after the active arc judgment completed',
          residual: rollbackTarget.blocking,
          discarded,
        };
      }
      if (mixed) {
        if (!roundLeftToVerify) {
          return {
            pause: true,
            pauseKind: 'regression',
            reason: 'Rollback preserved concurrent arc edits. Resume to verify the current plan.',
            discarded,
          };
        }
        lastResolve = null;
        bestVerified = null;
        convergence = { best: null, sinceBest: 0 };
        continue;
      }
      // Corrective pass (#3781): the revert above put the best verified state
      // back, so re-run the resolver against exactly the findings that state
      // has — this time carrying the rejected attempt's own findings as an
      // explicit "do not author these" list, which is the only new information
      // the gate has. Pausing here instead (the pre-#3781 behavior) hands the
      // user a run that a resume cannot advance: the same prompt over the same
      // state can regress the same way. Budget-gated and billed like any other
      // resolve, and bounded, so a resolver that keeps trading blockers still
      // reaches the pause below.
      if (canRetry) {
        retriesLeft -= 1;
        if (record.cancelRequested) return { canceled: true };
        const beforeRetry = await budgetPause();
        if (beforeRetry) return beforeRetry;
        const retried = await resolveArcFindings(seriesId, record, {
          findings: rollbackTarget.blocking,
          avoid: bank.avoid(discarded, rollbackTarget.blocking),
          spineOnly,
          onSeriesWrite: ledger.noteSeriesWrite,
        });
        ledger.note(resolvedEpisodeEdits(retried));
        if (retried?.applied !== false) changed = true;
        // The restored state is what the retry has to beat, so the next round
        // compares against ITS count — not the rejected candidate's, which
        // would let the retry regress back to the discarded draft for free.
        lastResolve = {
          ...rollbackTarget,
          runIds: arcResolveRunIds(retried),
          exactTextMode: retried?.patchMode === 'exact-text-v1',
        };
        broadcast(seriesId, {
          type: 'resolve:round', scope, round, retry: true, ...resolveOutcome(retried),
        });
        continue;
      }
      // Per-finding isolation (#3780): the whole-set passes have now failed
      // twice on this residual, but "the set can't be rewritten safely" is not
      // "no finding in it can be fixed". Falls through to the pause below when
      // nothing was retained.
      if (canIsolate) {
        const isolated = await isolateArcFindings(seriesId, record, {
          scope, round, spineOnly,
          baseline: rollbackTarget.blocking,
          bank,
          ledger,
          attemptsLeft: isolationLeft,
        });
        isolationLeft -= isolated.attempts;
        if (isolated.outcome) return isolated.outcome;
        if (isolated.mixed) {
          lastResolve = null;
          bestVerified = null;
          convergence = { best: null, sinceBest: 0 };
          continue;
        }
        if (isolated.accepted > 0) {
          changed = true;
          // Every retained patch was verified on its own, and acceptance forbids
          // a bigger or more severe set — so the composite state is at least as
          // good as the checkpoint and becomes the new one. Its verification is
          // handed to the next round, which is where the gate is allowed to
          // clear: nothing advances on the per-finding checks alone.
          bestVerified = { blocking: isolated.verified.blocking, snapshot: await takeSnapshot() };
          lastResolve = bestVerified;
          seededVerify = isolated.verified;
          continue;
        }
      }
      return {
        pause: true,
        pauseKind: 'regression',
        reason: regressionPauseReason(
          'arc',
          lastResolve.blocking.length,
          blocking.length,
          rollbackTarget.blocking.length,
          blocking.length === lastResolve.blocking.length,
        ),
        residual: rollbackTarget.blocking,
        discarded,
      };
    }
    // The previous resolver candidate survived an independent verification and
    // remains the live checkpoint. It is quality-accepted even when the count
    // ties (the gate separately rejects a worse severity mix above).
    await recordArcResolveOutcome(lastResolve, record, { outcome: 'accepted', after: blocking, target: scope });
    // A judge result is the atomic boundary for an arc round. When Pause was
    // requested while that provider call was running, retain its verdict and
    // stop here instead of silently dispatching another resolver + judge pair.
    if (record.pauseRequested) {
      return {
        pause: true,
        pauseKind: 'manual',
        reason: 'paused by user after the active arc judgment completed',
        residual: blocking,
      };
    }
    // A bounded patch that closed everything it was authorized to touch is a
    // new checkpoint even when the verifier now reports MORE unrelated work.
    // Rewinding to an earlier low count would merely restore the less exhaustive
    // judge's snapshot and throw away a verified causal correction.
    const exactTargetsClosed = lastResolve?.exactTextMode === true
      && !lastResolve.blocking.some((prior) => blocking.some((current) => sameFinding(prior, current)));
    const isNewBest = exactTargetsClosed || !bestVerified || blocking.length <= bestVerified.blocking.length;
    // Shared exit for the two bounded stops below: rewind only when the current
    // round is genuinely worse than the accepted checkpoint. Exact target
    // closure above promotes its current state, so a newly exhaustive finding
    // set cannot make the cap/divergence exit undo that verified repair.
    const rewind = async () => {
      if (isNewBest || !bestVerified) return { residual: blocking, discarded: [] };
      const rollback = await restoreTo(bestVerified.snapshot);
      const discarded = discardedSet(blocking);
      bank.record(discarded);
      return rollback.checkpointMatched === false
        ? { residual: [], discarded, reason: 'Rollback preserved concurrent arc edits. Resume to verify the current plan.' }
        : { residual: bestVerified.blocking, discarded };
    };
    if (round === maxRounds) {
      const { residual, discarded, reason } = await rewind();
      return { pause: true, pauseKind: 'maxRounds', reason: reason || convergencePauseReason('arc', maxRounds, residual.length), residual, discarded };
    }
    // Divergence guard (#1571): if the resolve passes stop reducing blocking
    // findings, bail now rather than burning the remaining rounds + budget.
    convergence = trackConvergence(convergence, blocking.length);
    if (convergence.sinceBest >= DIVERGENCE_PATIENCE) {
      const { residual, discarded, reason } = await rewind();
      return { pause: true, pauseKind: 'divergence', reason: reason || divergencePauseReason('arc', residual.length, DIVERGENCE_PATIENCE), residual, discarded };
    }
    if (record.cancelRequested) return { canceled: true };
    // resolveVerifyIssues bills another action — recheck the budget so a single
    // step can't overspend the daily cap mid-loop.
    const beforeResolve = await budgetPause();
    if (beforeResolve) return beforeResolve;
    // Snapshot before the rewrite lands (two record reads, no LLM spend) so the
    // regression guard at the top of the next round can undo it. A lower or
    // equal blocker count promotes the latest verified draft to the checkpoint;
    // equal counts can reflect different, narrower findings after real repairs.
    const snapshot = await takeSnapshot();
    if (isNewBest) bestVerified = { blocking, snapshot };
    // Resolve at the altitude this gate verified at: the spine round judged an
    // episode-empty plan, so its resolver may only patch the arc + volumes
    // (#3789). The later full arc gate keeps episode corrections, which is the
    // only place they can actually close a finding.
    const resolved = await resolveArcFindings(seriesId, record, {
      findings: blocking,
      avoid: bank.avoid([], blocking),
      spineOnly,
      onSeriesWrite: ledger.noteSeriesWrite,
    });
    ledger.note(resolvedEpisodeEdits(resolved));
    if (resolved?.applied === false) {
      await recordArcResolveOutcome(
        { blocking, runIds: arcResolveRunIds(resolved) },
        record,
        { outcome: 'rejected', after: blocking, target: scope },
      );
      seededVerify = verified;
      broadcast(seriesId, {
        type: 'resolve:no-change', scope, round, ...resolveOutcome(resolved),
      });
      continue;
    }
    changed = true;
    lastResolve = {
      blocking,
      snapshot,
      runIds: arcResolveRunIds(resolved),
      exactTextMode: resolved?.patchMode === 'exact-text-v1',
    };
    broadcast(seriesId, {
      type: 'resolve:round', scope, round, ...resolveOutcome(resolved),
    });
  }
  return {};
}
