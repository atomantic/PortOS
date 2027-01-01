/**
 * "Ask Yourself" Routes
 *
 *   GET    /api/ask                       → list conversations (summaries)
 *   GET    /api/ask/:id                   → full conversation
 *   POST   /api/ask                       → SSE-stream a new turn (creates a
 *                                            conversation if no `conversationId`
 *                                            in body)
 *   DELETE /api/ask/:id                   → delete a conversation
 *   POST   /api/ask/:id/promote           → mark conversation exempt from
 *                                            30-day auto-expiry
 *   POST   /api/ask/:id/turns/:turnId/stop → cancel and return the saved transcript
 *   POST   /api/ask/:id/turns/:turnId/promote
 *                                         → one-click promote an assistant
 *                                            turn into a Brain note / CoS
 *                                            task / Goal progress entry; also
 *                                            pins the conversation so it
 *                                            survives the 30-day expiry once
 *                                            anything from it has been saved.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { awaitWritableDrain } from '../lib/streamBackpressure.js';
import { SSE_HEADERS } from '../lib/sseHeaders.js';
import { onClientDisconnect } from '../lib/sseDownload.js';
import * as convs from '../services/askConversations.js';
import { CONTENT_OVER_WINDOW_CODE } from '../lib/contextBudget.js';
import { resolveAskProvider, runAsk } from '../services/askService.js';
import { promoteTurnById } from '../services/askPromote.js';
import { reviewEvents } from '../services/reviewEvents.js';
import { idSchema, askBodySchema, promoteBodySchema, promoteTurnBodySchema } from '../lib/askValidation.js';

const router = Router();
const activeStreams = new Map();
const STOP_BEFORE_START_MS = 30_000;
const streamKey = (id, requestId) => `${id}:${requestId}`;

router.get('/', asyncHandler(async (_req, res) => {
  const conversations = await convs.listConversations({ limit: 100 });
  res.json({ conversations });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const id = validateRequest(idSchema, String(req.params.id));
  const conv = await convs.getConversation(id);
  if (!conv) throw new ServerError('Conversation not found', { status: 404, code: 'NOT_FOUND' });
  res.json({ conversation: conv });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const id = validateRequest(idSchema, String(req.params.id));
  const removed = await convs.deleteConversation(id);
  if (!removed) throw new ServerError('Conversation not found', { status: 404, code: 'NOT_FOUND' });
  reviewEvents.emit('queue:changed');
  res.json({ ok: true });
}));

router.post('/:id/promote', asyncHandler(async (req, res) => {
  const id = validateRequest(idSchema, String(req.params.id));
  const { promoted } = validateRequest(promoteBodySchema, req.body ?? {});
  const conv = await convs.setPromoted(id, promoted);
  if (!conv) throw new ServerError('Conversation not found', { status: 404, code: 'NOT_FOUND' });
  reviewEvents.emit('queue:changed');
  res.json({ conversation: conv });
}));

router.post('/:id/turns/:turnId/stop', asyncHandler(async (req, res) => {
  const id = validateRequest(idSchema, req.params.id);
  const requestId = validateRequest(idSchema, req.params.turnId);
  const key = streamKey(id, requestId);
  const stream = activeStreams.get(key);
  if (stream) {
    await stream.cancel?.();
  } else {
    // The stop POST and the aborted SSE POST use separate connections and
    // can arrive out of order. Remember this stop briefly without writing it.
    const stopped = { stopped: true };
    activeStreams.set(key, stopped);
    setTimeout(() => {
      if (activeStreams.get(key) === stopped) activeStreams.delete(key);
    }, STOP_BEFORE_START_MS).unref();
  }
  res.json({ conversation: await convs.getConversation(id) });
}));

// One-click promote an assistant turn into a Brain note, CoS task, or Goal
// progress entry. Always sets the conversation `promoted` flag so anything
// the user has saved elsewhere survives the 30-day expiry sweep.
router.post('/:id/turns/:turnId/promote', asyncHandler(async (req, res) => {
  const id = validateRequest(idSchema, String(req.params.id));
  const turnId = String(req.params.turnId || '');
  if (!turnId) throw new ServerError('turnId is required', { status: 400, code: 'VALIDATION_ERROR' });

  const body = validateRequest(promoteTurnBodySchema, req.body ?? {});

  const result = await promoteTurnById({
    conversationId: id,
    turnId,
    target: body.target,
    priority: body.priority,
    goalId: body.goalId,
  });
  // promoteTurnById pins the conversation; emit here only, not in the helper,
  // so the shared promote path can't notify twice.
  reviewEvents.emit('queue:changed');
  res.json({ ok: true, ...result });
}));

// Stream a new turn over SSE. Body { conversationId?, question, mode?, ... }.
// If no conversationId, a new conversation is created and its id is
// surfaced in the first SSE event so the client can deep-link.
router.post('/', asyncHandler(async (req, res) => {
  const body = validateRequest(askBodySchema, req.body ?? {});

  const id = body.conversationId ?? body.requestId;
  const key = body.requestId && streamKey(id, body.requestId);
  if (key && activeStreams.has(key)) {
    if (activeStreams.get(key).stopped) return res.status(204).end();
    throw new ServerError('Question request already active', { status: 409, code: 'DUPLICATE_REQUEST' });
  }

  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  onClientDisconnect(req, res, abort);
  if (res.destroyed) abort();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  let persistenceStarted = false;
  if (key) {
    activeStreams.set(key, {
      cancel() {
        abort();
        if (!res.destroyed && !res.writableEnded) res.destroy();
        // Until the first write starts, the aborted handler has nothing to
        // reconcile and may still be waiting for provider configuration.
        return persistenceStarted ? finished : undefined;
      },
    });
  }

  try {
    if (signal.aborted) return;
    // Resolve provider authority before any write or SSE handshake.
    const provider = await resolveAskProvider(body.providerId, { hasHostControl: true });
    if (signal.aborted) return;
    let conversation = body.conversationId ? await convs.getConversation(body.conversationId) : null;
    if (signal.aborted) return;
    if (body.conversationId && !conversation) {
      throw new ServerError('Conversation not found', { status: 404, code: 'NOT_FOUND' });
    }
    if (body.requestId && conversation?.turns?.some((turn) => turn.id === body.requestId)) {
      throw new ServerError('Question already exists', { status: 409, code: 'DUPLICATE_REQUEST' });
    }

    // Read the attached report first, so a deleted one is refused before the question is saved.
    const reportId = body.reportId ?? conversation?.reportId;
    const report = reportId ? await (await import('../services/research/askReport.js')).readReportForAsk(reportId) : null;
    if (signal.aborted) return;

    // Once creation starts, finish saving the question even if the reader
    // disconnects. Stop waits for this write and can recover the saved turn.
    persistenceStarted = true;
    if (!conversation) {
      conversation = await convs.createConversation({ mode: body.mode, title: body.question, requestedId: body.requestId, reportId });
      if (!conversation) throw new ServerError('Conversation already exists', { status: 409, code: 'DUPLICATE_REQUEST' });
    }
    const { conversation: afterUser, turn: userTurn } = await convs.appendTurn(conversation.id, {
      id: body.requestId,
      role: 'user',
      content: body.question,
      mode: body.mode,
    });
    if (signal.aborted) return;
    await streamAnswer(res, { body, provider, report, conversation: afterUser, userTurn, signal, abort });
  } finally {
    if (key) activeStreams.delete(key);
    finish();
  }
}));

async function discardRefusedQuestion(conversationId, turnId) {
  const remaining = await convs.removeTurn(conversationId, turnId);
  if (remaining && !remaining.turns?.length) await convs.deleteConversation(conversationId);
}

async function streamAnswer(res, { body, provider, report, conversation, userTurn, signal, abort }) {
  // Honour socket backpressure — for long answers with many delta frames,
  // a slow reader could otherwise force Node to buffer unbounded SSE data
  // in memory. If `res.write` returns false, `awaitWritableDrain` parks on
  // the next `drain` (or `close`) before we queue more frames.
  //
  // Guard the write itself: between the signal check and the syscall,
  // the socket can transition to destroyed, in which case `res.write` would
  // throw `ERR_STREAM_WRITE_AFTER_END`. Treat any throw as an abort so the
  // disconnect doesn't bubble out as a 500 after we've already flushed
  // SSE headers (which would also surface as ERR_HTTP_HEADERS_SENT noise).
  const send = async (event, data) => {
    if (signal.aborted || res.writableEnded || res.destroyed) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    let writeOk;
    try {
      writeOk = res.write(frame);
    } catch {
      abort();
      return;
    }
    if (!writeOk) await awaitWritableDrain(res);
  };

  // Drop the just-appended user turn (we're about to answer it); runAsk windows
  // the rest and reports how many turns it left out.
  const history = (conversation.turns || []).slice(0, -1);

  // Accumulate deltas into an array and join once at the end; `+=` would be
  // O(n²) on long answers where each chunk reallocates the running string.
  // Mirrors `askService.runAsk`'s producer-side pattern.
  const assistantChunks = [];
  let assistantFallback = '';
  let assistantSources = [];
  let assistantContext = null;
  let providerInfo = {};

  // After headers are flushed, the stream is "in SSE mode" —
  // any thrown error must convert to a terminal SSE `error` frame instead
  // of being thrown to asyncHandler (which would try to send a JSON 500
  // body and trigger ERR_HTTP_HEADERS_SENT). The finally closes a still-live
  // response; onClientDisconnect ignores that normal response close.
  let streamErrored = false;
  try {
    res.set({ ...SSE_HEADERS, 'Cache-Control': 'no-cache, no-transform' });
    res.flushHeaders?.();
    await send('open', { conversationId: conversation.id, mode: body.mode, turn: userTurn });
    for await (const evt of runAsk({
      question: body.question,
      mode: body.mode,
      history,
      report,
      timeWindow: body.timeWindow,
      maxSources: body.maxSources,
      providerId: body.providerId,
      provider,
      model: body.model,
      effort: body.effort,
      signal,
    })) {
      if (signal.aborted) break;
      if (evt.type === 'sources') {
        assistantSources = evt.sources;
        await send('sources', { sources: evt.sources });
      } else if (evt.type === 'context') {
        assistantContext = {
          turnsSent: evt.turnsSent,
          turnsOmitted: evt.turnsOmitted,
          ...(evt.googleCalendarExcluded ? { googleCalendarExcluded: true } : {}),
          ...(evt.externalSourcesExcludedForTools ? { externalSourcesExcludedForTools: true } : {}),
          ...(evt.reportExcludedForTools ? { reportExcludedForTools: true } : {}),
        };
        await send('context', assistantContext);
      } else if (evt.type === 'delta') {
        assistantChunks.push(evt.text);
        await send('delta', { text: evt.text });
      } else if (evt.type === 'done') {
        providerInfo = { providerId: evt.providerId, model: evt.model };
        // Both API and CLI providers stream their text via `delta` events
        // (CLI providers yield a single big chunk). The terminal `done`
        // event also carries the full answer as a defensive fallback —
        // capture it only if no deltas arrived.
        if (assistantChunks.length === 0 && evt.answer) assistantFallback = evt.answer;
      } else if (evt.type === 'error') {
        streamErrored = true;
        // A refused over-window question is not kept: it would ride along in every
        // retry's history and be refused again.
        if (evt.code === CONTENT_OVER_WINDOW_CODE) await discardRefusedQuestion(conversation.id, userTurn.id);
        await send('error', { error: evt.error, ...(evt.code ? { code: evt.code } : {}) });
      }
    }

    const assistantText = assistantChunks.length ? assistantChunks.join('') : assistantFallback;

    // If the client bailed mid-stream we still persist whatever assistant
    // text we accumulated so the conversation isn't silently lossy on
    // reconnect — but a write failure here must not bubble out either.
    let persistedAssistantTurn = null;
    if (!streamErrored && assistantText) {
      const result = await convs.appendTurn(conversation.id, {
        role: 'assistant',
        content: assistantText,
        sources: assistantSources,
        ...(assistantContext ? { context: assistantContext } : {}),
        mode: body.mode,
        ...providerInfo,
      });
      persistedAssistantTurn = result.turn;
      // One refresh per saved answer. Deltas stream without emitting, and a
      // partial answer kept after a disconnect also lands here.
      reviewEvents.emit('queue:changed');
    }

    if (!signal.aborted) {
      if (streamErrored) {
        // Error event already flushed inside the loop — close the stream
        // without a `done` frame so clients can cleanly distinguish
        // failure (terminal `error`) from success (terminal `done`).
      } else {
        // Hand back the persisted turn so the client can append to local
        // state instead of round-tripping a full conversation refetch.
        await send('done', { conversationId: conversation.id, turn: persistedAssistantTurn });
      }
    }
  } catch (err) {
    streamErrored = true;
    console.error(`❌ Ask SSE handler error: ${err?.message || err}`);
    await send('error', { error: err?.message || 'internal error' }).catch(() => {});
  } finally {
    // Guard both `writableEnded` AND `destroyed` — if the client disconnected
    // mid-stream the underlying socket may already be torn down, and calling
    // `res.end()` on a destroyed stream throws an unhandled write error.
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

export default router;
