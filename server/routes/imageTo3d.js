import { renderOptionsSchema, imageTo3dCreateModelSchema, installQuerySchema } from '../lib/image/imageTo3dValidation.js';
import { Router, raw } from '../lib/http/index.js';
import { createReadStream } from 'node:fs';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { streamAttachment } from '../lib/streamAttachment.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { validateRequest } from '../lib/validateRequest.js';
import { BOUNDED_PAGE_DEFAULT_LIMIT, isPaginationRequested, pageEnvelope, pagedModelListQuerySchema } from '../lib/queryValidation.js';
import {
  getTarget,
  listTargets,
  detectHostCapabilities,
  unavailableReason,
  unavailableReasonLabel,
  renderOptionSupportFor,
} from '../services/imageTo3d/targets.js';
import { getTargetAdapter } from '../services/imageTo3d/adapters.js';
import {
  listModels,
  listModelsPage,
  getModel,
  createModel,
  startGeneration,
  deleteModel,
  cancelModelGeneration,
  getModelAsset,
  getModelFullMesh,
  getModelUsdz,
  saveModelUsdz,
  USDZ_MAX_BYTES,
} from '../services/imageTo3d/models.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { createInstallLogger } from '../lib/installLogger.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { IMAGE_TO_3D_TARGET_IDS } from '../services/imageTo3d/targets.js';

const router = Router();
const createModelSchema = imageTo3dCreateModelSchema(IMAGE_TO_3D_TARGET_IDS);

// Target ids with an install currently running — a rapid double-click would
// otherwise race two clone/setup processes against the same install dir.
// isInstalled() can't gate the second click (the first install hasn't produced
// the venv yet). Mirrors imageGenSetup.js's flux2InstallInFlight, generalized
// per-target.
const installsInFlight = new Set();

// Last operator-probed install-state fields per target, served to callers without host
// control and dropped when an install for that target finishes (#24478).
const installStateCache = new Map();

/**
 * The selectable image→3D targets, each annotated with whether it can run on
 * this host (Apple Silicon / memory gating) and whether its local model is
 * installed — so the client can render a target selector with disabled /
 * needs-install / ready states. Read-only, no LLM/GPU work — safe to call on
 * load. Availability/installed-state/extra diagnostics resolve through each
 * target's adapter (`services/imageTo3d/adapters.js`) — adding a target needs no
 * new branch here.
 */
const annotateTargetStatus = async (target, { reuseProbe = false } = {}) => {
  const adapter = getTargetAdapter(target.id);
  const installed = adapter ? adapter.isInstalled() : null;
  // `describeInstallState()` spawns host python / xcrun / xcode-select. These reads are
  // open, so a non-operator caller only sees the last operator probe (#24478).
  if (reuseProbe) return { ...target, installed, ...(installed ? installStateCache.get(target.id) : null) };
  // An installed target can still be silently degraded (e.g. TRELLIS.2's Metal
  // texture bake — #2952); a target's adapter opts into reporting that via
  // `describeInstallState()`. Only probed once installed — there is nothing to
  // report before then.
  const state = installed && adapter?.describeInstallState ? await adapter.describeInstallState() : null;
  if (installed && state) installStateCache.set(target.id, state.fields);
  return { ...target, installed, ...state?.fields };
};

router.get('/targets', asyncHandler(async (req, res) => {
  const capabilities = await detectHostCapabilities();
  const options = { reuseProbe: !requestHasHostControl(req) };
  const targets = await Promise.all(listTargets(capabilities).map((target) => annotateTargetStatus(target, options)));
  res.json({ capabilities, targets });
}));

const requireInstallTarget = (targetId) => {
  const target = getTarget(targetId);
  const adapter = getTargetAdapter(targetId);
  if (!target || !adapter || (!adapter.install && !target.installBlockedReason)) {
    throw new ServerError(`Unknown or non-installable image-to-3D target: ${targetId}`, {
      status: 400,
      code: 'IMAGE_TO_3D_TARGET_NOT_INSTALLABLE',
    });
  }
  return { target, adapter };
};

const sendTargetInstallStatus = async (targetId, res) => {
  requireInstallTarget(targetId);
  const capabilities = await detectHostCapabilities();
  const target = listTargets(capabilities).find((candidate) => candidate.id === targetId) || getTarget(targetId);
  res.json({ capabilities, target: await annotateTargetStatus(target) });
};

/**
 * SSE-driven target install/repair, shared by every registered target. The
 * client opens a POST fetch stream and gets staged progress (`stage` → `log` →
 * `complete` / `error`) while the target's adapter installs. Gated on hardware
 * support and single-flighted per target; killed if the client navigates away.
 * Only fires the real install on this explicit user request — never from boot
 * (AGENTS.md no-cold-bootstrap policy). Mirrors imageGenSetup.js's `/flux2-install`.
 */
async function handleTargetInstall(targetId, target, adapter, repair, req, res) {
  const { send, safeEnd } = openSseStream(res);

  // `repair=1` requests setup again even when a runtime is already on disk.
  if (adapter.isInstalled() && !repair) {
    send({ type: 'stage', stage: 'verify', message: `${target.label} already installed.` });
    // "Installed" is not the same as "installed well" — surface any adapter
    // warning (e.g. a degraded TRELLIS.2 texture bake) instead of a bare
    // "nothing to do".
    const state = adapter.describeInstallState ? await adapter.describeInstallState() : null;
    (state?.warnings || []).forEach((message) => send({ type: 'log', stage: 'verify', message: `⚠️ ${message}` }));
    send({ type: 'complete', message: 'Already installed — nothing to do.' });
    return safeEnd();
  }

  if (target.installBlockedReason) {
    send({ type: 'error', stage: 'preflight', message: target.installBlockedReason });
    return safeEnd();
  }

  // Refuse on unsupported hardware rather than clone a multi-GB install that can
  // never run.
  const capabilities = await detectHostCapabilities();
  // `unavailableReason` is what `isTargetAvailable` asks anyway — take the reason
  // directly so the refusal doesn't re-run the gate to name what blocked it.
  const blockedReason = unavailableReason(targetId, capabilities);
  if (blockedReason !== null) {
    send({
      type: 'error',
      // The label, not the raw kebab-case code — this string is read by a human
      // in the install log, and `requires-linux-host` doesn't tell them to use WSL2.
      message: `This host cannot run ${target.label} (${unavailableReasonLabel(blockedReason)}). Install skipped.`,
    });
    return safeEnd();
  }

  if (installsInFlight.has(targetId)) {
    send({ type: 'error', message: `A ${target.label} install is already running. Wait for it to finish or restart PortOS.` });
    return safeEnd();
  }
  // Claim the in-flight slot synchronously, before any await, so two
  // near-simultaneous requests for the same target can't both pass the check above.
  installsInFlight.add(targetId);

  // Server-console visibility for the multi-GB install (start / stages / outcome).
  const installLog = createInstallLogger({ installer: target.label, target: targetId });
  const emit = (event) => { installLog.onEvent(event); send(event); };
  installLog.start();

  // Disconnect bookkeeping wired BEFORE the env-resolution await below (the same
  // hazard `lib/sseDownload.js` documents): that await can do a settings read plus
  // a token-file read (e.g. TRELLIS.2's `resolveEnv`), and a client closing during
  // it would otherwise land with no listener — the handler would go on to spawn a
  // multi-GB clone with no kill path, leaving the in-flight slot pinned until it
  // finished on its own and blocking every later Install click.
  let currentKill = null;
  let aborted = false;
  // `adapter.install()` itself can run an async preflight (e.g. a toolchain
  // probe) BEFORE returning { promise, kill } — during that window `currentKill`
  // is still null, so a naive close handler would release the slot even though
  // the adapter may already be spawning its first child. Track that window
  // explicitly so the slot is held through it, and release exactly once via a
  // single guarded function — never eagerly in the close handler for a window
  // where nothing is killable yet AND an install may already be starting.
  let installStarting = false;
  let slotReleased = false;
  const releaseSlot = () => {
    if (slotReleased) return;
    slotReleased = true;
    installsInFlight.delete(targetId);
    installStateCache.delete(targetId);
  };
  onClientDisconnect(req, res, () => {
    aborted = true;
    installLog.cancel();
    // `close` also fires on normal completion; only a live handle means an
    // install was actually mid-flight.
    if (currentKill) {
      // A real install is tracked in installsInFlight. Ask the child to
      // terminate, but let the install promise's own `.finally()` (below)
      // release the slot once the kill actually lands — releasing it here,
      // before the child has exited, would let a second install for the same
      // target start while the first is still shutting down.
      currentKill();
    } else if (!installStarting) {
      // Nothing has spawned yet (still resolving env) — the code below will
      // see `aborted` and bail without ever registering a `.finally()`, so
      // release the slot here or it would leak forever.
      releaseSlot();
    }
    // Else: `adapter.install()`'s own preflight is in flight and `kill` isn't
    // available yet — do NOT release here. The code right after that await
    // (below) sees `aborted` and calls `kill()` + `releaseSlot()` itself once
    // it actually has something to kill.
    safeEnd();
  });

  // Each target declares its own credential/env needs via `resolveEnv` — omit it
  // for a target with nothing to resolve. Guarded because the SSE headers are
  // already flushed by this point — a throw here (e.g. an unparseable
  // settings.json) can't reach the error middleware as JSON, so it has to surface
  // as a terminal `error` frame or the client hangs on a half-open stream.
  let installEnv;
  try {
    installEnv = adapter.resolveEnv ? await adapter.resolveEnv() : undefined;
  } catch (err) {
    console.error(`❌ image-to-3D: ${target.label} install could not resolve its environment: ${err.message}`);
    emit({ type: 'error', message: `Could not prepare the ${target.label} install environment: ${err.message}` });
    releaseSlot();
    return safeEnd();
  }
  // The client hung up during the await — don't start a multi-GB install nobody
  // is listening to.
  if (aborted) return safeEnd();

  installStarting = true;
  let installHandle;
  try {
    installHandle = await adapter.install({ onEvent: emit, env: installEnv });
  } catch (err) {
    const message = err?.message || String(err);
    console.error(`❌ image-to-3D: ${target.label} install failed to start: ${message}`);
    emit({ type: 'error', message: `Could not start the ${target.label} install: ${message}` });
    releaseSlot();
    return safeEnd();
  }
  const { promise, kill } = installHandle;
  // The client may have hung up while the adapter ran its own async preflight
  // (e.g. a toolchain probe) — terminate whatever it just spawned rather than
  // let an orphaned install run unattended, and release the slot now that we
  // finally have something to kill (the close handler deliberately did not).
  if (aborted) {
    promise?.catch?.(() => {});
    kill();
    releaseSlot();
    return safeEnd();
  }
  currentKill = kill;
  promise
    .then(() => installLog.success())
    .catch((err) => {
      // A transient network drop that survived the in-install retries: partial
      // clones on disk are typically idempotent (resumable), so re-running Install
      // resumes rather than restarts.
      const hint = err?.transient
        ? ' This looks like a network hiccup — click Install again to resume (already-downloaded pieces are kept).'
        : '';
      emit({ type: 'error', message: `${err?.message || 'Install failed'}${hint}`, stage: err?.stage });
    })
    .finally(() => {
      currentKill = null;
      releaseSlot();
      safeEnd();
    });
}

router.get('/targets/:targetId/install', asyncHandler(async (req, res) => {
  await sendTargetInstallStatus(req.params.targetId, res);
}));

router.post('/targets/:targetId/install', asyncHandler(async (req, res) => {
  const { target, adapter } = requireInstallTarget(req.params.targetId);
  const { repair } = validateRequest(installQuerySchema, req.query);
  await handleTargetInstall(req.params.targetId, target, adapter, repair === '1', req, res);
}));

// ── Image-to-3D model records ─────────────────────────────────────────────
// Namespaced under /models so `/:id` never shadows the `/targets`
// routes above. These drive the /3d page: create a
// record from a gallery image (which kicks off the local render), poll the
// record for status, re-generate, delete, and download the exported GLB.

router.get('/models', asyncHandler(async (req, res) => {
  const query = validateRequest(pagedModelListQuerySchema, req.query);
  const summary = query.view === 'summary';
  if (!isPaginationRequested(query)) return res.json(await listModels({ summary }));
  const page = { limit: query.limit ?? BOUNDED_PAGE_DEFAULT_LIMIT, offset: query.offset ?? 0 };
  const { items, total } = await listModelsPage({ ...page, summary });
  res.json(pageEnvelope(items, total, page));
}));

/**
 * Attach the target's render-option support to a model response.
 *
 * Projected at the response boundary, never stored: the detail view loads a RECORD
 * rather than the target list, and still has to know which per-run knobs this record's
 * target honors. Derived from the descriptor on every read, so it cannot go stale.
 *
 * Applied to EVERY response that returns a model, not just the GET. The client does
 * `setRecord(next)` with the POST body, so a create/re-render response that omitted the
 * field would blank it — flipping the disabled Quality control and its hint back on
 * until the next poll restored them.
 */
const withRenderSupport = (model) => {
  const supportsRenderOptions = renderOptionSupportFor(model.target);
  return supportsRenderOptions ? { ...model, supportsRenderOptions } : model;
};

router.post('/models', asyncHandler(async (req, res) => {
  const input = validateRequest(createModelSchema, req.body);
  const model = await createModel(input);
  res.status(202).json(withRenderSupport(model));
}));

router.get('/models/:id/asset', asyncHandler(async (req, res) => {
  const { path, filename } = await getModelAsset(req.params.id);
  streamAttachment(res, createReadStream(path), {
    filename,
    contentType: 'model/gltf-binary',
    failure: new ServerError('Mesh file not found', { status: 404, code: 'ASSET_MISSING' }),
    label: 'Image-to-3D asset',
  });
}));

// The decoder's pre-decimation mesh. Registered before `/models/:id` so the more
// specific path wins, and kept off `/asset` because it is a different artifact
// with a different failure mode (see getModelFullMesh) rather than a variant of
// the served GLB.
router.get('/models/:id/full-mesh', asyncHandler(async (req, res) => {
  const { path, filename } = await getModelFullMesh(req.params.id);
  streamAttachment(res, createReadStream(path), {
    filename,
    contentType: 'model/obj',
    failure: new ServerError('Mesh file not found', { status: 404, code: 'ASSET_MISSING' }),
    label: 'Image-to-3D asset',
  });
}));

// ── AR Quick Look (USDZ) ──────────────────────────────────────────────────
// The conversion runs in the VIEWER (three's USDZExporter over the scene it has
// already parsed and decoded), not on the server — PortOS ships no USD toolchain
// and would otherwise have to re-decode the GLB and its textures in Node to
// produce a file the browser already holds in memory. The server's job is to
// persist the result: a blob URL is not reliably openable by AR Quick Look and
// does not survive a reload, so the bytes are stored as a sibling artifact and
// re-served on every later visit instead of being re-exported.

/**
 * A raw USDZ body. `express.json()` is mounted app-wide but only claims
 * `application/json`, so these content types reach the route unparsed. The limit
 * is enforced here (a 413 from the parser) AND in `saveModelUsdz` — the parser
 * guards memory before the body is buffered, the service guards the invariant for
 * any other caller.
 */
const usdzBody = raw({
  type: ['model/vnd.usdz+zip', 'application/octet-stream'],
  limit: USDZ_MAX_BYTES,
});

router.post('/models/:id/usdz', usdzBody, asyncHandler(async (req, res) => {
  // Body-shape validation is byte-level (non-empty, under cap, zip magic), not a
  // Zod object schema — there is no JSON here to describe.
  const model = await saveModelUsdz(req.params.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  res.status(201).json(withRenderSupport(model));
}));

// Served `inline`, unlike the GLB/OBJ downloads: AR Quick Look will not engage on
// an attachment response, and it needs the exact `model/vnd.usdz+zip` type.
router.get('/models/:id/usdz', asyncHandler(async (req, res) => {
  const { path, filename } = await getModelUsdz(req.params.id);
  streamAttachment(res, createReadStream(path), {
    filename,
    contentType: 'model/vnd.usdz+zip',
    disposition: 'inline',
    failure: new ServerError('USDZ file not found', { status: 404, code: 'ASSET_MISSING' }),
    label: 'Image-to-3D AR export',
  });
}));

router.get('/models/:id', asyncHandler(async (req, res) => {
  const model = await getModel(req.params.id);
  if (!model) throw new ServerError('Image-to-3D model not found', { status: 404, code: 'NOT_FOUND' });
  res.json(withRenderSupport(model));
}));

router.post('/models/:id/generate', asyncHandler(async (req, res) => {
  // Re-render accepts the same per-run knobs as create; they apply to this run
  // only and are recorded on its run entry.
  const options = validateRequest(renderOptionsSchema, req.body ?? {});
  const model = await startGeneration(req.params.id, { options });
  res.status(202).json(withRenderSupport(model));
}));

router.post('/models/:id/cancel', asyncHandler(async (req, res) => {
  res.json(assertCancelResult(await cancelModelGeneration(req.params.id), { notFoundMessage: 'Image-to-3D render not found' }));
}));

router.delete('/models/:id', asyncHandler(async (req, res) => {
  res.json(await deleteModel(req.params.id));
}));

export default router;
