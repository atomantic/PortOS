/**
 * Image Gen — local-mode setup routes (`/api/image-gen/setup/*`).
 *
 * Split out of `routes/imageGen.js` so the large generate/gallery/regen router
 * stays focused on rendering. Covers the python-interpreter probe + venv
 * bootstrap, the FLUX.2 venv install/status, the HuggingFace token store, and
 * the pip package installer. Mounted at `/setup` by the parent router.
 *
 * Handlers validate + wire SSE/HTTP; the setup-check cache and the pip
 * allowlist live in `services/imageGen/setup.js`.
 */

import {
  checkSchema,
  venvSchema,
  installSchema,
  installQuerySchema,
  flux2QuerySchema,
  flux3RuntimeQuerySchema,
  mossRuntimeQuerySchema,
} from '../lib/image/imageGenSetupValidation.js';
import { Router } from '../lib/http/index.js';
import { join } from 'node:path';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { getHfToken, getHfTokenInfo } from '../services/hfToken.js';
import { getImageModels, isFlux2 } from '../lib/mediaModels.js';
import { createInstallLogger } from '../lib/installLogger.js';
import {
  detectPython, installPackages, createVenv, isAllowedPython,
  resolveFlux2Python, FLUX2_VENV_DEFAULT, installFlux2Venv, isFlux2InstallSatisfied,
} from '../lib/pythonSetup.js';
import { PATHS } from '../lib/fileUtils.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { getSetupCheck, invalidateSetupCheck, REQUIRED_PIP_NAMES } from '../services/imageGen/setup.js';
import { installFlux3Runtime } from '../services/imageGen/flux3Runtime.js';
import { installMossRuntime } from '../services/imageGen/mossInstall.js';
import { diagnoseMossRuntime } from '../services/imageGen/mossRuntime.js';
import { downloadMossWeights, mossModelCacheStatus } from '../services/imageGen/mossWeights.js';

const router = Router();

export async function streamMossAction(req, res, start, installer = 'MOSS Swift') {
  const { send, safeEnd } = openSseStream(res);
  const log = createInstallLogger({ installer });
  const emit = event => { log.onEvent(event); send(event); };
  let handle;
  let disconnected = false;
  onClientDisconnect(req, res, () => { disconnected = true; handle?.kill(); log.cancel(); safeEnd(); });
  log.start();
  try {
    if (disconnected) return;
    handle = start(emit);
    await handle.promise;
  } catch (error) {
    emit({ type: 'error', message: error.message });
  } finally { safeEnd(); }
}

router.post('/flux3-install', asyncHandler(async (req, res) => {
  validateRequest(flux3RuntimeQuerySchema, req.query);
  await streamMossAction(req, res, installFlux3Runtime, 'FLUX.3 Klein');
}));

router.get('/moss-install', asyncHandler(async (_req, res) => res.json(await diagnoseMossRuntime())));
router.post('/moss-install', asyncHandler(async (req, res) => {
  validateRequest(mossRuntimeQuerySchema, req.query);
  await streamMossAction(req, res, installMossRuntime);
}));
router.get('/moss-weights', asyncHandler(async (_req, res) => res.json(await mossModelCacheStatus('moss-image-sft-bf16'))));
router.post('/moss-weights', asyncHandler(async (req, res) => {
  validateRequest(mossRuntimeQuerySchema, req.query);
  await streamMossAction(req, res, downloadMossWeights);
}));

router.get('/python', asyncHandler(async (_req, res) => {
  const path = await detectPython();
  res.json({ path });
}));

// SSE-driven FLUX.2 venv bootstrap. Replaces the "drop to a shell and run
// INSTALL_FLUX2=1 bash scripts/setup-image-video.sh" friction with an in-app
// install: the client opens a POST fetch stream, gets staged progress events
// (detect → venv → upgrade-pip → install → verify), and either finishes or
// surfaces a clear error. Runs the install logic in-process via
// installFlux2Venv() so we get structured `stage` events the UI can animate
// against, instead of having to parse bash output.
//
// In-flight singleton: a rapid double-click would otherwise race two pip
// processes against the same venv directory. resolveFlux2Python() can't
// gate the second click — the first install hasn't created the python yet.
let flux2InstallInFlight = false;

// The model the caller named, resolved ONCE per request — `getImageModels()`
// re-derives hardware compatibility for the whole registry on every call, and
// these endpoints are polled by the Image Gen page.
function requestedModel(req) {
  const { modelId } = validateRequest(flux2QuerySchema, req.query);
  if (!modelId) return null;
  return getImageModels().find((candidate) => candidate.id === modelId) || null;
}

// The pipeline class the caller's model needs, so every readiness answer here
// matches the per-model verdict `diagnoseLocalRuntime` showed the user. Without
// it a venv whose diffusers predates that class reads as installed.
const pipelineClassOf = (model) =>
  (typeof model?.pipelineClass === 'string' ? model.pipelineClass : '');

async function flux2Status(req) {
  const model = requestedModel(req);
  const [token, healthy] = await Promise.all([
    getHfToken(),
    isFlux2InstallSatisfied(pipelineClassOf(model)),
  ]);
  const venvPython = resolveFlux2Python();
  // The 9B (bf16) and 4B variants ship as separately-gated repos with
  // distinct HF license URLs. Use the active model's `licenseUrl` when the
  // client supplies a `modelId`; fall back to the 4B URL for callers that
  // pre-date the multi-variant registry.
  const FLUX2_DEFAULT_LICENSE = 'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B';
  const licenseUrl = (isFlux2(model) && typeof model?.licenseUrl === 'string' && model.licenseUrl.length > 0)
    ? model.licenseUrl
    : FLUX2_DEFAULT_LICENSE;
  return {
    hfTokenPresent: !!token,
    venvInstalled: healthy,
    venvPath: venvPython,
    expectedVenvPath: FLUX2_VENV_DEFAULT,
    licenseUrl,
  };
}

const sendFlux2Status = async (req, res) => res.json(await flux2Status(req));

// Backward-compatible read surface. GET reports the same readiness payload as
// /flux2-status and never starts the multi-GB installer.
router.get('/flux2-install', asyncHandler(sendFlux2Status));

router.post('/flux2-install', asyncHandler(async (req, res) => {
  const model = requestedModel(req);
  const { send, safeEnd } = openSseStream(res);
  if (flux2InstallInFlight) {
    send({ type: 'error', message: 'Another FLUX.2 install is already running. Wait for it to finish or restart PortOS.' });
    return safeEnd();
  }

  flux2InstallInFlight = true;
  let clientGone = false;
  let installLog = null;
  let killInstall = null;
  let terminalSent = false;
  const emit = (event) => {
    if (event.type === 'error' || event.type === 'complete') terminalSent = true;
    installLog?.onEvent(event);
    send(event);
  };

  try {
    // The probe can outlast the client. Watch for disconnects before starting it.
    onClientDisconnect(req, res, () => {
      clientGone = true;
      installLog?.cancel();
      killInstall?.();
      safeEnd();
    });

    // A usable venv must import both the guaranteed classes and the selected
    // model's pipeline. A python binary alone can survive an interrupted install.
    const satisfied = await isFlux2InstallSatisfied(pipelineClassOf(model));
    if (clientGone) return;
    if (satisfied) {
      send({ type: 'stage', stage: 'verify', message: 'FLUX.2 venv already installed.' });
      send({ type: 'complete', message: 'Already installed — nothing to do.' });
      return;
    }

    installLog = createInstallLogger({ installer: 'FLUX.2 venv', target: FLUX2_VENV_DEFAULT });
    installLog.start();
    const { promise, kill } = installFlux2Venv(emit);
    killInstall = kill;
    const result = await promise;

    // Backstop failures that didn't send a terminal frame. The client treats
    // a stream that ends without one as a lost connection.
    if (result?.ok) installLog.success(result.pythonPath ? `ready: ${result.pythonPath}` : undefined);
    else installLog.failure(`failed at stage ${result?.stage || 'unknown'}`);
    if (!result?.ok && !result?.cancelled && !terminalSent) {
      emit({ type: 'error', message: `FLUX.2 install failed at the ${result?.stage || 'unknown'} stage. See the install log above.` });
    }
  } catch (error) {
    if (!clientGone) emit({ type: 'error', message: error?.message || 'Unknown installer failure' });
  } finally {
    flux2InstallInFlight = false;
    safeEnd();
  }
}));

// Used by the FLUX.2 model picker: surface a banner when the gated repo's
// license hasn't been accepted (HF_TOKEN missing) and the runner is set up.
// `venvInstalled` reflects functional health (binary AND packages import) —
// a half-broken venv would otherwise hide the install banner forever.
router.get('/flux2-status', asyncHandler(sendFlux2Status));

// Generic HF-token presence check for legacy mflux runners that don't need
// the FLUX.2 venv. Any model entry with `requiresHfToken: true` in
// data/media-models.json drives the banner through this endpoint.
router.get('/hf-token-status', asyncHandler(async (_req, res) => {
  const { token, source } = await getHfTokenInfo();
  res.json({ hfTokenPresent: !!token, source });
}));

const sendSetupCheck = async (req, res) => {
  const { pythonPath } = validateRequest(checkSchema, req.query);
  if (!isAllowedPython(pythonPath)) {
    throw new ServerError('pythonPath must be a python interpreter (basename python/python3/python3.NN)', {
      status: 400,
      code: 'INVALID_PYTHON_PATH',
    });
  }
  res.json(await getSetupCheck(pythonPath));
};

router.get('/check', asyncHandler(sendSetupCheck));

router.post('/create-venv', asyncHandler(async (req, res) => {
  const { basePython } = validateRequest(venvSchema, req.body || {});
  if (basePython) {
    if (!isAllowedPython(basePython)) {
      throw new ServerError('basePython must be a python interpreter (basename python/python3/python3.NN)', { status: 400 });
    }
  }
  const base = basePython || (await detectPython());
  if (!base) {
    throw new ServerError('No base Python 3 found to bootstrap a venv. Install Python 3.10+ first.', { status: 400 });
  }
  const target = join(PATHS.data, 'python', 'venv');
  const venvPython = await createVenv(base, target);
  // Bust the setup-check cache for both the base interpreter and the new
  // venv python — the venv inherits the base's mtime-key but its packages
  // differ, and a subsequent /setup/check would otherwise return the base's
  // pre-venv snapshot.
  invalidateSetupCheck(base);
  invalidateSetupCheck(venvPython);
  res.json({ pythonPath: venvPython, target });
}));

// Backward-compatible read surface for stale installer URLs. It returns the
// same setup status as /check and never starts pip.
router.get('/install', asyncHandler(sendSetupCheck));

// Fetch-stream consumers re-run /setup/check on `complete` to refresh status.
const packageInstallsInFlight = new Map();
router.post('/install', asyncHandler(async (req, res) => {
  const query = validateRequest(installQuerySchema, req.query);
  const pythonPath = query.pythonPath;
  const packages = String(query.packages || '').split(',').filter(Boolean);
  const input = validateRequest(installSchema, { pythonPath, packages });
  if (!isAllowedPython(input.pythonPath)) {
    throw new ServerError('pythonPath must be a python interpreter', {
      status: 400,
      code: 'INVALID_PYTHON_PATH',
    });
  }
  const disallowed = input.packages.filter((p) => !REQUIRED_PIP_NAMES.has(p));
  if (disallowed.length) {
    throw new ServerError(`Packages not in allowlist: ${disallowed.join(', ')}`, {
      status: 400,
      code: 'INSTALL_PACKAGE_NOT_ALLOWED',
    });
  }

  // `send` and `safeEnd` from openSseStream no-op once the response has ended
  // so a late pip-output line (or the promise.then below) doesn't trigger
  // ERR_STREAM_WRITE_AFTER_END or double-end the response.
  const { send, safeEnd } = openSseStream(res);
  // Server-console visibility for the (multi-GB) local pip install — the SSE
  // stream otherwise surfaces progress only in the browser.
  const installLog = createInstallLogger({ installer: 'Image Gen packages', target: input.pythonPath });
  const emit = (ev) => { installLog.onEvent(ev); send(ev); };
  if (packageInstallsInFlight.has(input.pythonPath)) {
    send({ type: 'error', message: `Another package install is already running for ${input.pythonPath}. Wait for it to finish or restart PortOS.` });
    return safeEnd();
  }
  installLog.start();
  const { promise, kill } = installPackages(input.pythonPath, input.packages, emit);
  packageInstallsInFlight.set(input.pythonPath, promise);
  promise
    .catch((err) => emit({ type: 'error', message: err?.message || 'Unknown installer failure' }))
    .finally(() => {
      packageInstallsInFlight.delete(input.pythonPath);
      // Drop the now-stale setup-check snapshot before the client re-runs the
      // probe on `complete` — without this it would read the pre-install
      // missing-packages list back from cache.
      invalidateSetupCheck(input.pythonPath);
      safeEnd();
    });

  // Client navigation away should kill pip — a torch upgrade can run for
  // 10+ minutes and would otherwise keep going invisibly.
  onClientDisconnect(req, res, () => { installLog.cancel(); kill(); safeEnd(); });
}));

export default router;
