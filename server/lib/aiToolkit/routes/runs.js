/** Build AI Toolkit routes for starting, canceling, listing, and deleting runs. */

import { resolveProviderRunTimeout } from '../../provider/localCliTimeout.js';
import { resolveExecutionOptions } from '../internal/executionOptions.js';
import { runSchema, runPromptPreviewSchema, runsListQuerySchema, runsBulkDeleteQuerySchema, validate, sanitizeScreenshotRefs } from '../validation.js';
import { loadContinuation } from '../internal/runContinuation.js';
import { addScreenshots, assertPromptFits, promptLimit, selectedProvider, typedPrompt } from '../internal/runPrompt.js';

export function createRunsRoutes(runnerService, { Router, asyncHandler, ServerError, emit, withRunAdmission = handler => handler, providerService = null, screenshotsDir = null }) {
  const router = Router();

  // `screenshots[]` is untrusted user input that reaches the external provider
  // (as base64 for API runs, as a listed path for CLI/TUI) — constrain it to
  // safe screenshots-dir basenames so a `../` traversal or absolute path can't
  // exfiltrate an arbitrary file (issue #1870). A non-image / traversal entry
  // is rejected loudly rather than silently dropped.
  const requireSafeScreenshots = (screenshots) => {
    const { safe, rejected } = sanitizeScreenshotRefs(screenshots);
    if (rejected.length > 0) {
      throw new ServerError('Invalid screenshot path', {
        status: 400,
        code: 'VALIDATION_ERROR',
        context: { details: `Disallowed screenshot reference(s): ${rejected.join(', ')}` },
      });
    }
    return safe;
  };

  // One handler for both previews: the text POST / would send, from the same
  // builder, with each part counted and the selected model's limit.
  const previewPrompt = async (req, res) => {
    const body = validate(runPromptPreviewSchema, req.body ?? {});
    if (!body.success) {
      throw new ServerError('Invalid prompt preview', { status: 400, code: 'VALIDATION_ERROR', context: { details: body.errors } });
    }
    const { prompt, providerId, model, screenshots } = body.data;
    const safeScreenshots = requireSafeScreenshots(screenshots);
    const { id: continueId } = req.params;
    const base = continueId ? await loadContinuation(runnerService, continueId, prompt, { ServerError }) : typedPrompt(prompt);
    const provider = await selectedProvider(providerService, providerId);
    const built = addScreenshots(base, { provider, screenshots: safeScreenshots, screenshotsDir, ServerError });
    const limit = promptLimit(provider, model);
    // POST / refuses only continuations and prompts PortOS added to.
    const limited = Boolean(continueId) || built !== base;
    res.json({ ...built, limit, overLimit: Boolean(limited && limit && built.chars > limit.maxChars) });
  };

  router.get('/', asyncHandler(async (req, res) => {
    const query = validate(runsListQuerySchema, req.query);
    if (!query.success) {
      throw new ServerError('Invalid query', { status: 400, code: 'VALIDATION_ERROR', context: { details: query.errors } });
    }
    const limit = parseInt(query.data.limit) || 50;
    const offset = parseInt(query.data.offset) || 0;
    const source = query.data.source || 'all';

    const result = await runnerService.listRuns(limit, offset, source, query.data.status);
    res.json(result);
  }));

  router.post('/', asyncHandler(withRunAdmission(async (req, res) => {
    // Validate up front so invalid types (timeout: "abc", screenshots: "x")
    // can't reach the runner — setTimeout would treat "abc" as 0 and kill
    // the run immediately, and iterating a string `screenshots` would walk
    // characters as individual paths.
    const result = validate(runSchema, req.body);
    if (!result.success) {
      throw new ServerError('Invalid run data', { status: 400, code: 'VALIDATION_ERROR', context: { details: result.errors } });
    }
    const { providerId, model, effort, prompt: requestPrompt, workspacePath, workspaceName, timeout, screenshots, executionOptions, continueFromRunId } = result.data;
    console.log(`🚀 POST /runs - provider: ${providerId || 'auto'}, model: ${model || 'default'}, workspace: ${workspaceName}${continueFromRunId ? `, continuing ${continueFromRunId}` : ''}`);

    if (!requestPrompt) {
      throw new ServerError('prompt is required', { status: 400 });
    }

    // A workspace NAME with no PATH means the caller picked an app whose
    // Repository Path is unset — distinct from picking no app at all, which
    // sends neither. Downstream both arrive as an absent `workspacePath` and
    // the run falls back to the host's own directory, so a prompt naming a
    // relative file writes there instead of into the chosen app (#3180). The
    // name is the only signal that a choice was made, and it is already on the
    // wire, so reject here rather than letting the two cases collapse.
    if (workspaceName && !(typeof workspacePath === 'string' && workspacePath.trim())) {
      throw new ServerError(
        `Workspace '${workspaceName}' has no Repository Path — set it for this app, then run again.`,
        { status: 400, code: 'WORKSPACE_PATH_MISSING' }
      );
    }

    const safeScreenshots = requireSafeScreenshots(screenshots);
    const addTo = (base, provider) => addScreenshots(base, { provider, screenshots: safeScreenshots, screenshotsDir, ServerError });

    // A continuation is assembled here, by the builder the preview route uses,
    // and refused whole when it exceeds the selected model's window.
    let base = typedPrompt(requestPrompt);
    const label = continueFromRunId ? 'The continuation prompt' : 'The prompt';
    if (continueFromRunId) {
      base = await loadContinuation(runnerService, continueFromRunId, requestPrompt, { ServerError });
      const selected = await selectedProvider(providerService, providerId);
      assertPromptFits(addTo(base, selected), promptLimit(selected, model), label);
    }

    // Additions follow the provider that runs, which createRun may swap.
    const finalizePrompt = safeScreenshots.length > 0
      ? (runProvider, runModelId) => {
        const built = addTo(base, runProvider);
        if (built !== base) assertPromptFits(built, promptLimit(runProvider, runModelId), label);
        return built.prompt;
      }
      : null;

    const runData = await runnerService.createRun({
      providerId,
      model,
      ...(effort ? { effort } : {}),
      prompt: base.prompt,
      ...(finalizePrompt ? { finalizePrompt } : {}),
      workspacePath,
      workspaceName,
      timeout,
      screenshots: safeScreenshots,
      ...(executionOptions !== undefined ? { executionOptions } : {}),
    });

    const prompt = runData.prompt ?? base.prompt;
    const { runId, provider, metadata, timeout: effectiveTimeout } = runData;
    console.log(`🚀 Run created: ${runId}, provider type: ${provider.type}`);

    // When createRun proactively swapped to a fallback (the requested provider
    // was benched), the request `model` was resolved against the now-benched
    // PRIMARY and almost never exists on the fallback — running it would leak
    // a bad model id onto the fallback (the same bug as the staged-LLM path).
    // Use the fallback's configured model (or its own default) instead; for
    // non-fallback runs keep honoring the request `model`.
    const runModel = runData.usedFallback
      ? (runData.fallbackModel || provider.defaultModel || null)
      : model;
    // CLI/TUI executors read defaultModel for their argv and run-started hooks.
    // Pin the requested (or fallback) model and effort without changing the saved provider.
    const runEffort = runData.usedFallback ? runData.fallbackEffort : effort;
    const executionProvider = (executionOptions !== undefined || runEffort || (runModel && runModel !== provider.defaultModel))
      ? {
          ...provider,
          ...(runModel ? { defaultModel: runModel } : {}),
          ...(runEffort ? { effort: runEffort } : {}),
          ...(executionOptions !== undefined ? {
            executionOptions: resolveExecutionOptions(
              { source: 'provider', options: provider.executionOptions },
              { source: 'run', options: executionOptions },
            ).requested,
          } : {}),
        }
      : provider;
    // Gateway credentials are attached non-enumerably on provider reads. A
    // spread drops them; retain that execution-only key without exposing it to
    // JSON serialization or persistence (same contract as the host prompt runner).
    if (executionProvider !== provider && !executionProvider.apiKey && provider.apiKey) {
      Object.defineProperty(executionProvider, 'apiKey', {
        value: provider.apiKey,
        enumerable: false,
        configurable: true,
      });
    }

    if (provider.type === 'cli') {
      void Promise.resolve(runnerService.executeCliRun({
        runId,
        provider: executionProvider,
        prompt,
        workspacePath,
        onData: (data) => {
          emit?.(`run:${runId}:data`, data);
        },
        onComplete: (finalMetadata) => {
          console.log(`✅ Run complete: ${runId}, success: ${finalMetadata.success}`);
          emit?.(`run:${runId}:complete`, finalMetadata);
        },
        ...resolveProviderRunTimeout(executionProvider, timeout, effectiveTimeout),
      })).catch(error => {
        console.error(`❌ Run ${runId} executor failed: ${error.message}`);
        emit?.(`run:${runId}:complete`, { id: runId, success: false, error: error.message });
      });
    } else if (provider.type === 'api') {
      void Promise.resolve(runnerService.executeApiRun({
        runId,
        provider,
        model: runModel,
        ...(runEffort ? { effort: runEffort } : {}),
        prompt,
        workspacePath,
        screenshots: safeScreenshots,
        onData: (data) => {
          emit?.(`run:${runId}:data`, data);
        },
        onComplete: (finalMetadata) => {
          emit?.(`run:${runId}:complete`, finalMetadata);
        },
        timeout: effectiveTimeout,
      })).catch(error => {
        console.error(`❌ Run ${runId} executor failed: ${error.message}`);
        emit?.(`run:${runId}:complete`, { id: runId, success: false, error: error.message });
      });
    } else if (provider.type === 'tui' && typeof runnerService.executeTuiRun === 'function') {
      void Promise.resolve(runnerService.executeTuiRun({
        runId,
        provider: executionProvider,
        prompt,
        workspacePath,
        onData: (data) => {
          emit?.(`run:${runId}:data`, data);
        },
        onComplete: (finalMetadata) => {
          console.log(`✅ Run complete: ${runId}, success: ${finalMetadata.success}`);
          emit?.(`run:${runId}:complete`, finalMetadata);
        },
        timeout: effectiveTimeout,
      })).catch(error => {
        console.error(`❌ Run ${runId} executor failed: ${error.message}`);
        emit?.(`run:${runId}:complete`, { id: runId, success: false, error: error.message });
      });
    } else {
      throw new ServerError(`Unsupported provider type: ${provider.type}`, {
        status: 400,
        context: {
          details: provider.type === 'tui'
            ? 'TUI executor not attached to runner — check that setTuiRunner() was called in index.js'
            : `Known types: cli, api, tui (received: ${provider.type})`,
        },
      });
    }

    res.status(202).json({
      runId,
      status: 'started',
      metadata
    });
  })));

  router.get('/:id', asyncHandler(async (req, res) => {
    const metadata = await runnerService.getRun(req.params.id);

    if (!metadata) {
      throw new ServerError('Run not found', { status: 404 });
    }

    const isActive = await runnerService.isRunActive(req.params.id);
    res.json({
      ...metadata,
      isActive
    });
  }));

  router.get('/:id/output', asyncHandler(async (req, res) => {
    const output = await runnerService.getRunOutput(req.params.id);

    if (output === null) {
      throw new ServerError('Run not found', { status: 404 });
    }

    res.type('text/plain').send(output);
  }));

  router.get('/:id/prompt', asyncHandler(async (req, res) => {
    const prompt = await runnerService.getRunPrompt(req.params.id);

    if (prompt === null) {
      throw new ServerError('Run not found', { status: 404 });
    }

    res.type('text/plain').send(prompt);
  }));

  router.post('/prompt-preview', asyncHandler(previewPrompt));
  router.post('/:id/continuation-preview', asyncHandler(previewPrompt));

  router.post('/:id/stop', asyncHandler(async (req, res) => {
    const stopped = await runnerService.stopRun(req.params.id);

    if (!stopped) {
      throw new ServerError('Run not found or not active', { status: 404 });
    }

    res.json({ success: true });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const deleted = await runnerService.deleteRun(req.params.id);

    if (!deleted) {
      throw new ServerError('Run not found', { status: 404 });
    }

    res.status(204).send();
  }));

  router.delete('/', asyncHandler(async (req, res) => {
    const query = validate(runsBulkDeleteQuerySchema, req.query);
    if (!query.success) {
      throw new ServerError('Invalid query', { status: 400, code: 'VALIDATION_ERROR', context: { details: query.errors } });
    }
    if (query.data.filter !== 'failed') {
      throw new ServerError('Only filter=failed is supported for bulk delete', { status: 400 });
    }

    const deletedCount = await runnerService.deleteFailedRuns();
    res.json({ deletedCount });
  }));

  return router;
}
