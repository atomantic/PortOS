/**
 * Digital Twin document CRUD.
 *
 *   GET    /documents         → list
 *   GET    /documents/:id     → single (404 when unknown)
 *   POST   /documents         → create (201)
 *   PUT    /documents/:id     → update (404 when unknown)
 *   DELETE /documents/:id     → delete (204 / 404)
 */

import { Router } from '../../lib/http/index.js';
import { paginationQuerySchema, isPaginationRequested, paginateArray } from '../../lib/queryValidation.js';
import * as digitalTwinService from '../../services/digitalTwin/digital-twin.js';
import { requestHasHostControl } from '../../services/authGate.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  createDocumentInputSchema,
  updateDocumentInputSchema,
} from '../../lib/digitalTwinValidation.js';
import { refreshEstimate } from './shared.js';

const router = Router();

/**
 * GET /api/digital-twin/documents
 * List all digital twin documents. Backward-compatible full array by default;
 * opt into a bounded `{ items, total, limit, offset }` envelope with
 * `?limit=`/`?offset=`.
 */
router.get('/documents', asyncHandler(async (req, res) => {
  const query = validateRequest(paginationQuerySchema, req.query);
  const documents = await digitalTwinService.getDocuments();
  if (!isPaginationRequested(query)) return res.json(documents);
  res.json(paginateArray(documents, query, { defaultLimit: 50, maxLimit: 500 }));
}));

/**
 * GET /api/digital-twin/documents/:id
 * Get a single document with content
 */
router.get('/documents/:id', asyncHandler(async (req, res) => {
  const document = await digitalTwinService.getDocumentById(req.params.id);
  if (!document) {
    throw new ServerError('Document not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(document);
}));

/**
 * POST /api/digital-twin/documents
 * Create a new document
 */
router.post('/documents', asyncHandler(async (req, res) => {
  const data = validateRequest(createDocumentInputSchema, req.body);
  const document = await digitalTwinService.createDocument(data, { operatorAuthored: requestHasHostControl(req) });
  res.status(201).json(document);
  await refreshEstimate();
}));

/**
 * PUT /api/digital-twin/documents/:id
 * Update a document
 */
router.put('/documents/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(updateDocumentInputSchema, req.body);
  const document = await digitalTwinService.updateDocument(req.params.id, data, { operatorAuthored: requestHasHostControl(req) });
  if (!document) {
    throw new ServerError('Document not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(document);
  await refreshEstimate();
}));

/**
 * DELETE /api/digital-twin/documents/:id
 * Delete a document
 */
router.delete('/documents/:id', asyncHandler(async (req, res) => {
  const deleted = await digitalTwinService.deleteDocument(req.params.id);
  if (!deleted) {
    throw new ServerError('Document not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.status(204).send();
  await refreshEstimate();
}));

export default router;
