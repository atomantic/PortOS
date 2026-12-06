/**
 * Live conversation gate, playback phase machine, and speech-acknowledgement
 * contract for FableLoom hosted play sessions (#5383, #13112).
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import {
  evaluateFableLoomLiveInput,
  resolvePlaybackPhaseAsset,
} from '../../lib/fableLoom/fableLoomPlayback.js';
import { getLoom } from './records.js';
import { publicNode } from './weave.js';
import {
  _getInternalSession,
  activeSessions,
  emitHosted,
  takePendingSpeech,
} from './hostedSessionRegistry.js';

// How long a dispatched narration may stay in `speaking` waiting for the
// designated output socket. Past this the pending transition is dropped — a
// missing completion is not a successful playback. Long enough for a spoken
// paragraph, short enough that a vanished client cannot hold the scene.
export const HOSTED_SPEECH_ACK_TIMEOUT_MS = 90_000;

/** Helper to derive initial playback phase for a node */
export function initialPhaseForNode(node) {
  if (!node) return 'ended';
  if (node.isEnding) return 'ended';
  if (node.playbackAssets?.entryVideoHistoryId) return 'entry';
  if (node.playbackAssets?.holdLoopVideoHistoryIds?.length) return 'hold';
  if (node.videoHistoryId) {
    return node.playbackMode === 'cut' ? 'entry' : 'hold';
  }
  return 'hold';
}

/**
 * Revalidate the live conversation gate at runtime.
 * Live voice interaction is permitted ONLY when:
 * 1. Node has audienceConnection === 'connected'
 * 2. Node playbackMode === 'decision'
 * 3. Playback phase is 'hold' (or active interaction window)
 * 4. Protagonist presence is offscreen (or not explicitly onscreen)
 * 5. Active hold asset is safe for live voice (no character dialogue / blocking SFX)
 */
export function revalidateLiveConversationGate({ session, node, asset }) {
  if (session?.status !== 'active') {
    return { allowed: false, reason: 'SESSION_INACTIVE' };
  }
  return evaluateFableLoomLiveInput({
    node,
    phase: session.playbackPhase,
    asset,
  });
}

/**
 * Start audience listening phase on the session.
 */
export async function startHostedListening(sessionId, { io } = {}) {
  const session = activeSessions.get(sessionId);
  if (session?.status !== 'active') {
    throw new ServerError('Session is not active', { status: 400, code: 'SESSION_INACTIVE' });
  }

  // `switchHostedEpisode` holds this while it's off awaiting the loom read
  // and readiness preflight. Without this gate a turn could start against the
  // OLD episode mid-switch, then commit and emit AFTER the new episode's
  // `hosted:session:sync` — mixing old-episode content into the new episode.
  if (session.switchingEpisode) {
    throw new ServerError('An episode switch is in progress', { status: 409, code: 'EPISODE_SWITCH_IN_PROGRESS' });
  }

  // Reserve admission before the loom read so simultaneous mic/text starts
  // cannot replace each other's active turn while their gate checks await.
  if (session.startingListening) {
    throw new ServerError('A turn is already starting', { status: 409, code: 'TURN_IN_PROGRESS' });
  }
  session.startingListening = true;
  try {
    const episodeId = session.episodeId;
    const switchGeneration = session.episodeSwitchGeneration;
    const loom = await getLoom(session.loomId);
    if (activeSessions.get(sessionId) !== session || session.status !== 'active') {
      throw new ServerError('Session is not active', { status: 400, code: 'SESSION_INACTIVE' });
    }
    if (session.switchingEpisode || session.episodeSwitchGeneration !== switchGeneration || session.episodeId !== episodeId) {
      throw new ServerError('Session changed while starting the listening turn', { status: 409, code: 'EPISODE_SWITCH_IN_PROGRESS' });
    }

    const episode = loom.episodes?.find((e) => e.id === episodeId) || null;
    const node = episode?.nodes?.find((n) => n.id === session.currentNodeId) || null;
    const asset = resolvePlaybackPhaseAsset({
      node,
      phase: session.playbackPhase,
      activeHoldIndex: session.activeHoldIndex,
    });

    const gate = revalidateLiveConversationGate({ session, node, asset });
    if (!gate.allowed) {
      throw new ServerError(`Live voice conversation is not permitted: ${gate.reason}`, {
        status: 409,
        code: gate.reason,
      });
    }

    if (session.turnPhase === 'speaking' || session.turnPhase === 'thinking') {
      throw new ServerError('A turn is already in progress', { status: 409, code: 'TURN_IN_PROGRESS' });
    }

    const turnId = randomUUID();
    session.turnPhase = 'listening';
    session.activeTurn = {
      id: turnId,
      abortController: new AbortController(),
      startedAt: Date.now(),
    };

    if (io) {
      io.of('/fableloom-hosted').to(`session:${sessionId}`).emit('hosted:turn:phase', {
        phase: 'listening',
        turnId,
      });
    }

    return { ok: true, turnId };
  } finally {
    session.startingListening = false;
  }
}

function designatedOutputSocketId(session) {
  if (!session) return null;
  return session.audioTarget === 'audience' ? session.audienceSocketId : session.hostSocketId;
}

// Drop a playback wait without committing its transition. `emit` is false when
// the caller is about to publish its own terminal phase (session end).
export function cancelPendingSpeech(session, sessionId, { io, reason, emit = true } = {}) {
  const pending = takePendingSpeech(session);
  if (!pending) return false;
  if (session.activeTurn?.id === pending.turnId) {
    session.activeTurn.abortController?.abort(reason);
    session.activeTurn = null;
  }
  if (!emit || session.status !== 'active' || session.turnPhase !== 'speaking') return true;
  session.turnPhase = 'idle';
  emitHosted(io, sessionId, 'hosted:turn:phase', { phase: 'idle', turnId: pending.turnId, reason });
  return true;
}

function expireHostedSpeech(sessionId, turnId, io) {
  const session = activeSessions.get(sessionId);
  if (!session || session.status !== 'active') return;
  const pending = session.pendingSpeech;
  if (!pending || pending.turnId !== turnId) return;
  // A switch or scene change already owns the outcome. Clearing here must not
  // publish a phase (or a transition) for a turn the room has left.
  if (session.switchingEpisode
    || session.episodeSwitchGeneration !== pending.episodeSwitchGeneration
    || session.sceneGeneration !== pending.sceneGeneration
    || session.currentNodeId !== pending.sourceNodeId) {
    takePendingSpeech(session);
    return;
  }
  cancelPendingSpeech(session, sessionId, { io, reason: 'speech_timeout' });
  console.log(`⏭️ Hosted speech ${turnId} timed out before playback completion`);
}

export function armPendingSpeech(session, sessionId, { io, turn, playResult, targetNode }) {
  const outputSocketId = designatedOutputSocketId(session);
  if (!outputSocketId) return false;
  const pending = {
    turnId: turn.id,
    target: session.audioTarget === 'audience' ? 'audience' : 'host',
    outputSocketId,
    episodeId: session.episodeId,
    episodeSwitchGeneration: session.episodeSwitchGeneration,
    sceneGeneration: session.sceneGeneration,
    sourceNodeId: session.currentNodeId,
    action: targetNode ? 'move' : 'stay',
    transitionId: targetNode ? playResult.transitionId : null,
    targetNodeId: targetNode?.id || null,
    timer: null,
  };
  pending.timer = setTimeout(() => {
    try {
      expireHostedSpeech(sessionId, pending.turnId, io);
    } catch (err) {
      console.error(`❌ Hosted speech timeout failed: ${err.message}`);
    }
  }, HOSTED_SPEECH_ACK_TIMEOUT_MS);
  pending.timer.unref?.();
  session.pendingSpeech = pending;
  turn.outputSocketId = outputSocketId;
  return true;
}

export function commitHostedMove(session, sessionId, { io, loom, targetNode, transitionId, turnId }) {
  session.currentNodeId = targetNode.id;
  session.playbackPhase = initialPhaseForNode(targetNode);
  session.activeHoldIndex = 0;
  session.sceneGeneration += 1;
  session.turnPhase = 'idle';
  session.activeTurn = null;
  emitHosted(io, sessionId, 'hosted:story:transition', {
    node: publicNode(targetNode, loom),
    transitionId,
    playbackPhase: session.playbackPhase,
  });
  // Clients leave `speaking` only on a phase frame. The transition alone left
  // the audience mic and the host banner stuck until a later session sync
  // (#17269), including an ending scene that never syncs again.
  emitHosted(io, sessionId, 'hosted:turn:phase', {
    phase: 'idle',
    ...(turnId ? { turnId } : {}),
  });
}

export function releaseHostedStay(session, sessionId, { io, turnId }) {
  session.turnPhase = 'listening';
  session.activeTurn = null;
  emitHosted(io, sessionId, 'hosted:turn:phase', { phase: 'listening', turnId });
}

function speechClaimStillCurrent(session, sessionId, claim) {
  return activeSessions.get(sessionId) === session
    && session.status === 'active'
    && !session.switchingEpisode
    && session.turnPhase === 'speaking'
    && session.activeTurn?.id === claim.turnId
    && !session.activeTurn.abortController.signal.aborted
    && session.episodeId === claim.episodeId
    && session.episodeSwitchGeneration === claim.episodeSwitchGeneration
    && session.sceneGeneration === claim.sceneGeneration
    && session.currentNodeId === claim.sourceNodeId;
}

/**
 * Finish or drop the narration that `processHostedUtterance` left in `speaking`.
 *
 * Only the designated output socket's current-turn `ended` commits, and only
 * after the session, episode, and scene generations still match the dispatch.
 * Anything else leaves the node where it was.
 */
export async function acknowledgeHostedSpeech(sessionId, {
  turnId,
  role,
  socketId,
  status,
  io,
} = {}) {
  const session = _getInternalSession(sessionId);
  const pending = session?.pendingSpeech;
  if (!session || !pending) return { accepted: false, reason: 'NO_PENDING_SPEECH' };
  if (pending.turnId !== turnId) return { accepted: false, reason: 'STALE_TURN' };
  if (role !== pending.target) return { accepted: false, reason: 'WRONG_ROLE' };
  if (!socketId || socketId !== pending.outputSocketId) return { accepted: false, reason: 'WRONG_SOCKET' };
  if (!speechClaimStillCurrent(session, sessionId, pending)) return { accepted: false, reason: 'STALE_TURN' };
  if (status !== 'ended' && status !== 'failed' && status !== 'aborted') {
    return { accepted: false, reason: 'INVALID_STATUS' };
  }

  if (status === 'ended' && pending.acknowledging) return { accepted: false, reason: 'ACKNOWLEDGEMENT_IN_PROGRESS' };
  // Keep the original deadline while the authoritative scene read is pending.
  // Its timeout invalidates this turn, so a delayed read cannot commit later.
  const claim = status === 'ended' ? pending : takePendingSpeech(session);
  if (status !== 'ended') {
    if (session.activeTurn?.id === claim.turnId) {
      session.activeTurn.abortController?.abort(status === 'failed' ? 'playback_failed' : 'playback_aborted');
      session.activeTurn = null;
    }
    if (session.turnPhase === 'speaking') {
      session.turnPhase = 'idle';
      emitHosted(io, sessionId, 'hosted:turn:phase', {
        phase: 'idle',
        turnId: claim.turnId,
        reason: status === 'failed' ? 'playback_failed' : 'playback_aborted',
      });
    }
    return { accepted: true, committed: false };
  }

  claim.acknowledging = true;
  try {
    const loom = await getLoom(session.loomId);
    if (!speechClaimStillCurrent(session, sessionId, claim)) {
      // The scene changed while this acknowledgement was being checked.
      // Release this speaking turn without changing a successor's state.
      if (activeSessions.get(sessionId) === session
        && session.status === 'active'
        && session.turnPhase === 'speaking'
        && session.activeTurn?.id === claim.turnId) {
        session.activeTurn.abortController?.abort('speech_superseded');
        session.activeTurn = null;
        session.turnPhase = 'idle';
        emitHosted(io, sessionId, 'hosted:turn:phase', {
          phase: 'idle',
          turnId: claim.turnId,
          reason: 'speech_superseded',
        });
      }
      return { accepted: false, committed: false, reason: 'STALE_TURN' };
    }
    if (claim.action !== 'move') {
      releaseHostedStay(session, sessionId, { io, turnId: claim.turnId });
      return { accepted: true, committed: true };
    }
    const episode = loom?.episodes?.find((item) => item.id === claim.episodeId) || null;
    const source = episode?.nodes?.find((node) => node.id === claim.sourceNodeId) || null;
    const transition = source?.transitions?.find((item) => item.id === claim.transitionId) || null;
    const targetNode = episode?.nodes?.find((node) => node.id === claim.targetNodeId) || null;
    if (!transition || transition.targetNodeId !== claim.targetNodeId || !targetNode) {
      session.activeTurn = null;
      session.turnPhase = 'idle';
      emitHosted(io, sessionId, 'hosted:turn:phase', {
        phase: 'idle',
        turnId: claim.turnId,
        reason: 'transition_unavailable',
      });
      return { accepted: true, committed: false, reason: 'TRANSITION_UNAVAILABLE' };
    }
    commitHostedMove(session, sessionId, {
      io,
      loom,
      targetNode,
      transitionId: claim.transitionId,
      turnId: claim.turnId,
    });
    return { accepted: true, committed: true };
  } catch (err) {
    if (speechClaimStillCurrent(session, sessionId, claim)) {
      session.activeTurn = null;
      session.turnPhase = 'idle';
      emitHosted(io, sessionId, 'hosted:turn:phase', {
        phase: 'idle',
        turnId: claim.turnId,
        reason: 'speech_commit_failed',
      });
    }
    console.error(`❌ Hosted speech commit failed: ${err?.message || err}`);
    return { accepted: false, committed: false, reason: 'COMMIT_FAILED' };
  } finally {
    if (session.pendingSpeech === claim) takePendingSpeech(session);
  }
}

/**
 * The designated output disconnected while its narration was still in flight.
 * A replacement socket must not inherit the wait: it never played this audio.
 */
export function releaseHostedSpeechOutput(sessionId, socketId, { io } = {}) {
  const session = activeSessions.get(sessionId);
  if (!session || session.status !== 'active' || !socketId) return { released: false };
  const pendingMatches = session.pendingSpeech?.outputSocketId === socketId;
  const claimedMatches = session.turnPhase === 'speaking' && session.activeTurn?.outputSocketId === socketId;
  if (!pendingMatches && !claimedMatches) return { released: false };
  if (pendingMatches) cancelPendingSpeech(session, sessionId, { io, reason: 'output_disconnected' });
  else if (session.activeTurn?.outputSocketId === socketId) {
    const turnId = session.activeTurn.id;
    session.activeTurn.abortController?.abort('output_disconnected');
    session.activeTurn = null;
    session.turnPhase = 'idle';
    emitHosted(io, sessionId, 'hosted:turn:phase', {
      phase: 'idle',
      turnId,
      reason: 'output_disconnected',
    });
  }
  return { released: true };
}

/**
 * Abort current in-flight turn.
 */
export function abortHostedTurn(sessionId, { reason = 'aborted', io } = {}) {
  const session = activeSessions.get(sessionId);
  if (!session) return { ok: true };

  const turnId = session.pendingSpeech?.turnId || session.activeTurn?.id || null;
  takePendingSpeech(session);
  if (session.activeTurn?.abortController) {
    session.activeTurn.abortController.abort(reason);
    session.activeTurn = null;
  }
  session.turnPhase = 'idle';

  if (io) {
    io.of('/fableloom-hosted').to(`session:${sessionId}`).emit('hosted:turn:phase', {
      phase: 'idle',
      reason,
      ...(turnId ? { turnId } : {}),
    });
  }
  return { ok: true };
}
