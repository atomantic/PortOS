import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../lib/router/index.js';

vi.mock('../services/apiImageVideo.js', () => ({
  listTimelineProjects: vi.fn(),
  listVideoHistory: vi.fn(),
  getVideoHistoryByIds: vi.fn(),
  createTimelineProject: vi.fn(),
  earlierTimelineExports: vi.fn(async () => ({ total: 1, limit: 25, bytes: 2048, items: [
    { id: 'master', name: 'Retained release', at: '2026-01-01T12:00:00Z', bytes: 2048, missingTimeline: true, reasons: ['Media release'] },
  ] })),
  earlierFilmRenderStorage: vi.fn(async () => ({ preview: 'verified', rows: [{ id: 'old', filename: 'obsolete.mp4', bytes: 1024 }, { id: 'latest', filename: 'current.mp4', reason: 'Latest render for this format', bytes: 2048 }] })),
  retireEarlierFilmRenders: vi.fn(async () => ({ ok: true })),
  timelineStorage: vi.fn(async () => ({ preview: 'verified', rows: [{ id: 'old', filename: 'movie.mp4', bytes: 1024 }, { id: 'saved', filename: 'release.mp4', reason: 'Saved release', bytes: 2048 }] })),
  deleteTimelineProject: vi.fn(),
  duplicateTimelineProject: vi.fn(),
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
import { listTimelineProjects, listVideoHistory, getVideoHistoryByIds, deleteTimelineProject, retireEarlierFilmRenders, duplicateTimelineProject } from '../services/apiImageVideo.js';
import toast from '../components/ui/Toast';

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

  it('leaves the page on Back after the settings drawer was opened and closed', async () => {
    const router = createMemoryRouter([
      { path: '/before', element: null },
      { path: '/media/timeline', element: <VideoTimeline /> },
    ], { initialEntries: ['/before', '/media/timeline'] });
    render(<RouterProvider router={router} />);
    await act(async () => {});
    const at = () => `${router.state.location.pathname}${router.state.location.search}`;

    fireEvent.click(screen.getByRole('button', { name: /settings/i }));
    expect(at()).toBe('/media/timeline?settings=1');
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(at()).toBe('/media/timeline');
    act(() => { router.navigate(-1); });
    expect(at()).toBe('/before');
  });

  it('closes a settings drawer that was opened from a link without leaving the page', async () => {
    const router = createMemoryRouter([
      { path: '/before', element: null },
      { path: '/media/timeline', element: <VideoTimeline /> },
    ], { initialEntries: ['/before', '/media/timeline?settings=1'] });
    render(<RouterProvider router={router} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(router.state.location).toMatchObject({ pathname: '/media/timeline', search: '' });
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

  it('groups Film cuts separately and exposes exports without a timeline', async () => {
    listTimelineProjects.mockResolvedValueOnce([{ id: 'p', name: 'Example film', filmWorkId: 'film', managed: true }]);
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'Show Film cuts' });
    expect(screen.queryByText('Example film')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole('link', { name: 'Open Film' })).toHaveAttribute('href', '/film/film');
    fireEvent.click(screen.getByRole('button', { name: 'Earlier exports' }));
    expect(await screen.findByRole('link', { name: 'Retained release' })).toHaveAttribute('href', '/media/history?preview=video%3Amaster');
    expect(screen.getByText(/No timeline ·/)).toHaveTextContent('Media release');
  });

  it('previews superseded Film masters and retires only with the reviewed token, without deleting the timeline', async () => {
    listTimelineProjects.mockResolvedValueOnce([{ id: 'film-cut', name: 'Story', filmWorkId: 'film', managed: true, filmChapterId: null }]);
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Show Film cuts' }));
    fireEvent.click(screen.getByText('Review earlier Film renders'));
    expect(await screen.findByText(/obsolete.mp4.*Can move to Trash/)).toBeVisible();
    expect(screen.getByText(/current.mp4.*Latest render for this format/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Review cleanup/ }));
    expect(retireEarlierFilmRenders).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' })));
    expect(retireEarlierFilmRenders).toHaveBeenCalledExactlyOnceWith('film-cut', 'verified');
    expect(deleteTimelineProject).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Open Story' })).toBeInTheDocument();
  });

  it('deletes a project only after confirmation', async () => {
    listTimelineProjects.mockResolvedValue([{ id: 'proj-1', name: 'Example project', clips: [] }]);
    deleteTimelineProject.mockResolvedValue({});

    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project Example project' }));
    expect(deleteTimelineProject).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Delete project Example project?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteTimelineProject).not.toHaveBeenCalled();
    expect(screen.getByText('Example project')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Delete project [^?]*$/ }));
    expect(await screen.findByText(/Move 1 MP4 to Trash/)).toHaveTextContent('Keep 1');
    expect(screen.getByText(/Saved release/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    expect(deleteTimelineProject).toHaveBeenCalledExactlyOnceWith('proj-1', { silent: true, preview: 'verified' });
  });

  it('duplicates a project once without asking, opens the copy, and reports a failure once', async () => {
    listTimelineProjects.mockResolvedValue([{ id: 'proj-1', name: 'Example project', clips: [] }]);
    let resolve;
    duplicateTimelineProject.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const router = createMemoryRouter([
      { path: '/media/timeline', element: <VideoTimeline /> },
      { path: '/media/timeline/:projectId', element: <div>Copy editor</div> },
    ], { initialEntries: ['/media/timeline'] });
    render(<RouterProvider router={router} />);
    const button = await screen.findByRole('button', { name: 'Duplicate project Example project' });

    duplicateTimelineProject.mockRejectedValueOnce(new Error('unused'));
    fireEvent.click(button);
    fireEvent.click(button);
    expect(duplicateTimelineProject).toHaveBeenCalledExactlyOnceWith('proj-1', { silent: true });
    await act(async () => resolve({ id: 'proj-2' }));
    expect(router.state.location.pathname).toBe('/media/timeline/proj-2');

    await act(() => router.navigate('/media/timeline'));
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Duplicate project Example project' })); });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to duplicate: unused');
    expect(router.state.location.pathname).toBe('/media/timeline');
  });

  it('says that deleting an adopted timeline also removes its Film', async () => {
    listTimelineProjects.mockResolvedValue([{ id: 'proj-1', name: 'Adopted cut', filmWorkId: 'wr-work-f11e-example', independent: true }]);
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project Adopted cut' }));
    expect(screen.getByText('This also removes its Film from the Film library.')).toBeInTheDocument();
    expect(await screen.findByText('Source footage stays in your library.')).toBeInTheDocument();
  });

  it('renders projects and duration when loaded', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      { id: 'proj-1', name: 'Cyberpunk Chase', updatedAt: '2026-03-05T09:07:00', clips: [{ id: 'clip-1', type: 'clip', clipId: 'clip-1', durationSec: 10 }] },
    ]);
    render(
      <MemoryRouter>
        <VideoTimeline />
      </MemoryRouter>
    );
    await act(async () => {});

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Publish renders' })).toHaveAttribute('href', '/media/publish');
    expect(screen.getByText('Cyberpunk Chase')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Cyberpunk Chase' })).toHaveAttribute('href', '/media/timeline/proj-1');
    expect(screen.getByText('1 clip')).toBeInTheDocument();
    expect(screen.getByText(/^edited .*2026.*9:07/)).toBeInTheDocument();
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

  it('keeps the keyboard at the projects after one was deleted', async () => {
    listTimelineProjects.mockResolvedValue(['a', 'b'].map((id) => ({ id, name: `Cut ${id}`, segments: [] })));
    deleteTimelineProject.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    const [trash] = await screen.findAllByRole('button', { name: /^Delete project [^?]*$/ });
    act(() => trash.focus());
    await user.keyboard('{Enter}');
    act(() => screen.getByRole('button', { name: 'Delete' }).focus());
    await user.keyboard('{Enter}');
    expect(screen.queryByText('Cut a')).toBeNull();
    expect(screen.getByRole('group', { name: 'Timeline projects' })).toHaveFocus();
  });

  it('requests view=summary and renders summary rows without querying history for stills-only or still-first projects', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      { id: 'proj-clip', name: 'Clip Cut', updatedAt: '2026-03-05T09:07:00', blockCount: 2, totalSec: 6, firstClipId: 'clip-1', firstStill: null },
      { id: 'proj-still', name: 'Still Only', updatedAt: '2026-03-05T09:07:00', blockCount: 1, totalSec: 4, firstClipId: null, firstStill: { assetKind: 'images', assetFile: 'still-only.png' } },
      { id: 'proj-still-first', name: 'Still First', updatedAt: '2026-03-05T09:07:00', blockCount: 3, totalSec: 9, firstClipId: null, firstStill: { assetKind: 'images', assetFile: 'cover.png' } },
    ]);
    getVideoHistoryByIds.mockResolvedValueOnce([{ id: 'clip-1', thumbnail: 'clip-1.jpg' }]);

    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    await act(async () => {});

    expect(listTimelineProjects).toHaveBeenCalledWith({ view: 'summary', silent: true });
    expect(getVideoHistoryByIds).toHaveBeenCalledExactlyOnceWith(['clip-1'], { silent: true });

    const imageFor = (name) => screen.getByRole('link', { name: `Open ${name}` }).querySelector('img');
    expect(imageFor('Clip Cut')).toHaveAttribute('src', '/data/video-poster-thumbnails/clip-1.webp');
    expect(imageFor('Still Only')).toHaveAttribute('src', '/data/image-thumbnails/still-only.webp');
    expect(imageFor('Still First')).toHaveAttribute('src', '/data/image-thumbnails/cover.webp');
    expect(screen.getByText('0:06')).toBeInTheDocument();
    expect(screen.getByText('0:04')).toBeInTheDocument();
    expect(screen.getByText('0:09')).toBeInTheDocument();
  });

  it('falls back to the still cover on a summary card when the first clip thumbnail is missing', async () => {
    listTimelineProjects.mockResolvedValueOnce([
      {
        id: 'proj-fallback',
        name: 'Missing Clip Thumb',
        updatedAt: '2026-03-05T09:07:00',
        blockCount: 2,
        totalSec: 7,
        firstClipId: 'clip-missing-thumb',
        firstStill: { assetKind: 'images', assetFile: 'cover.jpg' },
      },
    ]);
    getVideoHistoryByIds.mockResolvedValueOnce([{ id: 'clip-missing-thumb', thumbnail: null }]);

    render(<MemoryRouter><VideoTimeline /></MemoryRouter>);
    await act(async () => {});

    expect(getVideoHistoryByIds).toHaveBeenCalledExactlyOnceWith(['clip-missing-thumb'], { silent: true });
    const img = screen.getByRole('link', { name: 'Open Missing Clip Thumb' }).querySelector('img');
    expect(img).toHaveAttribute('src', '/data/image-thumbnails/cover.webp');
  });
});
