/**
 * Creative Commission routes — REST CRUD for the Autonomous Creation Engine
 * (#2657, Phase 1). A commission is a standing, recurring creative brief the
 * scheduler fires on a cadence. The scheduler re-arms crons off the store's
 * `commission:changed` event (emitted by every create/update/delete), so the
 * route stays decoupled from the scheduler graph and non-REST writers re-sync
 * too — the same seam seriesAutopilotScheduler uses for `settings:updated`.
 *
 * No try/catch — errors bubble to the centralized error middleware. Service
 * errors carry a `code` mapped to an HTTP status via createServiceErrorMapper.
 */

import { Router } from '../lib/http/index.js';
import { reviewEvents } from '../services/review.js';
import { asyncHandler, createServiceErrorMapper } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  creativeCommissionCreateSchema, creativeCommissionUpdateSchema, creativeCommissionListQuerySchema,
  commissionFeedbackSchema, commissionMusicMoodQuerySchema,
} from '../lib/creative/creativeCommissionValidation.js';
import { BOUNDED_PAGE_DEFAULT_LIMIT, isPaginationRequested, pageEnvelope } from '../lib/queryValidation.js';
import * as svc from '../services/creativeCommissions/store.js';

const router = Router();

const SERVICE_ERROR_STATUS = {
  [svc.ERR_NOT_FOUND]: 404,
  [svc.ERR_VALIDATION]: 400,
};
const mapServiceError = createServiceErrorMapper(SERVICE_ERROR_STATUS);

router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(creativeCommissionListQuerySchema, req.query);
  const summary = query.view === 'summary';
  if (!isPaginationRequested(query)) {
    return res.json(summary ? await svc.listCommissionSummaries() : await svc.listCommissions());
  }
  const page = { limit: query.limit ?? BOUNDED_PAGE_DEFAULT_LIMIT, offset: query.offset ?? 0 };
  const { items, total } = summary
    ? await svc.listCommissionSummariesPage(page)
    : await svc.listCommissionsPage(page);
  res.json(pageEnvelope(items, total, page));
}));

router.post('/', asyncHandler(async (req, res) => {
  const body = validateRequest(creativeCommissionCreateSchema, req.body ?? {});
  const created = await svc.createCommission(body).catch((err) => { throw mapServiceError(err); });
  res.status(201).json(created);
}));

// The local model that writes a sketch set without a model of its own, or why there is none.
router.get('/sketch-writer', asyncHandler(async (_req, res) => {
  const { describeLocalWriter } = await import('../services/creativeSketches/sketchWriter.js');
  res.json(await describeLocalWriter());
}));

// The mood words a taste-aware music run would add for a style source.
router.get('/music-mood', asyncHandler(async (req, res) => {
  const constraints = validateRequest(commissionMusicMoodQuerySchema, req.query);
  const { resolveCommissionStyleSource } = await import('../services/creativeCommissions/styleSource.js');
  const source = await resolveCommissionStyleSource({ brief: { constraints } }, { lookOnly: true });
  res.json({ mood: source?.mood || '' });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const rec = await svc.getCommission(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await svc.withNextRunProblem(rec));
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const body = validateRequest(creativeCommissionUpdateSchema, req.body ?? {});
  const rec = await svc.updateCommission(req.params.id, body).catch((err) => { throw mapServiceError(err); });
  res.json(await svc.withNextRunProblem(rec));
}));

// Fire a commission immediately, outside its schedule ("Run Now" — the test
// button). Runs the same gated fire path as a cron tick, so the outcome reports
// exactly what the schedule would do (started / skipped + reason / failed).
// Lazy-imported so the route module stays off the scheduler graph for every
// other endpoint. 202: generation continues asynchronously after the response.
// The refreshed record rides along so the client updates run history reactively.
router.post('/:id/run', asyncHandler(async (req, res) => {
  const { runCommissionNow } = await import('../services/creativeCommissions/scheduler.js');
  const outcome = await runCommissionNow(req.params.id).catch((err) => { throw mapServiceError(err); });
  const commission = await svc.getCommission(req.params.id).catch(() => null);
  res.status(202).json({ ...outcome, commission });
}));

// Rate/annotate a specific run's output (#2657, Phase 2). The reaction is folded
// into the next scheduled fire's directive via buildCommissionDirective. Returns
// the full updated commission so the client updates its feedback state reactively.
router.post('/:id/feedback', asyncHandler(async (req, res) => {
  const body = validateRequest(commissionFeedbackSchema, req.body ?? {});
  const rec = await svc.submitCommissionFeedback(req.params.id, body).catch((err) => { throw mapServiceError(err); });
  reviewEvents.emit('queue:changed');
  res.status(201).json(rec);
}));

router.delete('/:id/runs/:runId', asyncHandler(async (req, res) => {
  const result = await svc.removeCommissionRun(req.params.id, req.params.runId).catch((err) => { throw mapServiceError(err); });
  res.json(result);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const r = await svc.deleteCommission(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(r);
}));

export default router;
