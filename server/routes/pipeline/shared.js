/**
 * Shared plumbing for the pipeline sub-routers: service-error → HTTP status
 * map, canon extraction count helper, and series SSE route registration.
 */

import { asyncHandler, createServiceErrorMapper, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import * as seriesSvc from '../../services/pipeline/series.js';
import * as issuesSvc from '../../services/pipeline/issues.js';
import * as seasonsSvc from '../../services/pipeline/seasons.js';
import * as arcPlanner from '../../services/pipeline/arcPlanner.js';
import * as manuscriptFix from '../../services/pipeline/manuscriptFix.js';
import { ERR_NO_STORYBOARDS, ERR_EPISODE_PROMPT_TOO_LONG } from '../../services/pipeline/episodeVideo.js';
import { ERR_NO_RENDERED_PAGES } from '../../services/pipeline/comicPdf.js';
import { ERR_NO_VOLUME_COVER, ERR_NO_RENDERED_ISSUES } from '../../services/pipeline/volumePdf.js';
import { ERR_NO_PROSE } from '../../services/pipeline/proseExport.js';
import { buildCascadeContext } from '../../services/recordMerge.js';

const SERVICE_ERROR_STATUS = {
  [seriesSvc.ERR_NOT_FOUND]: 404,
  [seriesSvc.ERR_VALIDATION]: 400,
  [issuesSvc.ERR_NOT_FOUND]: 404,
  [issuesSvc.ERR_VALIDATION]: 400,
  // Per-season-lock errors map to 409 (the lock-conflict idiom — same status
  // ERR_NO_VOLUME_COVER and friends use) so the client can disambiguate a
  // locked-resource refusal from a malformed-payload 400.
  [issuesSvc.ERR_SEASON_LOCKED]: 409,
  [seasonsSvc.ERR_LOCKED]: 409,
  [seasonsSvc.ERR_NOT_FOUND]: 404,
  [seasonsSvc.ERR_VALIDATION]: 400,
  [seasonsSvc.ERR_REASSIGN_TARGET]: 400,
  [arcPlanner.ERR_VALIDATION]: 400,
  [manuscriptFix.ERR_VALIDATION]: 400,
  [manuscriptFix.ERR_NOT_FOUND]: 404,
  PIPELINE_REVIEW_NOT_FOUND: 404,
  [ERR_NO_STORYBOARDS]: 400,
  [ERR_EPISODE_PROMPT_TOO_LONG]: 400,
  [ERR_NO_RENDERED_PAGES]: 409,
  [ERR_NO_VOLUME_COVER]: 409,
  [ERR_NO_RENDERED_ISSUES]: 409,
  // Prose-export refusal when no issue has drafted prose (#2181) → 409, same
  // "resource not ready for this action" idiom as the PDF exports above.
  [ERR_NO_PROSE]: 409,
  // recordMerge validation (unresolved conflicts, bad ids, cross-universe).
  MERGE_VALIDATION: 400,
  // recordMerge cascade partially completed (the issue reassign failed) → 409 so
  // the client can surface "merge incomplete, re-run to finish".
  MERGE_CASCADE_INCOMPLETE: 409,
};

// An incomplete merge cascade forwards the survivor/loser ids + which step
// failed (via buildCascadeContext) so the UI can tell the user exactly what
// didn't move.
export const mapServiceError = createServiceErrorMapper(SERVICE_ERROR_STATUS, buildCascadeContext);

// Collapses the `extractCanonFromProse` result-shape trio used by both the
// season-episodes continuity extract and the manual script-stage extract.
export const countExtractedCanon = (results) => ({
  characters: results.characters?.extracted?.length || 0,
  places: results.places?.extracted?.length || 0,
  objects: results.objects?.extracted?.length || 0,
});

/**
 * Mount the standard series SSE workflow lifecycle routes on `router`:
 *   POST ${startPath}            — validate, verify series, start runner, return `{ ...result, sseUrl }`
 *   GET  ${basePath}/progress    — attach SSE client (404 with `notActiveMessage` when inactive)
 *   GET  ${basePath}/status      — `{ active: boolean }`
 *   POST ${basePath}/cancel      — `{ canceled: boolean }` (mounted only when `cancel` is provided)
 */
export const mountSeriesSseRoutes = (router, {
  basePath,
  startPath = basePath,
  schema,
  validateBeforeLookup = true,
  beforeLookup,
  mapBody,
  start,
  attach,
  isActive,
  cancel,
  notActiveMessage,
}) => {
  router.post(startPath, asyncHandler(async (req, res) => {
    let body;
    if (validateBeforeLookup) {
      body = schema ? validateRequest(schema, req.body ?? {}) : (req.body ?? {});
      if (beforeLookup) await beforeLookup(body, req);
      await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
    } else {
      if (beforeLookup) await beforeLookup(req.body ?? {}, req);
      await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
      body = schema ? validateRequest(schema, req.body ?? {}) : (req.body ?? {});
    }
    const options = mapBody ? mapBody(body) : body;
    const result = await start(req.params.id, options);
    res.json({
      ...result,
      sseUrl: `/api/pipeline${basePath.replace(':id', () => req.params.id)}/progress`,
    });
  }));

  router.get(`${basePath}/progress`, (req, res) => {
    const attached = attach(req.params.id, res);
    if (!attached) {
      throw new ServerError(notActiveMessage, { status: 404 });
    }
  });

  // Lightweight probe so a (re)mounting client can re-attach to an in-flight run.
  router.get(`${basePath}/status`, (req, res) => {
    res.json({ active: isActive(req.params.id) });
  });

  if (cancel) {
    router.post(`${basePath}/cancel`, asyncHandler(async (req, res) => {
      res.json({ canceled: await cancel(req.params.id) });
    }));
  }
};
