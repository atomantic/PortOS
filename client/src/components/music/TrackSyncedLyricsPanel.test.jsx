import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiTracks.js', () => ({
  getTrackLyricCues: vi.fn(),
  saveTrackLyricCues: vi.fn(),
  startTrackLyricAlign: vi.fn(),
  cancelTrackLyricAlign: vi.fn(),
  trackLyricAlignEventsUrl: (id) => `/api/tracks/lyrics/align/${id}/events`,
  trackLyricExportUrl: (id, format) => `/api/tracks/${id}/lyrics/export?format=${format}`,
  trackAudioUrl: (name) => `/data/music/${name}`,
}));
vi.mock('../../hooks/useSseJobSlot.js', () => ({ default: vi.fn() }));

import { getTrackLyricCues, saveTrackLyricCues } from '../../services/apiTracks.js';
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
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

  it('saves a line start at the playhead as set by hand and drops its stale word timings', async () => {
    const withWords = { ...stored, cues: [{ ...stored.cues[0], words: [{ w: 'First', startSec: 1, endSec: 2, conf: 'matched' }] }, stored.cues[1]] };
    getTrackLyricCues.mockResolvedValue({ lyricCues: withWords });
    saveTrackLyricCues.mockResolvedValue({ lyricCues: { ...withWords, cues: [{ id: 'a', text: 'First line', startSec: 1.5, endSec: 3 }, stored.cues[1]] } });
    const { container } = render(<TrackSyncedLyricsPanel trackId="track-1" audioFilename="take.wav" hasLyrics />);
    await screen.findByRole('button', { name: /First line/ });
    container.querySelector('audio').currentTime = 1.5;
    fireEvent.click(screen.getByRole('button', { name: 'Set start of line 1 to playhead' }));
    await waitFor(() => expect(saveTrackLyricCues).toHaveBeenCalledWith('track-1', undefined,
      [{ id: 'a', text: 'First line', startSet: true, startSec: 1.5, endSec: 3 }, stored.cues[1]], 'a', { silent: true }));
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
