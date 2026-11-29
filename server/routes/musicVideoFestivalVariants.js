/**
 * Festival variant routes: list, add, edit and remove a project's festival
 * variants, render one beside the master final, and publish its render to a
 * festival submission destination (services/musicVideo/festivalVariants.js).
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  FESTIVAL_DESTINATION_IDS, festivalVariantCreateSchema, festivalVariantPublishSchema, festivalVariantUpdateSchema,
} from '../lib/musicVideo/musicVideoFestivalVariants.js';
import { DIRECTOR_STARTED } from '../services/musicVideo/productionReview.js';

const router = Router();
const service = () => import('../services/musicVideo/festivalVariants.js');
const destinationSchema = z.enum(FESTIVAL_DESTINATION_IDS);

router.get('/:id/festival-variants', asyncHandler(async (req, res) => {
  res.json(await (await service()).listFestivalVariants(req.params.id));
}));
router.post('/:id/festival-variants', asyncHandler(async (req, res) => {
  const input = validateRequest(festivalVariantCreateSchema, req.body);
  res.json(await (await service()).createFestivalVariant(req.params.id, input));
}));
router.patch('/:id/festival-variants/:variantId', asyncHandler(async (req, res) => {
  const patch = validateRequest(festivalVariantUpdateSchema, req.body);
  res.json(await (await service()).updateFestivalVariant(req.params.id, req.params.variantId, patch));
}));
router.delete('/:id/festival-variants/:variantId', asyncHandler(async (req, res) => {
  res.json(await (await service()).deleteFestivalVariant(req.params.id, req.params.variantId));
}));
// Kickoff returns { jobId }; progress streams on the final render's SSE URL.
router.post('/:id/festival-variants/:variantId/render', asyncHandler(async (req, res) => {
  res.json(await (await service()).renderFestivalVariant(req.params.id, req.params.variantId, { startedBy: DIRECTOR_STARTED }));
}));
router.post('/:id/festival-variants/:variantId/publish/:destination', asyncHandler(async (req, res) => {
  const destination = validateRequest(destinationSchema, req.params.destination);
  const options = validateRequest(festivalVariantPublishSchema, req.body || {});
  res.json(await (await service()).publishFestivalVariant(req.params.id, req.params.variantId, destination, options));
}));
export default router;
