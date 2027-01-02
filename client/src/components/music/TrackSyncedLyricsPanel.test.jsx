import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiTracks.js', () => ({
  getTrackLyricCues: vi.fn(),
  saveTrackLyricLine: vi.fn(),
  startTrackLyricAlign: vi.fn(),
  cancelTrackLyricAlign: vi.fn(),
  trackLyricAlignEventsUrl: (id) => `/api/tracks/lyrics/align/${id}/events`,
  trackLyricExportUrl: (id, format) => `/api/tracks/${id}/lyrics/export?format=${format}`,
  trackAudioUrl: (name) => `/data/music/${name}`,
}));
vi.mock('../../hooks/useSseJobSlot.js', () => ({ default: vi.fn() }));
vi.mock('../../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn() }));

import { getTrackLyricCues, saveTrackLyricLine } from '../../services/apiTracks.js';
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import TrackSyncedLyricsPanel, { activeCueIndex } from './TrackSyncedLyricsPanel.jsx';

const stored = {
  alignmentSource: 'mms-fa',
  cues: [
    { id: 'a', text: 'First line', startSec: 1, endSec: 3 },
    { id: 'b', text: 'Second line', startSec: 3, endSec: 5 },
  ],
};
const idleJob = { active: false, percent: 0, stage: null, start: vi.fn(), cancel: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  useSseJobSlot.mockReturnValue(idleJob);
});

describe('activeCueIndex', () => {
  it('finds the line being sung and none before the first or after the last end', () => {
    expect(activeCueIndex(stored.cues, 0.5)).toBe(-1);
    expect(activeCueIndex(stored.cues, 2)).toBe(0);
    expect(activeCueIndex(stored.cues, 3)).toBe(1);
    expect(activeCueIndex(stored.cues, 5)).toBe(-1);
  });
});

describe('TrackSyncedLyricsPanel', () => {
  it('shows aligned lines, highlights the playing one, seeks on click and offers exports', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: stored });
    const { container } = render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    const second = await screen.findByRole('button', { name: /Second line/ });
    const audio = container.querySelector('audio');
    audio.play = vi.fn(() => Promise.resolve());

    audio.currentTime = 4;
    fireEvent.timeUpdate(audio);
    expect(second).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /First line/ })).not.toHaveAttribute('aria-current');

    fireEvent.click(screen.getByRole('button', { name: /First line/ }));
    expect(audio.currentTime).toBe(1);
    expect(audio.play).toHaveBeenCalled();

    expect(screen.getByRole('link', { name: 'Export LRC' })).toHaveAttribute('href', '/api/tracks/track-1/lyrics/export?format=lrc');
    expect(screen.getByRole('link', { name: 'Export VTT' })).toHaveAttribute('download');
    expect(screen.getByRole('button', { name: 'Re-align lyrics' })).toBeEnabled();
  });

  it('marks an untimed line in a timed list as needing a start', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: { ...stored, cues: [stored.cues[0], { ...stored.cues[1], startSec: null, endSec: null }] } });
    render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    expect(await screen.findByText('Needs a start')).toBeInTheDocument();
    expect(screen.getAllByText('Needs a start')).toHaveLength(1);
  });

  it('saves only the line start at the playhead', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: stored });
    saveTrackLyricLine.mockResolvedValue({ lyricCues: { ...stored, cues: [{ id: 'a', text: 'First line', startSec: 1.5, endSec: 3 }, stored.cues[1]] } });
    const { container } = render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    await screen.findByRole('button', { name: /First line/ });
    container.querySelector('audio').currentTime = 1.5;
    fireEvent.click(screen.getByRole('button', { name: 'Set start of line 1 to playhead' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledWith('track-1', undefined, { id: 'a', startSec: 1.5 }, { silent: true }));
    expect(await screen.findByText('0:01.5', { exact: false })).toBeInTheDocument();
  });

  it('shows lines edited elsewhere when this track changes', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: stored });
    render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    await screen.findByRole('button', { name: /First line/ });
    getTrackLyricCues.mockResolvedValue({ lyricCues: { ...stored, cues: [{ ...stored.cues[0], text: 'Corrected line' }, stored.cues[1]] } });
    const changed = (id) => act(async () => { useSocketEvent.mock.calls.findLast(([event]) => event === 'track:changed')[1]({ id }); });
    await changed('other');
    expect(getTrackLyricCues).toHaveBeenCalledTimes(1);
    await changed('track-1');
    expect(await screen.findByRole('button', { name: /Corrected line/ })).toBeInTheDocument();
  });

  it('shows the current lines after a refused edit', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: stored });
    saveTrackLyricLine.mockRejectedValue(new Error('replaced'));
    render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    const button = await screen.findByRole('button', { name: 'Set start of line 1 to playhead' });
    getTrackLyricCues.mockResolvedValue({ lyricCues: { ...stored, cues: [{ ...stored.cues[0], id: 'new', text: 'Newer line' }] } });
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: /Newer line/ })).toBeInTheDocument();
  });

  it('offers Align on an unaligned track, disabled without lyrics, and shows live progress', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: null });
    const { rerender } = render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    const align = await screen.findByRole('button', { name: 'Align lyrics' });
    fireEvent.click(align);
    expect(idleJob.start).toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Export LRC' })).toBeNull();

    rerender(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics={false} />);
    expect(screen.getByRole('button', { name: 'Align lyrics' })).toBeDisabled();

    useSseJobSlot.mockReturnValue({ ...idleJob, active: true, stage: 'transcribing', percent: 40 });
    rerender(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    expect(screen.getByRole('status')).toHaveTextContent(/^Transcribing$/);
    expect(screen.getByText('40%')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(idleJob.cancel).toHaveBeenCalled();
  });

  it('reports a load failure instead of an empty state', async () => {
    getTrackLyricCues.mockRejectedValue(new Error('boom'));
    render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'));
  });
});
