/**
 * Lightweight in-memory registry, token verification, revocation, and TTL
 * sweeper for FableLoom QR-hosted play sessions (#5383, #5660).
 *
 * Intentionally keeps minimal transitive imports (no voice, media, or loom
 * record services) so server boot (`server/index.js`, `backgroundPhase.js`)
 * can wire session revocation and expiry sweeps without loading FableLoom
 * playback or voice trees.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { FABLELOOM_RUNTIME_VERSION } from '../../lib/fableLoom/fableLoomPlayback.js';

// Active hosted sessions in memory (ephemeral, machine-local)
export const activeSessions = new Map();
const pendingCreations = new Set();
// Recently revoked operator session IDs (128-bit random, never reused); catches
// revocations that fired between authGate admission and createHostedSession entry.
const revokedOwnerSessions = new Set();
const MAX_REVOKED_OWNER_SESSIONS = 1024;
const recordRevokedOwner = (id) => {
  if (!id) return;
  revokedOwnerSessions.add(id);
  if (revokedOwnerSessions.size > MAX_REVOKED_OWNER_SESSIONS) {
    revokedOwnerSessions.delete(revokedOwnerSessions.values().next().value);
  }
};
let revocationGeneration = 0;

// Default session time-to-live: 30 minutes
export const DEFAULT_SESSION_TTL_MINUTES = 30;
export const MAX_SESSION_TTL_MINUTES = 180;

// How often the sweeper walks `activeSessions` looking for expired records.
// TTLs run 1-180 minutes and a machine hosts at most a handful of sessions at
// once, so one unref'd interval is cheaper than arming (and having to cancel)
// a per-session timeout.
export const HOSTED_SESSION_SWEEP_INTERVAL_MS = 60_000;

/** True once a session record is past its TTL. */
const isExpired = (session) => new Date(session.expiresAt).getTime() <= Date.now();

export function emitHosted(io, sessionId, event, payload) {
  if (!io) return;
  io.of('/fableloom-hosted').to(`session:${sessionId}`).emit(event, payload);
}

export function takePendingSpeech(session) {
  const pending = session?.pendingSpeech;
  if (!pending) return null;
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  session.pendingSpeech = null;
  return pending;
}

/**
 * Reserve an in-flight session creation so full or owner-scoped revocations
 * firing during async preflight block credential minting.
 */
export function beginHostedSessionCreation(ownerSessionId) {
  const generation = revocationGeneration;
  if (ownerSessionId && revokedOwnerSessions.has(ownerSessionId)) {
    return { revoked: true, isRevoked: () => true, finish: () => {} };
  }
  const pending = { ownerSessionId, revoked: false };
  pendingCreations.add(pending);
  return {
    revoked: false,
    isRevoked: () => generation !== revocationGeneration || pending.revoked,
    finish: () => { pendingCreations.delete(pending); },
  };
}

/** Sanitize session record for public/socket consumption (removes hashedToken and private handles) */
export function sanitizeHostedSession(session) {
  if (!session) return null;
  return {
    id: session.id,
    runtimeVersion: FABLELOOM_RUNTIME_VERSION,
    loomId: session.loomId,
    episodeId: session.episodeId,
    universeId: session.universeId || null,
    status: session.status,
    audioTarget: session.audioTarget,
    currentNodeId: session.currentNodeId,
    playbackPhase: session.playbackPhase,
    activeHoldIndex: session.activeHoldIndex,
    turnPhase: session.turnPhase,
    transcript: session.transcript || [],
    hasHostConnected: !!session.hostSocketId,
    hasAudienceConnected: !!session.audienceSocketId,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  };
}

/** Shared constant-time comparison against a session's stored token hash. */
function verifyHostedTokenAgainst(sessionId, token, hashField) {
  if (!sessionId || !token || typeof token !== 'string') return false;
  const session = activeSessions.get(sessionId);
  if (session?.status !== 'active') return false;
  if (isExpired(session)) {
    session.status = 'ended';
    return false;
  }
  const storedHash = session[hashField];
  if (!storedHash) return false;
  const candidateHash = createHash('sha256').update(token).digest('hex');
  const storedBuf = Buffer.from(storedHash, 'hex');
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  if (storedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(storedBuf, candidateBuf);
}

/**
 * Verify the AUDIENCE join token for a hosted session using constant-time
 * comparison. Does not grant the host role — see `verifyHostedHostToken`.
 */
export function verifyHostedToken(sessionId, token) {
  return verifyHostedTokenAgainst(sessionId, token, 'hashedToken');
}

/**
 * Verify the HOST token for a hosted session using constant-time comparison
 * (#8357). This token is distinct from the audience join token embedded in
 * the QR `joinUrl` — the audience token must never authorize `role: 'host'`.
 */
export function verifyHostedHostToken(sessionId, token) {
  return verifyHostedTokenAgainst(sessionId, token, 'hashedHostToken');
}

/**
 * Retrieve active session by ID.
 */
export function getHostedSession(sessionId) {
  if (!sessionId) return null;
  const session = activeSessions.get(sessionId);
  if (!session) return null;
  if (session.status === 'active' && isExpired(session)) {
    session.status = 'ended';
  }
  return sanitizeHostedSession(session);
}

/**
 * Internal session record retrieval for socket and service operations.
 *
 * Evaluates the TTL, so an expired record reads as absent even when nothing has
 * swept it yet — that is what stops a host reconnecting into the
 * `/fableloom-hosted` namespace minutes after its session should have died.
 */
export function _getInternalSession(sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session) return null;
  if (session.status === 'active' && isExpired(session)) {
    session.status = 'ended';
  }
  if (session.status !== 'active') return null;
  return session;
}

/**
 * End a hosted session, notify connected clients and close its room.
 */
export function endHostedSession(sessionId, { reason = 'ended', io } = {}) {
  const session = activeSessions.get(sessionId);
  if (!session) return { ok: true };

  session.status = 'ended';
  session.turnPhase = 'ended';
  activeSessions.delete(sessionId);

  takePendingSpeech(session);
  if (session.activeTurn?.abortController) {
    session.activeTurn.abortController.abort(reason);
    session.activeTurn = null;
  }

  if (io) {
    const room = io.of('/fableloom-hosted').to(`session:${sessionId}`);
    room.emit('hosted:session:ended', { sessionId, reason });
    // Keep any dashboard sockets sharing this client's transport connected.
    room.disconnectSockets(false);
  }

  return { ok: true };
}

/** Revoke hosted credentials and close any remaining hosted sockets. */
export function revokeAllHostedSessions({ reason = 'sessions_revoked', io } = {}) {
  revocationGeneration += 1;
  for (const pending of pendingCreations) pending.revoked = true;
  for (const id of [...activeSessions.keys()]) {
    endHostedSession(id, { reason, io });
  }
  if (io) io.of('/fableloom-hosted').disconnectSockets(true);
}

/** Revoke hosted sessions created by any of the revoked operator session IDs. */
export function revokeHostedSessionsByOwner(sessionIds, { reason = 'sessions_revoked', io } = {}) {
  const revoked = new Set(sessionIds);
  if (!revoked.size) return 0;
  for (const id of revoked) recordRevokedOwner(id);
  for (const pending of pendingCreations) {
    if (pending.ownerSessionId && revoked.has(pending.ownerSessionId)) pending.revoked = true;
  }
  let count = 0;
  for (const [id, session] of [...activeSessions.entries()]) {
    if (!session.ownerSessionId || !revoked.has(session.ownerSessionId)) continue;
    endHostedSession(id, { reason, io });
    count += 1;
  }
  return count;
}

let sweepTimer = null;
let sweepIo = null;

/**
 * Arm the expired-session sweeper.
 *
 * Expiry used to be evaluated only when something happened to look a session up,
 * and even then it just flipped `status` — so the normal end of a QR play
 * session (guest closes the tab, host navigates away) left the record, its node
 * history and its live `AbortController` resident for the process lifetime, and
 * the room never saw `hosted:session:ended`. The sweep reuses `endHostedSession`
 * so teardown stays in one place.
 */
export function startHostedSessionSweep({ intervalMs = HOSTED_SESSION_SWEEP_INTERVAL_MS, io = null } = {}) {
  sweepIo = io || sweepIo;
  if (sweepTimer) return sweepTimer;
  sweepTimer = setInterval(() => {
    // Timer callback — outside the request lifecycle, so an uncaught throw here
    // would take the process down instead of reaching error middleware.
    try {
      sweepExpiredHostedSessions();
    } catch (err) {
      console.error(`❌ FableLoom hosted-session sweep failed: ${err.message}`);
    }
  }, intervalMs);
  sweepTimer.unref?.();
  return sweepTimer;
}

/** Disarm the sweeper (graceful shutdown, tests). */
export function stopHostedSessionSweep() {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  sweepIo = null;
}

/**
 * Tear down every expired or already-ended session. Exported so a test (and a
 * future manual "clean up" action) can run one tick without waiting on wall time.
 */
export function sweepExpiredHostedSessions({ io = sweepIo } = {}) {
  const doomed = [];
  for (const [id, session] of activeSessions) {
    if (session.status !== 'active' || isExpired(session)) doomed.push(id);
  }
  for (const id of doomed) {
    endHostedSession(id, { reason: 'expired', io });
  }
  if (doomed.length) {
    console.log(`🧹 Swept ${doomed.length} expired FableLoom hosted session(s)`);
  }
  return doomed.length;
}

/**
 * Test helper to reset in-memory sessions between test runs.
 */
export function _resetHostedSessions() {
  stopHostedSessionSweep();
  for (const session of activeSessions.values()) {
    takePendingSpeech(session);
    if (session.activeTurn?.abortController) {
      session.activeTurn.abortController.abort('reset');
    }
  }
  activeSessions.clear();
  pendingCreations.clear();
  revokedOwnerSessions.clear();
}

registerShutdownHook('hostedSession:stop', stopHostedSessionSweep);
