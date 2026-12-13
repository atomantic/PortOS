/**
 * CoS Quick Task Templates Routes
 */

import { Router } from '../lib/http/index.js';
import * as taskTemplates from '../services/taskTemplates.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { limitQuerySchema, parsePagination } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { createTaskTemplateSchema } from '../lib/cos/cosValidation.js';

const router = Router();

// GET /api/cos/templates/popular - Get popular templates
router.get('/templates/popular', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(limitQuerySchema, req.query), { defaultLimit: 5, maxLimit: 500 });
  const templates = await taskTemplates.getPopularTemplates(limit);
  res.json({ templates });
}));

// POST /api/cos/templates - Create a new template
router.post('/templates', asyncHandler(async (req, res) => {
  const template = await taskTemplates.createTemplate(validateRequest(createTaskTemplateSchema, req.body));
  res.json({ success: true, template });
}));

// POST /api/cos/templates/:id/use - Record template usage
router.post('/templates/:id/use', asyncHandler(async (req, res) => {
  const useCount = await taskTemplates.recordTemplateUsage(req.params.id);
  if (useCount == null) throw new ServerError('Template not found', { status: 404 });
  res.json({ success: true, useCount });
}));

function throwTemplateError(result) {
  const status = result.code === 'NOT_FOUND' ? 404
    : result.code === 'BUILTIN_IMMUTABLE' ? 403
    : 400;
  throw new ServerError(result.error, { status, code: result.code || 'BAD_REQUEST' });
}

// DELETE /api/cos/templates/:id - Delete a template
router.delete('/templates/:id', asyncHandler(async (req, res) => {
  const result = await taskTemplates.deleteTemplate(req.params.id);
  if (result.error) throwTemplateError(result);
  res.json(result);
}));

export default router;
