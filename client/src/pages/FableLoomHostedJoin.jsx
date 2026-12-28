/**
 * FableLoom Mobile Audience Join View (#5383).
 *
 * Standalone mobile-optimized interface for guest audience devices.
 * Connects to the dedicated `/fableloom-hosted` Socket.IO namespace using
 * the short-lived scoped token extracted from the URL fragment (`#session=...&token=...`).
 */

import { useEffect, useRef, useState } from 'react';
import { io } from '../../../server/lib/realtime/client.js';
import { MAX_VOICE_AUDIO_BYTES, RECORDING_TOO_LONG_MESSAGE } from '../lib/audioRecorder.js';
import useMounted from '../hooks/useMounted.js';
import useStickToBottom from '../hooks/useStickToBottom';
import { formatCount } from '../lib/formatters.js';
import {
  AlertCircle,
  Loader2,
  Mic,
  Send,
  Smartphone,
  Volume2,
} from '../components/icons';
import { abortHostedSpeech, playHostedSpeech, releaseDroppedHostedSpeech } from '../components/fableloom/hostedSpeechPlayback';

// Guest-facing wording for the live-conversation gates; any other code falls
// back to the server's own message.
const HOSTED_ERROR_MESSAGES = {
  AUDIENCE_DISCONNECTED: 'The story takes no typed or spoken answers in this scene — wait for the next decision.',
  PLAYBACK_NOT_DECISION: 'The story moves on by itself here — wait for the next decision.',
  STORY_ENDED: 'The story has ended.',
  PLAYBACK_NOT_IN_HOLD_PHASE: 'The scene is still playing — wait for it to pause, then try again.',
  PROTAGONIST_ONSCREEN: 'The protagonist is on screen right now — wait until they finish.',
  HOLD_ASSET_OCCUPIED_BY_DIALOGUE: 'The protagonist is mid-line — wait until they finish.',
  TURN_IN_PROGRESS: 'A reply is already in progress — wait a moment, then try again.',
  EPISODE_SWITCH_IN_PROGRESS: 'The host is switching episodes — try again in a moment.',
};
const MAX_TEXT_CHARACTERS = 1000;

export default function FableLoomHostedJoin() {
  const [sessionId, setSessionId] = useState(null);
  const [token, setToken] = useState(null);
  const [socket, setSocket] = useState(null);
  const [connected, setConnected] = useState(false);
  const [authError, setAuthError] = useState(null);
  const [turnPhase, setTurnPhase] = useState('idle'); // 'idle' | 'listening' | 'thinking' | 'speaking' | 'ended'
  const [transcript, setTranscript] = useState([]);
  const [textInput, setTextInput] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [recordingError, setRecordingError] = useState(null);

  const controlsDisabled = !connected || turnPhase === 'thinking' || turnPhase === 'speaking' || turnPhase === 'ended';

  const mediaRecorderRef = useRef(null);
  const pressedRef = useRef(false);
  const startGenRef = useRef(0);
  // Release preserves final recorder callbacks; a newer press retires them.
  const recordingGenRef = useRef(0);
  const mountedRef = useMounted();
  const transcriptScrollRef = useRef(null);
  const audioPlayerRef = useRef(null);
  const speechPlaybackRef = useRef(null);
  // The socket effect closes over its first render; this ref keeps its
  // `hosted:error` handler pointed at the current recorder state.
  const discardRecordingRef = useRef(null);

  // 1. Parse session and token from URL fragment (#session=...&token=...)
  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, '');
    const params = new URLSearchParams(hash);
    const sId = params.get('session');
    const tok = params.get('token');

    if (!sId || !tok) {
      setAuthError('Invalid or missing join credentials in QR link.');
      return;
    }

    setSessionId(sId);
    setToken(tok);
  }, []);

  // 2. Connect to dedicated /fableloom-hosted Socket.IO namespace
  useEffect(() => {
    if (!sessionId || !token) return;

    const s = io('/fableloom-hosted', {
      auth: { sessionId, token, role: 'audience' },
      // The app's own socket shares this address and does not connect on a guest route; reusing its connection would never open.
      forceNew: true,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 5,
    });

    s.on('connect', () => {
      setConnected(true);
      setAuthError(null);
    });

    s.on('disconnect', () => {
      setConnected(false);
      discardRecordingRef.current?.();
    });

    s.on('connect_error', (err) => {
      setConnected(false);
      setAuthError(err?.message || 'Failed to authenticate with hosted session.');
    });

    s.on('hosted:session:sync', (state) => {
      setTurnPhase(state.turnPhase || 'idle');
      if (Array.isArray(state.transcript)) {
        setTranscript(state.transcript);
      }
    });

    s.on('hosted:turn:phase', (data) => {
      setTurnPhase(data.phase || 'idle');
      speechPlaybackRef.current = releaseDroppedHostedSpeech(speechPlaybackRef.current, data);
      if (data.phase === 'thinking') {
        setIsRecording(false);
      }
    });

    // The server refuses or fails a turn with this frame; without it a refused
    // mic keeps "recording" into a turn the server already dropped.
    s.on('hosted:error', (data) => {
      discardRecordingRef.current?.();
      setRecordingError(HOSTED_ERROR_MESSAGES[data?.code] || data?.message || 'Something went wrong. Please try again.');
    });

    s.on('hosted:turn:transcript', (item) => {
      setTranscript((prev) => [...prev, item]);
    });

    s.on('hosted:turn:tts', (data) => {
      speechPlaybackRef.current = playHostedSpeech(audioPlayerRef.current, {
        socket: s,
        previous: speechPlaybackRef.current,
        turnId: data?.turnId,
        target: data?.target,
        expectedTarget: 'audience',
        mimeType: data?.mimeType,
        audioBase64: data?.audio,
      });
    });

    s.on('hosted:session:ended', (data) => {
      abortHostedSpeech(speechPlaybackRef.current);
      speechPlaybackRef.current = null;
      discardRecordingRef.current?.();
      setTurnPhase('ended');
      setAuthError(data?.reason === 'host_ended' ? 'The host has ended this play session.' : 'Session ended.');
    });

    s.on('hosted:session:replaced', (data) => {
      abortHostedSpeech(speechPlaybackRef.current);
      speechPlaybackRef.current = null;
      discardRecordingRef.current?.();
      setTurnPhase('ended');
      setAuthError(data?.reason || 'Another audience device joined this session.');
    });

    setSocket(s);

    return () => {
      abortHostedSpeech(speechPlaybackRef.current);
      speechPlaybackRef.current = null;
      s.disconnect();
    };
  }, [sessionId, token]);

  const followTranscript = useStickToBottom(transcriptScrollRef, { enabled: !authError, revision: transcript });

  // Microphone recording controls
  const startRecording = async () => {
    if (pressedRef.current || mediaRecorderRef.current || controlsDisabled) return;
    setRecordingError(null);
    pressedRef.current = true;
    const generation = ++startGenRef.current;
    const recordingGeneration = ++recordingGenRef.current;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current || !pressedRef.current || generation !== startGenRef.current || mediaRecorderRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      const recorder = new MediaRecorder(stream);
      const chunks = [];
      let tracksStopped = false;
      const stopTracks = () => {
        if (tracksStopped) return;
        tracksStopped = true;
        stream.getTracks().forEach((track) => track.stop());
      };
      mediaRecorderRef.current = { recorder, stream, stopTracks };

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onstop = () => {
        stopTracks();
        if (!mountedRef.current || recordingGeneration !== recordingGenRef.current) return;
        const audioBlob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (audioBlob.size > MAX_VOICE_AUDIO_BYTES) {
          if (mountedRef.current) {
            setRecordingError(RECORDING_TOO_LONG_MESSAGE);
            socket?.emit('hosted:turn:abort');
          }
          return;
        }
        audioBlob.arrayBuffer().then((buf) => {
          if (mountedRef.current && recordingGeneration === recordingGenRef.current && socket) {
            socket.emit('hosted:mic:stop', new Uint8Array(buf));
          }
        });
      };

      recorder.start(100);
      setIsRecording(true);

      if (socket) {
        socket.emit('hosted:mic:start');
      }
    } catch {
      if (mediaRecorderRef.current?.stream !== stream) stream?.getTracks().forEach((track) => track.stop());
      if (generation !== startGenRef.current || !mountedRef.current) return;
      discardRecordingRef.current();
      setRecordingError('Microphone access is unavailable. Allow microphone permission or type a message below.');
    }
  };

  const stopRecording = () => {
    pressedRef.current = false;
    ++startGenRef.current;
    if (mediaRecorderRef.current) {
      followTranscript();
      const { recorder, stopTracks } = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder.state !== 'inactive') recorder.stop();
      stopTracks();
      setIsRecording(false);
    }
  };

  const isTalkKey = (e) => e.key === ' ' || e.key === 'Enter';
  const handleTalkKeyDown = (e) => {
    if (!isTalkKey(e)) return;
    e.preventDefault();
    if (!e.repeat) startRecording();
  };
  const handleTalkKeyUp = (e) => {
    if (!isTalkKey(e)) return;
    e.preventDefault();
    stopRecording();
  };

  // Retire the generation first so the recorder's onstop never ships the
  // audio of a turn the server already refused.
  discardRecordingRef.current = () => {
    pressedRef.current = false;
    ++startGenRef.current;
    ++recordingGenRef.current;
    const active = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (active) {
      if (active.recorder.state !== 'inactive') active.recorder.stop();
      active.stopTracks();
    }
    setIsRecording(false);
  };

  useEffect(() => () => {
    ++recordingGenRef.current;
    pressedRef.current = false;
    ++startGenRef.current;
    const active = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (active) {
      active.recorder.onstop = null;
      if (active.recorder.state !== 'inactive') active.recorder.stop();
      active.stopTracks();
    }
  }, []);

  const handleSendText = (e) => {
    e?.preventDefault();
    if (controlsDisabled || !textInput.trim() || textInput.length > MAX_TEXT_CHARACTERS || !socket) return;
    followTranscript();
    socket.emit('hosted:turn:text', { text: textInput });
    setTextInput('');
  };

  if (authError) {
    return (
      <main id="main-content" className="h-dvh-screen bg-port-bg text-port-text flex flex-col items-center justify-center p-6 text-center">
        <div className="w-16 h-16 rounded-full bg-port-error/10 border border-port-error/20 flex items-center justify-center mb-4">
          <AlertCircle aria-hidden="true" className="w-8 h-8 text-port-error" />
        </div>
        <h1 className="text-xl font-bold mb-2">Hosted Play Error</h1>
        <p role="alert" className="text-port-text-muted text-sm max-w-xs">{authError}</p>
      </main>
    );
  }

  return (
    <div className="h-dvh-screen bg-port-bg text-port-text flex flex-col max-w-md mx-auto relative overflow-y-auto shadow-2xl">
      {/* Sibling of <main> so it keeps its banner landmark role */}
      <header className="shrink-0 px-5 py-4 border-b border-port-border/80 bg-port-card/50 backdrop-blur flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Smartphone aria-hidden="true" className="w-5 h-5 text-port-accent" />
          <div>
            <h1 className="text-sm font-semibold text-port-text leading-none">FableLoom Play</h1>
            <p className="text-[11px] text-port-text-muted mt-0.5">Audience Microphone UI</p>
          </div>
        </div>
        <div role="status" aria-live="polite" className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-port-card border border-port-border text-[11px]">
          <span aria-hidden="true" className={`w-2 h-2 rounded-full ${connected ? 'bg-port-success animate-pulse' : 'bg-port-warning'}`} />
          <span className="text-port-text font-medium">{connected ? 'Connected' : 'Connecting…'}</span>
        </div>
      </header>

      <main id="main-content" className="flex-1 min-h-0 flex flex-col justify-between">
      {recordingError && <p role="alert" className="px-4 text-sm text-port-error">{recordingError}</p>}
      <audio ref={audioPlayerRef} className="hidden" />

      {/* Live Turn Phase Banner */}
      <div role="status" aria-live="polite" className="shrink-0 px-4 py-2.5 border-b border-port-border bg-port-card/30 flex items-center justify-center">
        {turnPhase === 'listening' ? (
          <div className="flex items-center gap-2 text-port-success text-xs font-semibold animate-pulse">
            <Mic aria-hidden="true" className="w-4 h-4" />
            <span>Listening to audience… Speak now</span>
          </div>
        ) : turnPhase === 'thinking' ? (
          <div className="flex items-center gap-2 text-port-accent text-xs font-semibold">
            <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
            <span>Protagonist is deciding…</span>
          </div>
        ) : turnPhase === 'speaking' ? (
          <div className="flex items-center gap-2 text-port-warning text-xs font-semibold animate-pulse">
            <Volume2 aria-hidden="true" className="w-4 h-4" />
            <span>Protagonist is speaking…</span>
          </div>
        ) : (
          <div className="text-port-text-muted text-xs font-medium">
            Story is playing on computer screen
          </div>
        )}
      </div>

      {/* Transcript Stream */}
      <div
        ref={transcriptScrollRef}
        data-scroll-restore="off"
        role="log"
        aria-live="polite"
        aria-label="Conversation transcript"
        className="flex-1 min-h-[8rem] p-4 overflow-y-auto space-y-3 font-sans text-sm"
      >
        {transcript.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center text-port-text-muted text-xs py-12">
            <p>Stand by. When the story pauses for a decision, tap and speak to give your input.</p>
          </div>
        ) : (
          transcript.map((item) => {
            const isAudience = item.role === 'audience';
            const isProtagonist = item.role === 'protagonist';
            return (
              <div
                key={item.id}
                className={`flex flex-col ${isAudience ? 'items-end' : 'items-start'}`}
              >
                <span className="text-[10px] font-semibold uppercase tracking-wider text-port-text-muted mb-1 px-1">
                  {isAudience ? 'You (Audience)' : isProtagonist ? 'Protagonist' : 'Narrator'}
                </span>
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-xs leading-relaxed ${
                    isAudience
                      ? 'bg-port-accent text-port-on-accent rounded-br-none'
                      : isProtagonist
                        ? 'bg-port-card text-port-text border border-port-accent/40 rounded-bl-none font-medium'
                        : 'bg-port-card/70 text-port-text-muted border border-port-border'
                  }`}
                >
                  {item.text}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Mobile Push-To-Talk / Interaction Control */}
      <div className="shrink-0 p-4 bg-port-card/80 border-t border-port-border space-y-3">
        <div className="flex flex-col items-center justify-center py-2">
          <button
            type="button"
            onPointerDown={startRecording}
            onPointerUp={stopRecording}
            onPointerLeave={stopRecording}
            onPointerCancel={stopRecording}
            onKeyDown={handleTalkKeyDown}
            onKeyUp={handleTalkKeyUp}
            onBlur={stopRecording}
            aria-pressed={isRecording}
            aria-describedby="hosted-talk-hint"
            disabled={controlsDisabled}
            className={`port-btn w-24 h-24 rounded-full flex-col gap-1.5 shadow-2xl transition-all select-none touch-none ${
              isRecording
                ? 'bg-port-error border-port-error text-port-on-error scale-105 shadow-port-error/50 ring-4 ring-port-error/30'
                : controlsDisabled
                  ? 'port-btn-secondary text-port-text-muted opacity-60 cursor-not-allowed'
                  : 'port-btn-primary active:scale-95'
            }`}
          >
            <Mic aria-hidden="true" className={`w-8 h-8 ${isRecording ? 'animate-bounce' : ''}`} />
            <span className="text-[10px] font-bold uppercase tracking-wider">
              {isRecording ? 'Release' : 'Hold Talk'}
            </span>
          </button>
          <span id="hosted-talk-hint" className="text-[11px] text-port-text-muted mt-2 font-medium">
            {isRecording ? 'Listening… release when done' : 'Hold button (or hold Space/Enter) to speak with protagonist'}
          </span>
        </div>

        {/* Text fallback input */}
        <form onSubmit={handleSendText} className="flex items-center gap-2 pt-2 border-t border-port-border/80">
          <input
            type="text"
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            placeholder="Or type a message…"
            aria-label="Message protagonist"
            aria-describedby={textInput.length > MAX_TEXT_CHARACTERS ? 'hosted-text-count hosted-text-limit-error' : 'hosted-text-count'}
            aria-invalid={textInput.length > MAX_TEXT_CHARACTERS}
            disabled={controlsDisabled}
            className="flex-1 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-xs text-port-text placeholder:text-port-text-muted focus:outline-hidden focus:border-port-accent"
          />
          <button
            type="submit"
            aria-label="Send message"
            disabled={!textInput.trim() || textInput.length > MAX_TEXT_CHARACTERS || controlsDisabled}
            className="port-btn port-btn-primary min-w-[44px] min-h-[44px] p-2 flex items-center justify-center"
          >
            <Send aria-hidden="true" className="w-4 h-4" />
          </button>
        </form>
        <p id="hosted-text-count" className="mt-1 text-right text-[11px] text-port-text-muted">
          {formatCount(textInput.length)} / {formatCount(MAX_TEXT_CHARACTERS)} characters
        </p>
        {textInput.length > MAX_TEXT_CHARACTERS && (
          <p id="hosted-text-limit-error" role="alert" className="text-xs text-port-error">
            Message exceeds {formatCount(MAX_TEXT_CHARACTERS)} characters. Shorten it before sending.
          </p>
        )}
      </div>
      </main>
    </div>
  );
}
