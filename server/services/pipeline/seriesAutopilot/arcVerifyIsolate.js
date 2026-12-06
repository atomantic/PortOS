/**
 * Series Autopilot — arc-verify verification, outcome accounting, and
 * single-finding transactional isolation pass.
 */

import { recordDomainUsage } from '../../domainUsage.js';
import { getSeries } from '../series.js';
import {
  verifyArc, verifyVolume, resolveVerifyIssues,
  snapshotArcState, restoreArcState, resolvedEpisodeEdits,
} from '../arcPlanner.js';
import { sameFinding, containsFinding, isIsolatedFixSafe } from './convergence.js';
import { broadcast, budgetPause, providerOverrideOpts, seasonPreserveOpts } from './session.js';
import { recordModelOutcome } from './modelPerformance.js';
import { discardedSet } from './planningGateShared.js';

// The gate's one way to bill a resolve pass: same options, same usage
// accounting, at all three call sites (the round's resolve, the corrective
// retry, and each isolated single-finding attempt). Open-coding it a third time
// is how `spineOnly` (#3789) came to need patching into every copy.
export async function resolveArcFindings(seriesId, record, { findings, avoid, spineOnly, isolated = false, onSeriesWrite }) {
  const resolved = await resolveVerifyIssues(seriesId, {
    findings,
    avoid,
    spineOnly,
    isolated,
    onSeriesWrite,
    ...providerOverrideOpts(record),
    ...seasonPreserveOpts(record),
  });
  await recordDomainUsage('cos', { actions: 1 });
  return resolved;
}

// A resolver result carrying no counts (a test double, or a peer running an
// older build) reports zeros rather than a frame with holes in it.
const ZERO_MUTATIONS = Object.freeze({
  arcFieldsEdited: 0, volumesEdited: 0, characterArcsEdited: 0, episodesEdited: 0,
});

// What ONE resolver call did, as every telemetry frame reports it (#3843). Each
// attempt gets one — an applied round, a corrective retry, an isolated attempt,
// and a pass that wrote nothing — because the stall diagnosis counts resolver
// ATTEMPTS and used to be handed frames for only some of them. The per-record
// counts come from the resolver, the only layer holding both the pre- and
// post-commit state; `episodesEdited` among them is retained unchanged for
// existing consumers, but it was never a description of an arc-SPINE resolve.
export const resolveOutcome = (resolved) => ({
  applied: resolved?.applied !== false,
  ...(resolved?.mutations || ZERO_MUTATIONS),
  rejectedExactEdits: resolved?.rejectedExactEdits || 0,
  noChangeReason: resolved?.noChangeReason || null,
});

// A resolver's provider run is only a TECHNICAL success until the next
// independent arc verification decides whether its candidate remains in the
// plan. Keep quality scores "higher is better" across every pipeline stage by
// representing an arc result as the negative blocker count: 3 → 2 blockers is
// a +1 quality delta, while 3 → 4 is -1. The raw before/after blocker counts
// remain available in the verify/rollback telemetry frames.
export const arcResolveRunIds = (resolved) => (typeof resolved?.runId === 'string' && resolved.runId ? [resolved.runId] : []);
const arcQualityScore = (blocking) => (blocking.length === 0 ? 0 : -blocking.length);

export async function recordArcResolveOutcome(candidate, record, { outcome, after, target }) {
  const runIds = Array.isArray(candidate?.runIds) ? candidate.runIds : [];
  if (runIds.length === 0) return;
  // A bounded exact patch is judged on the finding(s) it was authorized to
  // touch. An exhaustive follow-up may expose unrelated latent blockers, but
  // those are new work for the next round—not a negative quality delta owned by
  // this provider response. Legacy whole-field rewrites still own the full set.
  const ownedAfter = candidate?.exactTextMode
    ? candidate.blocking.filter((prior) => after.some((current) => sameFinding(prior, current)))
    : after;
  await Promise.all(runIds.map((runId) => recordModelOutcome(runId, {
    role: 'creative',
    stage: record.currentStep || 'verifyArc',
    outcome,
    target,
    scoreBefore: arcQualityScore(candidate.blocking),
    scoreAfter: arcQualityScore(ownedAfter),
  }).catch(() => {})));
  // The same checkpoint can remain `lastResolve` for comparison after its
  // verdict. Consume its evidence once so later seeded/re-confirmation rounds
  // cannot count one provider run twice.
  candidate.runIds = [];
}

/**
 * One full pass of the arc gate's verifier at the altitude the gate runs at: the
 * arc spine alone in `spineOnly` mode, else the arc plus every volume synopsis.
 * Returns `{ findings, blocking, volumesChecked }`, or `{ outcome }` carrying the
 * run-ending result (a cancel or a budget pause) it hit partway through.
 *
 * Extracted so the per-finding isolation pass re-verifies EXACTLY the way the
 * round loop does. A second hand-rolled verify would be free to drift to a
 * different altitude, and an isolated patch accepted on a verification this gate
 * never runs is a patch nothing actually judged.
 */
export async function verifyArcBlocking(seriesId, record, { spineOnly }) {
  const beforeVerify = await budgetPause();
  if (beforeVerify) return { outcome: beforeVerify };
  const { issues: arcFindings } = await verifyArc(seriesId, {
    ...providerOverrideOpts(record, 'judge'),
    spineOnly,
  });
  await recordDomainUsage('cos', { actions: 1 });
  // The spine round judges an episode-empty plan and checks no volumes, so it
  // has no use for the series record — don't read it just to iterate nothing.
  const seasons = spineOnly ? [] : ((await getSeries(seriesId)).seasons || []);
  const volumeFindings = [];
  for (const season of seasons) {
    if (record.cancelRequested) return { outcome: { canceled: true } };
    const beforeVolumeVerify = await budgetPause();
    if (beforeVolumeVerify) return { outcome: beforeVolumeVerify };
    const { issues } = await verifyVolume(seriesId, season.id, {
      ...providerOverrideOpts(record, 'judge'),
      // This gate's resolver rewrites the synopsis-level arc/volumes, not
      // issue beats. Existing beat sheets get their own continuity gate later.
      synopsisOnly: true,
    });
    await recordDomainUsage('cos', { actions: 1 });
    for (const finding of issues) {
      volumeFindings.push({
        ...finding,
        volumeId: season.id,
        location: `volume ${season.number ?? '?'}${finding.location ? ` — ${finding.location}` : ''}`,
      });
    }
  }
  const findings = [...arcFindings, ...volumeFindings];
  return {
    findings,
    blocking: findings.filter((finding) => record.options.blockingSets.arc.has(finding.severity)),
    volumesChecked: seasons.length,
  };
}

export const restoreArcCheckpoint = (seriesId, ledger, snapshot) => restoreArcState(seriesId, snapshot, {
  episodeEdits: ledger.since(snapshot),
  seriesWrites: ledger.seriesWritesSince(snapshot),
});

/**
 * Resolve a residual one finding at a time, transactionally (#3780).
 *
 * The round loop rewrites the whole residual in one call and keeps or reverts
 * that candidate as a unit, so a rewrite that closed two findings cleanly and
 * broke a third leaves the gate holding nothing. This pass runs from the state
 * the caller has just restored (the best verified one) and, per finding:
 * snapshot → resolve THAT finding alone → re-verify the same way the gate does →
 * keep the patch only if `isIsolatedFixSafe`, else put the snapshot straight
 * back. So each accepted patch is one that demonstrably closed its own target
 * without growing or worsening the set, and a poisoned finding costs only its
 * own attempt instead of its neighbours' repairs.
 *
 * Each resolve runs in the resolver's `isolated` mode, because isolating the
 * FINDING was never enough to isolate the EDIT — see `isolatedCandidateRejection`
 * in arcPlanner/arcCore.js. A candidate it discards comes back unapplied, which
 * this loop reads as an attempt needing neither a rollback (nothing was written)
 * nor a verification round (the blocking set cannot have moved).
 *
 * `ledger` is the gate's shared mutation ledger: this pass holds its snapshot in
 * it and notes its own resolves, so a rejected attempt restores only the episode
 * synopses it actually wrote — and a RETAINED one is visible to a later rewind
 * in the round loop, which would otherwise have no record of it.
 *
 * Bounded by `attemptsLeft` and budget-gated per attempt like every other
 * resolve. Returns `{ accepted, attempts, verified }` — `verified` being the
 * full verification of the state now standing in the store, which the caller
 * hands to its next round instead of re-billing the identical call — plus
 * `outcome` when the run ended mid-pass.
 *
 * The pass banks its own rejections (#3829). `evidence` is the gate's
 * accumulator: read per target rather than once for the whole pass, so a patch
 * rejected on target 1 is evidence target 3 gets — and evidence the ordinary
 * resolve after a successful isolation gets too. Computing it once up front
 * made every attempt repeat the prompt the previous one had just failed with.
 */
export async function isolateArcFindings(seriesId, record, { scope, round, spineOnly, baseline, bank, ledger, attemptsLeft }) {
  // The last verification that DESCRIBES THE STORE: it advances only on an
  // accepted patch, because a rejected one is rolled straight back to the state
  // its predecessor verified. So later targets are judged against what the
  // earlier ones left behind, and the caller can trust this as its next round's
  // verification. Null until the first patch is kept — the caller already holds
  // the baseline's verification in that case.
  let standing = null;
  let accepted = 0;
  let attempts = 0;
  // The store's state as of the last attempt that could have changed it, held
  // across attempts: a rejected candidate either never reached the store or was
  // restored to exactly this, so re-reading the series + every episode to
  // capture an identical snapshot is pure I/O. Dropped after an accepted patch,
  // which is the only thing that moves the store on.
  let snapshot = null;
  const blocking = () => standing?.blocking ?? baseline;
  for (const target of baseline) {
    if (attempts >= attemptsLeft) break;
    // An earlier accepted patch may have taken this one with it — paying a
    // resolve + a verify to re-close a finding that is already gone is pure spend.
    if (!containsFinding(blocking(), target)) continue;
    if (record.cancelRequested) return { accepted, attempts, verified: standing, outcome: { canceled: true } };
    const beforeResolve = await budgetPause();
    if (beforeResolve) return { accepted, attempts, verified: standing, outcome: beforeResolve };
    attempts += 1;
    const before = blocking().length;
    // The finding this attempt is spent on, as the telemetry names it: the
    // frame reports it verbatim (blank when the verifier gave no location), the
    // model-outcome record falls back to the gate's scope so a per-target
    // performance history is never keyed on an empty string.
    const targetLabel = typeof target.location === 'string' ? target.location : null;
    if (!snapshot) snapshot = ledger.hold(await snapshotArcState(seriesId));
    // Recomputed per target: earlier attempts in this same pass have banked
    // their rejections by now. Everything still standing is an active repair
    // target for this pass, so the whole set — not just `target` — is what the
    // avoid list is filtered against; the resolver is never told to both fix
    // and avoid the same finding.
    const avoid = bank.avoid([], blocking());
    const resolved = await resolveArcFindings(seriesId, record, {
      findings: [target], avoid, spineOnly, isolated: true, onSeriesWrite: ledger.noteSeriesWrite,
    });
    ledger.note(resolvedEpisodeEdits(resolved));
    // The resolver applied nothing — for an isolated attempt that means the
    // candidate was too broad to BE one (see `isolatedCandidateRejection`) and
    // was discarded before it touched the store. Nothing was written, so there
    // is nothing to restore and — more to the point — nothing to verify:
    // billing a full verification round here would buy back the blocking set
    // this attempt already holds. Nothing to bank as discarded evidence either:
    // no rewrite was ever verified, so there are no authored problems to warn
    // the next attempt about.
    if (resolved?.applied === false) {
      await recordArcResolveOutcome(
        { blocking: blocking(), runIds: arcResolveRunIds(resolved) },
        record,
        { outcome: 'rejected', after: blocking(), target: targetLabel ?? scope },
      );
      broadcast(seriesId, {
        type: 'resolve:isolate', scope, round, attempt: attempts,
        target: targetLabel ?? '',
        before, after: before, kept: false,
        reason: resolved.reason || 'the resolver applied nothing',
        ...resolveOutcome(resolved),
      });
      continue;
    }
    const verified = await verifyArcBlocking(seriesId, record, { spineOnly });
    if (verified.outcome) {
      // The run is ending mid-attempt, so this patch can never be judged. Put
      // the snapshot back rather than leaving an unverified rewrite in a plan
      // the user is about to be handed.
      await restoreArcCheckpoint(seriesId, ledger, snapshot);
      return { accepted, attempts, verified: standing, outcome: verified.outcome };
    }
    const kept = isIsolatedFixSafe(target, blocking(), verified.blocking);
    await recordArcResolveOutcome(
      { blocking: blocking(), runIds: arcResolveRunIds(resolved) },
      record,
      {
        outcome: kept ? 'accepted' : 'rejected',
        after: verified.blocking,
        target: targetLabel ?? scope,
      },
    );
    if (kept) {
      accepted += 1;
      standing = verified;
      // The store has moved past the held snapshot — the next attempt has to
      // capture the state this patch left behind, not the one before it.
      snapshot = null;
    } else {
      const rollback = await restoreArcCheckpoint(seriesId, ledger, snapshot);
      // The verified consequence of a rewrite the gate just threw away — the
      // same evidence a whole-set rollback banks, at single-finding grain.
      // Without this the pass paid a resolve + a verify to learn something no
      // later attempt (or the round that follows) ever hears about.
      bank.record(discardedSet(verified.blocking));
      if (rollback.checkpointMatched === false) return { accepted, attempts, mixed: true };
    }
    broadcast(seriesId, {
      type: 'resolve:isolate', scope, round, attempt: attempts,
      target: targetLabel ?? '',
      before, after: verified.blocking.length, kept,
      ...resolveOutcome(resolved),
    });
  }
  return { accepted, attempts, verified: standing };
}
