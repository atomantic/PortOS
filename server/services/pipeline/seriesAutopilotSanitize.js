/**
 * Pipeline — Series Autopilot run-marker sanitizers and constants.
 *
 * Extracted from `series.js` (#21780). Bounds the transient autopilot breadcrumb
 * persisted on a series record so pause/resume banners, discarded-finding banks,
 * milestone maps, and diagnosis summaries stay within a predictable wire shape.
 */

import { CHECK_SEVERITIES } from '../../lib/editorial/checkInfra/taxonomy.js';
import { EFFORT_LEVELS } from '../../lib/provider/providerModels.js';
import { AUTOPILOT_LLM_STAGE_KINDS } from '../../lib/pipeline/pipelineSeriesConfig.js';
import { DIAGNOSIS_MAX_FILED } from './seriesAutopilot/diagnosisCore.js';
import { isStr, trimTo } from '../../lib/textUtils.js';

// Series Autopilot run marker (full autonomous mode). A thin, persisted
// breadcrumb of the in-memory orchestrator run (server/services/pipeline/
// seriesAutopilot.js) — NOT a step cursor. Resume is derived from the
// canonical series/issue state by the pure resolver, so all this needs to do
// is survive a restart for the "resume available / paused" UI and the
// boot-recovery demotion (running → paused). Persisted only when set so a
// series that never uses autopilot keeps its on-disk + wire shape stable
// (mirrors the `ephemeral` / `importDraft` conditional-spread convention).
export const AUTOPILOT_STATUSES = Object.freeze(['idle', 'running', 'paused', 'done', 'error']);
export const AUTOPILOT_STEP_MAX = 80;
export const AUTOPILOT_ERROR_MAX = 1000;
// The residual set is the user's work queue, so it holds the whole backlog.
const AUTOPILOT_RESIDUAL_MAX = 50;
// The discarded set is diagnostic context for a single decision, so it is capped
// tighter. This one is exported because the arc loop slices its own emission to
// this same constant — otherwise the live SSE frame would carry findings the
// record then silently drops, and the two would disagree about what was thrown
// away. The residual cap needs no such export: nothing emits residual pre-bounded.
export const AUTOPILOT_DISCARDED_MAX = 20;

// Why a bounded-retry gate paused the run. Convergence gates (#1571):
// `maxRounds` (the verify→resolve loop ran out of rounds) vs `divergence` (it
// stopped converging early — the blocking count failed to drop). Child runners
// (#1574): `childFailed` (a delegated beats/text run produced no output after
// its retry budget). Lets the UI classify the pause without string-matching the
// reason text. Any other pause (error, a capability gap) leaves this null.
// Editorial checks (#1613): `checkFindings` (the editorial-checks pass surfaced ≥
// the armed high-finding threshold, so the run paused for human review).
// Resolve rollback: `regression` (an auto-resolve round came back with MORE
// blocking findings than it was handed while leaving those standing, so its
// edits were reverted and the run paused on the pre-round residual).
// Dead ends the run can't fix itself: `inapplicable` (the owning service had
// nothing it was allowed to change — no linked universe, a fully-locked cast),
// `planningOscillation` (the foundation and arc gates kept handing repairs back
// to each other without settling), `budget` (the daily spend cap was reached
// mid-run), `providerFailed` (an LLM repair call failed outright — a provider
// timeout, a dead CLI, a rate limit — after the prompt runner's own fallback
// cascade was exhausted), `manual` (the user asked for a graceful pause after
// the active step/transaction), `contentOverWindow` (an issue is longer than the
// judge/verify model's context window, so it was refused rather than scored from
// a clipped prefix). This list must carry EVERY kind the autopilot emits:
// sanitizeAutopilot drops an unlisted one to null, which silently strips the
// badge the UI would otherwise show.
export const AUTOPILOT_PAUSE_KINDS = Object.freeze([
  'maxRounds', 'divergence', 'regression', 'childFailed', 'checkFindings',
  'inapplicable', 'planningOscillation', 'budget', 'providerFailed', 'manual',
  'contentOverWindow',
]);

// Coerce a marker counter to a non-negative integer, defaulting to 0 (so an
// older marker that predates the field reads as "no gaps", not undefined).
const toCount = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

const sanitizeAutopilotLlmRoute = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const providerOverride = trimTo(raw.providerOverride, 200);
  const modelOverride = trimTo(raw.modelOverride, 200);
  if (providerOverride) out.providerOverride = providerOverride;
  if (modelOverride) out.modelOverride = modelOverride;
  if (EFFORT_LEVELS.includes(raw.effortOverride)) out.effortOverride = raw.effortOverride;
  return Object.keys(out).length ? out : null;
};

const sanitizeAutopilotStageLlm = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const step of AUTOPILOT_LLM_STAGE_KINDS) {
    const stage = raw[step];
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) continue;
    const creative = sanitizeAutopilotLlmRoute(stage.creative);
    const judge = sanitizeAutopilotLlmRoute(stage.judge);
    if (creative || judge) out[step] = {
      ...(creative ? { creative } : {}),
      ...(judge ? { judge } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
};

// Run-local Options that must survive a pause/reload so "Resume" continues the
// run the user actually launched. These are deliberately scoped to the paused
// run marker instead of global settings: a future scheduled run should not
// inherit one series' gap-filing or LLM-routing experiment. The destructive-
// consent `unlockForRun` flag is NOT carried here — the unlock pass spends that
// consent once and leaves the records unlocked, so re-arming it would only
// repeat a completed mutation.
const sanitizeAutopilotResumeOptions = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.includeVisual === 'boolean') out.includeVisual = raw.includeVisual;
  if (['series', 'first-issue'].includes(raw.productionScope)) out.productionScope = raw.productionScope;
  if (typeof raw.fileGaps === 'boolean') out.fileGaps = raw.fileGaps;
  const baseLlm = sanitizeAutopilotLlmRoute(raw);
  if (baseLlm?.providerOverride) out.providerOverride = baseLlm.providerOverride;
  if (baseLlm?.modelOverride) out.modelOverride = baseLlm.modelOverride;
  if (baseLlm?.effortOverride) out.effortOverride = baseLlm.effortOverride;
  const judgeLlm = sanitizeAutopilotLlmRoute(raw.judgeLlm);
  if (judgeLlm) out.judgeLlm = judgeLlm;
  const stageLlm = sanitizeAutopilotStageLlm(raw.stageLlm);
  if (stageLlm) out.stageLlm = stageLlm;
  if (typeof raw.autoSelectModels === 'boolean') out.autoSelectModels = raw.autoSelectModels;
  if (typeof raw.overrideStagePins === 'boolean') out.overrideStagePins = raw.overrideStagePins;
  return Object.keys(out).length ? out : null;
};

// Bound a marker-borne finding list to the wire shape the UI renders.
const sanitizeAutopilotFindings = (raw, limit) => (Array.isArray(raw)
  ? raw
    .map((f) => {
      if (!f || typeof f !== 'object') return null;
      const problem = trimTo(f.problem, 2000);
      if (!problem) return null;
      return {
        ...(CHECK_SEVERITIES.includes(f.severity) ? { severity: f.severity } : {}),
        location: trimTo(f.location, 200),
        problem,
      };
    })
    .filter(Boolean)
    .slice(0, limit)
  : []);

// How many repair targets may carry their own discarded history. The foundation
// gate keys by dimension and there are a fixed handful of those, so this only
// ever bounds a marker written by a peer that knows dimensions this one doesn't.
const AUTOPILOT_DISCARDED_KEYS_MAX = 12;

// Bound a keyed marker map (`{ dimension | stepKind: value }`): cap the key
// count, trim each key, sanitize each value, and DROP a key whose value doesn't
// survive — an unrecognized blob must never land as an empty bucket. Shared by
// every keyed autopilot map (per-dimension discarded findings, the milestone
// map's per-step counts and gate verifications) so they can't drift apart.
// `value` returns null to drop the key.
const sanitizeAutopilotKeyedMap = (raw, max, value) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, v] of Object.entries(raw).slice(0, max)) {
    const name = trimTo(key, AUTOPILOT_STEP_MAX);
    const bounded = value(v);
    if (name && bounded !== null) out[name] = bounded;
  }
  return out;
};

// The keyed form of the above, for a gate whose repairs are owned by independent
// targets (the foundation gate's dimensions): each key keeps its own bounded
// history, and a key whose findings all fail sanitization is dropped rather than
// persisted as an empty bucket.
const sanitizeAutopilotKeyedFindings = (raw, limit) => sanitizeAutopilotKeyedMap(
  raw,
  AUTOPILOT_DISCARDED_KEYS_MAX,
  (findings) => {
    const bounded = sanitizeAutopilotFindings(findings, limit);
    return bounded.length > 0 ? bounded : null;
  },
);

// ---------------------------------------------------------------------------
// Milestone map (#4140). The Autonomous-mode card draws it from two halves that
// otherwise live ONLY on the in-memory run record — the projected plan on the
// run's `start` frame and the progress snapshot folded onto the record — so a
// run that paused overnight showed a resume banner with no map beside it.
// `persistMarker` stamps both onto the marker; these bound them to a wire shape.
//
// Both are naturally small (the resolver's step vocabulary is ~20 kinds, one row
// each), so the caps here only ever bound a marker written by a PEER whose
// vocabulary this install doesn't know. Same transient-marker posture as
// pauseKind / craftGap*: no `pipelineSeries` schema-gate bump — a behind peer
// that drops the map briefly shows a banner with no milestones until the next
// run re-stamps it, which is exactly the pre-#4140 behavior.
// ---------------------------------------------------------------------------
const AUTOPILOT_PLAN_MAX = 40;
const AUTOPILOT_PLAN_NOTE_MAX = 300;

// One projected step: what it is, how many times the run expects to take it, the
// planner's aside, and its estimated cos-action cost.
const sanitizeAutopilotPlan = (raw) => (Array.isArray(raw)
  ? raw
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const kind = trimTo(row.kind, AUTOPILOT_STEP_MAX);
      if (!kind) return null;
      return {
        kind,
        count: Number.isInteger(row.count) && row.count > 0 ? row.count : 1,
        note: trimTo(row.note, AUTOPILOT_PLAN_NOTE_MAX) || null,
        estActions: toCount(row.estActions),
      };
    })
    .filter(Boolean)
    .slice(0, AUTOPILOT_PLAN_MAX)
  : []);

// What one gate last verified. The convergence gates report finding counts and
// the foundation gate reports a weighted score, so this keeps the union of the
// numbers `describeAutopilotVerification` reads (each null when that gate
// doesn't report it) and drops a blob carrying none of them.
const sanitizeAutopilotVerification = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (v) => (Number.isFinite(v) ? v : null);
  const out = {
    round: num(raw.round),
    findings: num(raw.findings),
    blocking: num(raw.blocking),
    errored: num(raw.errored),
    weightedScore: num(raw.weightedScore),
    threshold: num(raw.threshold),
    weakest: trimTo(raw.weakest, AUTOPILOT_STEP_MAX) || null,
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
};

// A `{ stepKind: count }` tally. A zero is dropped rather than persisted — the
// map reads a missing key and a zero identically, so keeping zeros would only
// grow the marker.
const sanitizeAutopilotCounts = (raw) => sanitizeAutopilotKeyedMap(
  raw,
  AUTOPILOT_PLAN_MAX,
  (n) => toCount(n) || null,
);

// Where the run got to against its plan. Null unless the marker carries an
// object — a run with a plan but no progress yet draws every row as pending.
const sanitizeAutopilotProgress = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    currentStep: trimTo(raw.currentStep, AUTOPILOT_STEP_MAX) || null,
    // `currentStep` survives its own completion, so this flag is what separates
    // "on this step" from "just finished it" — see state.js#noteProgress.
    currentStepComplete: raw.currentStepComplete === true,
    completed: sanitizeAutopilotCounts(raw.completed),
    skipped: sanitizeAutopilotCounts(raw.skipped),
    verified: sanitizeAutopilotKeyedMap(raw.verified, AUTOPILOT_PLAN_MAX, sanitizeAutopilotVerification),
  };
};

// Bound the wire shape of a `summarizeEditorialBlockers` breakdown stamped onto
// a paused marker (#1579). Null unless it carries at least a numeric score —
// drops a hand-edited/older-peer blob that lacks the expected shape.
const HEALTH_BREAKDOWN_MAX_ROWS = 10;
const HEALTH_CHECK_ID_MAX = 120;
const sanitizeHealthBreakdown = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const topChecks = (Array.isArray(raw.topChecks) ? raw.topChecks : [])
    .map((c) => (c && typeof c === 'object' && isStr(c.checkId) && Number.isFinite(c.count)
      ? { checkId: trimTo(c.checkId, HEALTH_CHECK_ID_MAX), count: toCount(c.count) }
      : null))
    .filter(Boolean)
    .slice(0, HEALTH_BREAKDOWN_MAX_ROWS);
  const topIssues = (Array.isArray(raw.topIssues) ? raw.topIssues : [])
    .map((i) => (i && typeof i === 'object' && Number.isFinite(i.open)
      ? { issueNumber: Number.isInteger(i.issueNumber) ? i.issueNumber : null, open: toCount(i.open) }
      : null))
    .filter(Boolean)
    .slice(0, HEALTH_BREAKDOWN_MAX_ROWS);
  return { score: toCount(raw.score), open: toCount(raw.open), topChecks, topIssues };
};

// Verdict of the opt-in pipeline self-improvement post-mortem, stamped onto the
// terminal marker so the resume/status banner can say a PortOS fix task was
// filed without re-reading the CoS task list. Null on every run that didn't opt
// in, whose telemetry was clean (the pass makes no LLM call then), or that
// diagnosed nothing filable — the producer only reports a `pipeline` verdict, so
// that's the only shape this accepts. Same transient-marker rationale as
// pauseKind / craftGap*: no schema-gate bump.
// One bounded task-reference shape, shared by both diagnosis markers below —
// they feed the same status banner, so the field caps must not drift.
const sanitizeDiagnosisRef = (raw) => ({
  area: trimTo(raw.area, 40) || null,
  title: trimTo(raw.title, 160) || null,
  taskId: trimTo(raw.taskId, 64) || null,
  filed: raw.filed === true,
  duplicate: raw.duplicate === true,
});

const sanitizeAutopilotSelfImprove = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.verdict !== 'pipeline') return null;
  return { verdict: 'pipeline', ...sanitizeDiagnosisRef(raw) };
};

// Observing-orchestrator summary for the run that just ended: how many passes
// it spent and which fix tasks it dispatched, so the status banner can report
// "the pipeline is being fixed" without re-reading the CoS task list. The
// producer (observer.js#summarizeObserver) only reports when at least one task
// was filed, so an empty list reads as null. The cap is the producer's own
// (DIAGNOSIS_MAX_FILED — diagnosisCore is a leaf, so this import can't cycle).
// Same transient-marker rationale as pauseKind / craftGap* / selfImprove: no
// schema-gate bump.
const sanitizeAutopilotObserver = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const filed = (Array.isArray(raw.filed) ? raw.filed : [])
    .map((f) => (f && typeof f === 'object' ? sanitizeDiagnosisRef(f) : null))
    .filter(Boolean)
    .slice(0, DIAGNOSIS_MAX_FILED);
  if (filed.length === 0) return null;
  return { passes: toCount(raw.passes), filed };
};

export const sanitizeAutopilot = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const status = AUTOPILOT_STATUSES.includes(raw.status) ? raw.status : 'idle';
  const residualFindings = sanitizeAutopilotFindings(raw.residualFindings, AUTOPILOT_RESIDUAL_MAX);
  return {
    status,
    runId: trimTo(raw.runId, 64) || null,
    currentStep: trimTo(raw.currentStep, AUTOPILOT_STEP_MAX) || null,
    residualFindings,
    // The findings a rewound round produced, kept next to the (better) set that
    // was restored so the trade is reviewable. Empty on any pause that threw
    // nothing away. Same transient-marker posture as pauseKind: no schema gate.
    discardedFindings: sanitizeAutopilotFindings(raw.discardedFindings, AUTOPILOT_DISCARDED_MAX),
    // Every rewrite the paused gate reverted, newest first — a superset of
    // `discardedFindings`, which stays scoped to the round that was reverted
    // last so the panel's copy stays true. Not rendered: this is the resume
    // evidence, so a run that reverted two different rewrites hands the next
    // one both instead of only the second (#3829).
    //
    // A marker persisted before the field existed (or written by an older peer)
    // falls back to the one set it does have, so the compat lives HERE — where
    // this shape is owned — instead of every consumer re-deriving "absent" from
    // an empty array. Safe because the gate banks each discarded set as it
    // reverts it, so the history can never be empty while the last round isn't.
    runDiscardedFindings: sanitizeAutopilotFindings(
      raw.runDiscardedFindings ?? raw.discardedFindings,
      AUTOPILOT_DISCARDED_MAX,
    ),
    // The same resume evidence for the foundation gate, which banks PER
    // DIMENSION because its repairs are owned by independent editors: a rejected
    // character rewrite is no reason for the structure editor to avoid anything
    // (#3835). No `discardedFindings` fallback here — that field is flat and
    // dimension-less, so there is nothing to key an older marker's set under;
    // an install that paused before this field existed simply resumes with the
    // in-run accumulation only, exactly as it does today.
    foundationDiscardedFindings: sanitizeAutopilotKeyedFindings(
      raw.foundationDiscardedFindings,
      AUTOPILOT_DISCARDED_MAX,
    ),
    lastError: trimTo(raw.lastError, AUTOPILOT_ERROR_MAX) || null,
    // Which picked providers this run could not use (runRoutes.js).
    providerNote: trimTo(raw.providerNote, AUTOPILOT_ERROR_MAX) || null,
    // No `pipelineSeries` schema-gate bump for this (or any) autopilot field: the
    // marker is transient, regenerated-every-run status, NOT durable creative
    // content. Unlike readerMap/styleGuide/characterArcs (gated because an LWW
    // strip is real data loss), a stale peer that drops pauseKind just briefly
    // shows a generic "paused" banner until the next run re-stamps it.
    pauseKind: AUTOPILOT_PAUSE_KINDS.includes(raw.pauseKind) ? raw.pauseKind : null,
    // Run-local choices restored by the Options form on a paused resume. This is
    // transient orchestration state, not creative content, so it shares the
    // marker's no-schema-gate posture.
    resumeOptions: sanitizeAutopilotResumeOptions(raw.resumeOptions),
    // #1572 — a `done` run that filed blocking script-craft gaps (the advisory
    // craft gate) carries the count here so the marker can qualify "complete"
    // instead of reporting clean while downstream rendering is still blocked.
    // Same transient-marker rationale as pauseKind: no schema-gate bump.
    craftGapIssues: toCount(raw.craftGapIssues),
    craftGapFindings: toCount(raw.craftGapFindings),
    // #1573 — count of editorial checks that errored during the run's checks
    // pass. A `done` run with errored>0 didn't actually evaluate those checks, so
    // the UI flags it instead of reporting clean. Same transient-marker rationale
    // as craftGap* / pauseKind: no schema-gate bump.
    editorialCheckErrors: toCount(raw.editorialCheckErrors),
    // #1579 — the per-check / per-issue breakdown that drove an editorial-health
    // pause, so the UI / resume banner can render *why* without re-hitting the
    // health API. Null on any non-health pause. Same transient-marker rationale
    // as pauseKind / craftGap*: no schema-gate bump.
    healthBreakdown: sanitizeHealthBreakdown(raw.healthBreakdown),
    // Pipeline self-improvement verdict for the run that just ended (null unless
    // the run opted in and its telemetry warranted a diagnosis).
    selfImprove: sanitizeAutopilotSelfImprove(raw.selfImprove),
    // Observing-orchestrator activity for the run that just ended (null unless
    // the run opted in and the observer dispatched at least one fix task).
    observer: sanitizeAutopilotObserver(raw.observer),
    // #4140 — the milestone map's two halves, so a run that paused overnight
    // still draws its map on reload instead of a bare resume banner. Both are
    // the run's OWN copies (see persistMarker); a live run's panel keeps reading
    // the in-memory originals off the status route, which are fresher.
    plan: sanitizeAutopilotPlan(raw.plan),
    progress: sanitizeAutopilotProgress(raw.progress),
    updatedAt: isStr(raw.updatedAt) ? raw.updatedAt : null,
  };
};
