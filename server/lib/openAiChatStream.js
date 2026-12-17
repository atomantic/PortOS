/**
 * One streaming `POST {base}/chat/completions` against an OpenAI-compatible
 * endpoint.
 *
 * Sibling of `openAiModelsProbe.js`: that module answers "is anything serving
 * here, and what does it serve?", this one answers "generate against it and tell
 * me what streamed". Both exist because PortOS talks to five local daemons
 * (llama.cpp, Ollama, LM Studio, MTPLX, vLLM) that share exactly one wire
 * protocol and nothing else.
 *
 * Three callers, deliberately:
 *   - `services/askService.js` — the Ask API's content-delta stream.
 *   - `services/localLlmPlayground.js` — a provider-backed run with a `/runs`
 *     record, for the backends PortOS configures as providers.
 *   - `services/localModelAssessments.js` — a measurement against a bare
 *     loopback daemon that has no provider record at all.
 *
 * Two more streaming readers keep their own request building but parse frames
 * here: the AI Toolkit's run executor (`aiToolkit/internal/apiStreamExecutor.js`,
 * which also shares the `stream_options` negotiation below) and the voice
 * pipeline (`services/voice/llm.js`, which accumulates `toolCalls`).
 *
 * Keeping the SSE read loop here means the reasoning-channel handling, the
 * skip-a-malformed-frame rule, and the partial-output-on-abort behavior are one
 * decision rather than two copies that drift.
 */

import { readResponseJson } from './readResponseJson.js';
import { describeTransportError, fetchWithPreHeaderRetry, isReplaySafeLocalRequest } from './aiToolkit/internal/preHeaderRetry.js';

/**
 * Deliver a stats record to the caller's listener. Guarded because a broken
 * listener must not take down a live generation.
 */
function emitUsageSafely(onStats, label, stats) {
  if (typeof onStats !== 'function') return;
  try { onStats(stats); }
  catch (err) { console.error(`❌ OpenAI chat stream: ${label}: usage listener failed: ${err.message}`); }
}

/**
 * Yield the newline-delimited lines of a streamed body. Always flushes the
 * decoder at EOF (a multibyte character split across the last chunk would
 * otherwise be dropped) and always cancels the reader on every exit path:
 * normal end, consumer `break`, or a throw mid-read.
 *
 * `shouldStop` is checked before and after each read; a stop still flushes any
 * partial trailing line, matching the natural-EOF path.
 */
async function* readDecodedLines(reader, { shouldStop = () => false } = {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!shouldStop()) {
      const { done, value } = await reader.read();
      if (done || shouldStop()) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) yield line;
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer;
  } finally {
    await reader.cancel?.().catch(() => {});
  }
}

/**
 * Parse one OpenAI-style SSE `data:` line into its content/reasoning delta and,
 * when the daemon sent one, its `usage` block.
 *
 * Returns null for non-data lines, the `[DONE]`/`✅` sentinels, or a malformed
 * frame: a single bad frame must SKIP, not abort the stream — one non-JSON
 * keep-alive would otherwise throw out of the read loop and discard every
 * token already received.
 *
 * `usage` rides on a terminal frame that carries an EMPTY `choices` array (that
 * is how `stream_options.include_usage` reports it), so a frame can legitimately
 * carry a usage block and no delta at all.
 */
export function parseStreamFrame(rawLine, { onMalformed } = {}) {
  const line = rawLine.trim();
  // SSE makes the space after `data:` optional; some proxies drop it.
  if (!line.startsWith('data:')) return null;
  const data = line.slice(5).trim();
  if (!data || data === '[DONE]' || data === '✅') return null;
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    // A caller that wants to log the skip says so; the frame is skipped either way.
    onMalformed?.(data);
    return null;
  }
  const choice = parsed?.choices?.[0];
  const delta = choice?.delta;
  const frame = {
    content: delta?.content || '',
    // llama.cpp/MTPLX commonly name the hidden channel `reasoning_content`;
    // normalize it beside the OpenAI `reasoning` spelling so a reasoning-only
    // answer is not reduced to a stray newline and scored as a one-character
    // generation.
    reasoning: delta?.reasoning || delta?.reasoning_content || delta?.thinking || '',
    // `null` = this frame reported no usage, which is every frame but the last.
    usage: parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : null,
    // `null` = this frame did not finish the choice; the closing frame names why.
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
    // Raw `delta.tool_calls` fragments: a caller that runs tools accumulates
    // them by `index` itself, since a call's arguments arrive split over frames.
    toolCalls: Array.isArray(delta?.tool_calls) ? delta.tool_calls : null,
  };
  // llama.cpp puts its authoritative prompt/decode timings on the terminal
  // chunk rather than inside OpenAI's usage object. MTPLX carries a richer
  // sibling stats block. Keep both optional so ordinary OpenAI frames retain
  // the small stable shape callers already consume.
  if (parsed?.timings && typeof parsed.timings === 'object') frame.timings = parsed.timings;
  if (parsed?.mtplx_stats && typeof parsed.mtplx_stats === 'object') frame.mtplxStats = parsed.mtplx_stats;
  return frame;
}

/** Whether a raw SSE line is the `[DONE]` (or `✅`) end-of-stream sentinel. */
export function isTerminalStreamFrame(rawLine) {
  return /^data:\s*(\[DONE\]|✅)$/.test(String(rawLine).trim());
}

// Endpoints that answered 4xx to `stream_options`. A sweep runs hundreds of
// samples against the same daemon, and re-discovering its incompatibility on
// every one would double the prefill cost of each — including a 16k-token
// context. Absent from the set = never rejected (which covers "never tried"),
// the same "validate, don't infer" shape the local-LLM model caches use.
const usageUnsupportedEndpoints = new Set();

/** Test seam: forget which endpoints rejected `stream_options`. */
export function __resetUsageSupport() {
  usageUnsupportedEndpoints.clear();
}

/**
 * Whether a `POST {url}` may ask for a terminal usage frame. Shared with the AI
 * Toolkit's streaming executor so one endpoint's rejection is learned once for
 * every streaming caller in this process.
 */
export const usageOptionSupported = (url) => !usageUnsupportedEndpoints.has(url);

/**
 * Whether a failed response rejected the `stream_options` key itself, and if so
 * remember the endpoint so later requests stop asking.
 *
 * Narrowed to 400/422 AND a body complaining about the key: a bad model or request can be
 * a 400/422 too, and caching on status alone would disable exact usage for
 * every later request after one unrelated failure. A 401, 404, 5xx or transport
 * error says nothing about `stream_options`, and retrying those would double
 * every real failure.
 */
// The option named beside a complaint about it, in either order and within one
// short clause: "Unrecognized request argument supplied: stream_options",
// "stream_options is not a valid parameter", or a pydantic `extra_forbidden`
// whose `loc` names it. The gap may not cross a JSON brace, so a body that
// merely ECHOES the request (an unrelated error beside the submitted
// `{"stream_options":{...}}`) never pairs its complaint with the echoed key.
const USAGE_OPTION_COMPLAINT = 'unrecogni[sz]ed|unknown|unsupported|invalid|not (?:a )?(?:valid|supported|permitted|allowed)|extra[_ ]?(?:inputs?|fields?|forbidden)|unexpected';
const USAGE_OPTION_REJECTION = new RegExp(
  `(?:${USAGE_OPTION_COMPLAINT})[^{}\\n]{0,60}?(?:stream_options|include_usage)|(?:stream_options|include_usage)[^{}\\n]{0,60}?(?:${USAGE_OPTION_COMPLAINT})`,
  'i',
);

export function noteUsageOptionRejection(url, status, body) {
  if (status !== 400 && status !== 422) return false;
  if (!USAGE_OPTION_REJECTION.test(String(body || ''))) return false;
  usageUnsupportedEndpoints.add(url);
  return true;
}

/** The streaming-request fragment that asks for a terminal usage frame. */
export const USAGE_STREAM_OPTIONS = Object.freeze({ stream_options: Object.freeze({ include_usage: true }) });

/**
 * Normalize a provider `usage` block into the token counts PortOS records.
 *
 * Every OpenAI-compatible local daemon reports snake_case (`completion_tokens`),
 * but Ollama's native passthrough and a few forks use camelCase — accept both
 * rather than silently recording "no tokens" for half the runtimes.
 *
 * `null` on either field means NOT REPORTED. It never means zero: a zero-token
 * completion is a real (failed) measurement, and collapsing the two would let a
 * daemon that reports nothing masquerade as one that generated nothing.
 */
export function normalizeUsage(usage) {
  const pick = (...keys) => {
    for (const key of keys) {
      const value = usage?.[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  return {
    completionTokens: pick('completion_tokens', 'completionTokens', 'eval_count'),
    promptTokens: pick('prompt_tokens', 'promptTokens', 'prompt_eval_count'),
  };
}

/**
 * Normalize runtime-specific timing blocks into milliseconds and counts.
 *
 * The OpenAI-compatible surface does not standardize decode timing: llama.cpp
 * uses `predicted_ms`, while MTPLX reports seconds in `mtplx_stats`. Without
 * this translation the generic clock fallback subtracts TTFT from a one-frame
 * response and can report absurd rates such as tens of thousands of tokens/s.
 * Missing fields stay absent so the caller can preserve the null sentinel.
 */
export function normalizeRuntimeTiming(timings, mtplxStats) {
  const t = timings && typeof timings === 'object' ? timings : {};
  const s = mtplxStats && typeof mtplxStats === 'object' ? mtplxStats : {};
  const firstFinite = (...values) => values.find((value) => Number.isFinite(value) && value >= 0);
  const result = {};
  const promptTokens = firstFinite(t.prompt_n, t.prompt_tokens, s.prompt_tokens);
  const completionTokens = firstFinite(t.predicted_n, t.completion_tokens, s.completion_tokens, s.generated_tokens);
  const promptMs = firstFinite(t.prompt_ms, t.prompt_eval_ms,
    Number.isFinite(s.prompt_eval_time_s) ? s.prompt_eval_time_s * 1000 : null);
  const completionMs = firstFinite(t.predicted_ms, t.completion_ms,
    Number.isFinite(s.decode_elapsed_s) ? s.decode_elapsed_s * 1000 : null,
    Number.isFinite(s.elapsed_s) ? s.elapsed_s * 1000 : null);
  if (promptTokens !== undefined) result.promptTokens = promptTokens;
  if (completionTokens !== undefined) result.completionTokens = completionTokens;
  if (promptMs !== undefined) result.promptMs = promptMs;
  if (completionMs !== undefined) result.completionMs = completionMs;
  return result;
}

/**
 * Parse one native Ollama `/api/chat` NDJSON frame.
 *
 * Ollama reports exact tokenizer counts and nanosecond timings on the terminal
 * `done` frame, but its OpenAI-compatible shim does not consistently forward
 * those fields. Keep this parser next to the SSE parser so the assessment
 * service can choose the native path without growing a second streaming loop.
 * A malformed line is skipped for the same reason as a malformed SSE frame:
 * one keep-alive or proxy fragment must not discard the output already read.
 */
export function parseOllamaStreamFrame(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const message = parsed?.message && typeof parsed.message === 'object' ? parsed.message : {};
  return {
    content: typeof message.content === 'string' ? message.content : '',
    reasoning: typeof message.thinking === 'string'
      ? message.thinking
      : (typeof message.reasoning === 'string' ? message.reasoning : ''),
    usage: parsed && typeof parsed === 'object' ? parsed : null,
    done: parsed?.done === true,
    // Ollama reports OOM and runner crashes as a 200 stream carrying an
    // `error` frame; surface it so the caller rejects instead of resolving "".
    error: typeof parsed?.error === 'string' && parsed.error ? parsed.error : null,
  };
}

/**
 * Resolve the text to surface from a (possibly interrupted) stream: prefer the
 * visible content, fall back to reasoning when no content arrived (some models
 * emit only a reasoning channel), and `''` when neither did. Used on both the
 * normal-finish path and the partial-output-on-throw path so a timed-out run
 * still shows what streamed before the abort.
 */
export function resolvePartialOutput({ output = '', reasoning = '' }) {
  if (output.trim()) return output;
  if (reasoning.trim()) return reasoning;
  return '';
}

export function buildMessages({ systemPrompt, prompt, images }) {
  const system = String(systemPrompt || '').trim();
  // A vision request is the same chat call with a multi-part user `content`,
  // in the OpenAI wire shape. Empty/absent `images` keeps the plain string form
  // rather than wrapping the prompt in a one-element array — several local
  // daemons accept only the string shape on a text-only call, so the wrapper is
  // not free.
  //
  // NOTE: this builder feeds BOTH transports. Ollama's native `/api/chat`
  // (`streamOllamaChat`) wants `{content: string, images: [bare base64]}`, not
  // `image_url` parts, so `toOllamaMessages` below converts on the way out.
  // Producing a payload one consumer cannot read is how images end up silently
  // dropped with no error.
  const parts = (Array.isArray(images) ? images : []).filter((url) => typeof url === 'string' && url);
  const content = parts.length
    ? [...parts.map((url) => ({ type: 'image_url', image_url: { url } })), { type: 'text', text: prompt }]
    : prompt;
  return [
    ...(system ? [{ role: 'system', content: system }] : []),
    { role: 'user', content },
  ];
}

/** Combine a caller abort with an optional whole-stream timeout. */
function composeStreamSignal(signal, timeoutMs) {
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  if (!duration) return { signal, cleanup: () => {} };

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), duration);
  let externalAbortHandler;
  let requestSignal = timeoutController.signal;
  if (signal) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      requestSignal = AbortSignal.any([timeoutController.signal, signal]);
    } else {
      externalAbortHandler = () => timeoutController.abort();
      if (signal.aborted) timeoutController.abort();
      else signal.addEventListener('abort', externalAbortHandler, { once: true });
    }
  }
  return {
    signal: requestSignal,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (externalAbortHandler) signal.removeEventListener('abort', externalAbortHandler);
    },
  };
}

/**
 * Iterate normalized content/reasoning chunks from one OpenAI-compatible chat.
 * The iterator owns request retries, SSE parsing, timeout/abort composition,
 * reader cleanup, and backpressure: it does not read the next upstream chunk
 * until its consumer asks for the next item.
 *
 * @param {object} options
 * @param {string} options.endpoint OpenAI-compatible base ending in `/v1`
 * @param {string} [options.apiKey] attached as a bearer token when set
 * @param {string} options.model
 * @param {Array<{role:string,content:string}>} options.messages
 * @param {number} [options.temperature]
 * @param {number} [options.maxTokens]
 * @param {object} [options.extraBody] merged into the request body — how a
 *   caller passes a backend-specific knob (Ollama's `num_ctx`) without this
 *   module growing a per-backend branch.
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs] abort the request and reader after this
 *   many milliseconds; the caller's signal remains independently effective.
 * @param {boolean} [options.stopOnAbort=true] return quietly without reading
 *   another buffered chunk after caller cancellation. The text adapter disables
 *   this to preserve its established AbortError plus partial-output contract.
 * @param {(stats: object) => void} [options.onStats] registering one asks the
 *   daemon for a terminal usage frame (`stream_options.include_usage`).
 * @param {object|null} [options.credentialSession] a host credential-pool
 *   session (#17384, `services/provider/credentialPoolRuntime.js`): a
 *   429/402/401 before the stream starts may resend on another key of the same
 *   service. Absent, `apiKey` is sent once as before.
 * @returns {AsyncGenerator<{text:string,kind:'content'|'reasoning'}>}
 */
export async function* iterateOpenAiChat({
  endpoint,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  extraBody = {},
  signal,
  timeoutMs,
  stopOnAbort = true,
  onStats,
  credentialSession = null,
}) {
  const composed = composeStreamSignal(signal, timeoutMs);
  const requestSignal = composed.signal;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const url = `${String(endpoint || '').replace(/\/+$/, '')}/chat/completions`;
  // Ask for usage whenever anyone is listening — unless this endpoint already
  // told us it does not understand the key.
  const includeUsage = typeof onStats === 'function' && usageOptionSupported(url);

  const post = (withUsage, sessionKey = null) => fetchWithPreHeaderRetry(() => fetch(url, {
    method: 'POST',
    headers: sessionKey ? { ...headers, Authorization: `Bearer ${sessionKey}` } : headers,
    signal: requestSignal,
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      temperature,
      max_tokens: maxTokens,
      ...(withUsage ? USAGE_STREAM_OPTIONS : {}),
      ...extraBody,
    }),
  }), {
    signal: requestSignal,
    allowReplay: isReplaySafeLocalRequest({ endpoint, apiKey }),
    // `describeTransportError`, not `err.message`: undici reports every transport
    // failure as the same opaque `TypeError: fetch failed`, with the actionable
    // reason (a GOAWAY that survived its replay) only on the nested cause chain.
  }).catch((err) => ({ ok: false, status: 0, error: describeTransportError(err) }));

  try {
    let sentUsage = includeUsage;
    let response = await post(sentUsage, credentialSession?.apiKey ?? null);
    // `stream_options` is standard OpenAI, but a stricter daemon (or an older
    // build) can reject an unknown body key outright. Token counts are a
    // nice-to-have; the generation is not — so drop the ask and retry rather
    // than failing a run over a metric. Narrowed to the two codes that actually
    // mean "I did not like this body": a 401 (key-gated vLLM), a 404, a 5xx, or a
    // transport error all say nothing about `stream_options`, and retrying them
    // would double every real failure.
    //
    // The check runs on every pass so a rotated credential whose endpoint
    // rejects `stream_options` falls back too, rather than that rejection being
    // blamed on the key. A key-specific failure otherwise rotates within the
    // service's pool before it becomes the run's failure; the session answers
    // false once no other key is ready, and the last failure is thrown below.
    let responseErrorBody = '';
    while (!response.ok && !requestSignal?.aborted) {
      if (sentUsage && (response.status === 400 || response.status === 422)) {
        // A bad model or request can also be a 400/422. Inspect the body before
        // caching endpoint capability, otherwise one unrelated failure disables
        // exact usage collection for every later sample on this daemon.
        responseErrorBody = typeof response.clone === 'function'
          ? await response.clone().text().catch(() => '')
          : (response.text ? await response.text().catch(() => '') : response.error || '');
        if (noteUsageOptionRejection(url, response.status, responseErrorBody)) {
          console.log(`⚠️  Local LLM: ${model} rejected stream_options (${response.status}) — retrying without usage reporting`);
          // Drain the rejected response so its socket is released before the retry.
          await response.body?.cancel?.().catch(() => {});
          responseErrorBody = '';
          sentUsage = false;
          response = await post(false, credentialSession?.apiKey ?? null);
          continue;
        }
      }
      if (!credentialSession) break;
      const failureBody = responseErrorBody || (response.text ? await response.text().catch(() => '') : response.error || '');
      const retry = await credentialSession.onFailure({ status: response.status || 0, body: failureBody, headers: response.headers }, { signal: requestSignal });
      responseErrorBody = failureBody;
      if (!retry) break;
      responseErrorBody = '';
      sentUsage = includeUsage && usageOptionSupported(url);
      response = await post(sentUsage, credentialSession.apiKey);
    }
    if (response.ok) credentialSession?.onSuccess();

    if (!response.ok) {
      const body = responseErrorBody || (response.text ? await response.text().catch(() => '') : response.error || '');
      throw new Error(`Provider returned ${response.status || 0}: ${body || response.error || response.statusText || 'request failed'}`);
    }

    // A stats listener must fire on EVERY exit path, including the abort/throw one
    // — a timed-out run still measured real tokens up to the cut, and dropping
    // them would report "not measured" for a sample that was in fact measured.
    // Guarded because a broken listener must not take down a live generation.
    const emitStats = (stats) => emitUsageSafely(onStats, 'Local LLM', stats);

    if (!response.body?.getReader) {
      // A non-streaming 200 (some daemons ignore `stream: true`). Read it whole
      // rather than reporting an empty generation, which a caller would persist as
      // a successful run that produced nothing — hence the `null` sentinel on both
      // a blank and an unparseable body, which throws rather than returning ''.
      const data = await readResponseJson(response, { fallback: null, emptyValue: null });
      if (!data) throw new Error(`Provider returned a non-JSON response (${response.status})`);
      const text = data.choices?.[0]?.message?.content || '';
      // A whole-body response reports usage the same way a non-streamed call does.
      // There is no per-chunk fallback here — nothing streamed — so an absent usage
      // block stays `null` rather than being estimated from a count we never made.
      emitStats({ ...normalizeUsage(data.usage), estimated: false });
      if (text) yield { text, kind: 'content' };
      return;
    }

    const reader = response.body.getReader();
    let output = '';
    let reasoning = '';
    // Token counts as the daemon reported them, plus the streamed-frame fallback.
    // A frame carrying content is one decode step on every local runtime PortOS
    // talks to, so counting frames approximates the completion length closely —
    // but it is an ESTIMATE and is labelled as one, never merged into the reported
    // figure. `null` until a usage frame arrives keeps "reported none" distinct
    // from "reported zero".
    //
    // CONTENT frames only, deliberately: the text this returns is content-only
    // (`resolvePartialOutput` prefers it), so counting reasoning frames too would
    // report a tokens/s figure covering more output than the chars/s figure beside
    // it — the two would disagree systematically on every reasoning model.
    let usage = null;
    let contentFrames = 0;
    let runtimeTimings = null;
    let mtplxStats = null;

    const consumeLine = (rawLine) => {
      if (isTerminalStreamFrame(rawLine)) return { chunks: [], terminal: true };
      const delta = parseStreamFrame(rawLine);
      if (!delta) return { chunks: [], terminal: false };
      if (delta.usage) usage = delta.usage;
      if (delta.timings) runtimeTimings = delta.timings;
      if (delta.mtplxStats) mtplxStats = delta.mtplxStats;
      if (delta.content) contentFrames += 1;
      const chunks = [];
      if (delta.content) {
        output += delta.content;
        chunks.push({ text: delta.content, kind: 'content' });
      }
      // Reasoning streams on its own channel so a reasoning-only model
      // (deepseek-r1, qwq, …) renders as it arrives instead of sitting on
      // "waiting for the first token", and so the final content-only text does
      // not inherit reasoning prose.
      if (delta.reasoning) {
        reasoning += delta.reasoning;
        chunks.push({ text: delta.reasoning, kind: 'reasoning' });
      }
      return { chunks, terminal: false };
    };

    // Always release the reader (and tear down the socket) on every exit path — a
    // normal finish, an abort via a timeout signal, or a throw mid-stream. On a
    // throw, surface the tokens already streamed (attached to the error) instead
    // of discarding them.
    try {
      // Breaking at the terminal marker closes the line reader, which cancels
      // the reader even when the provider keeps the socket open.
      for await (const line of readDecodedLines(reader, { shouldStop: () => stopOnAbort && signal?.aborted })) {
        const consumed = consumeLine(line);
        for (const chunk of consumed.chunks) yield chunk;
        if (consumed.terminal) break;
      }
    } catch (err) {
      err.partialOutput = resolvePartialOutput({ output, reasoning });
      throw err;
    } finally {
      const reported = normalizeUsage(usage);
      const runtime = normalizeRuntimeTiming(runtimeTimings, mtplxStats);
      emitStats(reported.completionTokens !== null
        ? { ...reported, ...runtime, estimated: false }
        // No usage block: fall back to the streamed-frame count, which is the only
        // token-shaped evidence we have. `null` when nothing streamed at all —
        // reporting 0 would file a transport failure as a zero-token generation.
        : {
          completionTokens: runtime.completionTokens ?? (contentFrames > 0 ? contentFrames : null),
          promptTokens: runtime.promptTokens ?? reported.promptTokens,
          ...(runtime.promptMs !== undefined ? { promptMs: runtime.promptMs } : {}),
          ...(runtime.completionMs !== undefined ? { completionMs: runtime.completionMs } : {}),
          estimated: runtime.completionTokens === undefined && contentFrames > 0,
        });
    }
  } catch (err) {
    // The iterator is the quiet cancellation seam used by Ask. The convenience
    // adapter below restores its established AbortError contract for callers
    // that await a final string instead of consuming chunks directly.
    if (!stopOnAbort || !signal?.aborted) throw err;
  } finally {
    composed.cleanup();
  }
}

/**
 * Stream a chat completion and return the final visible text.
 *
 * This convenience adapter preserves the established callback API while the
 * iterator above remains available to callers, such as Ask, that already speak
 * async iteration.
 */
export async function streamOpenAiChat(options) {
  const { onChunk, ...transportOptions } = options;
  let output = '';
  let reasoning = '';
  try {
    for await (const chunk of iterateOpenAiChat({ ...transportOptions, stopOnAbort: false })) {
      if (chunk.kind === 'content') output += chunk.text;
      else reasoning += chunk.text;
      await onChunk?.(chunk.text, chunk.kind);
    }
  } catch (err) {
    if (!err.partialOutput) err.partialOutput = resolvePartialOutput({ output, reasoning });
    throw err;
  }
  return resolvePartialOutput({ output, reasoning });
}

/**
 * Stream Ollama's native `/api/chat` endpoint.
 *
 * This is intentionally an assessment-only transport. OpenCode and the local
 * playground use the OpenAI-compatible endpoint because that is the provider
 * contract they exercise; the Performance page uses this native route only to
 * obtain Ollama's exact `eval_count`, `prompt_eval_count`, `eval_duration`, and
 * `prompt_eval_duration` values. `extraBody.num_ctx` is translated into the
 * native `options.num_ctx` field, matching Ollama's API rather than the shim.
 *
 * @returns {Promise<string>} visible content, or reasoning when content is
 *   absent; an interrupted stream throws with `.partialOutput`.
 */
/**
 * OpenAI-shaped messages → Ollama's native `/api/chat` shape.
 *
 * The two differ on exactly one thing: an image rides as an `image_url` content
 * PART on the OpenAI wire and as a sibling `images: [bare base64]` array on
 * Ollama's, with the text back in `content`. `buildMessages` produces the
 * OpenAI shape for both transports, so without this the native path posts a
 * content array Ollama does not read and the images vanish with no error.
 *
 * The `data:` wrapper is stripped because Ollama wants raw base64; a text-only
 * message passes through untouched.
 */
export function toOllamaMessages(messages) {
  return (messages || []).map((message) => {
    if (!Array.isArray(message?.content)) return message;
    const text = message.content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('\n');
    const images = message.content
      .filter((part) => part?.type === 'image_url')
      .map((part) => String(part?.image_url?.url || '').replace(/^data:[^;]+;base64,/, ''))
      .filter(Boolean);
    return { ...message, content: text, ...(images.length ? { images } : {}) };
  });
}

export async function streamOllamaChat({
  endpoint,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  extraBody = {},
  signal,
  onChunk,
  onStats,
}) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const base = String(endpoint || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  const url = `${base}/api/chat`;
  const { num_ctx: numCtx, think, ...nativeExtra } = extraBody || {};
  const options = {
    ...nativeExtra,
    ...(Number.isFinite(Number(numCtx)) && Number(numCtx) > 0 ? { num_ctx: Number(numCtx) } : {}),
    ...(Number.isFinite(Number(temperature)) ? { temperature: Number(temperature) } : {}),
    ...(Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? { num_predict: Number(maxTokens) } : {}),
  };
  const response = await fetchWithPreHeaderRetry(() => fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      messages: toOllamaMessages(messages),
      stream: true,
      ...(Object.keys(options).length ? { options } : {}),
      ...(typeof think === 'boolean' || (typeof think === 'string' && think) ? { think } : {}),
    }),
  }), {
    signal,
    allowReplay: isReplaySafeLocalRequest({ endpoint, apiKey }),
  }).catch((err) => ({ ok: false, status: 0, error: describeTransportError(err) }));

  if (!response.ok) {
    const body = response.text ? await response.text().catch(() => '') : response.error || '';
    throw new Error(`Ollama returned ${response.status || 0}: ${body || response.error || response.statusText || 'request failed'}`);
  }

  const emitStats = (stats) => emitUsageSafely(onStats, 'Local LLM: Ollama', stats);

  let output = '';
  let reasoning = '';
  let usage = null;
  let contentFrames = 0;
  let promptMs = null;
  let completionMs = null;

  const consumeLine = async (rawLine) => {
    const frame = parseOllamaStreamFrame(rawLine);
    if (!frame) return;
    if (frame.error) throw new Error(`Ollama stream error: ${frame.error}`);
    if (frame.usage) usage = frame.usage;
    if (Number.isFinite(frame.usage?.prompt_eval_duration)) {
      promptMs = frame.usage.prompt_eval_duration / 1e6;
    }
    if (Number.isFinite(frame.usage?.eval_duration)) {
      completionMs = frame.usage.eval_duration / 1e6;
    }
    if (frame.content) {
      contentFrames += 1;
      output += frame.content;
      await onChunk?.(frame.content, 'content');
    }
    if (frame.reasoning) {
      reasoning += frame.reasoning;
      await onChunk?.(frame.reasoning, 'reasoning');
    }
  };

  try {
    if (!response.body?.getReader) {
      const body = await response.text?.() || '';
      for (const line of body.split(/\r?\n/)) await consumeLine(line);
    } else {
      for await (const line of readDecodedLines(response.body.getReader())) await consumeLine(line);
    }
  } catch (err) {
    err.partialOutput = resolvePartialOutput({ output, reasoning });
    throw err;
  } finally {
    const reported = normalizeUsage(usage);
    emitStats({
      ...reported,
      // Ollama's durations are nanoseconds. Keep the converted milliseconds
      // beside the counts so the caller can calculate decode and prefill rates
      // without subtracting two clocks that include different work.
      ...(Number.isFinite(completionMs) ? { completionMs } : {}),
      ...(Number.isFinite(promptMs) ? { promptMs } : {}),
      estimated: reported.completionTokens === null && contentFrames > 0,
      ...(reported.completionTokens === null && contentFrames > 0 ? { completionTokens: contentFrames } : {}),
    });
  }

  return resolvePartialOutput({ output, reasoning });
}
