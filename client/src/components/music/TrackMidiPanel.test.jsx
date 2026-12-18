import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../lib/router/index.js';

const slot = vi.hoisted(() => ({ start: vi.fn(), attach: vi.fn(), options: null }));
vi.mock('../../hooks/useMidiTranscription.js', () => ({
  default: (options) => {
    slot.options = options;
    return { active: false, stageLabel: '', start: slot.start, attach: slot.attach, cancel: vi.fn(), installGate: { open: false }, gatedGate: { open: false } };
  },
}));
vi.mock('../install/MidiInstallModal.jsx', () => ({ default: () => null }));
vi.mock('../install/MidiGatedModal.jsx', () => ({ default: () => null }));
vi.mock('../songs/MidiVisualization.jsx', () => ({ default: ({ filename }) => <div data-testid="midi-roll">{filename}</div> }));
vi.mock('../../services/apiTrackMidi.js', () => ({
  getTrackMidi: vi.fn(),
  transcribeTrackMidi: vi.fn(async () => ({ jobId: 'job-1' })),
  cancelTrackMidiTranscription: vi.fn(),
  trackMidiEventsUrl: (id) => `/events/${id}`,
}));

import TrackMidiPanel from './TrackMidiPanel.jsx';
import { getTrackMidi, transcribeTrackMidi } from '../../services/apiTrackMidi.js';

function Where() {
  const { pathname, state } = useLocation();
  return <div data-testid="where">{pathname} {JSON.stringify(state)}</div>;
}

const renderPanel = (props = {}) => render(
  <MemoryRouter initialEntries={['/music/daw/track/track-1']}>
    <Routes>
      <Route path="/music/daw/track/:id" element={<TrackMidiPanel trackId="track-1" title="Example Song" {...props} />} />
      <Route path="/music/daw/code/synth" element={<Where />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => vi.clearAllMocks());

describe('<TrackMidiPanel>', () => {
  it('starts a transcription with the chosen model and applies the finished pointer', async () => {
    getTrackMidi.mockResolvedValue({ midiTranscription: null, jobId: null });
    renderPanel();
    const button = await screen.findByRole('button', { name: /Transcribe to MIDI/ });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('MuScriptor model size'), { target: { value: 'large' } });
    fireEvent.click(button);
    expect(slot.start).toHaveBeenCalledWith('track-1');
    await slot.options.startRequest('track-1');
    expect(transcribeTrackMidi).toHaveBeenCalledWith('track-1', { model: 'large' }, { silent: true });
    expect(screen.queryByRole('button', { name: 'Open MIDI in PortOS Synth' })).toBeNull();

    await waitFor(() => slot.options.onComplete({ midiTranscription: { filename: 'take-midi.mid', model: 'large' } }, 'track-1'));
    expect(await screen.findByTestId('midi-roll')).toHaveTextContent('take-midi.mid');
  });

  it('re-attaches a running job and opens the transcription in PortOS Synth', async () => {
    getTrackMidi.mockResolvedValue({ midiTranscription: { filename: 'take-midi.mid', model: 'small' }, jobId: 'job-7' });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Open MIDI in PortOS Synth' }));
    expect(slot.attach).toHaveBeenCalledWith('job-7', 'track-1');
    expect(screen.getByTestId('where')).toHaveTextContent('/music/daw/code/synth {"midiTrack":{"trackId":"track-1","title":"Example Song"}}');
  });

  it('calls onOpenInSynth in-DAW when provided instead of navigating away', async () => {
    const onOpenInSynth = vi.fn();
    getTrackMidi.mockResolvedValue({ midiTranscription: { filename: 'take-midi.mid', model: 'small' }, jobId: null });
    renderPanel({ onOpenInSynth });
    fireEvent.click(await screen.findByRole('button', { name: 'Open MIDI in PortOS Synth' }));
    expect(onOpenInSynth).toHaveBeenCalledWith({
      trackId: 'track-1',
      title: 'Example Song',
      midi: { filename: 'take-midi.mid', model: 'small' },
    });
  });
});
