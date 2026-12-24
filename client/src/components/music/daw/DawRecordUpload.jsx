/**
 * DawRecordUpload — the Add lane tab for new audio: upload a file, or record
 * the microphone. A recording is placed where the playhead was when it began.
 * Until it is on its lane, only its Discard button drops it: `onHold(reason)`
 * keeps the dialog open, and leaving the page asks first.
 * Formats the music library does not store (a browser recording, AIFF) are
 * decoded and saved as WAV first.
 */

import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Upload } from '../../icons';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useMounted from '../../../hooks/useMounted.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import { formatTimecode } from '../../../lib/formatters';
import FilePickerButton from '../../ui/FilePickerButton';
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

export default function DawRecordUpload({ busy, full = false, add, onHold, decode, playhead, onAudio }) {
  const [recording, setRecording] = useState(null); // { startedAt }
  const [take, setTake] = useState(null); // A finished recording until its lane is saved: { blob, stamp, startSec }
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const recorderRef = useRef(null);
  const openingRef = useRef(false);
  const mounted = useMounted();
  const canRecord = Boolean(globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
  const unsaved = Boolean(recording || take);
  const saving = Boolean(take) && busy;
  const canDiscard = unsaved && !saving;
  const recordRef = useSwapFocus(canDiscard);
  const guard = useUnsavedChangesGuard(unsaved);

  let hold = '';
  if (recording) hold = 'Still recording. Stop to keep the take, or discard it.';
  else if (take) hold = saving ? 'Still saving the recording.' : 'The recording is not saved. Save it again, or discard it.';
  useEffect(() => { onHold(hold); }, [onHold, hold]);
  useEffect(() => () => onHold(''), [onHold]);

  const dropRecording = () => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder) return;
    recorder.onstop = null;
    if (recorder.state !== 'inactive') recorder.stop();
    recorder.stream.getTracks().forEach((track) => track.stop());
  };
  useEffect(() => dropRecording, []);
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

  // A failed save keeps the take, so it can be saved again.
  const saveTake = (next) => {
    setTake(next);
    add(async () => {
      const { blob, stamp, startSec } = next;
      await onAudio(await libraryAudioFile(blob, `recording-${stamp}.webm`, decode), { title: `Recording ${stamp}`, startSec });
      setTake(null);
    });
  };

  const start = async () => {
    if (openingRef.current) return;
    openingRef.current = true;
    setError('');
    let stream = null;
    const closeMicrophone = () => stream?.getTracks().forEach((track) => track.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
      // The dialog was closed while the browser asked for the microphone.
      if (!mounted.current) {
        closeMicrophone();
        return;
      }
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const startSec = playhead();
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      recorder.onstop = () => {
        closeMicrophone();
        recorderRef.current = null;
        setRecording(null);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        saveTake({ blob: new Blob(chunks, { type: recorder.mimeType }), stamp, startSec });
      };
      recorder.start();
      recorderRef.current = recorder;
      setElapsed(0);
      setRecording({ startedAt: Date.now() });
    } catch (err) {
      closeMicrophone();
      setError(err?.name === 'NotAllowedError' ? 'Allow microphone access in the browser to record.' : err?.message || 'Could not open the microphone');
    } finally {
      openingRef.current = false;
    }
  };
  const press = () => {
    if (recording) {
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
    } else if (!take) start();
    else if (!saving) saveTake(take);
  };
  const discard = () => {
    dropRecording();
    setRecording(null);
    setTake(null);
  };

  let label = 'Record microphone';
  if (recording) label = `Stop recording (${formatTimecode(elapsed)})`;
  else if (take) label = saving ? 'Saving the recording…' : 'Save the recording again';

  return (
    <div className="space-y-3 text-sm text-gray-300">
      <div className="space-y-1">
        <p>Upload an audio file. It is saved to the music library as a track and laid on a new lane at bar 1.</p>
        <FilePickerButton accept="audio/*,.aif,.aiff" className={GHOST_BTN} disabled={busy || full || unsaved}
          onChange={(event) => upload(event.target.files?.[0])}>
          <Upload className="h-4 w-4" /> Choose audio file
        </FilePickerButton>
      </div>
      <div className="space-y-1">
        <p>Record the microphone. The take starts where the playhead is now ({formatTimecode(playhead())}).</p>
        {canRecord ? (
          <div className="flex flex-wrap gap-2">
            {/* One button for every step, so it keeps keyboard focus from the start to the saved take. */}
            <button ref={recordRef} type="button" className={unsaved ? PRIMARY_BTN : GHOST_BTN} disabled={!unsaved && (busy || full)} aria-disabled={saving || undefined} onClick={press}>
              {recording ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />} {label}
            </button>
            {canDiscard && <button type="button" className={GHOST_BTN} onClick={discard}>Discard</button>}
          </div>
        ) : <p className="text-xs text-gray-500">This browser cannot record audio.</p>}
        {recording && <p role="status" className="text-xs text-port-error">Recording…</p>}
      </div>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Leave and discard the microphone recording?"
        label="Discard the microphone recording"
        cancelText="Stay"
        onDiscard={guard.proceed}
      />
    </div>
  );
}
