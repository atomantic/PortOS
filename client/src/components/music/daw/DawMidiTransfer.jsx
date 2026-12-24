/**
 * DawMidiTransfer — MIDI `.mid` import and export for a DAW PortOS Synth lane.
 *
 * Import parses a local `.mid` file in the browser, converts it to a Synth
 * module through `midiToSynthScore` on the chosen grid, and hands the new
 * source to the lane's `apply` handler as one undoable edit. Export encodes
 * the lane's compiled score with `synthScoreToMidi` and downloads it.
 */

import { useId, useState } from 'react';
import { parseMidiFile } from '../../../../../server/lib/midiFile.js';
import { MIDI_IMPORT_SUBDIVISIONS, midiToSynthScore, synthScoreToMidi } from '../../../../../server/lib/songSynth/songSynthMidi.js';
import useMounted from '../../../hooks/useMounted';
import { downloadBlob } from '../../../lib/downloadBlob';
import FilePickerButton from '../../ui/FilePickerButton';
import toast from '../../ui/Toast';

export const MAX_MIDI_BYTES = 8 * 1024 * 1024;
const safeName = (title) => (String(title || '').trim().replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '-') || 'portos-synth').slice(0, 80);

/** Convert MIDI bytes and describe what was kept and left out. */
export function convertMidi(bytes, { title, quantizeSubdivision }) {
  const parsed = parseMidiFile(bytes);
  const result = midiToSynthScore(parsed, { title, quantizeSubdivision });
  const lost = result.dropped.notes
    ? ` ${result.dropped.notes} note${result.dropped.notes === 1 ? '' : 's'} outside the import limits were left out.`
    : '';
  return {
    source: result.source,
    message: `Imported ${result.parts.length} part${result.parts.length === 1 ? '' : 's'}, ${result.bars} bar${result.bars === 1 ? '' : 's'} at ${result.bpm} BPM.${lost}`,
  };
}

export default function DawMidiTransfer({ score, title = '', disabled = false, onImport }) {
  const [grid, setGrid] = useState(16);
  const [busy, setBusy] = useState(false);
  const gridId = useId();
  const mounted = useMounted();

  const importFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_MIDI_BYTES) {
      toast.error('That MIDI file is larger than 8 MB.');
      return;
    }
    setBusy(true);
    try {
      const converted = convertMidi(await file.arrayBuffer(), {
        title: file.name.replace(/\.midi?$/i, ''),
        quantizeSubdivision: grid,
      });
      if (!mounted.current) return;
      const outcome = onImport(converted.source);
      if (outcome === 'unchanged') {
        toast.success(`${converted.message} Lane source is already up to date.`);
      } else if (outcome !== 'rejected' && outcome !== false) {
        toast.success(`${converted.message} Undo restores the previous source.`);
      }
    } catch (error) {
      if (mounted.current) toast.error(error?.message || 'Could not import the MIDI file');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const exportMidi = () => {
    try {
      downloadBlob(synthScoreToMidi(score), `${safeName(score.title || title)}.mid`, 'audio/midi');
    } catch (error) {
      toast.error(error?.message || 'Could not export MIDI');
    }
  };

  const locked = disabled || busy;
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer">MIDI · import or export .mid</summary>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <FilePickerButton accept=".mid,.midi,audio/midi,audio/x-midi" onChange={importFile} disabled={locked} className="port-btn port-btn-secondary">
          {busy ? 'Importing…' : 'Import .mid'}
        </FilePickerButton>
        <div className="flex items-center gap-1">
          <label htmlFor={gridId}>Grid</label>
          <select
            id={gridId}
            className="min-h-[40px] rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text"
            value={grid}
            disabled={locked}
            onChange={(e) => setGrid(Number(e.target.value))}
          >
            {MIDI_IMPORT_SUBDIVISIONS.map((value) => <option key={value} value={value}>1/{value}</option>)}
          </select>
        </div>
        <button type="button" className="port-btn port-btn-secondary" disabled={locked || !score} onClick={exportMidi}>
          Export .mid
        </button>
      </div>
      <p className="mt-2 text-port-text-muted">
        Import replaces the lane source with one part per MIDI track (drums share a kit) quantized to the grid. Export writes the compiled score with drums on channel 10.
      </p>
    </details>
  );
}
