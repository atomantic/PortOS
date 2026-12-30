/**
 * Pipeline editorial routes — editorial roadmap / reader-emotion analysis,
 * per-issue and series-wide (batch with SSE progress).
 */

import { randomUUID } from 'node:crypto';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  editorialCheckConfigSchema,
  editorialChecksRunSchema,
  editorialCustomCheckCreateSchema,
  editorialCustomCheckUpdateSchema,
  editorialCustomCheckPreviewSchema,
  editorialAnalyzeSchema,
  judgeIssueSchema,
  comparativeRankRunSchema,
  seriesReviewRunSchema,
  seriesFixRunSchema,
  readinessGateSchema,
} from '../../lib/editorialValidation.js';
import {
  resolveCheckState,
  readChecksSlice,
  getCheckById,
  readCustomCheckDefs,
  isCustomCheckId,
  CUSTOM_CHECK_ID_PREFIX,
} from '../../lib/editorial/checkRegistry.js';
import { readReadinessGate, mergeSeverityWeights } from '../../lib/editorial/severityConfig.js';
import * as seriesSvc from '../../services/pipeline/series.js';
import * as issuesSvc from '../../services/pipeline/issues.js';
import * as editorialAnalysis from '../../services/pipeline/editorialAnalysis.js';
import * as pipelineJudge from '../../services/pipeline/pipelineJudge.js';
import * as editorialRunner from '../../services/pipeline/editorialAnalysisRunner.js';
import * as readerPanel from '../../services/pipeline/readerPanel.js';
import * as readerPanelRunner from '../../services/pipeline/readerPanelRunner.js';
import * as comparativeRank from '../../services/pipeline/editorial/comparativeRank.js';
import * as voiceFingerprint from '../../services/pipeline/voiceFingerprint.js';
import * as checkRunner from '../../services/pipeline/editorial/checkRunner.js';
import * as seriesReview from '../../services/pipeline/seriesReview.js';
import { getSeriesHealth, DEFAULT_READINESS_GATE } from '../../services/pipeline/editorialScore.js';
import { getSettings, updateSettingsWith } from '../../services/settings.js';
import { mapServiceError, mountSeriesSseRoutes } from './shared.js';

const router = Router();

// Aggregate roadmap (Plot / Character / Reader curves + character arcs + coverage)
router.get('/series/:id/editorial', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await editorialAnalysis.getSeriesEditorial(req.params.id));
}));

// Voice-fingerprint matrix (#2194) — the full issues×metrics fingerprint vector
// plus the deterministic drift result (outliers flagged), a thin read-only wrapper
// over the pure `voiceFingerprintMatrix()`/`computeVoiceDrift()` primitives. Drives
// the dedicated deep-linkable matrix view, which shows EVERY issue's fingerprint,
// not just the flagged outliers that surface as editorial findings. The service's
// `getSeries` guard is the single id-validity check (mirrors the sibling routes)
// — an unknown/blank id resolves to a mapped 404.
router.get('/series/:id/voice-fingerprint', asyncHandler(async (req, res) => {
  const result = await voiceFingerprint.getVoiceFingerprint(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(result);
}));

// Full per-issue snapshot (section-by-section emotion log + character arcs)
router.get('/issues/:id/editorial', asyncHandler(async (req, res) => {
  await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  const analysis = await editorialAnalysis.getIssueAnalysis(req.params.id);
  res.json(analysis || { issueId: req.params.id, status: 'none' });
}));

// Analyze ONE issue (synchronous — returns the finished snapshot)
router.post('/issues/:id/editorial/analyze', asyncHandler(async (req, res) => {
  const body = validateRequest(editorialAnalyzeSchema, req.body ?? {});
  await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await editorialAnalysis.analyzeIssue(req.params.id, body));
}));

// Analyze the whole series (batch — progress via SSE)
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/editorial/analyze',
  schema: editorialAnalyzeSchema,
  start: editorialRunner.startSeriesAnalysis,
  attach: editorialRunner.attachClient,
  isActive: editorialRunner.isSeriesAnalysisActive,
  cancel: editorialRunner.cancelSeriesAnalysis,
  notActiveMessage: 'No active editorial analysis for this series',
});

// Series quality-judge roadmap: every judged issue's qualityScore + the
// weakest-first ranking Phases 5/7 consume as revision priorities.
router.get('/series/:id/judge', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await pipelineJudge.getSeriesJudge(req.params.id));
}));

// One issue's stored judge score (score chip + dimension breakdown), with a
// `stale` flag when the draft changed since it was judged.
router.get('/issues/:id/judge', asyncHandler(async (req, res) => {
  await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  const judge = await pipelineJudge.getIssueJudge(req.params.id);
  res.json(judge || { issueId: req.params.id, status: 'none' });
}));

// Judge ONE issue (synchronous — returns the finished snapshot).
router.post('/issues/:id/judge', asyncHandler(async (req, res) => {
  const body = validateRequest(judgeIssueSchema, req.body ?? {});
  await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await pipelineJudge.judgeIssue(req.params.id, body));
}));

// ---------------------------------------------------------------------------
// Reader panel (#2170, CWQE Phase 6) — four personas read a condensed arc
// digest and answer qualitative questions; ≥3-persona consensus concerns route
// into manuscript-review findings, disagreements surface for the human. One LLM
// call per persona — runs only from this explicit action (AI-provider policy).
// ---------------------------------------------------------------------------

// Stored panel: { status, personas[], disagreements, seededFindings, stale, ... }
// or { status: 'none' }.
router.get('/series/:id/editorial/panel', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await readerPanel.getReaderPanel(req.params.id));
}));

// Convene the panel (batch — per-persona progress via SSE).
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/editorial/panel/run',
  schema: editorialAnalyzeSchema,
  start: readerPanelRunner.startReaderPanel,
  attach: readerPanelRunner.attachClient,
  isActive: readerPanelRunner.isReaderPanelActive,
  cancel: readerPanelRunner.cancelReaderPanel,
  notActiveMessage: 'No active reader-panel run for this series',
});

// ---------------------------------------------------------------------------
// Head-to-head comparative Elo ranking (#2169, CWQE Phase 5) — forced-pick
// pairwise comparison + Swiss/Elo tournament across a series' drafted issues.
// Escapes the rubric trap where absolute 1-10 scores collapse into a 2-point
// band; the ranking gives Phase 7 a reliable weakest-issue selector. One LLM
// call per match — runs only from this explicit action (AI-provider policy).
// ---------------------------------------------------------------------------

// Stored ranking: { status:'complete'|'partial', ranking[], weakest[], matches[], stale, ... }
// A partial ranking is budget-stopped evidence and is never a revision-priority
// source. Also { status:'none' } / { status:'insufficient' }.
router.get('/series/:id/editorial/rank', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await comparativeRank.getComparativeRank(req.params.id));
}));

// Run the tournament (synchronous — returns the finished ranking, like the
// per-issue judge). Potentially many LLM calls for a large series, so it's an
// explicit user action.
router.post('/series/:id/editorial/rank', asyncHandler(async (req, res) => {
  const body = validateRequest(comparativeRankRunSchema, req.body ?? {});
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await comparativeRank.runComparativeRank(req.params.id, body));
}));

// ---------------------------------------------------------------------------
// Holistic "Review this series" flow (#2664) — composes the foundation judge +
// editorial checks + health/readiness + canon readiness into ONE read-only
// verdict, streamed over SSE. Optional free-text feedback is routed into an
// anchored finding. No manuscript writes (safe to run repeatedly). The FIX path
// reuses the existing autopilot revision cycle + per-finding manuscriptFix
// routes — it is NOT here.
// ---------------------------------------------------------------------------

// Last stored verdict (+ current fix availability from the cos-domain gate), or
// `{ review: null, fix }` when never run — so a (re)mounting client can reload
// without re-running.
router.get('/series/:id/review', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await seriesReview.getSeriesReview(req.params.id));
}));

// Kick off the holistic review (batch — progress via SSE). The runner coalesces
// a re-kick of the SAME review onto the in-flight run (`alreadyRunning`) but
// refuses one whose options diverge, answering `conflict: true` (#4113) — spread
// the runner's result verbatim so that reaches the client instead of reading as
// a normal attach.
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/review',
  schema: seriesReviewRunSchema,
  mapBody: (body) => ({
    feedback: body.feedback,
    providerOverride: body.providerId,
    modelOverride: body.model,
    force: body.force,
    readinessGate: body.readinessGate,
  }),
  start: seriesReview.startSeriesReviewRun,
  attach: seriesReview.attachClient,
  isActive: seriesReview.isSeriesReviewActive,
  cancel: seriesReview.cancelSeriesReview,
  notActiveMessage: 'No active series review for this series',
});

// Fix the reviewed findings where best patched, via the anchored per-finding
// manuscriptFix machinery (NOT a second orchestrator). Fails closed on the
// cos-domain gate + budget inside the service; progress streams over SSE.
// Optional `commentIds` scopes the fix to specific findings (else all open).
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/review/fix',
  schema: seriesFixRunSchema,
  mapBody: (body) => ({
    commentIds: body.commentIds,
    providerOverride: body.providerId,
    modelOverride: body.model,
  }),
  start: seriesReview.startSeriesFixRun,
  attach: seriesReview.attachFixClient,
  isActive: seriesReview.isSeriesFixActive,
  notActiveMessage: 'No active series fix for this series',
});

// ---------------------------------------------------------------------------
// Editorial checks (#1284) — registry-driven editorial review.
// ---------------------------------------------------------------------------

// The full check catalog merged with persisted enable/config state.
router.get('/editorial/checks', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  res.json({ checks: resolveCheckState(settings) });
}));

// ---------------------------------------------------------------------------
// Editorial health score + revision-trend tracking (#1316).
// ---------------------------------------------------------------------------

// Editorial health for a series: the transparent severity-weighted score (per
// series + per issue), the readiness signal, and the revision trend +
// regressions. Reads the same manuscript-review findings the triage view shows.
router.get('/series/:id/editorial/health', asyncHandler(async (req, res) => {
  // Independent loads — fetch the series and settings concurrently.
  const [series, settings] = await Promise.all([
    seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); }),
    getSettings()
  ]);
  const gate = readReadinessGate(settings) || DEFAULT_READINESS_GATE;
  // Per-series severity-weight override (#1616) so the returned score + `weights`
  // echo reflect the override the autopilot health gate also uses.
  const weights = mergeSeverityWeights(series?.severityWeights);
  res.json(await getSeriesHealth(req.params.id, { gate, weights }));
}));

// Set the editorial-health readiness gate (the convergence signal the autopilot
// loop + UI read as "manuscript clean"). Persists into the same
// `pipelineEditorialChecks` settings slice as the per-check enable/config state.
router.patch('/editorial/readiness-gate', asyncHandler(async (req, res) => {
  const body = validateRequest(readinessGateSchema, req.body ?? {});
  const updated = await updateSettingsWith((current) => {
    const slice = current.pipelineEditorialChecks && typeof current.pipelineEditorialChecks === 'object'
      ? current.pipelineEditorialChecks : {};
    return { ...current, pipelineEditorialChecks: { ...slice, readinessGate: body.readinessGate } };
  });
  res.json({ readinessGate: readReadinessGate(updated) || DEFAULT_READINESS_GATE });
}));

// Enable/disable a check or update its config. Config is validated against the
// check's own Zod schema before persisting (the wire shape is gated by
// editorialCheckConfigSchema first).
router.patch('/editorial/checks/:id', asyncHandler(async (req, res) => {
  // Resolve against built-ins + custom checks so a custom check's enable/config
  // override goes through the same path as a built-in's (#1346).
  const settings = await getSettings();
  const check = getCheckById(settings, req.params.id);
  if (!check) throw new ServerError(`Unknown editorial check: ${req.params.id}`, { status: 404 });
  const body = validateRequest(editorialCheckConfigSchema, req.body ?? {});
  if (body.config !== undefined) {
    const parsed = check.configSchema.safeParse(body.config);
    if (!parsed.success) {
      throw new ServerError(`Invalid config for ${check.id}: ${parsed.error.issues?.[0]?.message || 'validation failed'}`, { status: 400 });
    }
  }
  const updated = await updateSettingsWith((current) => {
    const slice = current.pipelineEditorialChecks && typeof current.pipelineEditorialChecks === 'object'
      ? current.pipelineEditorialChecks : {};
    const checks = readChecksSlice(current);
    const prev = checks[check.id] && typeof checks[check.id] === 'object' ? checks[check.id] : {};
    const nextEntry = { ...prev };
    if (body.enabled !== undefined) nextEntry.enabled = body.enabled;
    if (body.config !== undefined) nextEntry.config = body.config;
    // Per-check severity override (#1596): a level pins it, `null` clears the
    // stored override so the check falls back to its registry severityDefault.
    if (body.severity !== undefined) {
      if (body.severity === null) delete nextEntry.severity;
      else nextEntry.severity = body.severity;
    }
    return { ...current, pipelineEditorialChecks: { ...slice, checks: { ...checks, [check.id]: nextEntry } } };
  });
  res.json(resolveCheckState(updated).find((r) => r.id === check.id));
}));

// ---------------------------------------------------------------------------
// User-defined checks (#1346) — author LLM checks (name + prompt + scope) with
// no code change. The DEFINITION lives in settings.pipelineEditorialChecks.
// customChecks[]; enable/config still flow through PATCH /editorial/checks/:id.
// ---------------------------------------------------------------------------

const editorialChecksSlice = (current) =>
  (current.pipelineEditorialChecks && typeof current.pipelineEditorialChecks === 'object'
    ? current.pipelineEditorialChecks : {});

// Create a custom check. Returns its resolved catalog row (so the UI can append
// it without a refetch).
router.post('/editorial/custom-checks', asyncHandler(async (req, res) => {
  const body = validateRequest(editorialCustomCheckCreateSchema, req.body ?? {});
  const id = `${CUSTOM_CHECK_ID_PREFIX}${randomUUID()}`;
  const now = new Date().toISOString();
  const def = { id, ...body, createdAt: now, updatedAt: now };
  const updated = await updateSettingsWith((current) => {
    const slice = editorialChecksSlice(current);
    const defs = Array.isArray(slice.customChecks) ? slice.customChecks : [];
    return { ...current, pipelineEditorialChecks: { ...slice, customChecks: [...defs, def] } };
  });
  res.status(201).json(resolveCheckState(updated).find((r) => r.id === id));
}));

// Edit a custom check's definition (label / prompt / scope / category / severity).
router.patch('/editorial/custom-checks/:id', asyncHandler(async (req, res) => {
  const id = req.params.id;
  if (!isCustomCheckId(id)) throw new ServerError('Not a custom check id', { status: 400 });
  const body = validateRequest(editorialCustomCheckUpdateSchema, req.body ?? {});
  const settings = await getSettings();
  if (!readCustomCheckDefs(settings).some((d) => d?.id === id)) {
    throw new ServerError(`Unknown custom check: ${id}`, { status: 404 });
  }
  const updated = await updateSettingsWith((current) => {
    const slice = editorialChecksSlice(current);
    const defs = Array.isArray(slice.customChecks) ? slice.customChecks : [];
    // Preserve id + createdAt; apply only the supplied fields; stamp updatedAt.
    // `body` carries only the fields the caller actually supplied (the update
    // schema has no defaults), so an omitted field is left unchanged.
    const next = defs.map((d) => (d?.id === id
      ? { ...d, ...body, id: d.id, createdAt: d.createdAt, updatedAt: new Date().toISOString() }
      : d));
    return { ...current, pipelineEditorialChecks: { ...slice, customChecks: next } };
  });
  res.json(resolveCheckState(updated).find((r) => r.id === id));
}));

// Delete a custom check — drops both its definition and its enable/config override.
router.delete('/editorial/custom-checks/:id', asyncHandler(async (req, res) => {
  const id = req.params.id;
  if (!isCustomCheckId(id)) throw new ServerError('Not a custom check id', { status: 400 });
  const settings = await getSettings();
  if (!readCustomCheckDefs(settings).some((d) => d?.id === id)) {
    throw new ServerError(`Unknown custom check: ${id}`, { status: 404 });
  }
  await updateSettingsWith((current) => {
    const slice = editorialChecksSlice(current);
    const defs = Array.isArray(slice.customChecks) ? slice.customChecks : [];
    const checks = readChecksSlice(current);
    const { [id]: _removed, ...remainingChecks } = checks;
    return {
      ...current,
      pipelineEditorialChecks: {
        ...slice,
        customChecks: defs.filter((d) => d?.id !== id),
        checks: remainingChecks,
      },
    };
  });
  res.json({ deleted: true, id });
}));

// Preview a DRAFT custom check transiently against a series (#1607). Synthesizes
// the UNSAVED definition, runs it against the live manuscript, and returns sample
// findings WITHOUT persisting the check or seeding the review — so the author can
// see whether a check is noisy/mis-scoped before committing it to the catalog.
router.post('/series/:id/editorial/custom-checks/preview', asyncHandler(async (req, res) => {
  const body = validateRequest(editorialCustomCheckPreviewSchema, req.body ?? {});
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  const { providerId, model, effort, maxFindings, ...def } = body;
  const result = await checkRunner.previewCustomCheck(req.params.id, def, {
    providerOverride: providerId,
    modelOverride: model,
    effortOverride: effort,
    maxFindings,
  });
  res.json(result);
}));

// Run all enabled checks (or a named subset) for a series — progress via SSE.
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/editorial/checks/run',
  schema: editorialChecksRunSchema,
  // Reject unknown check ids up front — otherwise a typo'd subset is silently
  // filtered to a zero-check run that reports success (PATCH 404s unknown ids too).
  beforeLookup: async (body) => {
    if (body.checkIds?.length) {
      const settings = await getSettings();
      const unknown = body.checkIds.filter((id) => !getCheckById(settings, id));
      if (unknown.length) {
        throw new ServerError(`Unknown editorial check(s): ${unknown.join(', ')}`, { status: 400 });
      }
    }
  },
  mapBody: (body) => ({
    checkIds: body.checkIds,
    providerOverride: body.providerId,
    modelOverride: body.model,
    effortOverride: body.effort,
  }),
  start: checkRunner.startEditorialChecksRun,
  attach: checkRunner.attachClient,
  isActive: checkRunner.isEditorialChecksActive,
  cancel: checkRunner.cancelEditorialChecks,
  notActiveMessage: 'No active editorial checks run for this series',
});

export default router;
