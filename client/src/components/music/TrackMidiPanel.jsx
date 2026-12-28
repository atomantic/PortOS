/**
 * TrackMidiPanel — transcribe a track's active take to MIDI with MuScriptor
 * and open the result in PortOS Synth.
 *
 * The transcription is saved on the take's audio intelligence (server
 * `trackAudioIntel/midi.js`); this panel reads it once, follows a running job
 * over SSE (re-attaching after a reload) and applies the job's terminal frame.
 * The runtime installs on first use through the shared MuScriptor modals.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Music, X } from '../icons';
import MidiVisualization from '../songs/MidiVisualization.jsx';
import MidiInstallModal from '../install/MidiInstallModal.jsx';
import MidiGatedModal from '../install/MidiGatedModal.jsx';
import useMidiTranscription from '../../hooks/useMidiTranscription.js';
import { DEFAULT_MUSCRIPTOR_MODEL, MUSCRIPTOR_MODELS } from '../../lib/muscriptorModels.js';
import { cancelTrackMidiTranscription, getTrackMidi, trackMidiEventsUrl, transcribeTrackMidi } from '../../services/apiTrackMidi.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { GHOST_BTN } from './designerStyles';
import InlineStatus from '../ui/InlineStatus.jsx';
import toast from '../ui/Toast';
import useSwapFocus from '../../hooks/useSwapFocus.js';

export default function TrackMidiPanel({ trackId, title, onOpenInSynth = null }) {
  const navigate = useNavigate();
  // undefined: not read yet; null: no transcription for this take.
  const [midi, setMidi] = useState(undefined);
  const [model, setModel] = useState(DEFAULT_MUSCRIPTOR_MODEL);
  const job = useMidiTranscription({
    startRequest: (id) => transcribeTrackMidi(id, { model }, { silent: true }),
    eventsUrl: trackMidiEventsUrl,
    cancelRequest: cancelTrackMidiTranscription,
    onComplete: (frame, id) => {
      if (id !== trackId || !frame.midiTranscription) return;
      setMidi(frame.midiTranscription);
      toast.success('MIDI transcription ready');
    },
  });
  const swapRef = useSwapFocus(job.active);

  useEffect(() => {
    let live = true;
    getTrackMidi(trackId, undefined, { silent: true }).then((found) => {
      if (!live) return;
      setMidi(found?.midiTranscription ?? null);
      if (found?.jobId) job.attach(found.jobId, trackId);
    }).catch(() => { if (live) setMidi(null); });
    return () => { live = false; };
  }, [trackId]);

  const openInSynth = () => {
    if (onOpenInSynth) {
      onOpenInSynth({ trackId, title: title || '', midi });
      return;
    }
    navigate('/music/daw/code/synth', { state: { midiTrack: { trackId, title: title || '' } } });
  };

  return (
    <div className="space-y-1">
      <MidiInstallModal {...job.installGate} />
      <MidiGatedModal {...job.gatedGate} />
      <span className="block text-xs uppercase tracking-wider text-gray-500">Track MIDI</span>
      <div className="flex flex-wrap items-center gap-2">
        {job.active ? (
          <span className="flex items-center gap-1.5 px-2 py-1 text-xs rounded-lg border border-port-border text-gray-300">
            <InlineStatus iconSize={13} className="gap-1.5">{job.stageLabel}</InlineStatus>
            <button ref={swapRef} type="button" onClick={job.cancel} title="Cancel MIDI transcription" aria-label="Cancel MIDI transcription"
              className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ml-1 text-gray-400 hover:text-port-error">
              <X size={13} />
            </button>
          </span>
        ) : (
          <>
            <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="MuScriptor model size"
              title="MuScriptor model size: larger is more accurate but slower and a bigger first-use download"
              className="bg-port-bg border border-port-border rounded-lg px-1.5 py-1 text-xs text-white capitalize focus:border-port-accent focus:outline-hidden">
              {MUSCRIPTOR_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <button ref={swapRef} type="button" className={GHOST_BTN} disabled={midi === undefined} onClick={() => job.start(trackId)}
              title="Transcribe the active take to MIDI with MuScriptor (local; installs on first use)">
              <Music size={13} /> {midi ? 'Transcribe again' : 'Transcribe to MIDI'}
            </button>
          </>
        )}
        {midi && (
          <button type="button" className={GHOST_BTN} onClick={openInSynth}>Open MIDI in PortOS Synth</button>
        )}
      </div>
      {midi && <MidiVisualization url={trackAudioUrl(midi.filename)} filename={midi.filename} model={midi.model} />}
    </div>
  );
}
