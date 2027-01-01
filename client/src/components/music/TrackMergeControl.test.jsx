import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TrackMergeControl from './TrackMergeControl.jsx';

vi.mock('../../services/apiTracks.js', () => ({
  listTrackSummaries: async () => [
    { id: 'track-current', title: 'Harbor Lights' },
    { id: 'track-older', title: 'Harbor Lights', createdAt: '2026-01-05T12:00:00Z' },
    { id: 'track-newer', title: 'Harbor Lights', createdAt: '2026-03-09T12:00:00Z' },
  ],
}));

it('shows different options for tracks that share a title', async () => {
  render(<TrackMergeControl trackId="track-current" onMerge={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Merge into another track' }));
  await screen.findByLabelText(/Move every take/);

  const [, ...options] = screen.getAllByRole('option');
  expect(options.map((option) => option.value)).toEqual(['track-older', 'track-newer']);
  expect(options[0].textContent).not.toBe(options[1].textContent);
});
