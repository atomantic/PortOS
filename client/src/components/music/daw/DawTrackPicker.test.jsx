import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { formatDateTime } from '../../../lib/formatters';
import { getTrack } from '../../../services/apiTracks.js';
import DawTrackPicker from './DawTrackPicker';

const updatedAt = '2026-01-02T03:04:00.000Z';
vi.mock('../../../services/apiTracks.js', () => ({
  getTrack: vi.fn(),
  searchTrackSummaries: vi.fn(async () => ({ items: [], total: 0 })),
  listMusicLibrary: vi.fn(async () => ({ tracks: [
    { filename: 'music-a.wav', label: 'music-a', title: 'Door slam', updatedAt: '2026-01-02T03:04:00.000Z' },
    { filename: 'music-b.wav', label: 'music-b', updatedAt: '2026-01-02T03:04:00.000Z' },
  ] })),
}));
vi.mock('../studio/CodeSongLibrary', () => ({
  default: ({ onSavedPick }) => <button type="button" onClick={() => onSavedPick({ trackId: 't1', title: 'Example Song' })}>Pick saved song</button>,
}));

describe('DawTrackPicker audio files', () => {
  it('shows and searches the title, and a date for a file without one', async () => {
    render(<DawTrackPicker onImport={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Browse audio files' }));
    expect(await screen.findByText('Door slam')).toBeInTheDocument();
    expect(screen.getByText(`Audio from ${formatDateTime(updatedAt)}`)).toBeInTheDocument();
    expect(screen.queryByText('music-b')).toBeNull();

    fireEvent.change(screen.getByLabelText('Search audio files'), { target: { value: 'door' } });
    expect(screen.getByText('Door slam')).toBeInTheDocument();
    expect(screen.queryByText(/Audio from/)).toBeNull();
  });
});

describe('DawTrackPicker takes', () => {
  it("shows a take's own name before the engine", async () => {
    getTrack.mockResolvedValue({ id: 't1', title: 'Example Song', renders: [
      { id: 'r1', audioFilename: 'a.wav', engine: 'example-engine', title: 'Slow chorus' },
      { id: 'r2', audioFilename: 'b.wav', engine: 'example-engine' },
    ] });
    render(<DawTrackPicker onImport={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick saved song' }));
    expect(await screen.findByText('Slow chorus · example-engine')).toBeInTheDocument();
    expect(screen.getByText('example-engine')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Example Song take Slow chorus' })).toBeInTheDocument();
  });
});
