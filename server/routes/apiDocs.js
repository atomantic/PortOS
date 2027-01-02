/**
 * API Docs routes.
 *
 * Serves generated OpenAPI 3.0.3, AsyncAPI 3, and searchable catalog documents,
 * plus the minimized semantic tool resource agents read to discover callable
 * PortOS tools. The client renders the OpenAPI documents with the lazy-loaded
 * Scalar viewer and uses the compact catalogs for the native HTTP/event
 * explorer tabs.
 *
 * Mounted at /api/api-docs. Stays GATED when the PortOS password is on (it's a
 * normal /api/* route, not in the registry's public prefixes): the spec
 * describes config and is read from the authenticated UI; external callers
 * don't need it to call the documented endpoints.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { getSettings } from '../services/settings.js';
import { getRunningVersion } from '../lib/runningVersion.js';
import { buildApiCatalog } from '../lib/apiCatalog.js';
import { buildAsyncApiSpec } from '../lib/asyncApiSpec.js';
import { buildInternalOpenApiSpec, buildOpenApiSpec } from '../lib/openapiSpec.js';
import { buildToolResource } from '../lib/apiToolResource.js';
import { subsetOpenApiSpec } from '../lib/openapiSubset.js';
import { openapiSubsetQuerySchema } from '../lib/openapiSubsetValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { buildSocketEventCatalog } from '../lib/socketEventCatalog.js';

const router = Router();

// Derive the base URL the client is reaching us on so the spec's `servers`
// entry (and the example curls the UI renders) are copy-pasteable. Honors a
// reverse proxy's X-Forwarded-* headers when present.
const baseUrlFromReq = (req) => {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').toString().split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
};

// GET /api/api-docs/openapi.json — the OpenAPI 3.0.3 document for exposed APIs.
router.get('/openapi.json', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  res.json(buildOpenApiSpec(settings, { baseUrl: baseUrlFromReq(req), version: getRunningVersion() }));
}));

// GET /api/api-docs/internal/openapi.json — every mounted HTTP operation, or the
// ones `path`, `prefix`, `tag` and `method` select.
router.get('/internal/openapi.json', asyncHandler(async (req, res) => {
  const filters = validateRequest(openapiSubsetQuerySchema, req.query);
  const settings = await getSettings();
  const spec = await buildInternalOpenApiSpec(settings, { baseUrl: baseUrlFromReq(req), version: getRunningVersion() });
  const narrowed = Object.values(filters).some((value) => value !== undefined);
  res.json(narrowed ? subsetOpenApiSpec(spec, filters) : spec);
}));

// GET /api/api-docs/catalog.json — compact searchable metadata for the UI.
router.get('/catalog.json', asyncHandler(async (_req, res) => {
  res.json(buildApiCatalog(await getSettings(), { version: getRunningVersion() }));
}));

// GET /api/api-docs/events.json — searchable Socket.IO event metadata.
router.get('/events.json', asyncHandler(async (_req, res) => {
  res.json(await buildSocketEventCatalog());
}));

// GET /api/api-docs/asyncapi.json — AsyncAPI 3 for the Socket.IO transport.
router.get('/asyncapi.json', asyncHandler(async (req, res) => {
  res.json(await buildAsyncApiSpec({ baseUrl: baseUrlFromReq(req), version: getRunningVersion() }));
}));

// GET /api/api-docs/tools.min.json — the minimized semantic tool resource.
router.get('/tools.min.json', asyncHandler(async (_req, res) => {
  res.json(buildToolResource({ version: getRunningVersion() }));
}));

export default router;
