/** Continuity ledger and shot bindings for the private creative workspace. */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import {
  continuityBindingInputSchema, continuityBindingParamsSchema, continuityEntityInputSchema,
  continuityEntityParamsSchema, continuityLedgerQuerySchema, continuityScopeSchema,
  continuityAssetParamsSchema, continuityAuditSettingsUpdateSchema, continuityDraftQuerySchema, continuityReportFrameParamsSchema,
  continuityShotSchema,
} from '../lib/continuityValidation.js';
import {
  createContinuityEntity, deleteContinuityEntity, loadContinuityScope, readContinuityLedger, removeContinuityBinding, requireShot,
  setContinuityBinding, updateContinuityEntity,
} from '../services/continuityAudit/ledger.js';

import {
  getContinuityAssetReport, getContinuityReport, getContinuitySettings, setContinuitySettings,
} from '../services/continuityAudit/reports.js';
import { compileContinuity, reportFrameUrl, verifiedPreviousFrame } from '../services/continuityAudit/renderInputs.js';

const router = Router();

// A Film shot names its draft version in the query (`?draftId=`); absent means the active draft.
const shotTarget = (schema, req) => validateRequest(schema, { ...req.params, ...validateRequest(continuityDraftQuerySchema, req.query) });

router.get('/assets/:assetId', asyncHandler(async (req, res) => {
  const { assetId } = validateRequest(continuityAssetParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  res.json(await getContinuityAssetReport(assetId));
}));

async function existingFrame(req, flagged = false) {
  const { jobId, filename } = validateRequest(continuityReportFrameParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  const report = await getContinuityReport({ jobId });
  const frame = report?.frames.find(item => item.filename === filename);
  if (!frame || (flagged && !frame.findings.length)) throw new ServerError('Continuity frame not found', { status: 404 });
  const { continuityFramePath } = await import('../services/continuityAudit/runAudit.js');
  return { frame, path: await continuityFramePath(filename) };
}

router.get('/reports/:jobId/frames/:filename', asyncHandler(async (req, res) => {
  const { path } = await existingFrame(req);
  res.set('Cache-Control', 'private, no-store');
  res.sendFile(path);
}));

router.post('/reports/:jobId/frames/:filename/annotate', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { frame, path } = await existingFrame(req, true);
  const { saveUploadedGalleryImage } = await import('../services/imageGen/localGallery.js');
  const image = await saveUploadedGalleryImage(null, path);
  const note = frame.findings.map(finding => [finding.invariant, finding.note].join(' — ')).join('\n').slice(0, 4000);
  res.status(201).json({ filename: image.filename, note });
}));

router.get('/:kind/:id/shots/:shotId', asyncHandler(async (req, res) => {
  const shot = shotTarget(continuityShotSchema, req);
  const context = await loadContinuityScope(shot);
  const index = requireShot(context.shots, shot.shotId);
  const ledger = await readContinuityLedger(shot, { shotId: shot.shotId, context });
  const settings = await getContinuitySettings(shot);
  const previousFrame = settings?.usePreviousFrame ? await verifiedPreviousFrame(context.shots[index - 1]) : null;
  res.json({
    settings, chips: compileContinuity(ledger),
    previousFrame: previousFrame ? reportFrameUrl(previousFrame.jobId, previousFrame.filename) : null,
  });
}));

router.put('/:kind/:id/shots/:shotId/settings', asyncHandler(async (req, res) => {
  const shot = shotTarget(continuityShotSchema, req);
  const settings = validateRequest(continuityAuditSettingsUpdateSchema, req.body).settings;
  if (settings) {
    const { resolveAuditProvider } = await import('../services/continuityAudit/runAudit.js');
    await resolveAuditProvider(settings);
  }
  res.json({ settings: await setContinuitySettings(shot, settings) });
}));

router.get('/:kind/:id', asyncHandler(async (req, res) => {
  const scope = validateRequest(continuityScopeSchema, req.params);
  const { shotId, draftId } = validateRequest(continuityLedgerQuerySchema, req.query);
  res.json(await readContinuityLedger(draftId === undefined ? scope : { ...scope, draftId }, { shotId }));
}));

router.post('/:kind/:id/entities', asyncHandler(async (req, res) => {
  const scope = validateRequest(continuityScopeSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(continuityEntityInputSchema, req.body);
  res.status(201).json(await createContinuityEntity(scope, input));
}));

router.put('/:kind/:id/entities/:entityId', asyncHandler(async (req, res) => {
  const scope = validateRequest(continuityEntityParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(continuityEntityInputSchema, req.body);
  res.json(await updateContinuityEntity(scope, input));
}));

router.delete('/:kind/:id/entities/:entityId', asyncHandler(async (req, res) => {
  const scope = validateRequest(continuityEntityParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  await deleteContinuityEntity(scope);
  res.sendStatus(204);
}));

router.put('/:kind/:id/shots/:shotId/bindings/:entityId', asyncHandler(async (req, res) => {
  const shot = shotTarget(continuityBindingParamsSchema, req);
  const input = validateRequest(continuityBindingInputSchema, req.body);
  res.json(await setContinuityBinding(shot, input));
}));

router.delete('/:kind/:id/shots/:shotId/bindings/:entityId', asyncHandler(async (req, res) => {
  const shot = shotTarget(continuityBindingParamsSchema, req);
  await removeContinuityBinding(shot);
  res.sendStatus(204);
}));

export default router;
