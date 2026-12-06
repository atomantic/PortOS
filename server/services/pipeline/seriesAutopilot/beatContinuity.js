/**
 * Series Autopilot — whole-manuscript beat-continuity convergence loop (`runBeatContinuity`).
 */

import { recordDomainUsage } from '../../domainUsage.js';
import { listIssues } from '../issues.js';
import { analyzeBeatContinuity, resolveBeatContinuity } from '../arcPlanner.js';
import { MAX_BEAT_CONTINUITY_ROUNDS } from './config.js';
import {
  DIVERGENCE_PATIENCE, trackConvergence, convergencePauseReason, divergencePauseReason,
} from './convergence.js';
import { broadcast, budgetPause, providerOverrideOpts } from './session.js';
import { productionIssues } from './stepResolver.js';

// Whole-manuscript beat-continuity convergence loop (#1510). Mirrors
// runArcVerify's SHAPE one altitude down, not its guards: it has no checkpoint,
// no rollback of a regressive round (#3781) and no per-finding isolation
// (#3780), because none of those are reachable without a beat snapshot/restore
// pair — the arc gate's rest on `snapshotArcState`/`restoreArcState`, and beats
// have no equivalent. That, not oversight, is the asymmetry: verify the
// whole-book beat corpus, and on
// blocking findings resolve them by rewriting the offending issues' beats in
// place (resolveBeatContinuity → applyBeatResolutions, no beat-sheet
// regeneration), then re-verify. Bounded; pauses with the residual on
// non-convergence. Each verify + each resolve is budget-gated and bills one cos
// action, like the arc loop.
export async function runBeatContinuity(seriesId, record) {
  const maxRounds = Number.isInteger(record.options.maxBeatContinuityRounds)
    ? record.options.maxBeatContinuityRounds
    : MAX_BEAT_CONTINUITY_ROUNDS;
  // maxRounds === 0 means "skip the beat-continuity gate entirely".
  if (maxRounds === 0) {
    record.runState.beatContinuityChecked = true;
    return {};
  }
  let convergence = { best: null, sinceBest: 0 };
  for (let round = 1; round <= maxRounds; round += 1) {
    if (record.cancelRequested) return { canceled: true };
    const beforeVerify = await budgetPause();
    if (beforeVerify) return beforeVerify;
    const { issues } = await analyzeBeatContinuity(seriesId, providerOverrideOpts(record, 'judge'));
    await recordDomainUsage('cos', { actions: 1 });
    const blocking = issues.filter((i) => record.options.blockingSets.beatContinuity.has(i.severity));
    broadcast(seriesId, {
      type: 'verify:round', scope: 'beatContinuity', round, findings: issues.length, blocking: blocking.length,
    });
    if (blocking.length === 0) {
      record.runState.beatContinuityChecked = true;
      return {};
    }
    if (round === maxRounds) {
      return { pause: true, pauseKind: 'maxRounds', reason: convergencePauseReason('beatContinuity', maxRounds, blocking.length), residual: blocking };
    }
    // Divergence guard (#1571): bail when the resolve passes stop reducing blocking findings.
    convergence = trackConvergence(convergence, blocking.length);
    if (convergence.sinceBest >= DIVERGENCE_PATIENCE) {
      return { pause: true, pauseKind: 'divergence', reason: divergencePauseReason('beatContinuity', blocking.length, DIVERGENCE_PATIENCE), residual: blocking };
    }
    if (record.cancelRequested) return { canceled: true };
    // resolveBeatContinuity bills another action — recheck the budget so a
    // single step can't overspend the daily cap mid-loop.
    const beforeResolve = await budgetPause();
    if (beforeResolve) return beforeResolve;
    const scopedIssues = record.options.productionScope === 'first-issue'
      ? productionIssues(await listIssues({ seriesId }), record.options).map((issue) => issue.id)
      : undefined;
    const resolved = await resolveBeatContinuity(seriesId, {
      findings: blocking, ...providerOverrideOpts(record),
      ...(scopedIssues ? { allowedIssueIds: scopedIssues } : {}),
    });
    await recordDomainUsage('cos', { actions: 1 });
    if (resolved?.outsideScope) {
      return { pause: true, pauseKind: 'scope', reason: 'Continuity repair needs to rewrite a later drafted issue. Select whole-series production to rebuild its scripts and art; no beat edits were applied.', residual: blocking };
    }
    // No per-record counts here, and none missing: this resolver rewrites
    // episode beats and nothing else, so `episodesEdited` IS the whole account
    // of what it wrote — unlike the arc gate, whose resolver spans the arc,
    // volumes, character arcs and episodes (#3843).
    broadcast(seriesId, {
      type: 'resolve:round', scope: 'beatContinuity', round,
      episodesEdited: Array.isArray(resolved?.episodesResolved)
        ? resolved.episodesResolved.filter((e) => e?.corrected).length
        : 0,
    });
  }
  return {};
}
