import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiImageVideo.js', () => ({
  listTimelineProjects: vi.fn(),
  listVideoHistory: vi.fn(),
  createTimelineProject: vi.fn(),
  deleteTimelineProject: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import VideoTimeline from './VideoTimeline.jsx';
import { listTimelineProjects, listVideoHistory, deleteTimelineProject } from '../services/apiImageVideo.js';

describe('VideoTimeline page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listTimelineProjects.mockResolvedValue([]);
    listVideoHistory.mockResolvedValue([]);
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

  it('reads the stat-free compact clip catalog, not the full history', async () => {
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    await act(async () => {});
    expect(listVideoHistory).toHaveBeenCalledWith({ silent: true, query: { compact: true } });
  });

  it('renders ListLoadError on failed video history load', async () => {
    listVideoHistory.mockRejectedValueOnce(new Error('History 500 error'));
    render(
      <MemoryRouter>
        <VideoTimeline />
      </MemoryRouter>
    );
    await act(async () => {});

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load video history — History 500 error');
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
      { id: 'proj-1', name: 'Cyberpunk Chase', clips: [{ id: 'clip-1', type: 'clip', clipId: 'clip-1', durationSec: 10 }] },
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
    expect(screen.queryByText(/No timeline projects yet/)).not.toBeInTheDocument();
  });
});
