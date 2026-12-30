/** Execute API runs and stream provider responses through terminal settlement. */
import { evaluateSecretEndpoint, providerAllowsCustomEndpoint } from '../endpointGuard.js';
import { existsSync } from 'node:fs';
import { join, extname, basename, isAbsolute } from 'node:path';
import { apiGenerationOptions, openRouterBodyFragment, thinkLevelBodyFragment } from './generationOptions.js';
import { buildOllamaNativeChatBody, ollamaNativeChatUrl, ollamaNativeFrameToChunk } from './ollamaNativeChat.js';
import { requestThinkLevel, withModelNumCtx } from './ollamaBacked.js';
import { describeTransportError, fetchWithPreHeaderRetry, isReplaySafeLocalRequest, sendWithCredentialSession } from './preHeaderRetry.js';
import { DEFAULT_API_RUN_TIMEOUT_MS, apiRunAbsoluteTimeoutMs } from './runTimeouts.js';
import { requestProviderStream } from './streamTransport.js';
import { createRunLifecycle } from './runLifecycle.js';
import { createRunFinalizer } from './runFinalizer.js';
import { readFile } from 'node:fs/promises';
import { USAGE_STREAM_OPTIONS, normalizeUsage, noteUsageOptionRejection, parseStreamFrame, usageOptionSupported } from '../../openAiChatStream.js';
import { normalizeChatCompletionUsage, reportedUsageFields } from '../../chatCompletionUsage.js';
import { runOwnership } from './runOwnership.js';
import { safeJsonParse } from './runStore.js';
import { safeSettle } from './runCallbacks.js';
import { detectImageFormat } from '../../mimeTypes.js';

/**
 * Cancel the stream reader and release its lock. Once the run's own abort
 * (stall/absolute deadline or stop) has destroyed the socket, `cancel()`
 * rejects with that stored abort: the teardown the run asked for, not a
 * failure, and it says nothing about whether the terminal record was saved.
 * The lock is released either way; only an unexpected error rejects.
 */
async function releaseReader(reader, signal) {
  let failure = null;
  try { await reader.cancel?.(); }
  catch (err) { if (!signal.aborted) failure = err; }
  try { reader.releaseLock?.(); }
  catch (err) { failure ??= err; }
  if (failure) throw failure;
}

export function createApiStreamExecutor({
  runsPath, screenshotsDir, patchRunMetadata, activeRuns, activeStopRequests,
  hooks, providerStatusService, handleProviderError, withAssetPublication, consumeActiveStop, consumeRunDeleted,
}) {
  function getMimeType(filepath) {
    const ext = extname(filepath).toLowerCase();
    const mimeTypes = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp'
    };
    return mimeTypes[ext] || 'image/png';
  }

  async function loadImageAsBase64(imagePath) {
    if (typeof imagePath !== 'string' || !imagePath) {
      throw new Error(`Invalid screenshot path: ${imagePath}`);
    }
    // Relative references are anchored under screenshotsDir with `basename`
    // applied, so a `../`-traversal collapses to a bare filename and can't
    // escape the screenshots dir. Absolute paths come only from trusted
    // in-process callers (e.g. PortOS's Universe Builder, whose
    // `resolveImageSources` has already validated them against an approved
    // image root) and pass through unchanged. The untrusted POST /api/runs
    // surface is additionally sanitized at the route boundary
    // (sanitizeScreenshotRefs in routes/runs.js) so an attacker-supplied
    // absolute path never reaches this loader. See issue #1870 / #1820.
    const fullPath = isAbsolute(imagePath)
      ? imagePath
      : join(screenshotsDir, basename(imagePath));

    if (!existsSync(fullPath)) {
      throw new Error(`Image not found: ${basename(fullPath)}`);
    }

    const { stripImageMetadataOrRefuse } = await import('../../image/imageClean.js');
    const buffer = await stripImageMetadataOrRefuse(await readFile(fullPath));
    const mimeType = detectImageFormat(buffer)?.mime ?? getMimeType(fullPath);
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  }

  return async function executeApiRun({ runId, provider, model, prompt, workspacePath, screenshots, onData, onReasoningActivity, onComplete, timeout, absoluteTimeoutMs, allowExtendedAbsoluteTimeout = false, maxTokens, beforeExecute, onSettled, onPersistenceFailure, reportFailure, responseFormat, effort = provider?.effort ?? null }) {
    const ownershipSaved = patchRunMetadata(runId, runOwnership('api'));
    const runDir = join(runsPath, runId);
    const outputPath = join(runDir, 'output.txt');
    const metadataPath = join(runDir, 'metadata.json');

    const startTime = Date.now();
    let output = '';
    let reasoning = '';
    let reasoningActivityReported = false;

    const headers = {
      'Content-Type': 'application/json'
    };
    if (provider.apiKey) {
      headers['Authorization'] = `Bearer ${provider.apiKey}`;
    }

    const controller = new AbortController();
    activeStopRequests.delete(runId);
    activeRuns.set(runId, controller);
    await ownershipSaved;

    // Only the streaming API runner interprets provider.timeout as a stall
    // bound. Other provider and CLI callers can use it as a wall clock.
    const stallTimeout = timeout ?? provider.timeout ?? DEFAULT_API_RUN_TIMEOUT_MS;
    const absoluteTimeout = apiRunAbsoluteTimeoutMs(stallTimeout, absoluteTimeoutMs, allowExtendedAbsoluteTimeout);
    let finalizer;
    const lifecycle = createRunLifecycle({
      runId,
      controller,
      stallTimeout,
      absoluteTimeout,
      onTimeout: bound => finalizer.finalize({ type: 'timeout', bound }),
    });
    const recording = hooks.trackRunOutput?.(outputPath, prompt);
    finalizer = createRunFinalizer({
      withAssetPublication,
      recording,
      runId,
      provider,
      startTime,
      activeRuns,
      lifecycle,
      stallTimeout,
      absoluteTimeout,
      callerRuntimeBudget: absoluteTimeout < apiRunAbsoluteTimeoutMs(stallTimeout)
        || (allowExtendedAbsoluteTimeout && absoluteTimeout > 0 && absoluteTimeout === absoluteTimeoutMs),
      outputPath,
      metadataPath,
      getOutput: () => recording ? recording.redact(output) : output,
      getReasoning: () => recording ? recording.redact(reasoning) : reasoning,
      providerStatusService,
      hooks,
      onComplete,
      onPersistenceFailure,
      reportFailure,
      handleProviderError,
      safeJsonParse,
      safeSettle,
      consumeActiveStop,
      consumeRunDeleted,
    });
    lifecycle.start();

    hooks.onRunStarted?.({ runId, provider: provider.name, model });

    let messageContent;
    // An image that cannot be cleaned fails the run; answering without it would look like a description of it.
    let imageRefusal = null;
    if (screenshots && screenshots.length > 0) {
      console.log(`📸 Loading ${screenshots.length} screenshots for vision API`);
      const contentParts = [];

      for (const [index, screenshotPath] of screenshots.entries()) {
        const imageDataUrl = await loadImageAsBase64(screenshotPath).catch(err => {
          if (err.code === 'INVALID_IMAGE') imageRefusal = err.message;
          // err.message can carry a host path from any fs error, so log the position and the code only.
          console.error(`❌ Failed to load screenshot ${index + 1}/${screenshots.length}: ${err.code || err.name}`);
          return null;
        });
        if (imageDataUrl) {
          contentParts.push({
            type: 'image_url',
            image_url: { url: imageDataUrl }
          });
        }
      }

      contentParts.push({ type: 'text', text: prompt });
      messageContent = contentParts;
    } else {
      messageContent = prompt;
    }

    // Always enforce URL protocol and cloud-metadata SSRF blocking; also
    // enforce the secret-host allowlist whenever an API key is attached.
    const endpointGuard = evaluateSecretEndpoint(provider.endpoint, {
      hasSecret: Boolean(provider.apiKey),
      allowCustomEndpoint: providerAllowsCustomEndpoint(provider),
    });

    const ensureProviderReady = hooks.ensureProviderReady || (async () => ({ success: true }));
    const ready = imageRefusal
      ? { success: false, error: imageRefusal }
      : endpointGuard.allowed
      ? await ensureProviderReady(provider).catch((err) => ({ success: false, error: err.message }))
      : { success: false, error: `Endpoint blocked: ${endpointGuard.reason}` };
    if (controller.signal.aborted) {
      await finalizer.finalize({ type: 'canceled' });
      await finalizer.settled();
      onSettled?.();
      return runId;
    }
    if (ready.success && beforeExecute) {
      try { await beforeExecute(); }
      catch {
        await finalizer.finalize({ type: 'canceled' });
        await finalizer.settled();
        onSettled?.();
        return runId;
      }
    }
    // An Ollama provider with a `numCtx` goes to the native `/api/chat`:
    // `/v1/chat/completions` cannot carry a context window (it ignores
    // `num_ctx` in any position), so the model would load at the daemon
    // default and silently drop the prompt's head. See
    // ./ollamaNativeChat.js.
    const requestModel = model || provider.defaultModel;
    // A per-model window (`modelNumCtx`) replaces `numCtx` for this model only.
    const windowProvider = withModelNumCtx(provider, requestModel);
    const nativeOllamaUrl = ollamaNativeChatUrl(windowProvider);
    // An effort the model takes as an Ollama thinking level replaces the
    // provider's boolean `thinking` for this run.
    const thinkLevel = requestThinkLevel(provider, requestModel, effort);
    const generation = { ...apiGenerationOptions(provider), ...(thinkLevel ? { think: thinkLevel } : {}) };
    const requestBody = nativeOllamaUrl
      ? buildOllamaNativeChatBody({ model: requestModel, messageContent, provider: windowProvider, generation, maxTokens, responseFormat })
      : {
          model: requestModel,
          messages: [{ role: 'user', content: messageContent }],
          stream: true,
          ...(responseFormat ? { response_format: responseFormat } : {}),
          ...apiGenerationOptions(provider),
          ...openRouterBodyFragment(provider, requestModel),
          ...thinkLevelBodyFragment(provider, thinkLevel),
          ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
        };
    // A host credential pool (#17384) may rotate this request onto another key
    // of the same service after a 429/402/401, before the provider-wide bench
    // and fallback chain see the failure. `null` = send the record's own key.
    const credentialSession = endpointGuard.allowed && ready.success && provider.apiKey && hooks.openCredentialSession
      ? await Promise.resolve(hooks.openCredentialSession(provider, requestModel)).catch((err) => {
        console.log(`🔑 Run ${runId} credential pool unavailable: ${err.message}`);
        return null;
      })
      : null;
    const requestUrl = nativeOllamaUrl || `${provider.endpoint}/chat/completions`;
    const post = (apiKey, withUsage) => fetchWithPreHeaderRetry(() => requestProviderStream(requestUrl, {
          headers: apiKey ? { ...headers, Authorization: `Bearer ${apiKey}` } : headers,
          signal: controller.signal,
          body: JSON.stringify(withUsage ? { ...requestBody, ...USAGE_STREAM_OPTIONS } : requestBody)
        }), {
          signal: controller.signal,
          // A caller-owned budget/admission hook accounts for one invocation;
          // do not silently replay a possibly processed local generation.
          allowReplay: !beforeExecute && isReplaySafeLocalRequest(provider),
        }).catch(err => ({ ok: false, error: describeTransportError(err), status: 0 }));
    // Ask for the provider's own token counts (a terminal `usage` frame) unless
    // this endpoint already refused the key. Native Ollama reports its counts
    // on the `done` frame unasked. Token counts are a nice-to-have and the
    // generation is not, so an endpoint that rejects `stream_options` is asked
    // again once without it — the shared negotiation in ../../openAiChatStream.js
    // remembers it, so later runs skip straight to the plain request. A rejected
    // body was not processed, so the resend is safe even under `beforeExecute`.
    const sendOnce = async (apiKey) => {
      const withUsage = !nativeOllamaUrl && usageOptionSupported(requestUrl);
      const first = await post(apiKey, withUsage);
      if (!withUsage || first.ok || (first.status !== 400 && first.status !== 422) || controller.signal.aborted) return first;
      const body = typeof first.clone === 'function'
        ? await first.clone().text().catch(() => '')
        : (typeof first.text === 'function' ? await first.text().catch(() => '') : first.error || '');
      if (!noteUsageOptionRejection(requestUrl, first.status, body)) {
        // The body may already be consumed (no `clone`); hand back a replayable copy.
        return typeof first.clone === 'function' ? first : { ...first, ok: false, text: async () => body };
      }
      console.log(`⚠️ Run ${runId}: ${requestModel} rejected stream_options (${first.status}) — retrying without usage reporting`);
      await first.body?.cancel?.().catch(() => {});
      return post(apiKey, false);
    };
    const response = !endpointGuard.allowed
      ? { ok: false, error: `Endpoint blocked: ${endpointGuard.reason}`, status: 0 }
      : ready.success
      ? await sendWithCredentialSession(credentialSession, provider.apiKey, sendOnce, controller.signal)
      : { ok: false, error: ready.error || 'Provider readiness check failed', status: 0 };

    if (!response.ok) {
      let responseBody = response.error || '';
      if (response.text) {
        responseBody = await response.text().catch(() => response.error || '');
      }
      await finalizer.finalize({
        type: 'response-error',
        status: response.status,
        statusText: response.statusText,
        body: responseBody,
        headers: response.headers,
      });
      await finalizer.settled();
      onSettled?.();
      return runId;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    // A read returns an arbitrary SLICE of bytes, never a whole SSE frame, so
    // both boundaries have to be carried across iterations:
    //  - `buffer` holds the partial trailing LINE. Parsing per-chunk instead
    //    fed JSON.parse a frame cut in half at the ~8KB read boundary, which
    //    threw `Unterminated string in JSON at position 8064` and failed a
    //    220s NVIDIA NIM nemotron run with outputSize 0 — a reasoning model's
    //    hidden-channel frames are big enough to straddle a read routinely.
    //  - `{ stream: true }` holds the partial trailing CHARACTER, so a
    //    multi-byte rune split across reads doesn't decode to U+FFFD.
    // This mirrors every other SSE consumer in the tree (openAiChatStream.js,
    // ollamaManager.js, voice/llm.js); this loop was the lone holdout.
    let buffer = '';
    let finishReason = null;
    // The provider's last reported `usage` block; `null` = none arrived, which
    // keeps the run on the chars estimate rather than a measured zero.
    let reportedUsage = null;

    const consumeLine = (rawLine) => {
      // The native Ollama stream is NDJSON — one bare JSON object per line,
      // no `data: ` framing — reshaped into the OpenAI chunk shape first.
      if (nativeOllamaUrl) {
        const line = rawLine.trim();
        if (!line) return;
        const frame = safeJsonParse(line, null);
        if (!frame) {
          console.error(`❌ Run ${runId} skipped an unparseable stream frame (${line.length} chars)`);
          return;
        }
        const chunk = ollamaNativeFrameToChunk(frame);
        const choice = chunk.choices[0];
        consumeFrame({
          content: choice.delta.content || '',
          reasoning: choice.delta.thinking || '',
          usage: chunk.usage || null,
          finishReason: choice.finish_reason || null,
        });
        return;
      }
      // The shared SSE parser (../../openAiChatStream.js) strips a CRLF `\r`,
      // skips heartbeats and the `[DONE]`/`✅` sentinels, and normalizes the
      // three spellings of the hidden reasoning channel. One malformed frame
      // must not discard the tokens around it: the buffering below already
      // reassembles frames cut at a read boundary, so a parse failure here means
      // the provider actually emitted a bad frame — worth a log line, not the run.
      const frame = parseStreamFrame(rawLine, {
        onMalformed: (data) => console.error(`❌ Run ${runId} skipped an unparseable stream frame (${data.length} chars)`),
      });
      if (frame) consumeFrame(frame);
    };

    const consumeFrame = (frame) => {
      if (frame.finishReason) finishReason = frame.finishReason;
      // Only a block carrying BOTH counts replaces the estimate: a partial one
      // would bill the missing side as a measured zero, and an empty one must
      // not erase counts an earlier frame already reported.
      if (frame.usage) {
        const counts = normalizeUsage(frame.usage);
        if (counts.promptTokens !== null && counts.completionTokens !== null) reportedUsage = frame.usage;
      }
      // Reading only `reasoning` once silently discarded every NIM reasoning
      // token (`reasoning_content`), so a cut-off run reported `outputSize: 0`.
      if (frame.reasoning) {
        reasoning += frame.reasoning;
        if (!reasoningActivityReported && typeof onReasoningActivity === 'function') {
          reasoningActivityReported = true;
          try { onReasoningActivity(); } catch { /* observational only */ }
        }
      }
      if (frame.content) {
        output += frame.content;
        onData?.({ text: frame.content });
      }
    };

    const processStream = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // Bytes arrived, so the upstream is alive: push the no-progress bound
        // out. An EMPTY chunk is deliberately not progress — it proves the
        // reader woke, not that the provider produced anything, and treating
        // it as a heartbeat would let a reader spinning on zero-length reads
        // hold the stall bound open indefinitely. The absolute cap is what
        // bounds a provider that DOES trickle real bytes forever.
        if (value?.byteLength > 0) lifecycle.noteStreamProgress();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        // The last element is either an incomplete line or '' — either way it
        // is not ready to parse, so it becomes the next iteration's prefix.
        buffer = lines.pop() || '';

        for (const line of lines) consumeLine(line);
      }

      // A stream that ends without a trailing newline (or without [DONE])
      // still has a complete frame sitting in the carry buffer; dropping it
      // would silently truncate the tail of the answer.
      buffer += decoder.decode();
      if (buffer.trim()) consumeLine(buffer);

      // Capture the fallback decision BEFORE mutating `output` — otherwise
      // the metadata check below is always false on the reasoning-only path
      // because `output` was just overwritten with the reasoning text.
      const usedReasoningAsFallback = !output.trim() && reasoning.trim().length > 0;
      if (usedReasoningAsFallback) {
        console.log(`🧠 Reasoning model detected - using reasoning as output (${reasoning.length} chars)`);
        output = reasoning;
        onData?.({ text: reasoning, isReasoning: true });
      }

      await finalizer.finalize({
        type: 'success',
        finishReason,
        usedReasoningAsFallback,
        // Ledger-shaped counts for the usage reconciler, which bills them in
        // place of the chars estimate; `null` (nothing reported) keeps the estimate.
        reportedUsage: reportedUsageFields(normalizeChatCompletionUsage(reportedUsage, { model: requestModel, endpoint: provider.endpoint })),
      });
    };

    // The finalizer shares partial-output and reasoning salvage across
    // terminal paths, and classifies stream errors using nested causes.
    processStream().catch(async err => {
      await finalizer.finalize({ type: 'stream-error', error: err });
    }).finally(async () => {
      // A timeout can finish metadata before the aborted reader settles.
      // Resource ownership ends only after both transport and saving finish.
      await releaseReader(reader, controller.signal).catch(err => {
        onPersistenceFailure?.();
        console.error(`❌ Run ${runId} reader cleanup failed: ${err.message}`);
      });
      await finalizer.settled();
      onSettled?.();
    }).catch(handlerErr => {
      onPersistenceFailure?.();
      console.error(`❌ Run ${runId} failure handler error: ${handlerErr.message}`);
    });

    return runId;
  };
}
