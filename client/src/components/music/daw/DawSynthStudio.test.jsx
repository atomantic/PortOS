import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encodeMidiFile, parseMidiFile } from '../../../../../server/lib/midiFile.js';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';

vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import DawSynthStudio from './DawSynthStudio';
import { MAX_MIDI_BYTES } from './DawMidiTransfer';
import { downloadBlob } from '../../../lib/downloadBlob';
import toast from '../../ui/Toast';

const SAMPLE_SOURCE = 'export default song({ title: "Night Drive", bpm: 100, bars: 1 }, { kick: sound("kick*4"), lead: note("c4 e4") });';

const compileLive = (source = SAMPLE_SOURCE) => ({
  status: 'live',
  source,
  validated: validateSynthScore({ score: compileSongSynth(source) }, source),
});

const midiBytes = ({ tempos = [{ timeSec: 0, bpm: 120 }], tracks = [{ name: 'Lead', program: 80 }], notes } = {}) => encodeMidiFile({
  tempos,
  tracks,
  notes: notes ?? [
    { midi: 72, startSec: 0, durationSec: 0.5 },
    { midi: 74, startSec: 1, durationSec: 0.5 },
  ],
});

const openStudio = (props = {}) => {
  const onChange = props.onChange ?? vi.fn();
  const lane = props.lane ?? { id: 'lane-1', name: 'Synth Lead', synthSource: SAMPLE_SOURCE };
  render(
    <DawSynthStudio
      lane={lane}
      live={props.live === undefined ? compileLive(lane.synthSource) : props.live}
      engine={null}
      playing={false}
      maxLength={props.maxLength ?? 65536}
      onSeek={vi.fn()}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Synth studio/ }));
  return { onChange };
};

beforeEach(() => vi.clearAllMocks());

describe('<DawSynthStudio> MIDI import and export', () => {
  it('imports a .mid file on the chosen grid and replaces the lane source', async () => {
    const { onChange } = openStudio({ live: null });
    expect(screen.getByText('MIDI · import or export .mid')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Import MIDI from/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export .mid' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Grid'), { target: { value: '8' } });
    const file = new File([midiBytes()], 'My Riff.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [file] } });

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const nextSource = onChange.mock.calls[0][0];
    expect(nextSource).toContain('quantized to 1/8 notes');
    const raw = compileSongSynth(nextSource);
    expect(raw.title).toBe('My Riff');
    expect(raw.bpm).toBe(120);
    expect(validateSynthScore({ score: raw }, nextSource).ok).toBe(true);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Imported 1 part, 1 bar at 120 BPM\. Undo restores/));
  });

  it('reports dropped notes when a MIDI file exceeds import limits', async () => {
    // 130 bars of notes at 120 BPM (2 seconds per bar) exceeds the default 128-bar limit.
    const notes = [
      { midi: 60, startSec: 0, durationSec: 0.5 },
      { midi: 64, startSec: 260, durationSec: 0.5 },
      { midi: 67, startSec: 262, durationSec: 0.5 },
    ];
    const { onChange } = openStudio();
    const file = new File([midiBytes({ notes })], 'Long Song.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [file] } });

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/2 notes outside the import limits were left out\./));
  });

  it('rejects a file over 8 MB without changing the lane', async () => {
    const { onChange } = openStudio();
    const big = new File([new Uint8Array(16)], 'huge.mid', { type: 'audio/midi' });
    Object.defineProperty(big, 'size', { value: MAX_MIDI_BYTES + 1 });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [big] } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That MIDI file is larger than 8 MB.'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rejects a MIDI file with no notes without changing the lane', async () => {
    const { onChange } = openStudio();
    const empty = new File([midiBytes({ notes: [] })], 'empty.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [empty] } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The MIDI file has no notes to import.'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rejects a broken MIDI file without changing the lane', async () => {
    const { onChange } = openStudio();
    const broken = new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], 'broken.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [broken] } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Not a MIDI file/i)));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses an imported score that exceeds the lane source limit', async () => {
    const { onChange } = openStudio({ maxLength: 50 });
    const file = new File([midiBytes()], 'My Riff.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [file] } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/lane source limit/)));
    expect(onChange).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('exports the compiled score as a .mid file that parseMidiFile reads back with the same notes', () => {
    openStudio();
    const exportBtn = screen.getByRole('button', { name: 'Export .mid' });
    expect(exportBtn).toBeEnabled();

    fireEvent.click(exportBtn);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [bytes, filename, type] = downloadBlob.mock.calls[0];
    expect([filename, type]).toEqual(['Night-Drive.mid', 'audio/midi']);

    const parsed = parseMidiFile(bytes);
    expect(parsed.tempos[0].bpm).toBe(100);
    const leadTrack = parsed.tracks.find((t) => t.name === 'lead');
    const kickTrack = parsed.tracks.find((t) => t.name === 'kick');
    expect(leadTrack?.drums).toBe(false);
    expect(kickTrack?.drums).toBe(true);
    expect(parsed.notes.filter((n) => n.track === leadTrack.index).map((n) => n.midi)).toEqual([60, 64]);
    expect(parsed.notes.filter((n) => n.track === kickTrack.index)).toHaveLength(4);
  });

  it('falls back to the lane name for the exported filename when the score has no title', () => {
    const untitled = 'export default song({ bpm: 110, bars: 1 }, { lead: note("c4") });';
    openStudio({
      lane: { id: 'lane-1', name: 'Warm Pad', synthSource: untitled },
      live: compileLive(untitled),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export .mid' }));
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Uint8Array), 'Warm-Pad.mid', 'audio/midi');
  });

  it('disables export when the compiled score is stale or compilation failed, while keeping import enabled', () => {
    const editedSource = 'export default song({ title: "Edited", bpm: 120, bars: 1 }, { lead: note("d4") });';
    openStudio({
      lane: { id: 'lane-1', name: 'Synth Lead', synthSource: editedSource },
      live: { ...compileLive(SAMPLE_SOURCE), status: 'error', error: 'SyntaxError' },
    });

    expect(screen.getByRole('button', { name: 'Export .mid' })).toBeDisabled();
    expect(screen.getByLabelText('Import .mid')).toBeEnabled();
  });

  it('does not claim Undo restores the previous source when re-importing identical MIDI', async () => {
    const bytes = midiBytes();
    const { onChange: firstChange } = openStudio({ live: null });
    const firstFile = new File([bytes], 'Same.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [firstFile] } });
    await waitFor(() => expect(firstChange).toHaveBeenCalledTimes(1));
    const generated = firstChange.mock.calls[0][0];

    vi.clearAllMocks();
    const secondChange = vi.fn();
    render(
      <DawSynthStudio
        lane={{ id: 'lane-2', name: 'Synth Lead', synthSource: generated }}
        live={compileLive(generated)}
        engine={null}
        playing={false}
        maxLength={65536}
        onSeek={vi.fn()}
        onChange={secondChange}
      />,
    );
    const toggles = screen.getAllByRole('button', { name: /Synth studio/ });
    fireEvent.click(toggles.at(-1));
    const inputs = screen.getAllByLabelText('Import .mid');
    fireEvent.change(inputs.at(-1), { target: { files: [new File([bytes], 'Same.mid', { type: 'audio/midi' })] } });

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('already up to date')));
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringContaining('Undo restores'));
    expect(secondChange).not.toHaveBeenCalled();
  });
});
