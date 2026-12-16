/**
 * DawRecordUpload — the Add lane tab for new audio: upload a file, or record
 * the microphone. A recording is placed where the playhead was when it began.
 * Formats the music library does not store (a browser recording, AIFF) are
 * decoded and saved as WAV first.
 */

import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Upload } from '../../icons';
import { formatTimecode } from '../../../lib/formatters';
import { GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import { audioBufferToWav, isLibraryAudioName } from './dawWav.js';

// Raw capture: the browser's speech processing (AGC, noise suppression, echo
// cancellation) colors an instrument or vocal take.
const MIC_CONSTRAINTS = { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } };
const baseName = (name) => name.replace(/\.[^.]+$/, '') || 'Audio';

/** A file the library accepts: the original, or a WAV decoded from it. */
export async function libraryAudioFile(blob, name, decode) {
  if (isLibraryAudioName(name)) return blob instanceof File ? blob : new File([blob], name, { type: blob.type });
  const buffer = await decode(await blob.arrayBuffer());
  return new File([audioBufferToWav(buffer)], `${baseName(name)}.wav`, { type: 'audio/wav' });
}

export default function DawRecordUpload({ busy, add, decode, playhead, onAudio }) {
  const [recording, setRecording] = useState(null); // { startedAt, startSec }
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const recorderRef = useRef(null);
  const canRecord = Boolean(globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.MediaRecorder);

  useEffect(() => () => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.onstop = null;
      if (recorder.state !== 'inactive') recorder.stop();
      recorder.stream.getTracks().forEach((track) => track.stop());
    }
  }, []);
  useEffect(() => {
    if (!recording) return undefined;
    // biome-ignore lint/plugin/lint-no-view-interval: Ticks the on-screen take length while the mic is open; no I/O.
    const timer = setInterval(() => setElapsed((Date.now() - recording.startedAt) / 1000), 250);
    return () => clearInterval(timer);
  }, [recording]);

  const upload = (file) => {
    if (!file) return;
    setError('');
    add(async () => onAudio(await libraryAudioFile(file, file.name, decode), { title: baseName(file.name), startSec: 0 }));
  };

  const start = async () => {
    setError('');
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const startSec = playhead();
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorderRef.current = null;
        setRecording(null);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const blob = new Blob(chunks, { type: recorder.mimeType });
        add(async () => onAudio(await libraryAudioFile(blob, `recording-${stamp}.webm`, decode), { title: `Recording ${stamp}`, startSec }));
      };
      recorder.start();
      recorderRef.current = recorder;
      setElapsed(0);
      setRecording({ startedAt: Date.now(), startSec });
    } catch (err) {
      stream?.getTracks().forEach((track) => track.stop());
      setError(err?.name === 'NotAllowedError' ? 'Allow microphone access in the browser to record.' : err?.message || 'Could not open the microphone');
    }
  };
  const stop = () => recorderRef.current?.stop();

  return (
    <div className="space-y-3 text-sm text-gray-300">
      <div className="space-y-1">
        <p>Upload an audio file. It is saved to the music library as a track and laid on a new lane at bar 1.</p>
        <label className={`${GHOST_BTN} cursor-pointer`}>
          <Upload className="h-4 w-4" /> Choose audio file
          <input type="file" accept="audio/*,.aif,.aiff" className="sr-only" disabled={busy || !!recording}
            onChange={(event) => { upload(event.target.files?.[0]); event.target.value = ''; }} />
        </label>
      </div>
      <div className="space-y-1">
        <p>Record the microphone. The take starts where the playhead is now ({formatTimecode(playhead())}).</p>
        {canRecord ? (
          recording ? (
            <button type="button" className={PRIMARY_BTN} onClick={stop}>
              <Square className="h-4 w-4" /> Stop recording ({formatTimecode(elapsed)})
            </button>
          ) : (
            <button type="button" className={GHOST_BTN} disabled={busy} onClick={start}><Mic className="h-4 w-4" /> Record microphone</button>
          )
        ) : <p className="text-xs text-gray-500">This browser cannot record audio.</p>}
        {recording && <p role="status" className="text-xs text-port-error">Recording…</p>}
      </div>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
    </div>
  );
}
