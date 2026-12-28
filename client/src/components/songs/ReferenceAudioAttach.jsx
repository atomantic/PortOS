/**
 * ReferenceAudioAttach — the edit-tab controls that get audio ONTO a round
 * reference: file upload, mic capture while the reference video plays, URL
 * download and MuScriptor MIDI transcription. Split from ReferenceAnalysis so
 * the edit form does not pull the analysis workbench into its chunk.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, Download, Loader2, Mic, Music, Square, Upload, X } from '../icons';
import toast from '../ui/Toast';
import FilePickerButton from '../ui/FilePickerButton';
import { JobStage } from '../ui/JobProgress.jsx';
import InlineStatus from '../ui/InlineStatus.jsx';
import { uploadFile, getUploadUrl } from '../../services/apiMedia.js';
import { TEMP_ID_RE } from '../../lib/roundDraft.js';
import {
  transcribeReferenceMidi,
  referenceMidiTranscriptionEventsUrl,
  cancelReferenceMidiTranscription,
} from '../../services/apiRounds.js';
import useReferenceAudioImport from './useReferenceAudioImport.js';
import useMidiTranscription from '../../hooks/useMidiTranscription.js';
import MidiInstallModal from '../install/MidiInstallModal.jsx';
import MidiGatedModal from '../install/MidiGatedModal.jsx';
import MidiVisualization from './MidiVisualization.jsx';
import { startMemoRecording, arrayBufferToBase64 } from '../../lib/audioRecorder';
import { formatBytes } from '../../lib/formatters';
import { MUSCRIPTOR_MODELS, DEFAULT_MUSCRIPTOR_MODEL } from '../../lib/muscriptorModels.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// Client-side guard for the base64-JSON upload path: the server body limit is
// 55 MB and base64 inflates ~4/3, so cap the raw file well under that.
const MAX_AUDIO_BYTES = 35 * 1024 * 1024;

// --- Attach controls (edit-tab reference card) ------------------------------

/**
 * Upload-or-record controls for attaching audio to one reference. Calls
 * `onUpdate(key, value)` against the parent draft (same contract as the other
 * reference fields); the file itself is uploaded immediately so it exists,
 * matching the recordings flow (upload now, persist the filename on Save).
 */
export default function ReferenceAudioAttach({ reference, onUpdate, roundId }) {
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [url, setUrl] = useState('');
  // MuScriptor model size for the next transcription (default balances
  // quality/speed). Read fresh inside startRequest — useSseJobSlot invokes the
  // latest closure each kickoff, so a change here applies to the next run.
  const [midiModel, setMidiModel] = useState(DEFAULT_MUSCRIPTOR_MODEL);
  const handleRef = useRef(null);

  // "Download audio from URL" (#2120) — best-effort yt-dlp fetch straight onto
  // the reference. On completion the returned uploads-dir filename is set on the
  // draft (flipping to the attached state). A SAVED reference also gets the file
  // attached server-side as the download finishes, so a reload before Save keeps
  // it (#9943); a row still carrying a temp id exists only in this draft, so for
  // that one the user Saves to keep it, same as upload/mic capture.
  const savedTarget = roundId && !TEMP_ID_RE.test(reference.id)
    ? { roundId, referenceId: reference.id }
    : null;
  const audioImport = useReferenceAudioImport({
    target: savedTarget,
    onComplete: (filename) => { setUrl(''); onUpdate('audioFilename', filename); },
  });

  // Audio → MIDI transcription (MuScriptor) — turn the attached audio into a
  // .mid. Same explicit-save model as the other reference fields: the returned
  // uploads filename lands on the draft; the user Saves to keep it.
  const midiJob = useMidiTranscription({
    startRequest: (filename) => transcribeReferenceMidi(filename, midiModel, { silent: true }),
    eventsUrl: referenceMidiTranscriptionEventsUrl,
    cancelRequest: cancelReferenceMidiTranscription,
    onComplete: ({ filename }, sourceAudio) => {
      // The .mid is a transcription OF the audio captured at kickoff — if the
      // reference's audio was swapped while it ran, drop the stale result
      // rather than attaching the old recording's MIDI to the new audio.
      if (sourceAudio !== reference.audioFilename) return;
      onUpdate('midiFilename', filename);
      toast.success('MIDI transcribed — Save the song to keep it');
    },
  });
  const downloadSwapRef = useSwapFocus(audioImport.active);
  const midiSwapRef = useSwapFocus(midiJob.active);

  // Never leave the mic open on unmount (deferred-work cleanup rule).
  useEffect(() => () => { handleRef.current?.cancel(); }, []);

  const saveUpload = useCallback(async (base64, name) => {
    setBusy(true);
    const result = await uploadFile(base64, name, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Failed to upload audio');
      return null;
    });
    setBusy(false);
    if (!result?.filename) return;
    onUpdate('audioFilename', result.filename);
    toast.success('Audio attached — Save the song to keep it');
  }, [onUpdate]);

  const onFile = useCallback(async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_AUDIO_BYTES) {
      toast.error(`Audio file too large (max ${formatBytes(MAX_AUDIO_BYTES, 0)})`);
      return;
    }
    const bytes = await file.arrayBuffer();
    await saveUpload(arrayBufferToBase64(bytes), file.name || 'reference-audio');
  }, [saveUpload]);

  const startRecord = useCallback(async () => {
    const handle = await startMemoRecording().catch((err) => {
      toast.error(err?.message || 'Microphone access denied');
      return null;
    });
    if (!handle) return;
    handleRef.current = handle;
    setRecording(true);
  }, []);

  const stopRecord = useCallback(async () => {
    const handle = handleRef.current;
    if (!handle) return;
    handleRef.current = null;
    setRecording(false);
    const take = await handle.stop().catch((err) => {
      toast.error(err?.message || 'Recording failed');
      return null;
    });
    if (!take) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await saveUpload(take.audioBase64, `ref-${ts}.wav`);
  }, [saveUpload]);

  if (reference.audioFilename) {
    return (
      <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <MidiInstallModal {...midiJob.installGate} />
        <MidiGatedModal {...midiJob.gatedGate} />
        <span className="flex items-center gap-1.5 text-xs text-port-success">
          <AudioLines size={14} /> Audio attached
        </span>
        <audio aria-label="Attached reference audio" controls preload="none" src={getUploadUrl(reference.audioFilename)} className="h-8 max-w-[180px]" />
        {reference.midiFilename ? (
          <>
            <a
              href={getUploadUrl(reference.midiFilename)}
              download
              className="flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-port-border text-port-accent hover:bg-port-border/50"
              title="Download the transcribed MIDI file"
            >
              <Music size={13} /> MIDI
            </a>
            <button
              type="button"
              onClick={() => onUpdate('midiFilename', '')}
              title="Remove the MIDI transcription" aria-label="Remove the MIDI transcription"
              className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1 px-1.5 py-1 text-xs rounded-lg border border-port-border text-gray-400 hover:text-port-error"
            >
              <X size={13} />
            </button>
          </>
        ) : midiJob.active ? (
          <span className="flex items-center gap-1.5 px-2 py-1 text-xs rounded-lg border border-port-border text-gray-300">
            <InlineStatus iconSize={13} className="gap-1.5">{midiJob.stageLabel}</InlineStatus>
            <button ref={midiSwapRef} type="button" onClick={midiJob.cancel} title="Cancel MIDI transcription" aria-label="Cancel MIDI transcription" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ml-1 text-gray-400 hover:text-port-error">
              <X size={13} />
            </button>
          </span>
        ) : (
          <>
            <select
              value={midiModel}
              onChange={(e) => setMidiModel(e.target.value)}
              aria-label="MuScriptor model size"
              title="MuScriptor model size — larger is higher quality but slower and a bigger first-use download"
              className="bg-port-bg border border-port-border rounded-lg px-1.5 py-1 text-xs text-white capitalize focus:border-port-accent focus:outline-hidden"
            >
              {MUSCRIPTOR_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <button
              ref={midiSwapRef}
              type="button"
              onClick={() => midiJob.start(reference.audioFilename)}
              title={`Transcribe this audio to MIDI with MuScriptor (${midiModel} model, local — installs automatically on first use)`}
              className="flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-port-border text-gray-300 hover:text-white hover:bg-port-border/50"
            >
              <Music size={13} /> Transcribe MIDI
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            // Segments are offsets into THIS audio — and the MIDI was
            // transcribed from it — clear them with it so stale artifacts
            // can't resurrect against a different recording. An in-flight
            // transcription is of this audio too; cancel it (no-op when idle).
            midiJob.cancel();
            onUpdate('segments', []);
            onUpdate('midiFilename', '');
            onUpdate('audioFilename', '');
          }}
          className="flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-port-border text-gray-400 hover:text-port-error"
        >
          <X size={13} /> Remove audio
        </button>
      </div>
      {reference.midiFilename && (
        <MidiVisualization url={getUploadUrl(reference.midiFilename)} filename={reference.midiFilename} />
      )}
      </div>
    );
  }

  const downloading = audioImport.active;
  const downloadLabel = audioImport.stage === 'extracting'
    ? 'Extracting…'
    : audioImport.stage === 'importing'
      ? 'Saving…'
      : `Downloading ${audioImport.percent}%`;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <FilePickerButton
          accept="audio/*"
          onChange={onFile}
          disabled={busy || recording || downloading}
          ariaLabel="Upload audio file"
          className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-port-border text-gray-300 hover:text-white hover:bg-port-border/50"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Upload audio
        </FilePickerButton>
        {recording ? (
          <button type="button" onClick={stopRecord} className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg bg-port-error text-white hover:bg-port-error/90 animate-pulse">
            <Square size={14} /> Stop capture
          </button>
        ) : (
          <button
            type="button"
            onClick={startRecord}
            disabled={busy || downloading}
            title="Record through the mic while the reference video plays"
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-port-border text-gray-300 hover:text-white hover:bg-port-border/50 disabled:opacity-50"
          >
            <Mic size={14} /> Capture from mic
          </button>
        )}
        {downloading ? (
          <span className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-port-border text-gray-300">
            <JobStage iconSize={14} className="gap-1.5" label={downloadLabel} />
            <button ref={downloadSwapRef} type="button" onClick={audioImport.cancel} title="Cancel download" aria-label="Cancel download" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ml-1 text-gray-400 hover:text-port-error">
              <X size={13} />
            </button>
          </span>
        ) : (
          <div className="flex items-center gap-1">
            <input
              ref={downloadSwapRef}
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); audioImport.start(url); } }}
              placeholder="Paste a video URL…"
              disabled={busy || recording}
              aria-label="Reference audio URL to download"
              className="px-2 py-1.5 text-xs rounded-lg border border-port-border bg-port-bg text-gray-200 w-44 disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => audioImport.start(url)}
              disabled={busy || recording || !url.trim()}
              title="Download audio from a URL via yt-dlp"
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-port-border text-gray-300 hover:text-white hover:bg-port-border/50 disabled:opacity-50"
            >
              <Download size={14} /> Download
            </button>
          </div>
        )}
      </div>
      <span className="text-xs text-gray-600">Upload a screen-recording’s audio, capture the mic while the video plays, or download audio from a URL (needs yt-dlp installed).</span>
    </div>
  );
}