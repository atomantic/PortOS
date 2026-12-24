import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: vi.fn() }));
vi.mock('../../services/apiCodeAnimation.js', () => ({
  listCodeAnimationJobPage: vi.fn(),
  deleteCodeAnimationJob: vi.fn(),
  cancelCodeAnimationGeneration: vi.fn(),
  requestCodeAnimationPoster: vi.fn(),
  codeAnimationPosterUrl: (id) => `/posters/${id}.jpg`,
}));
vi.mock('../../services/apiHtmlPages.js', async (importOriginal) => ({ ...await importOriginal(), listHtmlPageRuns: vi.fn(), getHtmlPageRun: vi.fn() }));
import { getHtmlPageRun, listHtmlPageRuns } from '../../services/apiHtmlPages.js';
import { cancelCodeAnimationGeneration, deleteCodeAnimationJob, listCodeAnimationJobPage } from '../../services/apiCodeAnimation.js';
import socket from '../../services/socket';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import toast from '../ui/Toast';
import CodeAnimationGallery from './CodeAnimationGallery';

vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(async () => ({ annotations: {} })),
  setMediaAnnotation: vi.fn(async (key, patch) => ({ key, entry: { own: { authorName: '', starred: false, note: '', ...patch, updatedAt: '2026-12-24T12:00:00Z' }, others: [] } })),
}));
import { listMediaAnnotations, setMediaAnnotation } from '../../services/apiImageVideo.js';
vi.mock('../ui/Toast');

const changed = (event) => socket.on.mock.calls.find(([name]) => name === 'code-animation:changed')[1](event);

const item = (id, title, status = 'completed') => ({ id, title, status, posterVersion: 1, createdAt: '2026-01-01T00:00:00.000Z' });

beforeEach(() => {
  vi.clearAllMocks();
  listCodeAnimationJobPage.mockResolvedValue({
    items: [item('a', 'Station boot'), item('b', 'Still generating', 'running')],
    nextCursor: null, counts: { running: 1, completed: 1 },
  });
  deleteCodeAnimationJob.mockResolvedValue({ id: 'a', deleted: true });
  // Pending by default: the benchmark section is covered by its own tests below.
  listHtmlPageRuns.mockReturnValue(new Promise(() => {}));
});

describe('CodeAnimationGallery', () => {
  it('shows benchmark films beside the animations, and only story-challenge runs', async () => {
    const page = { theme: 'brief', bytes: 5000, passed: 6, total: 6, finishedAt: '2026-01-01T00:00:00.000Z' };
    listHtmlPageRuns.mockResolvedValue([
      { id: 'film', backend: 'provider', modelId: 'example-film-model', storyChallenge: 'story-baseline-v3', status: 'complete', pages: [page] },
      { id: 'page', backend: 'provider', modelId: 'example-page-model', status: 'complete', pages: [page] },
    ]);
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: 'Benchmark films' })).toBeInTheDocument();
    expect(screen.getAllByText('example-film-model').length).toBeGreaterThan(0);
    expect(screen.queryByText('example-page-model')).toBeNull();
    expect(await screen.findByText('Station boot')).toBeInTheDocument();
  });

  it('opens a benchmark film in the player from its own link', async () => {
    listHtmlPageRuns.mockResolvedValue([]);
    getHtmlPageRun.mockResolvedValue({
      id: 'film', backend: 'provider', modelId: 'example-film-model', storyChallenge: 'story-baseline-v3', status: 'complete',
      pages: [{ theme: 'brief', html: '<!doctype html><html><head><title>Example Film</title></head></html>', bytes: 70, passed: 6, total: 6, checks: [] }],
    });
    render(
      <MemoryRouter initialEntries={['/code-animation/gallery/films/film/1']}>
        <Routes><Route path="/code-animation/gallery/films/:runId/:page" element={<CodeAnimationGallery />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('dialog', { name: 'Example Film' })).toBeInTheDocument();
    expect(getHtmlPageRun).toHaveBeenCalledWith('film', { silent: true });
    expect(await screen.findByText('Station boot')).toBeInTheDocument();
  });

  it('shows no benchmark section without benchmark films', async () => {
    listHtmlPageRuns.mockResolvedValue([]);
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    expect(await screen.findByText('Station boot')).toBeInTheDocument();
    expect(listHtmlPageRuns).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Benchmark films' })).toBeNull();
  });

  it('asks the server for only the good or bad generations and keeps the filter in the link', async () => {
    render(<MemoryRouter initialEntries={['/code-animation/gallery']}><CodeAnimationGallery /></MemoryRouter>);
    expect(await screen.findByText('Station boot')).toBeInTheDocument();
    expect(listCodeAnimationJobPage).toHaveBeenLastCalledWith(expect.objectContaining({ rating: null }));
    listCodeAnimationJobPage.mockResolvedValue({ items: [], nextCursor: null, counts: { running: 0, completed: 0 } });
    await userEvent.click(within(screen.getByRole('group', { name: 'Filter by rating' })).getByRole('button', { name: /Bad/ }));
    expect(await screen.findByText('No animations rated bad yet.')).toBeInTheDocument();
    expect(listCodeAnimationJobPage).toHaveBeenLastCalledWith(expect.objectContaining({ rating: 'bad', cursor: null }));
    expect(screen.queryByText('Station boot')).toBeNull();
  });

  it('drops an animation from the Good view once it is rated otherwise, and re-reads only after the write lands', async () => {
    const own = (rating) => ({ own: { authorName: '', starred: false, rating, note: '', updatedAt: '2026-12-24T11:00:00Z' }, others: [] });
    listMediaAnnotations.mockResolvedValue({ annotations: { 'code-animation:a': own('good'), 'code-animation:c': own('good') } });
    const both = { items: [item('a', 'Station boot'), item('c', 'Harbor lights')], nextCursor: null, counts: { running: 0, completed: 2 } };
    listCodeAnimationJobPage.mockResolvedValue(both);
    render(<MemoryRouter initialEntries={['/code-animation/gallery?rating=good']}><CodeAnimationGallery /></MemoryRouter>);
    expect(await screen.findByText('Station boot')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Good, Station boot' })).toHaveAttribute('aria-pressed', 'true'));

    // The write is still pending, so the server still lists the card as good.
    let land;
    setMediaAnnotation.mockImplementationOnce((key, patch) => new Promise((resolve) => {
      land = () => resolve({ key, entry: { own: { authorName: '', starred: false, note: '', ...patch, updatedAt: '2026-12-24T12:00:00Z' }, others: [] } });
    }));
    await userEvent.click(screen.getByRole('button', { name: 'Bad, Station boot' }));
    expect(screen.queryByText('Station boot')).toBeNull();
    await act(async () => {});

    listCodeAnimationJobPage.mockResolvedValue({ items: [item('c', 'Harbor lights')], nextCursor: null, counts: { running: 0, completed: 1 } });
    await act(async () => { land(); });
    await waitFor(() => expect(screen.getByText(/1 completed/)).toBeInTheDocument());
    expect(screen.queryByText('Station boot')).toBeNull();
    expect(screen.getByText('Harbor lights')).toBeInTheDocument();
    expect(listCodeAnimationJobPage).toHaveBeenLastCalledWith(expect.objectContaining({ rating: 'good' }));

    // Clearing a rating takes the card out too.
    listCodeAnimationJobPage.mockResolvedValue({ items: [], nextCursor: null, counts: { running: 0, completed: 0 } });
    await userEvent.click(screen.getByRole('button', { name: 'Good, Harbor lights' }));
    await waitFor(() => expect(screen.getByText('No animations rated good yet.')).toBeInTheDocument());
  });

  it('shows unknown counts while loading and after failure, then real zeros after Retry', async () => {
    listCodeAnimationJobPage.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [], nextCursor: null, counts: { completed: 0, running: 0 } });
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    expect(screen.getByText('— completed · — in progress')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load animations — offline');
    expect(screen.queryByText('Loading animations…')).toBeNull();
    expect(screen.getByText('— completed · — in progress')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('0 completed · 0 in progress')).toBeInTheDocument();
    expect(listCodeAnimationJobPage).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows loading while the first page is pending', async () => {
    listCodeAnimationJobPage.mockReturnValueOnce(new Promise(() => {}));
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    // Lets the ratings read settle; the page read stays pending.
    await act(async () => {});

    expect(screen.getByText('Loading animations…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('deletes an animation only after the inline confirm, and never offers it while generating', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    await screen.findByText('Station boot');
    expect(screen.queryByRole('button', { name: 'Delete Still generating' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Delete Station boot' }));
    expect(deleteCodeAnimationJob).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Station boot')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Delete Station boot' }));
    expect(screen.getByText('Delete “Station boot”? Its files go to the Trash.')).toBeTruthy();
    listCodeAnimationJobPage.mockResolvedValue({ items: [item('b', 'Still generating', 'running')], nextCursor: null, counts: { running: 1, completed: 0 } });
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(deleteCodeAnimationJob).toHaveBeenCalledWith('a', { silent: true });
    await waitFor(() => expect(screen.queryByText('Station boot')).toBeNull());
    expect(screen.getByText('Still generating')).toBeTruthy();
  });

  it('keeps the animation when the delete is refused', async () => {
    const user = userEvent.setup();
    deleteCodeAnimationJob.mockRejectedValue(new Error('Could not move the animation files to the Trash'));
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: 'Delete Station boot' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete Station boot' }).disabled).toBe(false));
    expect(screen.getByText('Station boot')).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith('Could not move the animation files to the Trash');
  });

  it('removes a remotely deleted animation even when an older read finishes late', async () => {
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    await screen.findByText('Station boot');
    let finishRead;
    listCodeAnimationJobPage.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    act(() => changed({ id: 'a' }));
    listCodeAnimationJobPage.mockResolvedValue({ items: [], nextCursor: null, counts: { running: 0, completed: 0 } });
    act(() => changed({ id: 'a', kind: 'deleted' }));
    await screen.findByText('0 completed · 0 in progress');
    await act(async () => finishRead({ items: [item('a', 'Station boot')], nextCursor: null, counts: { completed: 1, running: 0 } }));
    expect(screen.queryByText('Station boot')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Station boot' })).toBeNull();
    expect(screen.getByText('0 completed · 0 in progress')).toBeTruthy();
  });

  it('reloads after reconnect and allows older pages to be loaded again', async () => {
    const user = userEvent.setup();
    listCodeAnimationJobPage.mockResolvedValueOnce({ items: [item('a', 'Deleted while offline')], nextCursor: 'older', counts: { completed: 3, running: 0 } })
      .mockResolvedValueOnce({ items: [item('b', 'Older animation')], nextCursor: null, counts: { completed: 3, running: 0 } });
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: 'Load older animations' }));
    await screen.findByText('Older animation');
    listCodeAnimationJobPage.mockRejectedValueOnce(new Error('Reconnect read failed'));
    await act(async () => { await useSocketSubscription.mock.calls.findLast(([namespace]) => namespace === 'code-animation')[1].onResubscribe(); });
    expect(screen.getByRole('alert')).toHaveTextContent('Reconnect read failed');
    expect(screen.getByText('3 completed · 0 in progress')).toBeInTheDocument();
    expect(screen.getByText('Older animation')).toBeInTheDocument();
    listCodeAnimationJobPage.mockResolvedValueOnce({ items: [item('c', 'Fresh animation')], nextCursor: 'older-again', counts: { completed: 2, running: 0 } })
      .mockResolvedValueOnce({ items: [item('b', 'Older animation')], nextCursor: null, counts: { completed: 2, running: 0 } });
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Fresh animation');
    expect(screen.queryByText('Deleted while offline')).toBeNull();
    expect(screen.queryByText('Older animation')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Load older animations' }));
    await screen.findByText('Older animation');
    expect(listCodeAnimationJobPage.mock.calls.at(-1)[0].cursor).toBe('older-again');
  });

  it('cancels a running card from the gallery and renders canceled status instead of failed', async () => {
    const user = userEvent.setup();
    cancelCodeAnimationGeneration.mockResolvedValue({ id: 'b', status: 'canceled', title: 'Still generating' });
    render(<MemoryRouter><CodeAnimationGallery /></MemoryRouter>);
    await screen.findByText('Still generating');

    const cancelButton = screen.getByRole('button', { name: 'Cancel Still generating' });
    await user.click(cancelButton);
    expect(cancelCodeAnimationGeneration).toHaveBeenCalledWith('b', { silent: true });

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel Still generating' })).toBeNull());
    expect(screen.getAllByText('Canceled')).toHaveLength(2);
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete Still generating' })).toBeInTheDocument();
  });
});
