import { useEffect, useRef, useState } from 'react';
import useAudioSessionClaim from '../../hooks/useAudioSessionClaim.js';
import { openAnalysisMic } from '../../lib/audioRecorder.js';
import { audioBufferToWav } from '../music/daw/dawWav.js';

// Safari and Chromium choose different capture codecs. Both editors store PCM at
// production sample rate, independent of the browser's MediaRecorder container.
async function decodeTake(chunks, type) {
  const blob = new Blob(chunks, { type });
  if (!blob.size) throw new Error('The microphone returned no sound. Try another take.');
  const decoder = new OfflineAudioContext(1, 1, 48000);
  const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
  return { file: new File([audioBufferToWav(buffer)], 'Voiceover.wav', { type: 'audio/wav' }), durationSec: Math.round(buffer.duration * 1000) / 1000 };
}

function closeInput(session) {
  if (session.closed) return;
  session.closed = true;
  cancelAnimationFrame(session.frame);
  const { recorder, stream } = session;
  if (recorder?.state === 'recording') recorder.stop();
  stream?.getTracks().forEach(track => track.stop());
  session.release();
}

// An editor owns one take. Only this session can release its input or deliver
// bytes, even if a permission prompt outlives the opening draft.
// A recording started for a `target` (a cue the host names) starts at that cue instead of the
// playhead and is handed back with it. `targetBlocked` gates it when it adds no new track.
export default function useVoiceover({ read, seek, duration, minStartSec = 0, add, blocked: newTrackBlocked, targetBlocked = newTrackBlocked, prepare, setSilent }) {
  const [phase, setPhase] = useState('idle');
  const [take, setTake] = useState(null);
  const [savedLayerId, setSavedLayerId] = useState(null);
  const [error, setError] = useState('');
  const blockedFor = target => (target?.key ? targetBlocked : newTrackBlocked);
  const blocked = blockedFor(take?.target);
  const current = useRef(null);
  const elapsed = useRef(null);
  const latest = useRef(null);
  latest.current = { read, seek };
  const { claim, release } = useAudioSessionClaim('play-and-record');
  const capturing = phase === 'arming' || phase === 'recording';
  useEffect(() => () => {
    const session = current.current;
    current.current = null;
    if (session) closeInput(session);
    setSilent(false);
  }, [setSilent]);

  const finish = (session, message = '') => {
    if (session !== current.current) return;
    current.current = null;
    closeInput(session);
    if (!session.stopping) latest.current.seek(session.start, false);
    setSilent(false);
    setPhase('idle');
    setError(message);
  };
  const stop = () => {
    const session = current.current;
    if (!session || session.stopping) return;
    if (!session.recorder || session.recorder.state === 'inactive') {
      finish(session);
      return;
    }
    session.stopping = true;
    setPhase('encoding');
    closeInput(session);
    latest.current.seek(session.start, false);
  };
  // Background tabs suspend the picture clock. Never leave the microphone
  // running in a hidden editor waiting for another animation frame.
  useEffect(() => {
    if (!capturing) return undefined;
    const hidden = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, [capturing, stop]);

  const begin = async (target) => {
    if (current.current || blockedFor(target)) return;
    const clock = target ? { t: target.startSec } : read?.();
    if (!Number.isFinite(clock?.t) || clock.t < 0 || clock.unknownSongOffset || clock.t >= duration - 0.05) {
      setError('Open the picture preview and place the playhead inside the timeline.');
      return;
    }
    if (clock.t < minStartSec) {
      setError('Place the playhead on the song to record a voiceover. Edit opening sound on the shot.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !globalThis.OfflineAudioContext) {
      setError('Recording needs microphone access in a secure browser window. Use HTTPS or import an audio file.');
      return;
    }
    const startSec = Math.round(clock.t * 1000) / 1000;
    const session = { start: startSec, release };
    current.current = session;
    setError('');
    setPhase('arming');
    setSilent(true);
    seek(startSec, false);
    prepare?.();
    claim();
    try {
      const { stream } = await openAnalysisMic();
      if (current.current !== session) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      session.stream = stream;
      const recorder = new MediaRecorder(stream);
      session.recorder = recorder;
      const chunks = [];
      recorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
      recorder.onerror = () => finish(session, 'Microphone recording failed. Check your input and try again.');
      recorder.onstop = async () => {
        if (current.current !== session) return;
        closeInput(session);
        try {
          const decoded = await decodeTake(chunks, recorder.mimeType);
          if (current.current !== session) return;
          setTake({ ...decoded, startSec, target });
          finish(session);
        } catch (err) {
          finish(session, err.message || 'The recording could not be read.');
        }
      };
      const requested = performance.now();
      // Permission and media buffering must not become a silent lead-in. Wait
      // for picture playback before starting the recorder at the cued point.
      const tick = () => {
        if (current.current !== session || session.stopping) return;
        const next = latest.current.read?.();
        if (!session.started) {
          if (performance.now() - requested > 6000) {
            finish(session, 'Preview did not start. Open a playable preview and try again.');
            return;
          }
          if (next?.playing && next.ready !== false && Math.abs(next.t - startSec) < 0.25) {
            try { recorder.start(); } catch (err) { finish(session, err.message); return; }
            session.started = true;
            setPhase('recording');
          }
        } else {
          if (!next?.playing || next.t >= duration || next.t < startSec - 0.05) { stop(); return; }
          if (elapsed.current) elapsed.current.textContent = (next.t - startSec).toFixed(1) + 's';
        }
        session.frame = requestAnimationFrame(tick);
      };
      latest.current.seek(startSec, true);
      session.frame = requestAnimationFrame(tick);
    } catch (err) {
      finish(session, err?.name === 'NotAllowedError' ? 'Allow microphone access in your browser, then try again.' : err.message || 'Could not open microphone.');
    }
  };
  const save = async (name, keep = false) => {
    if (!take || phase !== 'idle' || blocked || current.current) return;
    setPhase('saving');
    setError('');
    const title = name.trim() || 'Voiceover';
    try {
      const file = new File([take.file], title + '.wav', { type: 'audio/wav' });
      const layer = await (take.target ? add(file, take.startSec, { target: take.target, keep, durationSec: take.durationSec }) : add(file, take.startSec));
      setSavedLayerId(layer?.id);
      setTake(null);
    } catch (err) {
      setError(err.message || 'Could not save this take. Try again.');
    } finally {
      setPhase('idle');
    }
  };
  const retry = () => {
    const target = take?.target;
    if (!target || phase !== 'idle' || blockedFor(target)) return;
    setTake(null);
    void begin(target);
  };
  return { phase, take, savedLayerId, error, elapsed, capturing, start: () => begin(), startFor: begin, retry, stop, save, blocked, newTrackBlocked, targetBlocked,
    dismiss: () => setError(''), discard: () => { setTake(null); setError(''); } };
}
