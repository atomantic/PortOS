/**
 * MidiTransfer — the Synth studio's MIDI import and export.
 *
 * Import turns a `.mid` (a local file, or the track's MuScriptor transcription
 * named by `midiTrack` when the Tracks page opened the studio for it) into a song module through
 * `midiToSynthScore` and loads it like any other edit, so the code it replaces
 * stays one "Undo revision" away. Export encodes the accepted score with
 * `synthScoreToMidi` and downloads it. Both run in the page; nothing is sent.
 */
import { useState } from 'react';
import { parseMidiFile } from '../../../../../server/lib/midiFile.js';
import { MIDI_IMPORT_SUBDIVISIONS, midiToSynthScore, synthScoreToMidi } from '../../../../../server/lib/songSynth/songSynthMidi.js';
import { downloadBlob } from '../../../lib/downloadBlob';
import { fetchTrackMidiBytes, getTrackMidi } from '../../../services/apiTrackMidi.js';
import FilePickerButton from '../../ui/FilePickerButton';
import toast from '../../ui/Toast';
import useMounted from '../../../hooks/useMounted';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';

const MAX_MIDI_BYTES = 8 * 1024 * 1024;
const safeName = (title) => (String(title || '').trim().replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '-') || 'portos-synth').slice(0, 80);

/** Convert MIDI bytes and describe what was kept. */
export function convertMidi(bytes, { title, quantizeSubdivision, bpm }) {
  const parsed = parseMidiFile(bytes);
  // A transcription written at one tempo is read in real time at the measured song tempo.
  const result = midiToSynthScore(parsed, { title, quantizeSubdivision, ...(bpm && parsed.tempos.length <= 1 && { bpm }) });
  const lost = result.dropped.notes ? ` ${result.dropped.notes} notes outside the import limits were left out.` : '';
  return { source: result.source, message: `Imported ${result.parts.length} part${result.parts.length === 1 ? '' : 's'}, ${result.bars} bars at ${result.bpm} BPM.${lost}` };
}

export default function MidiTransfer({ score, disabled, midiTrack: linked = null, onImport }) {
  const [grid, setGrid] = useState(16);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();

  const load = async (read, title, bpm) => {
    setBusy(true);
    try {
      const converted = convertMidi(await read(), { title, quantizeSubdivision: grid, bpm });
      if (!mounted.current) return;
      onImport(converted.source);
      toast.success(`${converted.message} Undo revision restores the previous code.`);
    } catch (error) {
      if (mounted.current) toast.error(error?.message || 'Could not import the MIDI file');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const importFile = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_MIDI_BYTES) { toast.error('That MIDI file is larger than 8 MB.'); return; }
    return load(() => file.arrayBuffer(), file.name.replace(/\.midi?$/i, ''));
  };

  const importTrack = async () => {
    const { midiTranscription } = await getTrackMidi(linked.trackId, linked.renderId, { silent: true })
      .catch(() => ({ midiTranscription: undefined }));
    if (midiTranscription === undefined) { toast.error('Could not read the track’s MIDI transcription.'); return; }
    if (!midiTranscription) { toast.error('This track has no MIDI transcription yet. Transcribe it on the Tracks page.'); return; }
    await load(() => fetchTrackMidiBytes(midiTranscription), linked.title || 'Transcribed track', midiTranscription.bpm);
  };

  const exportMidi = () => {
    try {
      downloadBlob(synthScoreToMidi(score), `${safeName(score.title)}.mid`, 'audio/midi');
    } catch (error) {
      toast.error(error?.message || 'Could not export MIDI');
    }
  };

  const locked = disabled || busy;
  return (
    <details className="rounded border border-port-border p-2 text-xs" open={!!linked}>
      <summary className="cursor-pointer">MIDI · import or export .mid</summary>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        {linked && (
          <button type="button" className={PRIMARY_BTN} disabled={locked} onClick={importTrack}>
            {busy ? 'Importing…' : `Import MIDI from “${linked.title || 'track'}”`}
          </button>
        )}
        <FilePickerButton accept=".mid,.midi,audio/midi,audio/x-midi" onChange={importFile} disabled={locked} className={GHOST_BTN}>
          Import .mid
        </FilePickerButton>
        <label className="flex items-center gap-1">
          <span>Grid</span>
          <select className={FIELD_CLASS} value={grid} disabled={locked} onChange={(e) => setGrid(Number(e.target.value))}>
            {MIDI_IMPORT_SUBDIVISIONS.map((value) => <option key={value} value={value}>1/{value}</option>)}
          </select>
        </label>
        <button type="button" className={GHOST_BTN} disabled={locked || !score} onClick={exportMidi}>Export .mid</button>
      </div>
      <p className="mt-2 text-gray-400">Import replaces the code with one part per MIDI track (drums share a kit) quantized to the grid. Export writes the played score with drums on channel 10.</p>
    </details>
  );
}
