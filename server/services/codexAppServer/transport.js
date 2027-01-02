/**
 * JSON-RPC-over-stdio transport to `codex app-server`: child lifecycle,
 * handshake, framing, and request/notification plumbing.
 *
 * Nothing starts at boot: the child is spawned lazily, on an explicit request.
 * Every wait is bounded and settles once, and writes are serialized onto one
 * tail promise because newline-delimited framing cannot tolerate interleaving.
 *
 * This module knows nothing about accounts or turns. Its owner (the
 * `codexAppServer.js` facade) registers an inbound-notification handler and a
 * connection-lost handler, which keeps account and turn state out of here.
 */
import { spawn } from '../../lib/childProcess.js';
import { killProcessTree, prepareWindowsSafeSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createLineReader } from '../../lib/streamLines.js';
import { cliProbeEnv, findCommandOnPath } from '../../lib/processEnv.js';
import {
  CODEX_APP_SERVER_ARGS,
  CODEX_APP_SERVER_COMMAND,
  CODEX_ERROR_CODES,
  CODEX_RPC,
  isCodexAuthError,
  parseCodexRuntimeVersion,
  redactCodexMessage,
  redactCodexPayload,
} from '../../lib/codexAccount.js';

/** The app-server answers a local read in milliseconds; a text turn retries its start once when this runs out. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Cold start pays for process launch and config load, so it gets more room. */
const HANDSHAKE_TIMEOUT_MS = 20_000;

const CLIENT_INFO = Object.freeze({ name: 'PortOS', title: 'PortOS', version: '1' });

/** The live connection, or `null` when nothing is running. */
let connection = null;
/** Coalesces concurrent connects so one page load cannot spawn two children. */
let connecting = null;
/** The handshake limit of the connect in flight. */
let connectingTimeoutMs = 0;
/** Every child not yet torn down (live, handshaking or private), so shutdown reaps them all. */
const targets = new Set();
/** Set by `stopTransport`, so a handshake that lands mid-shutdown is dropped. */
let stopped = false;

let onNotification = () => {};
let onConnectionLost = () => {};

/** Register the sink for server notifications (frames with a method and no id). */
export const setNotificationHandler = (fn) => { onNotification = fn; };
/** Register what runs when any connection is lost: `(error, target, wasLive)`. */
export const setConnectionLostHandler = (fn) => { onConnectionLost = fn; };

export const codexError = (code, message, options = {}) => new ServerError(message, {
  status: options.status ?? 502,
  code,
  context: options.context ?? {},
});

/**
 * Where the `codex` binary is, or `null` when it is not on PortOS's PATH.
 *
 * A synchronous PATH walk, not a spawn — this is the gate that keeps a
 * runtime-missing host from launching a child that can only fail with ENOENT.
 */
export const resolveCodexBinary = (env) => findCommandOnPath(CODEX_APP_SERVER_COMMAND, { env });

/**
 * Fail every in-flight request and drop the connection.
 *
 * Called from the child's `exit`/`error` handlers and from `stop()`. Each
 * pending entry is removed from the map BEFORE it is settled, so a rejection
 * handler that immediately retries cannot see the same id twice.
 */
const teardown = (target, error) => {
  if (!target) return;
  const pendingEntries = [...target.pending.values()];
  target.pending.clear();
  target.closed = true;
  for (const entry of pendingEntries) {
    // Clearing matters more now that turns exist: a request deadline can be the
    // full 5-minute turn timeout, and an unfired timer for an already-rejected
    // request keeps a callback armed for the rest of that window.
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  targets.delete(target);
  // A turn whose `turn/start` already answered has no pending request to reject,
  // so losing the child would otherwise leave it waiting on a notification that
  // can never arrive. The handler gets the lost target and whether it was the
  // LIVE one: a stale or private child's exit must not end work that belongs to
  // another connection.
  const wasLive = connection === target;
  if (wasLive) connection = null;
  onConnectionLost(error, target, wasLive);
};

/** Reject the target and terminate its child unless it already stopped. */
const MAX_FRAME_CHARS = 64 << 20; // 64 MiB

export const stopTarget = (target, error) => {
  if (!target || target.closed) return;
  teardown(target, error);
  if (target.child.killed) return;
  try {
    // Not `child.kill()`: on Windows the child is the `cmd.exe /c` shim wrapper
    // (see `openConnection`), and signalling it leaves the real codex process
    // orphaned — still holding the JSON-RPC pipes PortOS just gave up on.
    killProcessTree(target.child, 'SIGTERM');
  } catch (err) {
    console.error(`❌ Failed to stop Codex app-server: ${err.message}`);
  }
};

/** One decoded stdout line. Malformed input is logged and dropped, never thrown. */
const handleFrame = (target, line) => {
  const text = line.trim();
  if (text === '') return;
  let frame = null;
  try {
    frame = JSON.parse(text);
  } catch {
    console.error(`❌ Codex app-server sent a frame PortOS could not parse (${text.length} chars)`);
    return;
  }
  if (!frame || typeof frame !== 'object') return;
  if (frame.id === undefined || frame.id === null) {
    if (typeof frame.method === 'string') onNotification(frame.method, frame.params);
    return;
  }
  const entry = target.pending.get(frame.id);
  if (!entry) return; // A late answer to a request that already timed out.
  target.pending.delete(frame.id);
  clearTimeout(entry.timer);
  if (frame.error) {
    // Scrubbed, not raw: this message is logged AND returned to the browser by
    // the `/codex/*` routes, and an upstream failure can quote the credential
    // that failed ("access_token=… expired").
    const message = redactCodexMessage(frame.error?.message) ?? 'Codex app-server returned an error';
    const rpcError = codexError(
      isCodexAuthError(frame.error) ? CODEX_ERROR_CODES.authRevoked : CODEX_ERROR_CODES.protocol,
      message,
      { context: { method: entry.method, error: redactCodexPayload(frame.error) } },
    );
    entry.reject(rpcError);
    return;
  }
  entry.resolve(frame.result ?? null);
};

/**
 * Write one JSON-RPC frame, chained onto the connection's write tail.
 *
 * The tail is what makes concurrent callers safe: `stdin.write` can return
 * false mid-frame, and two unchained writers would interleave halves of two
 * JSON lines into one unparseable stream.
 */
const writeFrame = (target, frame) => {
  const write = target.writeTail.then(() => new Promise((resolve, reject) => {
    if (target.closed || target.child.stdin.destroyed) {
      reject(codexError(CODEX_ERROR_CODES.exited, 'The Codex app-server is no longer running.'));
      return;
    }
    target.child.stdin.write(`${JSON.stringify(frame)}\n`, (err) => (err ? reject(err) : resolve()));
  }));
  // Keep the queue usable after failure while preserving this caller's error.
  target.writeTail = write.catch(() => {});
  return write;
};

/** A JSON-RPC request with its own deadline. Settles exactly once. */
export const sendRequest = (target, method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) => new Promise((resolve, reject) => {
  const id = target.nextId++;
  const timer = setTimeout(() => {
    if (!target.pending.delete(id)) return;
    reject(codexError(CODEX_ERROR_CODES.timeout, `Codex app-server did not answer ${method} within ${Math.round(timeoutMs / 1000)}s.`));
  }, timeoutMs);
  timer.unref?.();
  target.pending.set(id, { method, resolve, reject, timer });
  writeFrame(target, { jsonrpc: '2.0', id, method, params }).catch((err) => {
    if (!target.pending.delete(id)) return;
    clearTimeout(timer);
    reject(err);
  });
});

/** A JSON-RPC notification — fire and forget, but still serialized. */
export const sendNotification = (target, method, params = {}) =>
  writeFrame(target, { jsonrpc: '2.0', method, params });

/**
 * Spawn the app-server and complete the handshake, or throw a typed error.
 *
 * `spawn` can throw synchronously and the child can die before the handshake
 * answers; both are caught here because this runs outside the Express request
 * lifecycle, where an unhandled rejection from a process event kills the node.
 */
const openConnection = async (handshakeTimeoutMs, onSpawn = null) => {
  const env = cliProbeEnv({ command: CODEX_APP_SERVER_COMMAND });
  const binary = resolveCodexBinary(env);
  if (!binary) {
    throw codexError(
      CODEX_ERROR_CODES.runtimeMissing,
      'The Codex CLI is not installed, so PortOS cannot check the ChatGPT account.',
      { status: 409 },
    );
  }

  // `codex` installs as a `codex.cmd` npm shim on Windows, which `spawn()`
  // refuses under `shell: false` — "spawn EINVAL", so every account read and
  // ChatGPT sign-in failed there (#5838). The canonical wrap (see
  // `prepareWindowsSafeSpawn` for why, and #1865) is a no-op off Windows and
  // for a native `codex.exe`; this spawner was the last site bypassing it.
  const { command, args } = prepareWindowsSafeSpawn(binary, [...CODEX_APP_SERVER_ARGS], undefined, env);

  let child = null;
  try {
    // Fixed argv, Codex auth env, no shell — nothing from a request or a stored
    // provider record reaches this command line.
    child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    throw codexError(CODEX_ERROR_CODES.startFailed, `Codex app-server failed to start: ${err.message}`);
  }

  const target = { child, pending: new Map(), nextId: 1, writeTail: Promise.resolve(), closed: false };
  // A reply can legitimately be several MiB (`thread/list`); a cut-up frame can never parse, so overflow tears the connection down instead of letting each pending request wait out its timer.
  const reader = createLineReader((line) => handleFrame(target, line), {
    maxCarry: MAX_FRAME_CHARS,
    onOverflow: (length) => stopTarget(target, codexError(
      CODEX_ERROR_CODES.protocol,
      `Codex app-server sent a reply over ${MAX_FRAME_CHARS / (1 << 20)} MiB (${length} chars without a line break).`,
    )),
  });
  child.stdout?.on('data', reader.push);
  // stderr is Codex's own diagnostics. Never forwarded to a client and never
  // parsed — the protocol answer is the only thing PortOS acts on.
  child.stderr?.on('data', () => {});
  child.stdin?.on('error', (err) => console.error(`❌ Codex app-server stdin: ${err.message}`));
  child.on('error', (err) => {
    teardown(target, codexError(CODEX_ERROR_CODES.startFailed, `Codex app-server failed to start: ${err.message}`));
  });
  child.on('exit', (code, signal) => {
    reader.flush();
    teardown(target, codexError(
      CODEX_ERROR_CODES.exited,
      `The Codex app-server exited (${signal ? `signal ${signal}` : `code ${code}`}).`,
    ));
  });

  targets.add(target);
  onSpawn?.(target);
  try {
    const initialized = await sendRequest(target, CODEX_RPC.initialize, { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true, requestAttestation: false } }, handshakeTimeoutMs);
    target.runtimeVersion = parseCodexRuntimeVersion(initialized?.userAgent);
    await sendNotification(target, CODEX_RPC.initialized, {});
    console.log('🔌 Codex app-server connected');
    return target;
  } catch (err) {
    // A handshake timeout/rejection happens before `connect()` can publish the
    // target in `connection`; clean up here so the child cannot become an
    // orphan that later account checks cannot see or stop.
    stopTarget(target, err);
    throw err;
  }
};

// Checked before `openConnection()` so a call after shutdown never spawns a
// child that the then-finished shutdown hook cannot reap.
const assertNotStopped = () => {
  if (stopped) throw codexError(CODEX_ERROR_CODES.exited, 'PortOS is shutting down the Codex app-server.');
};

/**
 * A handshaken child that is never published as the shared connection. The
 * caller owns it and must `stopTarget` it. `onSpawn` hands it over before the
 * handshake, so the caller can stop a child that has not answered yet.
 */
export const connectPrivate = async (handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS, onSpawn = null) => {
  assertNotStopped();
  return openConnection(handshakeTimeoutMs, onSpawn);
};

/** The live connection, opening one if needed. One connect in flight at a time. */
export const connect = async (handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS) => {
  assertNotStopped();
  if (connection && !connection.closed) return connection;
  // A caller that allows more time must not inherit a shorter handshake's limit.
  if (connecting && connectingTimeoutMs < handshakeTimeoutMs) {
    const since = Date.now();
    await connecting.catch(() => {});
    // The wait comes out of this caller's limit, which may be a deadline.
    return connect(Math.max(1, handshakeTimeoutMs - (Date.now() - since)));
  }
  if (!connecting) {
    connectingTimeoutMs = handshakeTimeoutMs;
    connecting = openConnection(handshakeTimeoutMs)
      .then((target) => {
        // Shutdown may have run while this handshake was in flight. Publishing
        // now would leave a dead handle behind that the next call would replace
        // with a fresh child — after the graceful-shutdown hook already ran.
        if (stopped) {
          stopTarget(target, codexError(CODEX_ERROR_CODES.exited, 'PortOS shut down the Codex app-server.'));
          throw codexError(CODEX_ERROR_CODES.exited, 'PortOS is shutting down the Codex app-server.');
        }
        connection = target;
        return target;
      })
      .finally(() => { connecting = null; });
  }
  return connecting;
};

/** A request against a fresh-or-existing connection. */
export const call = async (method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) =>
  sendRequest(await connect(), method, params, timeoutMs);

/**
 * Stop the child. `stopped` is set FIRST and never cleared: `connect()` checks it
 * before publishing a handshake that finished mid-shutdown, so a late resolve
 * cannot leave a live `connection` behind for the next call to reuse.
 *
 * Every child goes down synchronously. `teardown` reports whether the dying
 * target was the live one by comparing it to `connection`, so `connection` must
 * still point at it here.
 */
export function stopTransport() {
  stopped = true;
  for (const target of [...targets]) {
    stopTarget(target, codexError(CODEX_ERROR_CODES.exited, 'PortOS is shutting down the Codex app-server.'));
    console.log('🔌 Codex app-server stopped');
  }
  connection = null;
}

export function resetTransport() {
  connection = null;
  connecting = null;
  targets.clear();
  stopped = false;
}
