/**
 * Voice utterance turn pipeline (STT -> LLM -> TTS -> speech dispatch/commit)
 * for FableLoom hosted play sessions (#5383, #5786, #13112).
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';
import { resolveCharacterVoice } from '../voice/profiles.js';
import { synthesize } from '../voice/tts.js';
import { transcribe } from '../voice/stt.js';
import { isEchoOfRecentTts, rememberTtsSentence } from '../voice/echo.js';
import { pcmToFloat } from '../voice/callEndpointing.js';
import { findLoomUniverse } from './linkedRecords.js';
import { parseVoiceId } from '../pipeline/audio.js';
import { getLoom } from './records.js';
import { publicNode, playTurn } from './weave.js';
import { activeSessions, takePendingSpeech } from './hostedSessionRegistry.js';
import { armPendingSpeech, commitHostedMove, releaseHostedStay } from './hostedSessionPlayback.js';

// The character chosen for the scene's live conversation speaks, then the protagonist of the story. Stories
// without a choice keep their first-character fallback. A deleted choice never becomes another actor.
export const protagonistVoiceCharacter = (loom, universe, scene) => {
  const { enabled, protagonistCharacterId } = scene?.interactionWindow || {};
  const chosenId = (enabled && protagonistCharacterId) || loom.protagonistCharacterId;
  return (chosenId
    ? universe?.characters?.find((character) => character.id === chosenId)
    : universe?.characters?.[0]) || null;
};

const HOSTED_TRANSCRIPT_LIMIT = 50;
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function appendTranscriptItem(session, role, text, extra = {}) {
  const item = { id: randomUUID(), role, text, timestamp: new Date().toISOString(), ...extra };
  session.transcript.push(item);
  if (session.transcript.length > HOSTED_TRANSCRIPT_LIMIT) session.transcript.shift();
  return item;
}

// Raw PCM frames (any typed-array view other than a Buffer) arrive from the
// browser mic; encoded audio arrives as a Buffer and is passed through.
const isRawPcmFrame = (audio) => ArrayBuffer.isView(audio) && !(audio instanceof Buffer);

/** Resolves to the trimmed transcript, or null when the turn was cancelled. */
async function transcribeTurnAudio(audioBuffer, signal) {
  const wavPayload = isRawPcmFrame(audioBuffer)
    ? pcmToWavBuffer(pcmToFloat(audioBuffer), { sampleRate: 16000 })
    : audioBuffer;
  const sttResult = await transcribe(wavPayload, { signal }).catch((err) => {
    // A torn-down turn aborts this signal. That is a cancellation, not a
    // successful empty transcription, and must not fall through as one.
    if (signal.aborted) return null;
    console.warn(`⚠️ [HostedPlay] STT transcription failed: ${err.message}`);
    return { text: '' };
  });
  return sttResult ? (sttResult.text || '').trim() : null;
}

/** Resolves to `{ playResult }`, or null when the turn died while the story turn ran. */
async function playStoryTurn(session, { loom, node, message, signal, isLive }) {
  try {
    const playResult = await playTurn(session.loomId, session.episodeId, {
      nodeId: session.currentNodeId,
      message,
      signal,
      callerPolicy: 'direct-api',
      transcript: session.transcript.map((t) => ({
        role: t.role === 'audience' ? 'reader' : 'narrator',
        text: t.text,
      })),
    });
    return { playResult };
  } catch (err) {
    // A cancelled turn has no one left to narrate to — the authored fallback
    // would only produce a reply for a room that already saw `ended`.
    if (!isLive()) return null;
    console.warn(`⚠️ [HostedPlay] LLM turn error, using authored fallback: ${err?.message}`);
    const prose = node?.prose?.trim() || '';
    const firstSentence = sentenceSegmenter.segment(prose).containing(0)?.segment.trim();
    return {
      playResult: {
        action: 'stay',
        narration: firstSentence || "I hear you. Let's see what happens next.",
        node: node ? publicNode(node, loom) : null,
        ended: false,
      },
    };
  }
}

async function resolveProtagonistVoice(loom, scene) {
  const universe = await findLoomUniverse(loom);
  const char = protagonistVoiceCharacter(loom, universe, scene);
  return resolveCharacterVoice({
    universeId: universe?.id,
    characterId: char?.id,
    characterVoiceId: char?.voiceId,
    route: 'interactive',
  }).catch(() => null);
}

/** Resolves to the narration WAV, or null when synthesis failed or was cancelled. */
async function synthesizeNarration(narration, resolved, signal) {
  const { engine, voice } = parseVoiceId(resolved?.voiceId);
  const synth = await synthesize(narration, {
    engine: engine || undefined,
    profileId: resolved?.profileId || undefined,
    route: 'interactive',
    signal,
    voice: voice || undefined,
  }).catch((err) => {
    if (!signal.aborted) console.warn(`⚠️ [HostedPlay] Protagonist TTS synthesis failed: ${err.message}`);
    return null;
  });
  return synth?.wav || null;
}

function moveTargetNode(playResult, episode) {
  if (playResult.action !== 'move' || !playResult.transitionId || !episode) return null;
  return episode.nodes?.find((node) => node.id === playResult.node?.id) || null;
}

/**
 * Process a completed audience utterance (audio or text) through STT -> LLM -> TTS -> State Transition.
 */
export async function processHostedUtterance(sessionId, {
  audioBuffer = null,
  textMessage = null,
  io,
} = {}) {
  const session = activeSessions.get(sessionId);
  if (session?.status !== 'active') {
    throw new ServerError('Session is not active', { status: 400, code: 'SESSION_INACTIVE' });
  }

  if (session.turnPhase !== 'listening') {
    // Drop frames/utterances received outside LISTENING phase
    return { dropped: true, reason: 'NOT_IN_LISTENING_PHASE' };
  }

  const turn = session.activeTurn || { id: randomUUID(), abortController: new AbortController(), startedAt: Date.now() };
  session.activeTurn = turn;
  session.turnPhase = 'thinking';
  const { signal } = turn.abortController;

  // This function holds `session` and `turn` across every provider await, but a
  // teardown landing mid-turn (host "end", DELETE /sessions/:id, or the TTL
  // sweep) aborts the controller, clears `activeTurn` and drops the map entry.
  // Re-derive liveness at each boundary so no provider work starts — and no
  // frame is emitted — after the terminal `hosted:session:ended` (#5786).
  const isLive = () => !signal.aborted
    && activeSessions.get(sessionId) === session
    && session.status === 'active'
    && session.activeTurn === turn;

  const emitIfLive = (event, payload) => {
    if (io && isLive()) io.of('/fableloom-hosted').to(`session:${sessionId}`).emit(event, payload);
  };

  const abandonedResult = { ok: true, aborted: true, turnId: turn.id };
  const abandonTurn = (stage) => {
    console.log(`🛑 Hosted turn ${turn.id} abandoned during ${stage} — session no longer live`);
    return abandonedResult;
  };

  emitIfLive('hosted:turn:phase', { phase: 'thinking', turnId: turn.id });

  try {
    let message = textMessage || '';

    // 1. Transcribe audio if supplied
    if (audioBuffer && !message.trim()) {
      const transcript = await transcribeTurnAudio(audioBuffer, signal);
      if (transcript === null || !isLive()) return abandonTurn('transcription');
      message = transcript;
    }

    // Check for echo / empty message
    if (!message.trim() || isEchoOfRecentTts(message, session.recentTts)) {
      session.turnPhase = 'listening';
      emitIfLive('hosted:turn:phase', {
        phase: 'listening',
        turnId: turn.id,
        note: 'ignored-echo-or-empty',
      });
      return { ok: true, ignored: true };
    }

    emitIfLive('hosted:turn:transcript', appendTranscriptItem(session, 'audience', message));

    // 2. Run LLM Play Turn
    const loom = await getLoom(session.loomId);
    if (!isLive()) return abandonTurn('loom load');
    const episode = loom.episodes?.find((e) => e.id === session.episodeId) || null;
    const node = episode?.nodes?.find((n) => n.id === session.currentNodeId) || null;

    const story = await playStoryTurn(session, { loom, node, message, signal, isLive });
    if (!story || !isLive()) return abandonTurn('story turn');
    const { playResult } = story;

    const narration = (playResult?.narration || '').trim() || "Let's continue.";
    const protagonistItem = appendTranscriptItem(session, 'protagonist', narration, { audioTarget: session.audioTarget });

    // 3. Synthesize Protagonist Voice
    session.turnPhase = 'speaking';
    rememberTtsSentence(session.recentTts, narration);

    emitIfLive('hosted:turn:phase', { phase: 'speaking', turnId: turn.id, text: narration });
    emitIfLive('hosted:turn:transcript', protagonistItem);

    let ttsAudio = null;
    try {
      const resolved = await resolveProtagonistVoice(loom, node);
      if (!isLive()) return abandonTurn('voice resolution');
      ttsAudio = await synthesizeNarration(narration, resolved, signal);
    } catch (err) {
      console.warn(`⚠️ [HostedPlay] Protagonist TTS synthesis failed: ${err.message}`);
    }
    if (!isLive()) return abandonTurn('speech synthesis');

    const targetNode = moveTargetNode(playResult, episode);

    // 4. Dispatch audio to the designated output. While that socket is
    // connected, the move stays pending: committing here is what let the
    // scene change under audio that was still playing.
    if (ttsAudio) {
      emitIfLive('hosted:turn:tts', {
        audio: Buffer.from(ttsAudio).toString('base64'),
        mimeType: 'audio/wav',
        target: session.audioTarget,
        turnId: turn.id,
      });
    }
    if (!isLive()) return abandonTurn('speech dispatch');

    if (ttsAudio && armPendingSpeech(session, sessionId, { io, turn, playResult, targetNode })) {
      return { ok: true, awaitingSpeech: true, turnId: turn.id, playResult };
    }

    // No audio (synthesis failed) or no connected output: nothing is playing,
    // so the narration text is the whole delivery and the turn commits now.
    if (targetNode) {
      commitHostedMove(session, sessionId, {
        io,
        loom,
        targetNode,
        transitionId: playResult.transitionId,
        turnId: turn.id,
      });
    } else {
      releaseHostedStay(session, sessionId, { io, turnId: turn.id });
    }
    return { ok: true, playResult };
  } catch (err) {
    takePendingSpeech(session);
    // A failure that lands after teardown has no room left to tell: the session
    // already emitted its terminal frame, so log and swallow rather than
    // emitting `hosted:error` behind it.
    if (!isLive()) {
      console.warn(`⚠️ [HostedPlay] Hosted turn ${turn.id} failed after teardown: ${err?.message || err}`);
      return abandonedResult;
    }
    // Emit BEFORE clearing `activeTurn` — clearing it first makes the turn
    // non-live and would suppress the very error frame the client needs.
    emitIfLive('hosted:error', {
      code: err?.code || 'TURN_FAILED',
      message: err?.message || String(err),
    });
    // Without a phase frame every client stays in `thinking` (mic and text
    // input disabled) until a reload resyncs.
    session.turnPhase = 'idle';
    emitIfLive('hosted:turn:phase', { phase: 'idle', turnId: turn.id });
    session.activeTurn = null;
    // Tells the socket handlers this failure already reached the room.
    if (err && typeof err === 'object') err.hostedReported = true;
    throw err;
  }
}
