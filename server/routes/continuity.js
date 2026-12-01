/** Continuity ledger and shot bindings for the private creative workspace. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import {
  continuityBindingInputSchema, continuityBindingParamsSchema, continuityEntityInputSchema,
  continuityEntityParamsSchema, continuityLedgerQuerySchema, continuityScopeSchema,
} from '../lib/continuityValidation.js';
import {
  createContinuityEntity, deleteContinuityEntity, readContinuityLedger, removeContinuityBinding,
  setContinuityBinding, updateContinuityEntity,
} from '../services/continuityAudit/ledger.js';

const router = Router();

router.get('/:kind/:id', asyncHandler(async (req, res) => {
  const scope = validateRequest(continuityScopeSchema, req.params);
  const { shotId } = validateRequest(continuityLedgerQuerySchema, req.query);
  res.json(await readContinuityLedger(scope, { shotId }));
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
  const shot = validateRequest(continuityBindingParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(continuityBindingInputSchema, req.body);
  res.json(await setContinuityBinding(shot, input));
}));

router.delete('/:kind/:id/shots/:shotId/bindings/:entityId', asyncHandler(async (req, res) => {
  const shot = validateRequest(continuityBindingParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  await removeContinuityBinding(shot);
  res.sendStatus(204);
}));

export default router;
