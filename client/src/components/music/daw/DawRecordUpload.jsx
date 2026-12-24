/**
 * DawRecordUpload — the Add lane tab for new audio: upload a file, or record
 * the microphone. A recording is placed where the playhead was when it began.
 * Until a recording is on its lane, only its Discard button drops it: `onHold(reason)`
 * keeps the dialog open, and leaving the page asks first. A failed save is tried
 * again on the same track; a track that got no audio is removed.
 * Formats the music library does not store (a browser recording, AIFF) are
 * decoded and saved as WAV first.
 */

import { useEffect, useRef, useState } from 'react';
import { Upload } from '../../icons';
import { formatTimecode } from '../../../lib/formatters';
import FilePickerButton from '../../ui/FilePickerButton';
import { GHOST_BTN } from '../designerStyles';
import MicTakeControls from '../MicTakeControls';
import useMicTake from '../useMicTake.js';
import { createAudioSave } from './dawAudioSave.js';
import { audioBufferToWav, isLibraryAudioName } from './dawWav.js';

// Raw capture: the browser's speech processing (AGC, noise suppression, echo
// cancellation) colors an instrument or vocal take.
const MIC_CONSTRAINTS = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const baseName = (name) => name.replace(/\.[^.]+$/, '') || 'Audio';

/** A file the library accepts: the original, or a WAV decoded from it. */
export async function libraryAudioFile(blob, name, decode) {
  if (isLibraryAudioName(name)) return blob instanceof File ? blob : new File([blob], name, { type: blob.type });
  const buffer = await decode(await blob.arrayBuffer());
  return new File([audioBufferToWav(buffer)], `${baseName(name)}.wav`, { type: 'audio/wav' });
}

export default function DawRecordUpload({ busy, full = false, add, onHold, decode, playhead, onAudio }) {
  const [picked, setPicked] = useState(null); // { file, audio } until its lane is saved
  const pickedRef = useRef(null);
  const mic = useMicTake({
    constraints: MIC_CONSTRAINTS,
    run: add,
    capture: () => ({ startSec: playhead(), audio: createAudioSave() }),
    onDrop: (take) => take.audio.drop(),
    save: ({ audio, blob, stamp, startSec }) => onAudio(audio, () => libraryAudioFile(blob, `recording-${stamp}.webm`, decode), { title: `Recording ${stamp}`, startSec }),
  });
  const { hold } = mic;
  useEffect(() => { onHold(hold); }, [onHold, hold]);
  useEffect(() => () => onHold(''), [onHold]);

  const keepPicked = (next) => {
    pickedRef.current = next;
    setPicked(next);
  };
  const dropPicked = () => {
    pickedRef.current?.audio.drop();
    pickedRef.current = null;
  };
  useEffect(() => dropPicked, []);

  const saveFile = (next) => add(async () => {
    const { file, audio } = next;
    try {
      await onAudio(audio, () => libraryAudioFile(file, file.name, decode), { title: baseName(file.name), startSec: 0 });
    } catch (err) {
      // Only the file still chosen offers another try.
      if (pickedRef.current?.audio === audio) keepPicked({ ...next, failed: true });
      throw err;
    }
    keepPicked(null);
  });
  const upload = (event) => {
    const file = event.target.files?.[0];
    // Cleared so that choosing the same file again is a change.
    event.target.value = '';
    if (!file) return;
    dropPicked();
    const next = { file, audio: createAudioSave() };
    keepPicked(next);
    saveFile(next);
  };
  const discardPicked = () => {
    dropPicked();
    setPicked(null);
  };

  return (
    <div className="space-y-3 text-sm text-gray-300">
      <div className="space-y-1">
        <p>Upload an audio file. It is saved to the music library as a track and laid on a new lane at bar 1.</p>
        <FilePickerButton accept="audio/*,.aif,.aiff" className={GHOST_BTN} disabled={busy || full || mic.unsaved || mic.opening}
          onChange={upload}>
          <Upload className="h-4 w-4" /> Choose audio file
        </FilePickerButton>
        {picked?.failed && (
          <div className="flex flex-wrap gap-2">
            {/* Not `disabled` while saving, so it keeps keyboard focus. A recording in progress would be lost when this closes the dialog. */}
            <button type="button" className={GHOST_BTN} disabled={full || mic.unsaved || mic.opening} aria-disabled={busy || undefined} onClick={() => { if (!busy) saveFile(picked); }}>Save {picked.file.name} again</button>
            <button type="button" className={GHOST_BTN} aria-disabled={busy || undefined} onClick={() => { if (!busy) discardPicked(); }}>Discard file</button>
          </div>
        )}
      </div>
      <div className="space-y-1">
        <p>Record the microphone. The take starts where the playhead is now ({formatTimecode(playhead())}).</p>
        <MicTakeControls mic={mic} disabled={busy || full} />
      </div>
    </div>
  );
}
