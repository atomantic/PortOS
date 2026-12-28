/**
 * FableLoom scoped QR-hosted sessions with half-duplex protagonist voice (#5383).
 *
 * Public facade over:
 * - `hostedSessionRegistry.js`: in-memory session map, token hashing/verification,
 *   revocation hooks, and TTL sweep (lightweight leaf imported by server boot).
 * - `hostedSessionPlayback.js`: live voice gate, playback phase machine, and
 *   speech-acknowledgement contract (#13112).
 * - `hostedSessionUtterance.js`: STT -> LLM -> TTS audience turn pipeline.
 *
 * Owns readiness preflight, session creation, state updates, and episode switching.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { getNetworkExposureStatus, isLoopbackHost } from '../../lib/networkExposure.js';
import { PORTS } from '../../lib/ports.js';
import { getVoiceConfig } from '../voice/config.js';
import { resolveCharacterVoice } from '../voice/profiles.js';
import {
  FABLELOOM_AUDIO_TARGETS,
  evaluateFableLoomLiveInput,
  resolvePlaybackPhaseAsset,
} from '../../lib/fableLoom/fableLoomPlayback.js';
import {
  findEpisode,
  getLoom,
} from './records.js';
import {
  resolvePlayRoute,
} from './weave.js';
import { findLoomUniverse, findLoomUniverseId } from './linkedRecords.js';
import { initialPlaybackPhase } from '../../lib/fableLoom/fableLoomClips.js';
import {
  activeSessions, beginHostedSessionCreation, DEFAULT_SESSION_TTL_MINUTES,
  endHostedSession, MAX_SESSION_TTL_MINUTES, sanitizeHostedSession,
} from './hostedSessionRegistry.js';
import { abortHostedTurn, cancelPendingSpeech } from './hostedSessionPlayback.js';
import { protagonistVoiceCharacter } from './hostedSessionUtterance.js';

export {
  DEFAULT_SESSION_TTL_MINUTES, HOSTED_SESSION_SWEEP_INTERVAL_MS, MAX_SESSION_TTL_MINUTES,
  _getInternalSession, _resetHostedSessions, endHostedSession,
  revokeAllHostedSessions, revokeHostedSessionsByOwner, sanitizeHostedSession,
  startHostedSessionSweep, stopHostedSessionSweep, sweepExpiredHostedSessions,
  verifyHostedHostToken, verifyHostedToken,
} from './hostedSessionRegistry.js';
export {
  HOSTED_SPEECH_ACK_TIMEOUT_MS, abortHostedTurn, acknowledgeHostedSpeech,
  releaseHostedSpeechOutput, revalidateLiveConversationGate,
  startHostedListening,
} from './hostedSessionPlayback.js';
export { processHostedUtterance } from './hostedSessionUtterance.js';

/**
 * Check readiness & HTTPS posture for starting a hosted play session.
 */
export async function checkHostedSessionReadiness({ loomId, episodeId, loom: customLoom, episode: customEpisode } = {}) {
  const loom = customLoom || (loomId ? await getLoom(loomId) : null);
  if (!loom) {
    throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  }
  const episode = customEpisode || (loom.episodes?.find((e) => e.id === episodeId) || null);
  if (!episode) {
    throw new ServerError('Episode not found', { status: 404, code: 'NOT_FOUND' });
  }

  const warnings = [];
  const errors = [];

  // 1. HTTPS & Network Exposure check
  const netStatus = getNetworkExposureStatus();
  const joinHost = netStatus.cert?.tailscaleHost
    || (netStatus.bind?.host && !isLoopbackHost(netStatus.bind.host) && netStatus.bind.host !== '0.0.0.0' ? netStatus.bind.host : null)
    || 'localhost';
  const joinPort = netStatus.bind?.port || PORTS.API;
  const isHttps = netStatus.scheme === 'https';
  const httpsUrl = isHttps
    ? `https://${joinHost}${joinPort === 443 ? '' : `:${joinPort}`}`
    : `http://${joinHost}${joinPort === 80 ? '' : `:${joinPort}`}`;

  if (!isHttps) {
    errors.push('HTTPS is required for mobile device QR microphone join. Enable HTTPS in Dev Tools → Instances → Connection settings → Network first.');
  }

  // 2. Host / Story Graph check
  const startNode = episode.nodes?.find((n) => n.id === episode.startNodeId) || null;
  if (!startNode) {
    errors.push('Episode does not have a valid start scene configured.');
  }

  // 3. Voice configuration check
  if (!await getVoiceConfig().catch(() => null)) {
    warnings.push('Voice configuration not initialized; using defaults.');
  }

  // 4. TTS & Character Voice check
  let ttsReady = true;
  let resolvedVoice = null;
  try {
    const universe = await findLoomUniverse(loom);
    const protagonistChar = protagonistVoiceCharacter(loom, universe, startNode);
    if (protagonistChar) {
      resolvedVoice = await resolveCharacterVoice({
        universeId: universe.id,
        characterId: protagonistChar.id,
        characterVoiceId: protagonistChar.voiceId,
        route: 'interactive',
      }).catch(() => null);
      if (resolvedVoice?.degraded && resolvedVoice?.warning) {
        warnings.push(resolvedVoice.warning);
      }
    }
  } catch (err) {
    ttsReady = false;
    warnings.push(`Voice resolution warning: ${err?.message || err}`);
  }

  // 5. Playback check. The audience speaks over the hold loop, also when the scene opens on its main clip.
  const holdSafe = evaluateFableLoomLiveInput({
    node: startNode,
    phase: 'hold',
    asset: resolvePlaybackPhaseAsset({ node: startNode, phase: 'hold' }),
    participationMode: loom.participationMode,
  }).reason !== 'HOLD_ASSET_OCCUPIED_BY_DIALOGUE';
  if (!holdSafe) {
    warnings.push('The opening hold loop has speech or loud sound, so live voice stays off while it plays.');
  }

  // An audience token authorizes story participation, never a host harness.
  // Keep authored narration available even if the configured narrator is unsafe.
  const llm = await resolvePlayRoute(loom, { callerPolicy: 'direct-api' })
    .then(() => ({ ok: true }))
    .catch(err => ({ ok: false, error: err.message, code: err.code || 'NO_PROVIDER' }));
  if (!llm.ok) warnings.push(`AI narrator unavailable; using authored narration: ${llm.error}`);

  const checks = {
    https: { ok: isHttps, ...(isHttps ? {} : { error: 'HTTPS required' }) },
    host: { ok: !!startNode, ...(startNode ? {} : { error: 'Missing start scene' }) },
    llm,
    tts: { ok: ttsReady, voice: resolvedVoice?.voiceId || 'default' },
    playback: { ok: holdSafe },
  };

  const ready = errors.length === 0;

  return {
    ready,
    https: {
      enabled: isHttps,
      host: joinHost,
      port: joinPort,
      url: httpsUrl,
    },
    checks,
    warnings,
    errors,
  };
}

/**
 * Create an explicit hosted play session.
 */
export async function createHostedSession(loomId, episodeId, {
  audioTarget = 'host',
  startNodeId,
  ttlMinutes = DEFAULT_SESSION_TTL_MINUTES,
  baseUrl,
  ownerSessionId = null,
} = {}) {
  const creation = beginHostedSessionCreation(ownerSessionId);
  if (creation.revoked) {
    throw new ServerError('PortOS sessions were revoked while preparing hosted play', {
      status: 409,
      code: 'HOSTED_SESSION_REVOKED',
    });
  }
  try {
    const loom = await getLoom(loomId);
    if (!loom) {
      throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
    }
    const episode = loom.episodes?.find((e) => e.id === episodeId) || null;
    if (!episode) {
      throw new ServerError('Episode not found', { status: 404, code: 'NOT_FOUND' });
    }

    // Run preflight readiness
    const preflight = await checkHostedSessionReadiness({ loomId, episodeId, loom, episode });
    const universeId = await findLoomUniverseId(loom);
    // Preflight awaits disk and network state. A request admitted before a
    // full or targeted revocation must not mint credentials after it.
    if (creation.isRevoked()) {
      throw new ServerError('PortOS sessions were revoked while preparing hosted play', {
        status: 409,
        code: 'HOSTED_SESSION_REVOKED',
      });
    }
    if (!preflight.ready) {
      throw new ServerError(`Hosted session preflight failed: ${preflight.errors.join('; ')}`, {
        status: 412,
        code: 'HOSTED_SESSION_PREFLIGHT_FAILED',
        context: preflight,
      });
    }

    const startNode = episode.nodes?.find((n) => n.id === (startNodeId || episode.startNodeId)) || null;
    if (!startNode) {
      throw new ServerError('Start scene not found', { status: 400, code: 'INVALID_START_NODE' });
    }

    const sessionId = randomUUID();
    // Generate 256-bit cryptographically secure tokens. The audience (QR/join
    // link) token and the host token are DISTINCT secrets — the audience token
    // must never grant `role: 'host'` (#8357), so each is hashed and verified
    // independently.
    const token = randomBytes(32).toString('hex');
    const hashedToken = createHash('sha256').update(token).digest('hex');
    const hostToken = randomBytes(32).toString('hex');
    const hashedHostToken = createHash('sha256').update(hostToken).digest('hex');

    const boundedTtl = Math.max(1, Math.min(MAX_SESSION_TTL_MINUTES, Number.isInteger(ttlMinutes) ? ttlMinutes : DEFAULT_SESSION_TTL_MINUTES));
    const now = new Date();
    const expiresAt = new Date(now.getTime() + boundedTtl * 60 * 1000).toISOString();

    const rootBaseUrl = baseUrl || preflight.https.url;
    // Fragment-based QR URL: #session=...&token=... — carries ONLY the audience
    // token. The host token is returned in the create response and never
    // appears here.
    const joinUrl = `${rootBaseUrl}/fableloom/join#session=${sessionId}&token=${token}`;

    const session = {
      id: sessionId,
      loomId,
      episodeId,
      universeId,
      ownerSessionId,
      hashedToken,
      hashedHostToken,
      status: 'active',
      audioTarget: FABLELOOM_AUDIO_TARGETS.includes(audioTarget) ? audioTarget : 'host',
      currentNodeId: startNode.id,
      playbackPhase: initialPlaybackPhase(startNode),
      activeHoldIndex: 0,
      turnPhase: 'idle',
      transcript: [{
        id: randomUUID(),
        role: 'narrator',
        text: startNode.prose || startNode.title || '',
        timestamp: now.toISOString(),
      }],
      recentTts: [],
      hostSocketId: null,
      audienceSocketId: null,
      activeTurn: null,
      pendingSpeech: null,
      sceneGeneration: 0,
      switchingEpisode: false,
      episodeSwitchGeneration: 0,
      createdAt: now.toISOString(),
      expiresAt,
    };

    activeSessions.set(sessionId, session);

    return {
      session: sanitizeHostedSession(session),
      token, // audience token — returned ONLY once to session creator; also embedded in joinUrl
      hostToken, // host token — returned ONLY once to session creator; NEVER embedded in joinUrl
      joinUrl,
      preflight,
    };
  } finally {
    creation.finish();
  }
}

/**
 * Update hosted session state (e.g. audio target, playback phase, current node).
 *
 * `currentNodeId` is validated against the session's CURRENT `episodeId` (only
 * when it actually changes — a phase/hold-index-only update skips the lookup).
 * Without this, a client that drifted from the server's episode (the host
 * advanced an episode without the server learning about it, #8112) would push
 * a node id that belongs to a different episode's graph; the audience's next
 * turn then resolves `findNode` against the WRONG episode, throws "Scene not
 * found", and silently falls back to canned narration with no visible error.
 * Rejecting here fails loudly instead, so a future client bug can't degrade
 * the same way in silence.
 */
export async function updateHostedSession(sessionId, patch = {}, { io } = {}) {
  const session = activeSessions.get(sessionId);
  if (session?.status !== 'active') {
    throw new ServerError('Hosted session not found or ended', { status: 404, code: 'SESSION_NOT_FOUND' });
  }

  // A `switchHostedEpisode` in flight is about to overwrite currentNodeId /
  // playbackPhase / activeHoldIndex with the NEW episode's values anyway. The
  // client's playback-sync effect fires on the very next React commit — well
  // before the switch's async loom-read/preflight work resolves server-side
  // — so a `currentNodeId` racing in during that window legitimately belonged
  // to the OLD episode a moment ago. Treat it as stale and no-op rather than
  // reject it as a `NODE_NOT_IN_EPISODE` bug (#8112).
  if (session.switchingEpisode) {
    return sanitizeHostedSession(session);
  }

  if (patch.currentNodeId && patch.currentNodeId !== session.currentNodeId) {
    const switchGeneration = session.episodeSwitchGeneration;
    const loom = await getLoom(session.loomId);
    if (activeSessions.get(sessionId) !== session || session.status !== 'active') {
      throw new ServerError('Hosted session not found or ended', { status: 404, code: 'SESSION_NOT_FOUND' });
    }
    if (session.switchingEpisode || session.episodeSwitchGeneration !== switchGeneration) {
      return sanitizeHostedSession(session);
    }
    const episode = loom?.episodes?.find((e) => e.id === session.episodeId) || null;
    const nodeBelongsToEpisode = !!episode?.nodes?.some((n) => n.id === patch.currentNodeId);
    if (!nodeBelongsToEpisode) {
      throw new ServerError('currentNodeId does not belong to the hosted session\'s current episode', {
        status: 400,
        code: 'NODE_NOT_IN_EPISODE',
      });
    }
    if (patch.currentNodeId !== session.currentNodeId) {
      session.currentNodeId = patch.currentNodeId;
      session.sceneGeneration += 1;
      // The turn belongs to the scene the host just left, including any
      // provider work still in progress and any speech already dispatched.
      if (session.turnPhase !== 'idle') abortHostedTurn(sessionId, { io, reason: 'node_changed' });
    }
  }
  if (patch.audioTarget && FABLELOOM_AUDIO_TARGETS.includes(patch.audioTarget)) {
    session.audioTarget = patch.audioTarget;
  }
  if (patch.playbackPhase) {
    session.playbackPhase = patch.playbackPhase;
  }
  if (Number.isInteger(patch.activeHoldIndex)) {
    session.activeHoldIndex = patch.activeHoldIndex;
  }

  const sanitized = sanitizeHostedSession(session);
  if (io) {
    io.of('/fableloom-hosted').to(`session:${sessionId}`).emit('hosted:session:sync', sanitized);
  }
  return sanitized;
}

/**
 * Re-bind a hosted session to a different episode of the same loom, so the
 * audience's phone stays connected across an episode transition instead of
 * being silently stranded on the old episode's graph (#8112).
 *
 * Aborts any in-flight turn against the OLD episode first (a turn that
 * resolves mid-switch must not land narration/a transition against the new
 * one), re-runs the same readiness preflight `createHostedSession` requires,
 * and — on failure — ends the session outright via `endHostedSession` rather
 * than leaving it half-bound to an episode that can't play. Resets
 * `currentNodeId` to the new episode's opening node and clears the
 * transcript/turnPhase so the audience view starts clean.
 */
export async function switchHostedEpisode(sessionId, episodeId, { io } = {}) {
  const session = activeSessions.get(sessionId);
  if (session?.status !== 'active') {
    throw new ServerError('Hosted session not found or ended', { status: 404, code: 'SESSION_NOT_FOUND' });
  }

  // Serializes switches — without it, two overlapping calls (a host
  // double-clicking "Next Episode" before the first one's async work
  // resolves) could race and let the EARLIER request commit last, rebinding
  // the session to an episode the UI has already left.
  if (session.switchingEpisode) {
    throw new ServerError('An episode switch is already in progress', { status: 409, code: 'EPISODE_SWITCH_IN_PROGRESS' });
  }

  // Abort BEFORE the first await: a turn already in flight against the OLD
  // episode must not be able to resolve and commit narration/a transition
  // while this function is off awaiting the loom read below. Clear the speech
  // wait in the same turn so its timer cannot emit that transition later.
  cancelPendingSpeech(session, sessionId, { io, reason: 'episode_switch' });
  if (session.activeTurn?.abortController) {
    session.activeTurn.abortController.abort('episode_switch');
    session.activeTurn = null;
  }
  session.sceneGeneration += 1;
  // Blocks `startHostedListening` from starting a NEW turn for the rest of
  // this function — without it, a turn that starts during the awaits below
  // would run against the OLD episode and could commit/emit AFTER this
  // switch's `hosted:session:sync`, mixing old-episode content into the new
  // episode. Always cleared in `finally`, including on every early return.
  session.switchingEpisode = true;
  session.episodeSwitchGeneration += 1;

  // Re-checked after every await below — a host "end", DELETE /sessions/:id,
  // or the TTL sweep can tear this session down while we're off reading the
  // loom or running preflight. Without this a switch that loses that race
  // would resurrect a deleted session's state and emit `hosted:session:sync`
  // AFTER the room already saw the terminal `hosted:session:ended`.
  const isLive = () => activeSessions.get(sessionId) === session && session.status === 'active';

  try {
    const loom = await getLoom(session.loomId);
    if (!isLive()) return { ok: false, ended: true, reason: 'session_ended' };
    if (!loom) {
      throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
    }
    const episode = findEpisode(loom, episodeId);

    const preflight = await checkHostedSessionReadiness({ loomId: session.loomId, episodeId, loom, episode });
    if (!isLive()) return { ok: false, ended: true, reason: 'session_ended' };
    const startNode = preflight.ready
      ? episode.nodes?.find((n) => n.id === episode.startNodeId) || null
      : null;
    if (!preflight.ready || !startNode) {
      endHostedSession(sessionId, { reason: 'episode_not_ready', io });
      return { ok: false, ended: true, reason: 'episode_not_ready', preflight };
    }

    return commitHostedEpisodeSwitch(session, sessionId, episodeId, startNode, { io });
  } finally {
    session.switchingEpisode = false;
  }
}

function commitHostedEpisodeSwitch(session, sessionId, episodeId, startNode, { io }) {
  const now = new Date();
  session.episodeId = episodeId;
  session.currentNodeId = startNode.id;
  session.playbackPhase = initialPlaybackPhase(startNode);
  session.activeHoldIndex = 0;
  session.turnPhase = 'idle';
  session.transcript = [{
    id: randomUUID(),
    role: 'narrator',
    text: startNode.prose || startNode.title || '',
    timestamp: now.toISOString(),
  }];
  session.recentTts = [];

  const sanitized = sanitizeHostedSession(session);
  if (io) {
    io.of('/fableloom-hosted').to(`session:${sessionId}`).emit('hosted:session:sync', sanitized);
  }
  return { ok: true, session: sanitized };
}
