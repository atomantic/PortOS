import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const getGalleryImages = vi.fn();
const getVideoHistoryByIds = vi.fn();
vi.mock('../../services/apiImageVideo.js', () => ({
  getGalleryImages: (...a) => getGalleryImages(...a),
  getVideoHistoryByIds: (...a) => getVideoHistoryByIds(...a),
}));

const { default: FilmShotEditor } = await import('./FilmShotEditor.jsx');
const { useFilmTakeFacts } = await import('./useFilmTakeShortfalls.js');

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: '', heading: 'door', action: '', takes: [] };
const still = { name: 'Still', filename: 'door.png', src: '/data/images/door.png', video: false };
const clip = { name: 'Clip', filename: 'door.mp4', src: '/data/videos/door.mp4', video: true };

function Editor({ choices }) {
  const { shortfalls, models } = useFilmTakeFacts(choices);
  return <FilmShotEditor shot={shot} scenes={[shot]} choices={choices} shortfalls={shortfalls} takeModels={models}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />;
}

beforeEach(() => {
  getGalleryImages.mockReset().mockResolvedValue([]);
  getVideoHistoryByIds.mockReset().mockResolvedValue([]);
});

describe('Film take delivery shortfall (#24706)', () => {
  it('shows the cropped-still chip read from the image sidecar', async () => {
    getGalleryImages.mockResolvedValue([{ filename: 'door.png', deliveryShortfall: { aspectCrop: { from: '16:9', to: '2.39:1' } } }]);
    render(<Editor choices={[still]} />);
    await waitFor(() => expect(screen.getAllByTestId('film-take-delivery-shortfall').length).toBeGreaterThan(0));
    expect(screen.getAllByTestId('film-take-delivery-shortfall')[0]).toHaveTextContent('Cropped from 16:9');
    expect(getGalleryImages).toHaveBeenCalledWith(['door.png'], { silent: true });
  });

  it('shows the short-clip chip read from the video history entry', async () => {
    getVideoHistoryByIds.mockResolvedValue([{ id: 'door', filename: 'door.mp4', deliveryShortfall: { seconds: { asked: 8, delivered: 5 } } }]);
    render(<Editor choices={[clip]} />);
    await waitFor(() => expect(screen.getAllByTestId('film-take-delivery-shortfall')[0]).toHaveTextContent('8 s asked · 5 s delivered'));
    expect(getVideoHistoryByIds).toHaveBeenCalledWith(['door'], { silent: true });
  });

  it('shows a verified model badge for the exact saved file, preserving its take label', async () => {
    getVideoHistoryByIds.mockResolvedValue([{ id: 'door', filename: 'door.mp4', modelId: 'grok' }]);
    render(<Editor choices={[clip]} />);
    expect(await screen.findByText('Grok')).toBeVisible();
    expect(screen.getByRole('button', { name: /Grok/ })).toBeInTheDocument();
  });

  it('shows no chip for a clean delivery or a failed lookup', async () => {
    getGalleryImages.mockRejectedValue(new Error('offline'));
    getVideoHistoryByIds.mockResolvedValue([{ id: 'door', filename: 'door.mp4' }]);
    render(<Editor choices={[still, clip]} />);
    await waitFor(() => expect(getVideoHistoryByIds).toHaveBeenCalled());
    expect(screen.queryByTestId('film-take-delivery-shortfall')).toBeNull();
  });
});
