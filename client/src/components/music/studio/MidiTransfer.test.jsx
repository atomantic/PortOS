import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encodeMidiFile, parseMidiFile } from '../../../../../server/lib/midiFile.js';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSongSynthScore } from '../../../../../server/lib/songSynth/songSynthScore.js';

vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../services/apiTrackMidi.js', () => ({ getTrackMidi: vi.fn(), fetchTrackMidiBytes: vi.fn() }));

import MidiTransfer from './MidiTransfer.jsx';
import { downloadBlob } from '../../../lib/downloadBlob';
import toast from '../../ui/Toast';
import { fetchTrackMidiBytes, getTrackMidi } from '../../../services/apiTrackMidi.js';

const midiBytes = (tempos = []) => encodeMidiFile({
  tempos, tracks: [{ name: 'Lead', program: 80 }],
  notes: [{ midi: 72, startSec: 0, durationSec: 0.5 }, { midi: 74, startSec: 1, durationSec: 0.5 }],
});

beforeEach(() => vi.clearAllMocks());

describe('<MidiTransfer>', () => {
  it('imports a local .mid file as compilable Synth code', async () => {
    const onImport = vi.fn();
    render(<MidiTransfer score={null} onImport={onImport} />);
    const file = new File([midiBytes([{ timeSec: 0, bpm: 120 }])], 'My Riff.mid', { type: 'audio/midi' });
    fireEvent.change(screen.getByLabelText('Import .mid'), { target: { files: [file] } });
    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    const raw = compileSongSynth(onImport.mock.calls[0][0]);
    expect(raw.title).toBe('My Riff');
    expect(validateSongSynthScore(JSON.parse(JSON.stringify(raw))).ok).toBe(true);
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('Undo revision'));
    expect(screen.getByRole('button', { name: 'Export .mid' })).toBeDisabled();
  });

  it('imports the linked track transcription at its measured tempo', async () => {
    getTrackMidi.mockResolvedValue({ midiTranscription: { filename: 't.mid', bpm: 60 } });
    fetchTrackMidiBytes.mockResolvedValue(midiBytes());
    const onImport = vi.fn();
    render(<MidiTransfer score={null} midiTrack={{ trackId: 'track-1', title: 'Example Song' }} onImport={onImport} />);
    fireEvent.click(screen.getByRole('button', { name: /Import MIDI from “Example Song”/ }));
    await waitFor(() => expect(onImport).toHaveBeenCalled());
    expect(getTrackMidi).toHaveBeenCalledWith('track-1', undefined, { silent: true });
    expect(compileSongSynth(onImport.mock.calls[0][0]).bpm).toBe(60);
  });

  it('names the missing transcription instead of importing', async () => {
    getTrackMidi.mockResolvedValue({ midiTranscription: null });
    const onImport = vi.fn();
    render(<MidiTransfer score={null} midiTrack={{ trackId: 'track-1' }} onImport={onImport} />);
    fireEvent.click(screen.getByRole('button', { name: /Import MIDI from/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/no MIDI transcription/)));
    expect(onImport).not.toHaveBeenCalled();
  });

  it('exports the played score as a .mid download', () => {
    const score = validateSongSynthScore(JSON.parse(JSON.stringify(compileSongSynth(
      'export default song({ title: "Night Drive", bpm: 100, bars: 1 }, { kick: sound("kick*4"), lead: note("c4 e4") });',
    )))).score;
    render(<MidiTransfer score={score} onImport={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export .mid' }));
    const [bytes, name, type] = downloadBlob.mock.calls[0];
    expect([name, type]).toEqual(['Night-Drive.mid', 'audio/midi']);
    const parsed = parseMidiFile(bytes);
    expect(parsed.tempos[0].bpm).toBe(100);
    expect(parsed.tracks.find((t) => t.name === 'kick').drums).toBe(true);
  });
});
