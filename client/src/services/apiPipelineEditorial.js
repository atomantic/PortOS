/** Client API for Pipeline manuscript editing, editorial review, and series autopilot. */

import { request } from './apiCore.js';

// Manuscript-completeness ("finish the draft") editor pass — reads the actual
// drafted script and returns categorized { severity, category, location,
// problem, suggestion } findings. Advisory; no auto-resolve. Empty = complete.
// `mode`: 'merge' (default) leaves prior comments as-is and appends new
// findings; 'fresh' also auto-dismisses open comments this pass no longer finds
// (accepted/dismissed untouched, dismissed still suppress resurfacing).
export const analyzePipelineManuscriptCompleteness = (seriesId, { providerOverride, modelOverride, effortOverride, mode } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/completeness`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride, effortOverride, mode }),
    ...options,
  });

// Streamed completeness review backing the "generate edits for every finding"
// option: this pass always returns a concrete `replace` per finding so each
// seeded comment lands with its `fix` pre-attached. Returns { runId,
// alreadyRunning, sseUrl } — subscribe via pipelineManuscriptCompletenessSseUrl
// to stream per-chunk progress, then re-fetch the review on `complete`.
export const startPipelineManuscriptCompleteness = (seriesId, { providerOverride, modelOverride, effortOverride, mode } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/completeness/stream`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride, effortOverride, mode }),
    ...options,
  });

export const cancelPipelineManuscriptCompleteness = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/completeness/cancel`, {
    method: 'POST',
    ...options,
  });

// { active: boolean } — lets a (re)mounting editor re-attach to an in-flight run.
export const getPipelineManuscriptCompletenessStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/completeness/status`, options);

export const pipelineManuscriptCompletenessSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/completeness/progress`;

// ---- Manuscript editor ----
// Full series manuscript in one format. `type` (comicScript|teleplay|prose)
// selects the format; omit to get the series' primary/source format. Returns
// { sections, viewType, primaryStageId, pinnedPrimary, availableTypes }.
export const getPipelineManuscript = (seriesId, type, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript${type ? `?type=${encodeURIComponent(type)}` : ''}`, options);

// The persisted "finish the draft" comment set ({ schemaVersion, comments }).
export const getPipelineManuscriptReview = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/review`, options);

// Resolve a finding by its comment id alone (series-agnostic deep-link, #1608).
// Finder semantics: resolves `{ seriesId, comment }` when a series owns the id,
// or `null` when it doesn't (the route 404s) or the lookup fails — the deep-link
// page renders the same "not found" fallback either way, so it owns the error UI
// and we stay silent.
export const locatePipelineFinding = (commentId) =>
  request(`/pipeline/findings/${encodeURIComponent(commentId)}/locate`, { silent: true })
    .catch(() => null);

// Patch one comment: { status } flip and/or { fix } attach/clear. Returns { comment }.
export const patchPipelineManuscriptComment = (seriesId, commentId, patch, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/review/comments/${encodeURIComponent(commentId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

// Generate one or more anchored fix edits for a comment (does not apply them).
export const generatePipelineManuscriptFix = (seriesId, commentId, { providerOverride, modelOverride, effortOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/review/comments/${encodeURIComponent(commentId)}/fix`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride, effortOverride }),
    ...options,
  });

// Apply one or more optionally edited fixes into stage output + mark accepted.
// Returns { comment, section, sections }.
export const acceptPipelineManuscriptFix = (seriesId, commentId, { find, replace, edits }, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/review/comments/${encodeURIComponent(commentId)}/accept`, {
    method: 'POST',
    body: JSON.stringify({ find, replace, edits }),
    ...options,
  });

// Undo a previously-accepted fix — restores the captured pre-edit manuscript
// text and re-opens the finding. No body (the snapshot lives on the comment).
// Returns { comment, section, sections } like accept, so callers reapply through
// the same path.
export const undoPipelineManuscriptFix = (seriesId, commentId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/review/comments/${encodeURIComponent(commentId)}/undo`, {
    method: 'POST',
    ...options,
  });

// Versioned free-text save of one manuscript section. Snapshots the prior text
// into history (revert via restorePipelineStageVersion). Returns { section }
// where section.versions is the updated [{ runId, createdAt }] list.
export const savePipelineManuscriptSection = (seriesId, issueId, { stageId, output }, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/sections/${encodeURIComponent(issueId)}`, {
    method: 'PUT',
    body: JSON.stringify({ stageId, output }),
    ...options,
  });

// AI reformat of manuscript text — repairs paste artifacts (wrapping, drop-caps,
// orphaned quotes) WITHOUT changing words. Compute-only: returns the cleaned
// `{ text, changed, runId }` and does NOT persist — the caller sends its live
// content and owns the save (so unsaved edits aren't clobbered). A 400 means the
// model altered the wording (integrity guard) and the text is unchanged.
export const reformatPipelineManuscriptText = (seriesId, { stageId, content, providerOverride, modelOverride, effortOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/manuscript/reformat`, {
    method: 'POST',
    body: JSON.stringify({ stageId, content, providerOverride, modelOverride, effortOverride }),
    ...options,
  });

// ---- Editorial roadmap / reader-emotion analysis ----
// Aggregate roadmap: { coverage, roadmap[], characters[], protagonist, supportingArcs, ... }
export const getSeriesEditorial = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial`, options);

// Full per-issue snapshot: { sections[], characters[], rollup, stale, ... } or { status: 'none' }
export const getIssueEditorial = (issueId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/editorial`, options);

// Analyze ONE issue (synchronous; returns the finished snapshot)
export const analyzeIssueEditorial = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/editorial/analyze`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Analyze the whole series (batch). { runId, alreadyRunning, sseUrl } — subscribe
// via pipelineEditorialSseUrl to stream per-issue progress.
export const analyzeSeriesEditorial = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/analyze`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelSeriesEditorial = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/analyze/cancel`, {
    method: 'POST',
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight batch.
export const getSeriesEditorialStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/analyze/status`, options);

export const pipelineEditorialSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/editorial/analyze/progress`;

// ---- Calibrated issue quality judge (#2167 — qualityScore = judge − slop) ----
// One issue's stored judge score: { status, overall, dimensions, slopPenalty,
// qualityScore, strongestSentences, weakestSentences, topRevisions, stale, ... }
// or { status: 'none' }.
export const getIssueJudge = (issueId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/judge`, options);

// Judge ONE issue (synchronous; returns the finished snapshot). opts:
// { stageId?, providerId?, model?, force? }.
export const judgeIssue = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/judge`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Series quality roadmap: { coverage, scores[], weakest[], ... } — scores carry
// per-issue qualityScore; `weakest` is the ascending-quality revision priority.
export const getSeriesJudge = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/judge`, options);

// ---- Reader panel (#2170 — four-persona panel + disagreement mining) ----
// Stored panel: { status, personas[], disagreements:{consensus,attention,polarizing,totalPersonas}, seededFindings, stale } or { status: 'none' }.
export const getReaderPanel = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/panel`, options);

// Convene the panel (batch). { runId, alreadyRunning, sseUrl } — subscribe via
// readerPanelSseUrl to stream per-persona progress.
export const runReaderPanel = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/panel/run`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelReaderPanel = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/panel/run/cancel`, {
    method: 'POST',
  });

// ---- Head-to-head comparative Elo ranking (#2169, CWQE Phase 5) ----
// Stored ranking: { status:'complete'|'partial', ranking:[{ rank, issueId,
// number, label, rating, wins, losses }], weakest[], matches[], entrants,
// rounds, roundsCompleted, stale } — partial is budget-stopped and not
// authoritative comparative evidence — or { status:'none' } / { status:'insufficient' }.
export const getComparativeRank = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/rank`, options);

// Run the pairwise Elo tournament (synchronous; returns the finished ranking).
// opts: { providerId?, model?, rounds? }.
export const runComparativeRank = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/rank`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight run.
export const getReaderPanelStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/panel/run/status`, options);

export const readerPanelSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/editorial/panel/run/progress`;

// ---- Perspective rewrite (#1290 — rewrite a passage in another POV + analyze) ----
// Stored alternate-POV rewrites + cast (for the picker) + per-rewrite stale flags:
// { issueId, seriesId, cast[], hasContent, rewrites[] }
export const getPipelinePerspectiveRewrites = (issueId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/pov-rewrites`, options);

// Generate one alternate-POV rewrite + analysis (synchronous; returns { status, rewrite }).
export const createPipelinePerspectiveRewrite = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/pov-rewrites`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Remove one stored rewrite artifact ({ removed }).
export const deletePipelinePerspectiveRewrite = (issueId, rewriteId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/pov-rewrites/${encodeURIComponent(rewriteId)}`, {
    method: 'DELETE',
    ...options,
  });

// ---- Editorial checks (#1284 registry-driven review) ----
// The full check catalog merged with persisted enable/config state:
// { checks: [{ id, label, description, scope, kind, category, severityDefault,
//             enabled, config, configFields }] }. The catalog is GLOBAL (settings-
// backed); only the run + findings are series-scoped.
export const getEditorialChecks = (options = {}) =>
  request('/pipeline/editorial/checks', options);

// Enable/disable a check or update its config. `patch` is { enabled?, config? };
// `config` is validated against the check's own schema server-side. Returns the
// updated resolved-state row. Pass { silent: true } when you own the error UI.
export const patchEditorialCheck = (checkId, patch, options = {}) =>
  request(`/pipeline/editorial/checks/${encodeURIComponent(checkId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

// User-defined checks (#1346): author an LLM check (name + prompt + scope) with
// no code change. Create/update return the new check's resolved catalog row (the
// same shape getEditorialChecks rows carry, with `isCustom: true` + `prompt`).
export const createEditorialCustomCheck = (def, options = {}) =>
  request('/pipeline/editorial/custom-checks', {
    method: 'POST',
    body: JSON.stringify(def),
    ...options,
  });

export const updateEditorialCustomCheck = (checkId, patch, options = {}) =>
  request(`/pipeline/editorial/custom-checks/${encodeURIComponent(checkId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

export const deleteEditorialCustomCheck = (checkId, options = {}) =>
  request(`/pipeline/editorial/custom-checks/${encodeURIComponent(checkId)}`, {
    method: 'DELETE',
    ...options,
  });

// Dry-run a DRAFT custom check (#1607) against a series WITHOUT saving it: runs
// the unsaved definition transiently and returns { findings, skipped, invalid }
// (sample findings only — never seeded into the review). `def` carries the same
// authored fields as create, plus an optional maxFindings cap. Pass
// { silent: true } when the caller owns its own error UI.
export const previewEditorialCustomCheck = (seriesId, def, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/custom-checks/preview`, {
    method: 'POST',
    body: JSON.stringify(def),
    ...options,
  });

// Start a series-wide checks run (or a named subset). { runId, alreadyRunning,
// sseUrl } — subscribe via editorialChecksRunSseUrl, then re-fetch the manuscript
// review on `complete` (the runner seeds findings into the review store).
export const startEditorialChecksRun = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/checks/run`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight run.
export const getEditorialChecksRunStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/checks/run/status`, options);

export const cancelEditorialChecksRun = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/checks/run/cancel`, {
    method: 'POST',
    ...options,
  });

export const editorialChecksRunSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/editorial/checks/run/progress`;

// ---- Editorial health score + revision trend (#1316) ----
// The transparent severity-weighted health score (per series + per issue), the
// readiness signal, and the revision trend + per-category regressions:
// { seriesId, score, ready, open, openBySeverity, openByCategory, gate, weights,
//   perIssue: [...], trend: { points, regressions, latest, previous, delta } }.
export const getEditorialHealth = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/editorial/health`, options);

// Set the editorial-health readiness gate ('noOpenHigh' | 'noOpenHighOrMedium' |
// 'none') the autopilot loop + UI read as "manuscript clean". Returns the
// persisted { readinessGate }.
export const setEditorialReadinessGate = (readinessGate, options = {}) =>
  request('/pipeline/editorial/readiness-gate', {
    method: 'PATCH',
    body: JSON.stringify({ readinessGate }),
    ...options,
  });

// ---- Reverse Outline (scene segmentation + plotline tagging) ----
// The stored outline: { plotlines, scenes, stale, status }. `status:'none'`
// when never generated, `'no-content'` shell while nothing is drafted yet.
export const getReverseOutline = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/reverse-outline`, options);

// Kick off a (re)generation. { runId, alreadyRunning, sseUrl } — subscribe via
// pipelineReverseOutlineSseUrl to stream progress, then re-fetch on `complete`.
export const generateReverseOutline = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/reverse-outline/generate`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelReverseOutline = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/reverse-outline/generate/cancel`, {
    method: 'POST',
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight run.
export const getReverseOutlineStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/reverse-outline/generate/status`, options);

export const pipelineReverseOutlineSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/reverse-outline/generate/progress`;

// ---- Voice fingerprint matrix (#2194) ----
// The full issues×metrics fingerprint vector + deterministic drift result:
// { seriesId, config, wells, columns, gatedOff, issueCount, threshold, matrix,
//   series, outliers }. Read-only, no LLM cost — drives the dedicated matrix view.
export const getVoiceFingerprint = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/voice-fingerprint`, options);

// ---- Continuity Bible (established-facts ledger) ----
// The stored ledger: { facts, stale, status }. `status:'none'` when never
// generated, `'no-content'` shell while there's no canon and nothing drafted.
export const getContinuityBible = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/continuity-bible`, options);

// Kick off a (re)generation. { runId, alreadyRunning, sseUrl } — subscribe via
// pipelineContinuityBibleSseUrl to stream progress, then re-fetch on `complete`.
export const generateContinuityBible = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/continuity-bible/generate`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelContinuityBible = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/continuity-bible/generate/cancel`, {
    method: 'POST',
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight run.
export const getContinuityBibleStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/continuity-bible/generate/status`, options);

export const pipelineContinuityBibleSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/continuity-bible/generate/progress`;

// ---- Series Autopilot (full autonomous mode) ----
// Drives a series from its current state to story-ready (+ draft visuals) by
// composing every pipeline pass. SSE-backed; gated on the cos autonomy domain
// (off → 409, dry-run → plan only, execute → full run).
export const startPipelineAutopilot = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/start`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelPipelineAutopilot = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/cancel`, {
    method: 'POST',
  });

export const pausePipelineAutopilot = (seriesId) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/pause`, {
    method: 'POST',
  });

// { autopilot: { status, runId, currentStep, residualFindings, ... } | null, active }
export const getPipelineAutopilotStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/status`, options);

export const getPipelineAutopilotModelMetrics = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/model-metrics`, options);

export const pipelineAutopilotSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/autopilot/progress`;

// ---- Holistic "Review this series" (#2664) ----
// Composes the foundation judge + editorial checks + health/readiness + canon
// into ONE read-only verdict (no manuscript writes). Optional free-text feedback
// is routed into an anchored finding. Fixing reuses the autopilot revision cycle
// (startPipelineAutopilot) + per-finding manuscriptFix — not a second orchestrator.

// Last stored verdict + current fix availability:
// { review: { verdict, foundation, health, canon, findings, ... } | null,
//   fix: { mode, canFix } }.
export const getPipelineSeriesReview = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review`, options);

// Kick off a review. { runId, alreadyRunning, sseUrl } — subscribe via
// pipelineSeriesReviewSseUrl, then re-fetch the verdict on `complete`.
export const startPipelineSeriesReview = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// { active: boolean } — lets a (re)mounting view re-attach to an in-flight review.
export const getPipelineSeriesReviewStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review/status`, options);

export const cancelPipelineSeriesReview = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review/cancel`, {
    method: 'POST',
    ...options,
  });

export const pipelineSeriesReviewSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/review/progress`;

// Fix the reviewed findings where best patched (anchored per-finding
// manuscriptFix loop, cos-execute-gated server-side). { runId, alreadyRunning,
// sseUrl } — subscribe via pipelineSeriesFixSseUrl, re-fetch the verdict on
// `complete`. Optional { commentIds } scopes the fix to specific findings.
export const startPipelineSeriesFix = (seriesId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review/fix`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const getPipelineSeriesFixStatus = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/review/fix/status`, options);

export const pipelineSeriesFixSseUrl = (seriesId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/review/fix/progress`;

export const getPipelineSeriesCanonReadiness = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/canon-readiness`, options);
