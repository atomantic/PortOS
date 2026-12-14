import { randomUUID } from 'node:crypto';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { createInstallLogger } from '../../lib/installLogger.js';
import { recommendedLocalApplySchema } from '../../lib/providerValidation.js';
import { recommendedLocalSetupQuerySchema } from '../../lib/queryValidation.js';
import { onClientDisconnect, openSseStream } from '../../lib/sseDownload.js';
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { resetProviderReadinessCache } from '../../services/provider/providerReadiness.js';
import { presentProvider } from './presenter.js';

export function createRecommendedLocalRoutes(runtimeSetup) {
  const router = Router();

  /**
   * GET /api/providers/recommended-local
   * Machine-aware recommended local model + runtime + harness walkthrough state.
   * Zero LLM calls; secret-free.
   */
  router.get('/recommended-local', asyncHandler(async (_req, res) => {
    const { getRecommendedLocalSetupStatus } = await import('../../services/recommendedLocalSetup.js');
    res.set('Cache-Control', 'no-store').json(await getRecommendedLocalSetupStatus());
  }));

  /**
   * POST /api/providers/recommended-local/setup-runtime
   * Stream installation and/or start of this machine's recommended local runtime
   * without requiring a provider record to exist first.
   * Re-derives the recommended runtime and endpoint server-side from host specs.
   */
  router.post('/recommended-local/setup-runtime', asyncHandler(async (req, res) => {
    const query = validateRequest(recommendedLocalSetupQuerySchema, req.query);
    const [{ getRecommendedLocalSetupStatus }, { runLocalRuntimeSetup, SETUP_ACTIONS }] = await Promise.all([
      import('../../services/recommendedLocalSetup.js'),
      import('../../services/localRuntimeSetup.js'),
    ]);

    const status = await getRecommendedLocalSetupStatus();
    const recRuntime = status.recommendation.runtime;
    if (query.runtime && query.runtime !== recRuntime.kind) {
      throw new ServerError('The recommended runtime for this host changed — reload the page and try again.', {
        status: 409,
        code: 'RUNTIME_MISMATCH',
      });
    }

    const action = query.action ? String(query.action) : null;
    if (action !== null && !SETUP_ACTIONS.includes(action)) {
      throw new ServerError('Unknown setup action.', {
        status: 400,
        code: 'UNKNOWN_SETUP_ACTION',
        context: { action },
      });
    }

    if (recRuntime.kind === 'splash' && (action ?? 'start') !== status.runtime?.setup?.action) {
      throw new ServerError(status.runtime?.setup?.blockedReason || 'Splash setup changed. Refresh the recommended setup and try again.', {
        status: 409,
        code: 'SPLASH_SETUP_CHANGED',
      });
    }

    if (res.destroyed) return;
    const { send, safeEnd } = openSseStream(res);
    const installLog = createInstallLogger({ installer: recRuntime.label, target: recRuntime.defaultEndpoint });
    const controller = new AbortController();
    onClientDisconnect(req, res, () => {
      controller.abort();
      installLog.cancel();
      safeEnd();
    });

    if (runtimeSetup.holder) {
      send({
        type: 'error',
        message: 'Another local-runtime setup is already running. Wait for it to finish.',
        code: 'SETUP_BUSY',
        context: { holder: runtimeSetup.holder },
      });
      return safeEnd();
    }
    runtimeSetup.holder = { runId: randomUUID(), kind: recRuntime.kind };

    send({ type: 'stage', stage: 'setup', message: `Setting up ${recRuntime.label} for ${recRuntime.defaultEndpoint}.` });
    installLog.start();
    const emit = (message) => {
      const event = { type: 'log', message };
      installLog.onEvent(event);
      send(event);
    };

    // Configure Splash's context window to match this machine's RAM (e.g. 1M on 128 GB Apple Silicon)
    // before starting when the operator has not already saved an explicit Splash window.
    if (recRuntime.kind === 'splash' && !status.runtime?.running) {
      const [{ readSettingsStrict }, { saveSplashContextWindow }, { isSplashContextWindow }] = await Promise.all([
        import('../../services/settings.js'),
        import('../../services/splashServerManager.js'),
        import('../../lib/splashRuntime.js'),
      ]);
      const { settings, corrupt } = await readSettingsStrict().catch(() => ({ settings: null, corrupt: true }));
      const existingWindow = settings?.localLlm?.splash?.contextWindow;
      const targetWindow = status.recommendation.contextTarget;
      if (!corrupt && !isSplashContextWindow(existingWindow) && isSplashContextWindow(targetWindow)) {
        await saveSplashContextWindow(targetWindow).then(() => {
          emit(`Configured Splash context window to ${status.recommendation.contextLabel} (${targetWindow.toLocaleString()} tokens) for this machine.`);
        }).catch(() => {});
      }
    }

    const result = await runLocalRuntimeSetup(recRuntime.kind, {
      endpoint: recRuntime.defaultEndpoint,
      emit,
      signal: controller.signal,
      action,
      io: req.app.get('io'),
      ...(recRuntime.kind === 'splash' ? { expectedSplashModel: status.recommendation.model.servedId } : {}),
    }).catch((err) => ({ success: false, error: err.message }));

    runtimeSetup.holder = null;
    resetProviderReadinessCache();
    if (controller.signal.aborted) return safeEnd();

    const terminal = result.success
      ? { type: 'complete', message: result.message || `${recRuntime.label} is ready.` }
      : { type: 'error', message: result.error || `${recRuntime.label} setup failed.` };
    installLog.onEvent(terminal);
    send(terminal);
    safeEnd();
  }));

  /**
   * POST /api/providers/recommended-local/apply
   * Add or enable & configure the provider preset for this machine's recommended local setup.
   */
  router.post('/recommended-local/apply', asyncHandler(async (req, res) => {
    const body = validateRequest(recommendedLocalApplySchema, req.body || {});
    const { applyRecommendedLocalProvider } = await import('../../services/recommendedLocalSetup.js');
    const result = await applyRecommendedLocalProvider(body);
    // The service returns the persisted record, secrets included.
    const provider = result?.provider && presentProvider(result.provider, await detectSystemCapabilities());
    res.set('Cache-Control', 'no-store').json(provider ? { ...result, provider } : result);
  }));

  return router;
}
