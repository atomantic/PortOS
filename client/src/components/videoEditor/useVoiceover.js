import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useAudioSessionClaim from '../../hooks/useAudioSessionClaim.js';
import { openAnalysisMic } from '../../lib/audioRecorder.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { audioBufferToWav } from '../music/daw/dawWav.js';
import { SAMPLE_RATE } from '../../../../server/lib/voice/sampleControls.js';

// Safari and Chromium choose different capture codecs. Both editors store PCM at
// production sample rate, independent of the browser's MediaRecorder container.
async function decodeTake(blob) {
  if (!blob.size) throw new Error('The microphone returned no sound. Try another take.');
  const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
  const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, i) => buffer.getChannelData(i));
  let peak = 0;
  for (const samples of channels) {
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  }
  const file = new File([audioBufferToWav(buffer)], 'Voiceover.wav', { type: 'audio/wav' });
  return { file, channels, peak, durationSec: Math.round(buffer.duration * 1000) / 1000 };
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
export default function useVoiceover({ read, seek, duration, minStartSec = 0, add, blocked: newTrackBlocked, targetBlocked = newTrackBlocked, prepare, setSilent, keepOriginal = false }) {
  const [phase, setPhase] = useState('idle');
  const [take, setTake] = useState(null);
  const [savedLayerId, setSavedLayerId] = useState(null);
  const [error, setError] = useState('');
  const blockedFor = target => (target?.key ? targetBlocked : newTrackBlocked);
  const blocked = blockedFor(take?.target);
  const current = useRef(null);
  const loading = useRef(null);
  const elapsed = useRef(null);
  const latest = useRef(null);
  latest.current = { read, seek, duration, minStartSec, add, newTrackBlocked, targetBlocked, prepare, keepOriginal, phase, take, blocked };
  const { claim, release } = useAudioSessionClaim('play-and-record');
  const capturing = phase === 'arming' || phase === 'recording';
  useEffect(() => () => {
    const session = current.current;
    current.current = null;
    if (session) closeInput(session);
    loading.current?.abort();
    setSilent(false);
  }, [setSilent]);

  const finish = useCallback((session, message = '') => {
    if (session !== current.current) return;
    current.current = null;
    closeInput(session);
    if (!session.stopping) latest.current.seek(session.start, false);
    setSilent(false);
    setPhase('idle');
    setError(message);
  }, [setSilent]);
  const stop = useCallback(() => {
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
  }, [finish]);
  // Background tabs suspend the picture clock. Never leave the microphone
  // running in a hidden editor waiting for another animation frame.
  useEffect(() => {
    if (!capturing) return undefined;
    const hidden = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, [capturing, stop]);

  const begin = useCallback(async (target) => {
    const live = latest.current;
    const isBlocked = target?.key ? live.targetBlocked : live.newTrackBlocked;
    if (current.current || isBlocked) return;
    const clock = target ? { t: target.startSec } : live.read?.();
    if (!Number.isFinite(clock?.t) || clock.t < 0 || clock.unknownSongOffset || clock.t >= live.duration - 0.05) {
      setError('Open the picture preview and place the playhead inside the timeline.');
      return;
    }
    if (clock.t < live.minStartSec) {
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
    live.seek(startSec, false);
    live.prepare?.();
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
          const decoded = await decodeTake(new Blob(chunks, { type: recorder.mimeType }));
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
          if (!next?.playing || next.t >= latest.current.duration || next.t < startSec - 0.05) { stop(); return; }
          if (elapsed.current) elapsed.current.textContent = (next.t - startSec).toFixed(1) + 's';
        }
        session.frame = requestAnimationFrame(tick);
      };
      latest.current.seek(startSec, true);
      session.frame = requestAnimationFrame(tick);
    } catch (err) {
      finish(session, err?.name === 'NotAllowedError' ? 'Allow microphone access in your browser, then try again.' : err.message || 'Could not open microphone.');
    }
  }, [claim, release, setSilent, finish, stop]);
  const start = useCallback(() => begin(), [begin]);
  const touchUp = useCallback(async ({ id, role, filename, origin, label, startSec }) => {
    const live = latest.current;
    if (live.phase !== 'idle' || live.take || live.targetBlocked || loading.current) return;
    const controller = new AbortController();
    loading.current = controller;
    setError('');
    setPhase('encoding');
    live.seek(startSec, false);
    try {
      const response = await fetch(trackAudioUrl(filename), { mode: 'same-origin', signal: controller.signal });
      if (!response.ok) throw new Error('Recording unavailable. Check the soundtrack file and try again.');
      const decoded = await decodeTake(await response.blob());
      if (!controller.signal.aborted) setTake({ ...decoded, startSec, target: { key: id, role, label, sourceFilename: filename, origin } });
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message || 'Could not read this recording. Try a WAV file.');
    } finally {
      loading.current = null;
      if (!controller.signal.aborted) setPhase('idle');
    }
  }, []);
  const save = useCallback(async (name, keep = false, adjusted = null) => {
    const live = latest.current;
    if (!live.take || live.phase !== 'idle' || live.blocked || current.current) return;
    setPhase('saving');
    setError('');
    const title = name.trim() || 'Voiceover';
    try {
      const file = new File([adjusted ?? live.take.file], title + '.wav', { type: 'audio/wav' });
      const original = adjusted && live.keepOriginal && !live.take.target?.sourceFilename ? live.take.file : null;
      const layer = await live.add(file, live.take.startSec, { target: live.take.target, keep, durationSec: live.take.durationSec, original });
      setSavedLayerId(layer?.id);
      setTake(null);
    } catch (err) {
      setError(err.message || 'Could not save this take. Try again.');
    } finally {
      setPhase('idle');
    }
  }, []);
  const retry = useCallback(() => {
    const live = latest.current;
    const target = live.take?.target;
    const isBlocked = target?.key ? live.targetBlocked : live.newTrackBlocked;
    if (!target || live.phase !== 'idle' || isBlocked) return;
    setTake(null);
    void begin(target);
  }, [begin]);
  const dismiss = useCallback(() => setError(''), []);
  const discard = useCallback(() => { setTake(null); setError(''); }, []);
  return useMemo(() => ({
    phase, take, savedLayerId, error, elapsed, capturing,
    start, startFor: begin, retry, stop, save,
    blocked, newTrackBlocked, targetBlocked,
    touchUp, keepOriginal, dismiss, discard,
  }), [phase, take, savedLayerId, error, capturing, start, begin, retry, stop, save, blocked, newTrackBlocked, targetBlocked, touchUp, keepOriginal, dismiss, discard]);
}
