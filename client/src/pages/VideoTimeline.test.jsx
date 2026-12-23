import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiImageVideo.js', () => ({
  listTimelineProjects: vi.fn(),
  listVideoHistory: vi.fn(),
  getVideoHistoryByIds: vi.fn(),
  createTimelineProject: vi.fn(),
  deleteTimelineProject: vi.fn(),
}));
vi.mock('../components/ui/Toast');
vi.mock('../components/settings/MediaSettingsDrawer', () => ({
  default: ({ open, onClose }) => (open ? (
    <div role="dialog" aria-label="Media Generation Settings">
      <button type="button" onClick={onClose}>Close drawer</button>
    </div>
  ) : null),
}));

import VideoTimeline from './VideoTimeline.jsx';
import { listTimelineProjects, listVideoHistory, getVideoHistoryByIds, deleteTimelineProject } from '../services/apiImageVideo.js';

describe('VideoTimeline page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listTimelineProjects.mockResolvedValue([]);
    getVideoHistoryByIds.mockResolvedValue([]);
  });

  it('renders ListLoadError with retry on failed timeline projects load', async () => {
    listTimelineProjects.mockRejectedValueOnce(new Error('Projects 500 error'));
    render(
      <MemoryRouter>
        <VideoTimeline />
      </MemoryRouter>
    );
    await act(async () => {});

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load timeline projects — Projects 500 error');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText(/No timeline projects yet/)).not.toBeInTheDocument();

    listTimelineProjects.mockResolvedValueOnce([]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/No timeline projects yet/)).toBeInTheDocument();
  });

  it('looks up only each project’s first clip and renders its card image', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      { id: 'proj-1', name: 'Example project', segments: [
        { type: 'clip', clipId: 'first', outSec: 4 },
        { type: 'clip', clipId: 'second', outSec: 2 },
      ] },
      { id: 'proj-2', name: 'Legacy project', clips: [{ clipId: 'legacy', outSec: 3 }] },
      { id: 'proj-3', name: 'Still project', segments: [{ type: 'still', assetKind: 'images', assetFile: 'still.png', durationSec: 2 }], clips: [{ clipId: 'stale' }] },
    ]);
    getVideoHistoryByIds.mockResolvedValueOnce([
      { id: 'first', thumbnail: 'first.jpg', numFrames: 24, fps: 24 }, { id: 'legacy', thumbnail: 'legacy.jpg' },
    ]);
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    await act(async () => {});

    expect(listVideoHistory).not.toHaveBeenCalled();
    expect(getVideoHistoryByIds).toHaveBeenCalledExactlyOnceWith(['first', 'legacy'], { silent: true });
    const imageFor = name => screen.getByRole('link', { name: `Open ${name}` }).querySelector('img');
    expect(screen.getByText('0:06')).toBeInTheDocument();
    expect(imageFor('Example project')).toHaveAttribute('src', '/data/video-poster-thumbnails/first.webp');
    expect(imageFor('Legacy project')).toHaveAttribute('src', '/data/video-poster-thumbnails/legacy.webp');
    expect(imageFor('Still project')).toHaveAttribute('src', '/data/image-thumbnails/still.webp');
  });

  it('lets the user retry a failed thumbnail lookup while keeping the project cards', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      { id: 'proj-1', name: 'Example project', clips: [{ clipId: 'first', outSec: 4 }] },
    ]);
    getVideoHistoryByIds.mockRejectedValueOnce(new Error('History 500 error'));
    getVideoHistoryByIds.mockResolvedValueOnce([{ id: 'first', thumbnail: 'first.jpg' }]);
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load project thumbnails — History 500 error');
    const cover = screen.getByRole('link', { name: 'Open Example project' });
    expect(cover.querySelector('img')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(cover.querySelector('img')).toHaveAttribute('src', '/data/video-poster-thumbnails/first.webp');
  });

  it('deletes a project only after confirmation', async () => {
    listTimelineProjects.mockResolvedValue([{ id: 'proj-1', name: 'Example project', clips: [] }]);
    deleteTimelineProject.mockResolvedValue({});

    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    expect(deleteTimelineProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteTimelineProject).not.toHaveBeenCalled();
    expect(screen.getByText('Example project')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete project' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    expect(deleteTimelineProject).toHaveBeenCalledExactlyOnceWith('proj-1', { silent: true });
  });

  it('renders projects and duration when loaded', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      { id: 'proj-1', name: 'Cyberpunk Chase', updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), clips: [{ id: 'clip-1', type: 'clip', clipId: 'clip-1', durationSec: 10 }] },
    ]);
    render(
      <MemoryRouter>
        <VideoTimeline />
      </MemoryRouter>
    );
    await act(async () => {});

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Cyberpunk Chase')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Cyberpunk Chase' })).toHaveAttribute('href', '/media/timeline/proj-1');
    expect(screen.getByText('1 block')).toBeInTheDocument();
    expect(screen.getByText('edited 2d ago')).toBeInTheDocument();
    expect(screen.queryByText(/No timeline projects yet/)).not.toBeInTheDocument();
  });

  it('opens MediaSettingsDrawer from the Settings button', async () => {
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    await act(async () => {});

    expect(screen.queryByRole('dialog', { name: 'Media Generation Settings' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('dialog', { name: 'Media Generation Settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(screen.queryByRole('dialog', { name: 'Media Generation Settings' })).toBeNull();
  });
});
