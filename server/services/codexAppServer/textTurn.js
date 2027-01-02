/**
 * Text-turn half of the Codex app-server client (#5590): one bounded text turn
 * against the ChatGPT subscription, plus the per-thread notification routing
 * that keeps concurrent turns from leaking deltas into each other.
 *
 * Everything here serves the SUBSCRIPTION TEXT TRANSPORT. A Brain or JIRA
 * summary runs in an empty throwaway directory under a read-only no-network
 * sandbox with no MCP servers and no web search, while a CoS coding task keeps
 * going through `executeCliRun` with the workspace it was given.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CODEX_SPEED_SETTINGS, codexAdvertisesSpeed } from '../../lib/codex.js';
import { resolveExecutionOptions, executionOptionsError } from '../../lib/executionOptions.js';
import { CODEX_ERROR_CODES, CODEX_RPC } from '../../lib/codexAccount.js';
import {
  CODEX_TEXT_THREAD_CONFIG,
  CODEX_TEXT_TURN_SANDBOX,
  CODEX_TURN_ERROR_CODES,
  CODEX_TURN_NOTIFICATIONS,
  CODEX_TURN_RPC,
  applyCodexTurnEvent,
  createTurnAccumulator,
  finalizeCodexTurn,
  resolveCodexEffort,
} from '../../lib/codexTurn.js';
import { REQUEST_TIMEOUT_MS, codexError, connect, connectPrivate, sendRequest, stopTarget } from './transport.js';
import { isCodexLoginPending } from './account.js';
import {
  cachedModelEntry,
  fetchAllCodexModels,
  getCodexTextTransportBench,
  readFreshModels,
  storeModels,
} from './modelsAndBench.js';

/** A turn is a network round trip against a frontier model — not a local read. */
const TURN_TIMEOUT_MS = 300_000;
/** The deadline for the whole of the one retry of a thread's start, for a host too busy to answer in time. */
const RETRY_OPEN_TIMEOUT_MS = 60_000;

/**
 * One lease per call currently on a connection, from opening its thread to the
 * end of its turn. A connection another call is on is never closed for a retry.
 */
const leases = new Set();

/**
 * Live text turns, keyed by threadId. One app-server connection serves every
 * caller, so notifications are routed by thread rather than broadcast — a
 * concurrent turn's deltas must never leak into another caller's answer.
 */
const activeTurns = new Map();
/** The empty scratch directory generic text turns run in. Created lazily. */
let textTurnCwd = null;
/** Coalesces concurrent first-calls so only one scratch directory is created. */
let creatingTextTurnCwd = null;

/**
 * Fail every live text turn on the lost connection `owner` with `error`.
 *
 * Each entry is removed before it is settled, so a caller that immediately
 * retries cannot observe the same thread id twice.
 */
export function failActiveTurns(error, owner) {
  const turns = [...activeTurns].filter(([, turn]) => turn.owner === owner);
  for (const [threadId] of turns) activeTurns.delete(threadId);
  for (const [, turn] of turns) turn.fail(error);
}

/**
 * Hand one server notification to the turn that owns its thread.
 *
 * Runs BEFORE the account handling so a turn keeps streaming even while an
 * account notification is invalidating the readiness cache. A frame for a
 * thread PortOS is not running is dropped, not logged: the app-server also
 * streams a coding agent's own thread over this connection.
 */
export const routeTurnNotification = (method, params) => {
  const threadId = typeof params?.threadId === 'string' ? params.threadId : null;
  if (!threadId) return;
  const turn = activeTurns.get(threadId);
  if (!turn) return;
  // The accumulator is pure; a malformed frame can still throw inside a
  // normalizer, and this runs on a stdout event handler where an uncaught
  // throw would take down the node process.
  // Whether the accumulator will accept this frame, computed BEFORE applying it
  // (which may latch the turn id). The progress hook honours the same filters:
  // streaming another turn's delta, or one that lands after this turn already
  // failed, would show a consumer partial text from an answer PortOS is going to
  // refuse.
  const accepted = turn.acc.status === 'inProgress'
    && (!turn.acc.turnId || typeof params.turnId !== 'string' || params.turnId === turn.acc.turnId);

  let terminal = false;
  try {
    terminal = applyCodexTurnEvent(turn.acc, method, params);
  } catch (err) {
    console.error(`❌ Codex turn event ${method} could not be applied: ${err.message}`);
    return;
  }
  // Fired AFTER the accumulator, and in its own guard: a throwing hook must not
  // skip the frame (the finished answer would silently lose that text), and an
  // async hook's rejection is invisible to try/catch — unhandled here would be a
  // process-level crash, since this runs on a stdout event outside any request.
  if (accepted && turn.onDelta && method === CODEX_TURN_NOTIFICATIONS.agentMessageDelta
    && typeof params.delta === 'string') {
    try {
      Promise.resolve(turn.onDelta(params.delta))
        .catch((err) => console.error(`❌ Codex turn progress hook rejected: ${err.message}`));
    } catch (err) {
      console.error(`❌ Codex turn progress hook failed: ${err.message}`);
    }
  }
  if (terminal) turn.settle();
};

/**
 * The empty directory every generic text turn runs in.
 *
 * Outside the PortOS checkout and outside `data/`, so even a sandbox escape
 * would land somewhere with nothing in it. Created once per process and reused;
 * `mkdtemp` guarantees it is fresh and unshared.
 */
const ensureTextTurnCwd = async () => {
  if (textTurnCwd) return textTurnCwd;
  // Coalesced the same way `connect()` is: two turns starting together would
  // otherwise each `mkdtemp`, and the loser's directory would leak for the life
  // of the process because only one path can be remembered.
  if (!creatingTextTurnCwd) {
    creatingTextTurnCwd = mkdtemp(join(tmpdir(), 'portos-codex-text-'))
      .then((dir) => { textTurnCwd = dir; return dir; })
      .finally(() => { creatingTextTurnCwd = null; });
  }
  return creatingTextTurnCwd;
};

/** The one shape a caller's Stop takes, wherever in a turn it is noticed. */
const turnCancelledError = () =>
  codexError(CODEX_TURN_ERROR_CODES.turnInterrupted, 'The Codex turn was cancelled.', { status: 499 });

/**
 * Best-effort: tell the app-server to stop working a turn PortOS has abandoned,
 * so a cancelled request does not keep burning subscription quota.
 *
 * Sent on the connection that OWNS the thread, and only while it is still alive
 * — routing it through `call` would reconnect, spawning a whole new app-server
 * to interrupt a thread that only existed in the dead one. Fire and forget: the
 * caller is already gone, and nothing downstream waits on the acknowledgement.
 */
const interruptCodexTurn = (owner, threadId, turnId) => {
  if (!turnId || !owner || owner.closed) return null;
  return sendRequest(owner, CODEX_TURN_RPC.turnInterrupt, { threadId, turnId })
    .catch((err) => {
      // A closed child took its turn with it, so there was nothing left to interrupt.
      if (!owner.closed) console.error(`❌ Codex turn interrupt failed: ${err.message}`);
    });
};

/**
 * Await `request`, but give up the moment the caller's Stop lands.
 *
 * Without this a Stop raised WHILE an RPC is in flight is invisible until that
 * RPC answers or hits its own deadline — up to 15s on `thread/start` and the
 * whole 5-minute turn deadline on `turn/start` against a stalled app-server.
 *
 * `Promise.race` settles on the first, but the LOSER keeps running: a raced-away
 * `sendRequest` still answers (or times out) later. That matters for
 * `turn/start` — a turn the app-server accepted after the caller walked away
 * would otherwise generate with nothing telling it to stop, which is worse for
 * quota than the wait this removes. `onAbandoned` is that compensating path; it
 * runs outside any request lifecycle, so it is guarded here rather than trusted
 * to bubble.
 */
const raceCodexAbort = (request, signal, onAbandoned = null) => {
  if (!signal) return request;
  let abandoned = false;
  let onAbort = null;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => { abandoned = true; reject(turnCancelledError()); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // The race hands the caller whichever settles first, so the loser's rejection
  // would otherwise be an UNHANDLED one — a process-level crash under Node's
  // default policy. Both sides are parked before they can reject.
  cancelled.catch(() => {});
  const watched = request.then((result) => {
    if (!abandoned) return result;
    // The Stop already won: this response arrived for a caller that is gone.
    if (onAbandoned) {
      try { onAbandoned(result); } catch (err) {
        console.error(`❌ Codex abandoned-response cleanup failed: ${err.message}`);
      }
    }
    return result;
  });
  watched.catch(() => {});
  return Promise.race([watched, cancelled])
    .finally(() => signal.removeEventListener('abort', onAbort));
};

const closePrivate = (owner) =>
  stopTarget(owner, codexError(CODEX_ERROR_CODES.exited, 'PortOS closed a private Codex app-server.'));

/** Give up a lease. A private child dies with it, after any `interrupt` still being sent. */
const releaseLease = (lease, interrupt = null) => {
  leases.delete(lease);
  lease.released = true;
  if (!lease.isPrivate || !lease.owner) return;
  if (interrupt) interrupt.then(() => closePrivate(lease.owner));
  else closePrivate(lease.owner);
};

/**
 * Connect, verify the requested speed, and start a thread. No model turn exists
 * until this returns, so running it a second time spends nothing.
 */
const openThread = async (lease, { retry, signal, cwd, model, requestedTier, speed }) => {
  const deadline = Date.now() + RETRY_OPEN_TIMEOUT_MS;
  const left = () => Math.max(1, deadline - Date.now());
  const limit = retry ? left() : undefined;
  // A private child is on the lease from its spawn, so that a Stop during its
  // handshake closes it when the lease is released.
  const owner = await (lease.isPrivate
    ? connectPrivate(limit, (target) => { lease.owner = target; })
    : connect(limit));
  lease.owner = owner;
  // `connect()` can spawn and handshake a whole app-server child. Re-read the
  // signal before going further for a caller that has already abandoned this.
  if (lease.released || signal?.aborted) throw turnCancelledError();
  const request = (method, params = {}) => sendRequest(owner, method, params, retry ? left() : REQUEST_TIMEOUT_MS);
  let speedCatalog;
  if (requestedTier) {
    const [account, requirements, catalogModels, configuration] = await Promise.all([
      request(CODEX_RPC.accountRead),
      request('configRequirements/read'),
      // The catalog is account-scoped and invalidated on account changes, so a
      // fresh cache entry is as good as a re-read for the speed capability check.
      readFreshModels() ?? fetchAllCodexModels(request, executionOptionsError).then(storeModels),
      request('config/read', { includeLayers: false, cwd }),
    ]);
    if (!['chatgpt', 'chatgptAuthTokens'].includes(account?.account?.type)
        || !configuration?.config || (configuration.config.model_provider && configuration.config.model_provider !== 'openai')
        || configuration.config.forced_login_method === 'api'
        || !Object.hasOwn(requirements || {}, 'requirements')) {
      throw executionOptionsError('This app-server route could not verify subscription speed capabilities.');
    }
    if (speed.feature && requirements.requirements?.featureRequirements?.[speed.feature] === false) {
      throw executionOptionsError(`The requested speed (${requestedTier}) is disabled by managed requirements.`);
    }
    speedCatalog = catalogModels;
  }
  if (lease.released || signal?.aborted) throw turnCancelledError();
  const started = await request(CODEX_TURN_RPC.threadStart, {
    ...CODEX_TEXT_THREAD_CONFIG,
    ...(speed?.feature ? { config: { ...CODEX_TEXT_THREAD_CONFIG.config, features: { [speed.feature]: true } } } : {}),
    cwd,
    ...(model ? { model } : {}),
  });
  return { owner, started, speedCatalog };
};

/**
 * `openThread`, retried once under a longer deadline when the app-server did not
 * answer in time. The retry closes the silent connection unless something else
 * is using it, in which case it runs on a private child instead.
 *
 * Both tries are raced against the signal, so Stop never waits out a deadline.
 * Nothing needs interrupting: the thread is ephemeral and no turn exists yet.
 */
const openThreadWithRetry = async (options) => {
  const { signal } = options;
  const attempt = async (lease, retry) => {
    leases.add(lease);
    try {
      return { lease, ...await raceCodexAbort(openThread(lease, { ...options, retry }), signal) };
    } catch (err) {
      releaseLease(lease);
      throw err;
    }
  };

  const first = { owner: null, isPrivate: false, released: false };
  try {
    return await attempt(first, false);
  } catch (err) {
    if (err.code !== CODEX_ERROR_CODES.timeout || signal?.aborted) throw err;
    console.log(`🔁 Retrying the Codex thread start with ${RETRY_OPEN_TIMEOUT_MS / 1000}s to finish: ${err.message}`);
    const stale = first.owner;
    // No owner means the handshake itself timed out, and that child is already gone.
    const inUse = Boolean(stale) && (isCodexLoginPending() || [...leases].some((lease) => lease.owner === stale));
    if (stale && !inUse) {
      stopTarget(stale, codexError(CODEX_ERROR_CODES.exited, 'PortOS replaced a Codex app-server that stopped answering.'));
    }
    return attempt({ owner: null, isPrivate: inUse, released: false }, true);
  }
};

/**
 * Run ONE bounded text turn against the ChatGPT subscription.
 *
 * Resolves `{ text, usage, model, effort, effortClamped }`, or rejects with a
 * typed `ServerError`. It never resolves with partial text: an interrupted or
 * failed turn rejects, so a caller parsing JSON can't be handed half an object.
 *
 * @param {object} options
 * @param {string} options.prompt — the only thing the model is given
 * @param {string|null} [options.model] — a catalog id; null uses Codex's default
 * @param {string|null} [options.effort] — clamped against the model's catalog entry
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal|null} [options.signal] — aborting interrupts the turn
 * @param {(delta: string) => void} [options.onDelta] — live progress
 * @param {object|null} [options.responseSchema] — JSON Schema constraining the
 *   final assistant message, when the caller needs structured output
 */
export async function runCodexTextTurn({
  prompt,
  model = null,
  effort = null,
  executionOptions,
  timeoutMs = TURN_TIMEOUT_MS,
  signal = null,
  onDelta = null,
  responseSchema = null,
} = {}) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw codexError(CODEX_ERROR_CODES.protocol, 'A Codex text turn needs a prompt.', { status: 400 });
  }
  // An already-aborted signal fires no 'abort' event when a listener is added
  // later, so the caller's cancellation has to be honoured here or the turn runs
  // (and bills) for an answer nobody is waiting for.
  if (signal?.aborted) {
    throw turnCancelledError();
  }
  const benched = getCodexTextTransportBench();
  if (benched) {
    throw codexError(
      CODEX_TURN_ERROR_CODES.transportBenched,
      benched.message || 'The ChatGPT subscription is temporarily unavailable.',
      { status: 503, context: { category: benched.category, until: benched.until } },
    );
  }

  const optionAttribution = resolveExecutionOptions({ source: 'run', options: executionOptions });
  const requestedTier = optionAttribution.requested.serviceTier;
  const speed = CODEX_SPEED_SETTINGS[requestedTier];
  const cwd = await ensureTextTurnCwd();
  const { effort: resolvedEffort, clamped, reason } = resolveCodexEffort(effort, cachedModelEntry(model));
  if (clamped) console.log(`⚠️ Codex effort clamped: ${reason}`);

  // The whole turn is pinned to ONE connection, resolved up front rather than
  // per request. A thread lives inside a single app-server process, so a
  // mid-turn reconnect could not continue it — and `call`'s reconnect would
  // silently send this turn's frames to a child that has never heard of its
  // thread id. Only this opening step is ever retried: `turn/start` is sent once.
  const { lease, owner, started, speedCatalog } = await openThreadWithRetry({
    signal, cwd, model, requestedTier, speed,
  });
  const threadId = typeof started?.thread?.id === 'string' ? started.thread.id : null;
  if (!threadId) {
    releaseLease(lease);
    throw codexError(CODEX_ERROR_CODES.protocol, 'Codex started a thread with no id.');
  }

  const acc = createTurnAccumulator({ threadId });
  const { promise: finished, resolve: settle, reject: fail } = Promise.withResolvers();
  // `finished` is not awaited until `turn/start` answers, and it can be rejected
  // before then (a lost child, an abort, the deadline). Without this parked
  // handler that rejection is an UNHANDLED one — which is a process-level crash
  // under Node's default policy, not a test-only nuisance. The real error still
  // surfaces from the `await finished` below.
  finished.catch(() => {});
  // Registered BEFORE `turn/start` is sent: the first delta can arrive before
  // that request's own response does, and an unregistered thread drops frames.
  activeTurns.set(threadId, {
    acc,
    owner,
    settle: () => settle(),
    fail: (err) => fail(err),
    onDelta: typeof onDelta === 'function' ? onDelta : null,
  });

  const timer = setTimeout(() => {
    fail(codexError(CODEX_ERROR_CODES.timeout, `The Codex turn did not finish within ${Math.round(timeoutMs / 1000)}s.`));
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => fail(turnCancelledError());
  // An AbortSignal fires its 'abort' event exactly once; a listener added after
  // the fact never runs. An abort raised during `connect()`/`thread/start` has
  // to be honoured by re-reading the flag, or the turn streams for the whole
  // deadline and bills for an answer nobody is waiting for.
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  try {
    // Already aborted: `onAbort` has rejected `finished`, so awaiting it here
    // surfaces the cancellation WITHOUT dispatching a turn — no quota is spent,
    // and Stop does not have to wait out a `turn/start` response that would
    // only be thrown away. The `finally` below still runs the shared cleanup.
    if (signal?.aborted) await finished;
    // Raced the same way, but this one CAN leave a live turn behind: the
    // app-server may accept the turn just after the Stop won. `onAbandoned`
    // interrupts it with the id that late response carries, which the `finally`
    // below cannot do because `acc.turnId` was never set. The `activeTurns`
    // guard is what tells the two apart — the `finally` has already deleted the
    // entry by the time an abandoned response lands, whereas a response the
    // normal path is still reading finds the thread registered.
    if (requestedTier) {
      const effectiveModel = typeof started.model === 'string' ? started.model : model;
      const entry = speedCatalog.find((candidate) => candidate.id === effectiveModel);
      if (!codexAdvertisesSpeed(entry?.serviceTiers, speed)) {
        throw executionOptionsError('The selected app-server model does not advertise the requested speed.');
      }
      optionAttribution.model = effectiveModel;
    }
    const response = await raceCodexAbort(sendRequest(owner, CODEX_TURN_RPC.turnStart, {
      threadId,
      input: [{ type: 'text', text: prompt }],
      sandboxPolicy: { ...CODEX_TEXT_TURN_SANDBOX },
      approvalPolicy: CODEX_TEXT_THREAD_CONFIG.approvalPolicy,
      ...(model ? { model } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(speed ? { serviceTierForTurn: speed.request } : {}),
      ...(responseSchema ? { outputSchema: responseSchema } : {}),
    }, timeoutMs), signal, (late) => {
      if (activeTurns.has(threadId)) return;
      interruptCodexTurn(owner, threadId, typeof late?.turn?.id === 'string' ? late.turn.id : null);
    });
    const turnId = typeof response?.turn?.id === 'string' ? response.turn.id : null;
    if (turnId) acc.turnId = turnId;
    // A turn that completed before its own response was read leaves the
    // accumulator terminal with nobody to settle it.
    if (acc.status !== 'inProgress') settle();

    await finished;
    const result = finalizeCodexTurn(acc);
    if (result.error) {
      throw codexError(
        result.canceled ? CODEX_TURN_ERROR_CODES.turnInterrupted : CODEX_TURN_ERROR_CODES.turnFailed,
        result.error,
        { context: { category: result.category } },
      );
    }
    // The model Codex ACTUALLY ran, which is the thread's answer rather than the
    // request's — a caller that passed `null` still gets told what served it.
    const ranModel = typeof started.model === 'string' && started.model ? started.model : (model ?? null);
    return { ...result, model: ranModel, effort: resolvedEffort, effortClamped: clamped, clampReason: reason,
      ...(requestedTier ? { executionOptions: optionAttribution } : {}) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    // Delete BEFORE the interrupt: this is the flag a late `turn/start`
    // response reads to decide whether the turn it carries still has an owner.
    activeTurns.delete(threadId);
    releaseLease(lease, acc.status === 'inProgress' ? interruptCodexTurn(owner, threadId, acc.turnId) : null);
  }
}

/** Drop the scratch directory, draining one that is still being created. */
export async function removeTextTurnScratch() {
  // A scratch directory still being created would otherwise resolve after
  // shutdown and leave the directory behind for good.
  const pending = creatingTextTurnCwd
    ? await creatingTextTurnCwd.catch(() => null)
    : null;
  const scratch = textTurnCwd || pending;
  textTurnCwd = null;
  creatingTextTurnCwd = null;
  if (scratch) {
    await rm(scratch, { recursive: true, force: true })
      .catch((err) => console.error(`❌ Failed to remove the Codex text scratch directory: ${err.message}`));
  }
}

/**
 * Test-only: how many turns are still registered.
 *
 * A leaked entry is invisible from the outside — it neither fails a turn nor
 * throws — but it strands the accumulator and misroutes every later event for
 * that thread id, so the cancellation paths assert against it directly.
 */
export function __codexActiveTurnCount() {
  return activeTurns.size;
}

export function resetTextTurn() {
  activeTurns.clear();
  leases.clear();
  textTurnCwd = null;
  creatingTextTurnCwd = null;
}
