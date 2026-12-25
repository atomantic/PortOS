/**
 * useMicTake — one microphone recording, from opening the microphone until it is saved.
 *
 * A finished take is kept until `save(take)` resolves or `discard()` is called, so a
 * failed save can be tried again. Leaving the page asks first (`guard`), and `hold`
 * says why a surrounding dialog must stay open. Render it with `MicTakeControls`.
 */

import { useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';

/**
 * @param {object} options
 * @param {MediaTrackConstraints|boolean} [options.constraints]
 * @param {(take: object) => Promise<void>} options.save - rejects to keep the take.
 * @param {(action: () => Promise<void>) => void} [options.run] - owner of the save and its error display;
 *   without it the hook shows the error itself.
 * @param {() => object} [options.capture] - read when recording starts, and merged into the take.
 * @param {(take: object) => void} [options.onDrop] - a finished take that was never saved is going away.
 * @param {number} [options.maxMs] - stop by itself after this long.
 */
export default function useMicTake({ constraints = true, save, run, capture, onDrop, maxMs, sessionKey }) {
  const [recording, setRecording] = useState(null); // { startedAt, stream }
  const [take, setTake] = useState(null); // { blob, stamp, ...capture() } until it is saved
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false); // The browser is asking for the microphone.
  const [tried, setTried] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const recorderRef = useRef(null);
  const openingRef = useRef(false);
  const takeRef = useRef(null);
  const mounted = useMounted();
  const sessionKeyRef = useRef(sessionKey);
  const generationRef = useRef(0);
  if (sessionKeyRef.current !== sessionKey) {
    sessionKeyRef.current = sessionKey;
    generationRef.current += 1;
  }
  const prevResetKey = useRef(sessionKey);
  const latest = useRef(null);
  latest.current = { save, run, capture, onDrop };
  const supported = Boolean(globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
  const unsaved = Boolean(recording || take);
  const guard = useUnsavedChangesGuard(unsaved);

  let hold = '';
  if (recording) hold = 'Still recording. Stop to keep the take, or discard it.';
  else if (take) hold = saving ? 'Still saving the recording.' : 'The recording is not saved. Save it again, or discard it.';

  const keep = (next) => {
    takeRef.current = next;
    setTake(next);
  };
  const dropRecorder = () => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder) return;
    recorder.onstop = null;
    recorder.onerror = null;
    if (recorder.state !== 'inactive') recorder.stop();
    recorder.stream.getTracks().forEach((track) => track.stop());
  };
  const dropTake = () => {
    const dropped = takeRef.current;
    takeRef.current = null;
    if (dropped) latest.current.onDrop?.(dropped);
  };
  useEffect(() => {
    if (prevResetKey.current === sessionKey) return;
    prevResetKey.current = sessionKey;
    openingRef.current = false;
    dropRecorder();
    dropTake();
    setRecording(null);
    setTake(null);
    setSaving(false);
    setOpening(false);
    setTried(false);
    setElapsed(0);
    setError('');
  }, [sessionKey]);
  useEffect(() => () => { dropRecorder(); dropTake(); }, []);

  const stop = () => {
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
  };
  useEffect(() => {
    if (!recording) return undefined;
    // biome-ignore lint/plugin/lint-no-view-interval: Ticks the on-screen take length while the mic is open; no I/O.
    const timer = setInterval(() => setElapsed((Date.now() - recording.startedAt) / 1000), 250);
    const limit = maxMs ? setTimeout(stop, maxMs) : null;
    return () => {
      clearInterval(timer);
      clearTimeout(limit);
    };
  }, [recording, maxMs]);

  const persist = (next, gen = generationRef.current) => {
    if (generationRef.current !== gen) return;
    keep(next);
    setTried(true);
    setSaving(true);
    const action = async () => {
      try {
        await latest.current.save(next);
        if (generationRef.current !== gen) return;
        takeRef.current = null;
        if (mounted.current) setTake(null);
      } finally {
        if (mounted.current && generationRef.current === gen) setSaving(false);
      }
    };
    if (latest.current.run) latest.current.run(action);
    else action().catch((err) => {
      if (mounted.current && generationRef.current === gen) setError(err?.message || 'Could not save the recording');
    });
  };

  const start = async () => {
    if (openingRef.current || recorderRef.current || takeRef.current) return;
    const gen = generationRef.current;
    openingRef.current = true;
    setOpening(true);
    setError('');
    let stream = null;
    const closeMicrophone = () => stream?.getTracks().forEach((track) => track.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
      // The panel was closed or session changed while the browser asked for the microphone.
      if (!mounted.current || generationRef.current !== gen) {
        closeMicrophone();
        return;
      }
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const extra = latest.current.capture?.();
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      let failed = false;
      recorder.onerror = () => {
        failed = true;
        closeMicrophone();
        if (mounted.current && generationRef.current === gen) setError('Microphone recording failed.');
      };
      recorder.onstop = () => {
        closeMicrophone();
        if (recorderRef.current === recorder) recorderRef.current = null;
        if (!mounted.current || generationRef.current !== gen) return;
        setRecording(null);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const next = { ...extra, blob: new Blob(chunks, { type: recorder.mimeType }), stamp };
        if (!failed) persist(next, gen);
        // A cut-off recording is saved only when asked.
        else if (next.blob.size) {
          setTried(false);
          keep(next);
        }
      };
      recorder.start();
      recorderRef.current = recorder;
      setElapsed(0);
      setRecording({ startedAt: Date.now(), stream });
    } catch (err) {
      closeMicrophone();
      if (mounted.current && generationRef.current === gen) {
        setError(err?.name === 'NotAllowedError' ? 'Allow microphone access in the browser to record.' : err?.message || 'Could not open the microphone');
      }
    } finally {
      if (generationRef.current === gen) {
        openingRef.current = false;
        if (mounted.current) setOpening(false);
      }
    }
  };

  const retry = () => {
    if (!takeRef.current || saving) return;
    setError('');
    persist(takeRef.current);
  };
  const discard = () => {
    generationRef.current += 1;
    openingRef.current = false;
    dropRecorder();
    dropTake();
    setRecording(null);
    setTake(null);
    setSaving(false);
    setOpening(false);
    setError('');
  };

  return {
    supported, recording: Boolean(recording), stream: recording?.stream, take, unsaved, saving: Boolean(take) && saving,
    opening, tried, elapsed, error, hold, guard, start, stop, retry, discard,
  };
}
