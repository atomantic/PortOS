/**
 * PortOS-owned Eidoverse world controls.
 *
 * The hosted Eidoverse client remains the renderer. These routes own the
 * install-local identity, projection recipe, deterministic projection, and
 * the narrow set of world operations that PortOS is allowed to submit.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import {
  eidoverseReclaimOwnerSchema,
  eidoverseResidentConnectSchema,
  eidoverseWorldConfigPatchSchema,
} from '../lib/eidoverse/eidoverseValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { assertHostControl } from '../services/authGate.js';
import {
  eidoverseFoundationIdParamSchema,
  eidoverseFoundationInputSchema,
  eidoverseFoundationQuerySchema,
  eidoverseFoundationTargetSchema,
} from '../lib/eidoverse/eidoverseFoundations.js';
import {
  eidoverseControllerArmSchema,
  eidoverseControllerConfigUpdateSchema,
  eidoverseControllerIdParamSchema,
  eidoverseControllerInstallSchema,
  eidoverseRiddleActionSchema,
} from '../lib/eidoverse/eidoverseControllers.js';
import {
  deleteEidoverseFoundation,
  listEidoverseFoundations,
  packageEidoverseFoundationCandidate,
  promoteEidoverseFoundation,
  recordEidoverseFoundation,
  withdrawEidoverseFoundation,
} from '../services/eidoverse/eidoverseFoundationLedger.js';
import { describeControllerDefinitions } from '../services/eidoverse/eidoverseControllerRegistry.js';
import {
  getEidoverseControllerInstall,
  installEidoverseController,
  interactEidoverseRiddleLedger,
  listEidoverseControllers,
  retireEidoverseController,
  setEidoverseControllerArmed,
  summarizeControllerInstall,
  updateEidoverseControllerConfig,
} from '../services/eidoverse/eidoverseControllerRuntime.js';
import { ensureInstanceId } from '../services/instanceIdentity.js';
import {
  getEidoverseWorldProjectionStatus,
  getEidoverseWorldStatus,
  projectEidoverseWorld,
  updateEidoverseWorldConfig,
} from '../services/eidoverse/eidoverseWorld.js';

const router = Router();

// GET /api/eidoverse/world/status — install-local identity, recipe, and
// runtime/presence state for the hosted world page.
router.get('/status', asyncHandler(async (_req, res) => {
  res.json(await getEidoverseWorldStatus());
}));

// GET /api/eidoverse/world/projection/status — lightweight persisted
// reconciliation progress for the in-flight projection poller. This avoids
// runtime, app-registry, filesystem, and PM2 probes on every progress tick.
router.get('/projection/status', asyncHandler(async (_req, res) => {
  res.json(await getEidoverseWorldProjectionStatus());
}));

// PUT /api/eidoverse/world/config — persist the human/CoS identity and
// deterministic PortOS projection recipe for this install.
router.put('/config', asyncHandler(async (req, res) => {
  const patch = validateRequest(eidoverseWorldConfigPatchSchema, req.body || {});
  res.json({ success: true, ...(await updateEidoverseWorldConfig(patch)) });
}));

// Manual retry. Enrollment also runs automatically after an Eidoverse update,
// on a signed-in operator connection and on a projection refusal.
router.post('/resident/connect', asyncHandler(async (req, res) => {
  const { world } = validateRequest(eidoverseResidentConnectSchema, req.body || {});
  const { connectEidoverseResident } = await import('../services/eidoverse/eidoverseResidentEnrollment.js');
  res.json(await connectEidoverseResident(world));
}));

// POST /api/eidoverse/world/reclaim-owner — reclaim an unbound imported owner
// for the configured human name via the pinned runtime's managed-identity CLI,
// restart the runtime, reconcile resident ownership, and emit world status.
router.post('/reclaim-owner', asyncHandler(async (req, res) => {
  assertHostControl(req);
  validateRequest(eidoverseReclaimOwnerSchema, req.body || {});
  const { reclaimEidoverseWorldOwner } = await import('../services/eidoverse/eidoverseManagedIdentity.js');
  const result = await reclaimEidoverseWorldOwner();
  if (result.status === 'refused') {
    throw new ServerError(result.reason, {
      status: 409,
      code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED',
      context: { reason: result.reason },
    });
  }
  if (result.status === 'unavailable') {
    throw new ServerError(result.reason, {
      status: 409,
      code: 'EIDOVERSE_OWNER_RECLAIM_UNAVAILABLE',
      context: { reason: result.reason },
    });
  }
  res.json({ success: true, ...result });
}));

// POST /api/eidoverse/world/project — refresh the world from live PortOS
// resources using the saved recipe. This is deterministic and makes no AI
// provider call.
router.post('/project', asyncHandler(async (_req, res) => {
  res.json(await projectEidoverseWorld());
}));

// --- Foundations: the local-vs-baseline ownership ledger (#7455) ---------
// These bodies validate against schemas in `lib/eidoverseFoundations.js`
// rather than `lib/eidoverseValidation.js` (the rest of this router's home),
// because the module that owns the ownership contract owns its shapes — the
// same split `brainValidation.js` / `persistentMindCapabilities.js` already use.

// GET /api/eidoverse/world/foundations — every foundation this install has
// authored, with its ownership layer and last packaged promote candidate.
router.get('/foundations', asyncHandler(async (_req, res) => {
  res.json(await listEidoverseFoundations());
}));

// `GET /contributions` lived here until #7625. It listed the resilience-assay
// contribution ids a foundation could bind itself to — and naming one was
// sufficient to clear the promote gate, which is the hole #7625 closed. The
// gate now derives the sandbox from the foundation's own body, so there is
// nothing to bind to; an author choosing a `controller` behaviour reads
// `GET /controllers` below, which already projects the shipped registry.

// POST /api/eidoverse/world/foundations — record (or re-author) a local
// vernacular foundation. The ownership layer is not accepted from the caller:
// anything authored here is this install's own until it is promoted.
router.post('/foundations', asyncHandler(async (req, res) => {
  const input = validateRequest(eidoverseFoundationInputSchema, req.body || {});
  // `ensureInstanceId`, not `getInstanceId`: the id is stamped into durable
  // provenance and hashed into the promote fingerprint, so the `unknown`
  // sentinel a not-yet-initialized install returns must never be recorded.
  res.json({ success: true, foundation: await recordEidoverseFoundation(input, { originInstanceId: await ensureInstanceId() }) });
}));

// POST /api/eidoverse/world/foundations/:id/candidate — run the agent-free
// resilience assay and, on a pass, package the promote candidate. A refusal is
// a 200 carrying its reasons: "not ready to leave this install" is an expected
// verdict, not a request error.
router.post('/foundations/:id/candidate', asyncHandler(async (req, res) => {
  const { id } = validateRequest(eidoverseFoundationIdParamSchema, req.params || {});
  const result = await packageEidoverseFoundationCandidate(id);
  if (result.outcome === 'unknown-foundation') throw new ServerError('Foundation not found', { status: 404 });
  res.json(result);
}));

// POST /api/eidoverse/world/foundations/:id/promote — publish the foundation
// into this install's shared baseline population. Packages first and promotes
// the candidate it just produced, so promotion never rests on a stored verdict.
// Like the candidate endpoint, a refusal is a 200 carrying its reasons.
router.post('/foundations/:id/promote', asyncHandler(async (req, res) => {
  const { id } = validateRequest(eidoverseFoundationIdParamSchema, req.params || {});
  const result = await promoteEidoverseFoundation(id);
  if (result.outcome === 'unknown-foundation') throw new ServerError('Foundation not found', { status: 404 });
  res.json(result);
}));

// POST /api/eidoverse/world/foundations/:id/withdraw — retract a promoted
// foundation from the shared population (#7632). The record drops back to
// `vernacular` and its published fingerprint is tombstoned, so peers that
// already inherited it DROP their copy on the next sweep rather than merely
// ceasing to re-pull it. The body is kept; deleting the local work is the
// separate DELETE below. Like the promote gate, a refusal ("this is an
// inherited copy", "it was never promoted") is a 200 carrying its reasons.
router.post('/foundations/:id/withdraw', asyncHandler(async (req, res) => {
  const { id } = validateRequest(eidoverseFoundationIdParamSchema, req.params || {});
  const result = await withdrawEidoverseFoundation(id);
  if (result.outcome === 'unknown-foundation') throw new ServerError('Foundation not found', { status: 404 });
  res.json(result);
}));

// DELETE /api/eidoverse/world/foundations/:id — delete a record from this
// install's ledger. `?originInstanceId=` addresses an INHERITED copy, which a
// bare id cannot reach (it shares its id space with local work, on purpose);
// without it the id means this install's own foundation. Deleting a promoted
// local record WITHDRAWS it first, so the most natural gesture an author makes
// ("remove this") can never orphan a peer's copy beyond recall.
router.delete('/foundations/:id', asyncHandler(async (req, res) => {
  const query = validateRequest(eidoverseFoundationQuerySchema, req.query);
  const { id, originInstanceId } = validateRequest(eidoverseFoundationTargetSchema, {
    id: req.params.id,
    ...(query.originInstanceId === undefined ? {} : { originInstanceId: query.originInstanceId }),
  });
  const result = await deleteEidoverseFoundation(id, { originInstanceId });
  if (result.outcome === 'unknown-foundation') throw new ServerError('Foundation not found', { status: 404 });
  res.json({ success: true, ...result });
}));

// --- Controllers: the executable world-controller install surface (#7456,
// #7488) --------------------------------------------------------------------
// Everything here is the same projection the `eidoverse.controllers` mind-tool
// group in `services/cos/tools/eidoverseTools.js` already exposes, reached this time
// from the UI rather than a mind: `describeControllerDefinitions()` and
// `summarizeControllerInstall()` stay the ONE projection either caller reads,
// so a UI/tool drift is impossible by construction rather than by discipline.

// GET /api/eidoverse/world/controllers — the shipped registry plus every
// installed controller on this install.
router.get('/controllers', asyncHandler(async (_req, res) => {
  const [available, listed] = await Promise.all([describeControllerDefinitions(), listEidoverseControllers()]);
  res.json({
    available,
    counts: listed.counts,
    installs: listed.installs.map((install) => summarizeControllerInstall(install)),
  });
}));

// POST /api/eidoverse/world/controllers — install (or re-install) a
// controller. `installedBy: 'user'` — this route is the human's own surface,
// never a mind's, which stays gated on `installEidoverseControllers`
// separately in the tool catalog. A refusal (unknown `controllerId`, a config
// its schema rejects) is a 200 carrying its reasons, the same shape the
// foundations promote gate already uses: it is the useful output, not a
// request error.
router.post('/controllers', asyncHandler(async (req, res) => {
  const input = validateRequest(eidoverseControllerInstallSchema, req.body || {});
  const result = await installEidoverseController(input, { installedBy: 'user' });
  res.json({ ...result, install: result.install ? summarizeControllerInstall(result.install, { includeState: true }) : null });
}));

// GET /api/eidoverse/world/controllers/:id — one installed controller's full
// record, config and state included. This is the INSPECT
// `summarizeControllerInstall`'s own header promises and the LIST route above
// deliberately withholds (#7629) — the panel's Details view reads this rather
// than a list row, which never carries `config` at all.
router.get('/controllers/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(eidoverseControllerIdParamSchema, req.params || {});
  const install = await getEidoverseControllerInstall(id);
  if (!install) throw new ServerError('Controller install not found', { status: 404 });
  res.json(summarizeControllerInstall(install, { includeState: true }));
}));

// An explicit local round, independent of arbitrary declarative foundations.
router.post('/controllers/:id/riddle', asyncHandler(async (req, res) => {
  const input = validateRequest(eidoverseRiddleActionSchema, { ...(req.body || {}), id: req.params.id });
  const result = await interactEidoverseRiddleLedger(input);
  if (result.outcome === 'unknown-install') throw new ServerError('Controller install not found', { status: 404 });
  res.json({ ...result, install: result.install ? summarizeControllerInstall(result.install, { includeState: true }) : null });
}));

// PATCH /api/eidoverse/world/controllers/:id/config — change an installed
// controller's config while its accumulated state survives (#7629). A
// re-install of the same id would rebuild state from scratch instead; this is
// the "inherit and modify" verb the epic names.
router.patch('/controllers/:id/config', asyncHandler(async (req, res) => {
  const { id, config } = validateRequest(eidoverseControllerConfigUpdateSchema, { ...(req.body || {}), id: req.params.id });
  const result = await updateEidoverseControllerConfig(id, config);
  if (result.outcome === 'unknown-install') throw new ServerError('Controller install not found', { status: 404 });
  res.json({ ...result, install: result.install ? summarizeControllerInstall(result.install, { includeState: true }) : null });
}));

// PATCH /api/eidoverse/world/controllers/:id — arm or disarm an installed
// controller without losing its accumulated state. The id travels in the URL;
// merging it with the body's `armed` lets this route validate against the
// exact same `eidoverseControllerArmSchema` the mind tool uses, rather than a
// second param/body split of the same two fields.
router.patch('/controllers/:id', asyncHandler(async (req, res) => {
  const { id, armed } = validateRequest(eidoverseControllerArmSchema, { ...(req.body || {}), id: req.params.id });
  const result = await setEidoverseControllerArmed(id, armed);
  if (result.outcome === 'unknown-install') throw new ServerError('Controller install not found', { status: 404 });
  res.json({ ...result, install: result.install ? summarizeControllerInstall(result.install) : null });
}));

// DELETE /api/eidoverse/world/controllers/:id — retire an installed
// controller, deleting it and its accumulated state.
router.delete('/controllers/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(eidoverseControllerIdParamSchema, req.params || {});
  const result = await retireEidoverseController(id);
  if (result.outcome === 'unknown-install') throw new ServerError('Controller install not found', { status: 404 });
  res.json({ ...result, install: result.install ? summarizeControllerInstall(result.install) : null });
}));

export default router;
