// #25030: a Film shot's Screen travel setting, its prompt chip and the in-draft take's badge.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const getClipTravel = vi.fn();
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  getClipTravel: (...args) => getClipTravel(...args),
}));

const { FilmTakesPromptPanel, filmTakeTravelEntries } = await import('./FilmShotPrompt.jsx');
const { default: useClipTravelAdvice } = await import('../../hooks/useClipTravelAdvice.js');

const shot = { sceneId: 'road', startSec: 0, endSec: 4, estimated: false, direction: 'Tracking.', heading: 'road', action: 'A car drives.', takes: [], dialogue: [], narration: [], notes: [] };
const take = { name: 'Clip 1', video: true, filename: 'clip-1.mp4', src: '/data/videos/clip-1.mp4' };

function Panel({ screenTravel, onPatchFinishing, mirror = false, onTrimTake = null }) {
  const travel = useClipTravelAdvice(filmTakeTravelEntries([take]), { screenTravel, mirrored: mirror });
  return (
    <FilmTakesPromptPanel workId="w" shot={shot} take={take} choices={[take]} shortfalls={new Map()} travel={travel}
      savedFinishing={screenTravel ? { screenTravel, ...(mirror ? { mirror: true } : {}) } : null} onTrimTake={onTrimTake} onPatchFinishing={onPatchFinishing} onPreviewFinishing={vi.fn()} onSettleFinishing={vi.fn()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={vi.fn()} generateBlocked={false}
      promptContext={{ title: 'T', worldStyle: '', cast: { characters: [], places: [] }, savedPrompt: null, screenTravel, mirrored: mirror, onSavePrompt: vi.fn(), onOpen: vi.fn() }} />
  );
}

beforeEach(() => {
  getClipTravel.mockReset();
  getClipTravel.mockResolvedValue({ travel: { 'clip-1': { direction: 'mixed', confidence: 0.9, flipAtSec: 2.4, from: 'right', to: 'left' } } });
});

describe('Film screen travel', () => {
  it('saves the setting from the shot panel', () => {
    const onPatchFinishing = vi.fn();
    render(<Panel screenTravel={null} onPatchFinishing={onPatchFinishing} />);
    fireEvent.change(screen.getByLabelText('Screen travel'), { target: { value: 'left' } });
    expect(onPatchFinishing).toHaveBeenCalledWith('road', { screenTravel: 'left' });
  });

  it('badges the take by its history id and starts the clip where it turns the right way', async () => {
    const onPatchFinishing = vi.fn();
    render(<Panel screenTravel="left" onPatchFinishing={onPatchFinishing} />);
    expect(getClipTravel).toHaveBeenCalledWith(['clip-1'], { silent: true });
    await waitFor(() => expect(screen.getByText('Moves left to right until 2.4 s')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Trim at 2.4 s' }));
    expect(onPatchFinishing).toHaveBeenCalledWith('road', { clipStartSec: 2.4 });
    expect(screen.getByLabelText('Sent to the generator').value).toContain('Direction of travel: right to left across the frame');
  });

  it('offers Mirror for a take that travels the wrong way and asks the clip for the other way once ticked', async () => {
    getClipTravel.mockResolvedValue({ travel: { 'clip-1': { direction: 'left', confidence: 0.9, flipAtSec: null } } });
    const onPatchFinishing = vi.fn();
    const { rerender } = render(<Panel screenTravel="right" onPatchFinishing={onPatchFinishing} />);
    await waitFor(() => expect(screen.getByText('Moves right to left')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Mirror' }));
    expect(onPatchFinishing).toHaveBeenCalledWith('road', { mirror: true });
    rerender(<Panel screenTravel="right" onPatchFinishing={onPatchFinishing} mirror />);
    await waitFor(() => expect(screen.queryByTestId('clip-travel-badge')).toBeNull());
    expect(screen.getByLabelText('Mirror')).toBeChecked();
    expect(screen.getByLabelText('Sent to the generator').value).toContain('Direction of travel: right to left across the frame');
  });

  it('offers a trimmed copy for a take that travels the right way only before its turn', async () => {
    getClipTravel.mockResolvedValue({ travel: { 'clip-1': { direction: 'mixed', confidence: 0.9, flipAtSec: 2.4, from: 'right', to: 'left' } } });
    const onTrimTake = vi.fn();
    render(<Panel screenTravel="right" onPatchFinishing={vi.fn()} onTrimTake={onTrimTake} />);
    await waitFor(() => expect(screen.getByText('Moves right to left from 2.4 s')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Trim at 2.4 s' }));
    expect(onTrimTake).toHaveBeenCalledWith(expect.objectContaining({ filename: 'clip-1.mp4' }), { endSec: 2.4 });
  });

  it('shows nothing new and asks nothing without a setting', () => {
    render(<Panel screenTravel={null} onPatchFinishing={vi.fn()} />);
    expect(screen.queryByTestId('clip-travel-badge')).toBeNull();
    expect(getClipTravel).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Sent to the generator').value).not.toContain('Direction of travel');
  });
});
