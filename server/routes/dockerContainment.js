/**
 * Docker containment (#12844) — the opt-in profile that runs untrusted
 * install/test steps in a throwaway Linux container.
 *
 *   GET  /api/docker-containment/status → engine verdict + pulled images (no Docker call while the feature is off)
 *   POST /api/docker-containment/pull   → pull one pinned Node image (explicit operator action; host control)
 *   GET  /api/docker-containment/apps/:id         → an app's sandbox setting, Docker's state and who owns its repository
 *   POST /api/docker-containment/apps/:id/prepare → turn containment on for the app, install or start Docker and pull its image
 *   POST /api/docker-containment/run    → run install|validate over a worktree (host control; a
 *                                          PORTOS_API_TOKEN agent session qualifies)
 *
 * A run first starts a stopped Docker and pulls a missing image. It is refused
 * (409 CONTAINMENT_UNAVAILABLE) when the feature is off or no local
 * engine/image is ready after that, and never executes on the host instead.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { DOCKER_CONTAINMENT_FEATURE_ID, DOCKER_CONTAINMENT_SETTINGS_KEY } from '../lib/dockerContainment.js';
import { dockerContainmentPullSchema, dockerContainmentRunSchema } from '../lib/dockerContainmentValidation.js';
import { isAppSandboxed } from '../lib/apps/sandboxRules.js';
import { PATHS, expandHome } from '../lib/paths.js';
import { CONTAINMENT_UNAVAILABLE, getDockerContainmentStatus, pullDockerContainmentImage, runContained } from '../services/dockerContainment.js';
import { allowContainment, getAppSandboxStatus, prepareAppSandbox } from '../services/appSandbox.js';
import { dockerInstallActivity } from '../services/dockerInstall.js';
import { isInstanceFeatureEnabled } from '../services/instanceFeatures.js';
import { getSettings } from '../services/settings.js';
import { loadApp } from './apps/shared.js';

const router = Router();

async function readGate() {
  const [enabled, settings] = await Promise.all([isInstanceFeatureEnabled(DOCKER_CONTAINMENT_FEATURE_ID), getSettings()]);
  return { enabled, settings: settings?.[DOCKER_CONTAINMENT_SETTINGS_KEY] ?? {} };
}

const refuse = (state, reason) => {
  throw new ServerError(reason, {
    status: 409,
    code: CONTAINMENT_UNAVAILABLE,
    context: {
      status: 'refused',
      state,
      reason,
      contained: false,
    },
  });
};

const throwFeatureOff = () => refuse('disabled', 'Docker containment is off. Turn it on in Settings > Features first.');

router.get('/status', asyncHandler(async (_req, res) => {
  res.json({ ...await getDockerContainmentStatus(await readGate()), installActivity: dockerInstallActivity() });
}));

router.post('/pull', asyncHandler(async (req, res) => {
  const { major } = validateRequest(dockerContainmentPullSchema, req.body ?? {});
  const gate = await readGate();
  if (!gate.enabled) throwFeatureOff();
  const result = await pullDockerContainmentImage({ major, settings: gate.settings });
  if (!result.ok) {
    const { error, ...context } = result;
    throw new ServerError(error || 'Docker containment image pull failed', {
      status: 409,
      code: CONTAINMENT_UNAVAILABLE,
      context,
    });
  }
  res.json(result);
}));

router.get('/apps/:id', loadApp, asyncHandler(async (req, res) => {
  res.json(await getAppSandboxStatus(req.loadedApp));
}));

router.post('/apps/:id/prepare', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  if (!isAppSandboxed(app)) throw new ServerError('This app runs its installs and tests on this machine.', { status: 409, code: 'APP_NOT_SANDBOXED' });
  await allowContainment();
  const { ready, state, message } = await prepareAppSandbox({ worktree: expandHome(app.repoPath) });
  const status = await getAppSandboxStatus(app);
  // A failed start or pull says why; a fresh status read would only say what is still missing.
  res.json(ready ? status : { ...status, docker: { ready, state, message } });
}));

router.post('/run', asyncHandler(async (req, res) => {
  const { worktree, phase, command, timeoutMinutes } = validateRequest(dockerContainmentRunSchema, req.body ?? {});
  const gate = await readGate();
  if (!gate.enabled) throwFeatureOff();
  // A caller that hangs up cancels the run; the container is force-removed.
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  const prepared = await prepareAppSandbox({ worktree });
  if (!prepared.ready) refuse(prepared.state, prepared.message);
  const result = await runContained({
    worktree, phase, command, settings: gate.settings, dataDir: PATHS.data, deps: { engine: prepared.engine },
    timeoutMs: timeoutMinutes ? timeoutMinutes * 60_000 : undefined, signal: controller.signal,
  });
  if (result.status === 'refused') {
    const { code, ...context } = result;
    throw new ServerError(result.reason, {
      status: 409,
      code: code || CONTAINMENT_UNAVAILABLE,
      context,
    });
  }
  res.json(result);
}));

export default router;
