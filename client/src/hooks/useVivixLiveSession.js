/**
 * One Vivix live avatar session in the browser: shows, directs and records the avatar.
 *
 * Loads the TRTC player on first use, joins the session's room to show the avatar, drives it over
 * the control socket and records what it receives. The server opens and closes the billed session; this hook only ever holds that
 * session's own credentials. Leaving the page closes the session.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { controlSocketUrl, pickRecorderMime } from '../lib/vivixLiveControl.js';
import {
  VIVIX_LIVE_PLAYER_URL, closeVivixLiveSession, prepareVivixLivePlayer, startVivixLiveSession,
} from '../services/apiVivixLive.js';

const QUIET = { silent: true };
let playerLoad = null;

// The player is a self-contained script that sets window.TRTC.
function loadPlayer() {
  if (window.TRTC) return Promise.resolve(window.TRTC);
  playerLoad ??= prepareVivixLivePlayer(QUIET).then(() => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = VIVIX_LIVE_PLAYER_URL;
    script.async = true;
    script.addEventListener('load', () => (window.TRTC ? resolve(window.TRTC) : reject(new Error('The live avatar player did not load'))));
    script.addEventListener('error', () => reject(new Error('The live avatar player did not load')));
    document.head.appendChild(script);
  })).catch((err) => { playerLoad = null; throw err; });
  return playerLoad;
}

export function useVivixLiveSession(viewRef) {
  const [status, setStatus] = useState('idle');
  const [session, setSession] = useState(null);
  const [error, setError] = useState(null);
  const [speaking, setSpeaking] = useState(false);
  const [transcript, setTranscript] = useState([]);
  const [recording, setRecording] = useState(false);
  const live = useRef({ rtc: null, socket: null, session: null, recorder: null, chunks: [], onStop: null, resumeAudio: null, attempt: 0 });
  const [take, setTakeState] = useState(null);
  // Mirrored in the ref so Start and Record can refuse synchronously while a paid take is unsaved.
  const setTake = useCallback((value) => { live.current.take = value; setTakeState(value); }, []);

  const teardown = useCallback(async () => {
    const current = live.current;
    // A Start still in flight sees the new attempt number and closes whatever it opens.
    current.attempt += 1;
    const { rtc, socket, session: open } = current;
    if (current.recorder?.state === 'recording') current.recorder.stop();
    current.rtc = null;
    current.socket = null;
    current.session = null;
    socket?.close();
    if (rtc) await rtc.exitRoom().catch(() => {}).finally(() => rtc.destroy());
    if (open) await closeVivixLiveSession(open.sessionId, QUIET).catch(() => {});
  }, []);

  // The session is over, whoever ended it. A take still recording is finished by `teardown` and kept.
  const end = useCallback((reason) => {
    if (reason) setError(reason);
    setSpeaking(false);
    setStatus('closed');
    return teardown();
  }, [teardown]);

  const handleServerEvent = useCallback((event) => {
    if (event.type === 'response.render.started') setSpeaking(true);
    else if (event.type === 'response.render.stopped' || event.type === 'response.done') setSpeaking(false);
    else if (event.type === 'response.output_text.done' && typeof event.text === 'string') {
      setTranscript((lines) => [...lines.slice(-49), { role: 'avatar', text: event.text }]);
    } else if (event.type === 'session.closed') {
      end();
    } else if (event.type === 'error') {
      setError(event.error?.message || event.message || 'The avatar reported an error');
    }
  }, [end]);

  const start = useCallback(async (params) => {
    if (live.current.take) {
      setError('Save or discard the last take first');
      return;
    }
    setError(null);
    setTranscript([]);
    setStatus('preparing');
    const attempt = ++live.current.attempt;
    const abandoned = () => live.current.attempt !== attempt;
    try {
      const TRTC = await loadPlayer();
      if (abandoned()) return;
      setStatus('starting');
      const opened = await startVivixLiveSession(params, QUIET);
      if (abandoned()) {
        // The page was left or the session ended while Vivix was opening it: stop it billing.
        await closeVivixLiveSession(opened.sessionId, QUIET).catch(() => {});
        return;
      }
      live.current.session = opened;
      setSession(opened);
      const rtc = TRTC.create();
      live.current.rtc = rtc;
      rtc.on(TRTC.EVENT.REMOTE_VIDEO_AVAILABLE, ({ userId, streamType }) => {
        if (userId === opened.trtc.publisherUserId) rtc.startRemoteVideo({ userId, streamType, view: viewRef.current });
      });
      // A frame can still arrive while an ended session leaves its room.
      rtc.on(TRTC.EVENT.FIRST_VIDEO_FRAME, () => { if (live.current.rtc === rtc) setStatus('live'); });
      rtc.on(TRTC.EVENT.AUTOPLAY_FAILED, ({ resume }) => {
        live.current.resumeAudio = resume;
        setError('Tap the video to hear the avatar');
      });
      await rtc.enterRoom({
        sdkAppId: opened.trtc.sdkAppId, userId: opened.trtc.userId, userSig: opened.trtc.userSig,
        strRoomId: opened.trtc.roomId, scene: TRTC.TYPE.SCENE_RTC, autoReceiveVideo: false,
      });
      // Teardown ran during room entry and already closed the session and destroyed this client.
      if (abandoned()) return;
      const socket = new WebSocket(controlSocketUrl(opened.control));
      live.current.socket = socket;
      socket.addEventListener('message', (message) => {
        try { handleServerEvent(JSON.parse(message.data)); } catch { /* a non-JSON frame carries nothing for the studio */ }
      });
      // Nothing can direct the avatar without this connection, and the session bills while it is open.
      socket.addEventListener('close', () => {
        if (live.current.socket === socket) end('The control connection closed, so the session was ended.');
      });
      setStatus((current) => (current === 'live' ? current : 'connecting'));
    } catch (err) {
      if (abandoned()) return;
      setError(err.message);
      setStatus('error');
      await teardown();
    }
  }, [end, handleServerEvent, teardown, viewRef]);

  const stop = useCallback(() => end(), [end]);

  /** Send control events; false when the socket is not open. */
  const send = useCallback((...events) => {
    const socket = live.current.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    for (const event of events) socket.send(JSON.stringify(event));
    return true;
  }, []);

  // A directed line also joins the take being recorded, so the saved take lists what was sent during it.
  const addTranscript = useCallback((line) => {
    setTranscript((lines) => [...lines.slice(-49), line]);
    if (live.current.recorder?.state === 'recording' && live.current.takeMeta) {
      live.current.takeMeta.lines.push(line.role === 'you' ? `You: ${line.text}` : line.text);
    }
  }, []);

  const resumeAudio = useCallback(() => {
    live.current.resumeAudio?.();
    live.current.resumeAudio = null;
    setError(null);
  }, []);

  /** Start a take; `meta` is the session's details, kept with the take so a later Save describes it. */
  const startRecording = useCallback((meta = {}) => {
    const { rtc, session: open } = live.current;
    if (!rtc || !open) return false;
    if (live.current.take) {
      setError('Save or discard the last take first');
      return false;
    }
    const tracks = [
      rtc.getVideoTrack({ userId: open.trtc.publisherUserId, streamType: 'main' }),
      rtc.getAudioTrack({ userId: open.trtc.publisherUserId }),
    ].filter(Boolean);
    if (!tracks.length) {
      setError('The avatar stream is not playing yet');
      return false;
    }
    const mimeType = pickRecorderMime((type) => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType } : undefined);
    live.current.chunks = [];
    live.current.takeMeta = { ...meta, sessionId: open.sessionId, lines: [] };
    recorder.addEventListener('dataavailable', (event) => { if (event.data.size) live.current.chunks.push(event.data); });
    recorder.addEventListener('stop', () => {
      const blob = new Blob(live.current.chunks, { type: recorder.mimeType || 'video/webm' });
      live.current.chunks = [];
      live.current.recorder = null;
      setRecording(false);
      // Kept until saved or discarded, so ending the session or hitting its cap never loses a take.
      if (blob.size) setTake({ blob, meta: live.current.takeMeta });
      live.current.onStop?.(blob.size ? live.current.take : null);
      live.current.onStop = null;
    });
    recorder.start(1000);
    live.current.recorder = recorder;
    setRecording(true);
    return true;
  }, []);

  /** Stop recording; resolves with the take (`{ blob, meta }`) or null. */
  const stopRecording = useCallback(() => new Promise((resolve) => {
    const recorder = live.current.recorder;
    if (recorder?.state !== 'recording') { resolve(null); return; }
    live.current.onStop = resolve;
    recorder.stop();
  }), []);

  const discardTake = useCallback(() => setTake(null), [setTake]);

  // Leaving the page ends the billed session; Vivix also closes it after a minute without a control connection.
  useEffect(() => () => { teardown(); }, [teardown]);

  return {
    status, session, error, speaking, transcript, recording, take,
    start, stop, send, addTranscript, resumeAudio, startRecording, stopRecording, discardTake,
    clearError: () => setError(null),
  };
}
