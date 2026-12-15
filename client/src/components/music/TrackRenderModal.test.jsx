import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TrackRenderModal from './TrackRenderModal';
import { copyToClipboard } from '../../lib/clipboard';

import { analyzeTrack, getTrackIntel, setTrackManualTempo, setTrackSections } from '../../services/apiTracks.js';

vi.mock('../../services/apiTracks.js', async original => ({
  ...await original(), analyzeTrack: vi.fn(), getTrackIntel: vi.fn(), setTrackManualTempo: vi.fn(), setTrackSections: vi.fn(),
}));
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));

describe('TrackRenderModal lyric provenance', () => {
  it('shows and copies the exact lyric sheet that conditioned a completed instrumental take', () => {
    const sentLyrics = '[intro]\n[instrumental]\n[outro]';
    render(<TrackRenderModal render={{
      id: 'take-1', audioFilename: 'take.wav', engine: 'minimax-music3', lyrics: '',
      sentLyrics, lyricAdditions: [{ id: 'instrumental-sections', label: 'Instrumental sections', text: sentLyrics }],
    }} onClose={vi.fn()} />);
    const region = screen.getByRole('region', { name: 'Lyrics sent to the model' });
    fireEvent.click(within(region).getByRole('button', { name: '+ Instrumental sections' }));
    expect(region.querySelector('p.whitespace-pre-wrap').textContent).toBe(sentLyrics);
    fireEvent.click(within(region).getByRole('button', { name: 'Show full prompt' }));
    expect(region.querySelector('pre').textContent).toBe(sentLyrics);
    fireEvent.click(within(region).getByRole('button', { name: 'Copy full prompt' }));
    expect(copyToClipboard).toHaveBeenCalledWith(sentLyrics, 'Full prompt copied');
  });
});

it('reads and edits measurements for the open take', async () => {
  const sections = [{ label: 'Intro', startSec: 0, endSec: 8 }];
  const audioAnalysis = { bpm: 100, durationSec: 8, key: { key: 'C', mode: 'major' }, sections };
  getTrackIntel.mockResolvedValue(null);
  analyzeTrack.mockResolvedValue({ audioAnalysis });
  setTrackManualTempo.mockResolvedValue({ audioAnalysis: { ...audioAnalysis, bpm: 110 } });
  setTrackSections.mockResolvedValue({ audioAnalysis: { ...audioAnalysis, bpm: 110, sections: [{ ...sections[0], label: 'Verse' }] } });
  render(<TrackRenderModal trackId="track-a" render={{ id: 'take-b', audioFilename: 'alternate.wav' }} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'View audio analysis' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Analyze audio' }));
  expect(await screen.findByText('100 BPM · C major')).toBeInTheDocument();
  expect(analyzeTrack).toHaveBeenCalledWith('track-a', 'take-b', { refresh: false }, { silent: true });
  fireEvent.change(screen.getByLabelText('BPM'), { target: { value: '110' } });
  fireEvent.click(screen.getByRole('button', { name: 'Set tempo' }));
  expect(await screen.findByText('110 BPM · C major')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Edit sections (1)'));
  fireEvent.change(screen.getByLabelText('Section 1 name'), { target: { value: 'Verse' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save sections' }));
  await waitFor(() => expect(setTrackSections).toHaveBeenCalledWith('track-a', 'take-b', [{ ...sections[0], label: 'Verse' }], { silent: true }));
});
