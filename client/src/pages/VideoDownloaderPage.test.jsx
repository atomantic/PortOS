import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

vi.mock('../services/apiVideoDownload.js', () => ({
  listVideoDownloads: vi.fn().mockResolvedValue([
    { id: 'a', filename: 'a.mp4', thumbnail: 'a.jpg', title: 'Clip A', createdAt: new Date().toISOString() },
    { id: 'b', filename: 'b.mp4', thumbnail: 'b.jpg', title: 'Clip B', createdAt: new Date().toISOString() },
  ]),
  deleteVideoDownload: vi.fn(),
}));
vi.mock('../services/apiImageVideo.js', () => ({ cancelVideoPendingDelete: vi.fn().mockResolvedValue({}) }));
vi.mock('../services/apiInstances.js', () => ({
  getInstances: vi.fn().mockResolvedValue({ peers: [{ id: 'rec-peer', name: 'Example Peer' }] }),
}));
const download = vi.hoisted(() => ({ onComplete: null }));
vi.mock('../hooks/useVideoDownload.js', () => ({
  default: ({ onComplete }) => {
    download.onComplete = onComplete;
    return { active: false, percent: 0, stage: '', start: vi.fn(), cancel: vi.fn() };
  },
}));
const confirmState = vi.hoisted(() => ({ confirming: false }));
vi.mock('../hooks/useConfirmDelete.js', () => ({
  default: () => ({
    isConfirming: () => confirmState.confirming, requestDelete: vi.fn(), cancelDelete: vi.fn(), confirmDelete: (fn) => fn(),
  }),
}));
vi.mock('../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../components/video/YtDlpUpdateCard', () => ({ default: () => null }));
vi.mock('../components/ui/Toast');

import VideoDownloaderPage from './VideoDownloaderPage';
import { listVideoDownloads, deleteVideoDownload } from '../services/apiVideoDownload.js';
import toast from '../components/ui/Toast';
import { copyToClipboard } from '../lib/clipboard';
import { cancelVideoPendingDelete } from '../services/apiImageVideo.js';

describe('VideoDownloaderPage', () => {
  // Uniquely catches a pre-download list overwriting the completed clip.
  it.each([false, true])('reconciles a download during loading, with reconciliation failure=%s', async (fails) => {
    let resolveOld;
    let resolveFresh;
    const clip = { id: 'new', filename: 'new.mp4', title: 'New clip' };
    listVideoDownloads.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    if (fails) listVideoDownloads.mockRejectedValueOnce(new Error('Reconciliation offline'));
    else listVideoDownloads.mockImplementationOnce(() => new Promise((resolve) => { resolveFresh = resolve; }));
    render(<VideoDownloaderPage />);
    await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
    act(() => download.onComplete(clip));
    if (fails) {
      expect(await screen.findByRole('alert')).toHaveTextContent('Reconciliation offline');
      expect(screen.queryByText('No videos downloaded yet.')).not.toBeInTheDocument();
      listVideoDownloads.mockResolvedValueOnce([clip]);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    } else {
      await waitFor(() => expect(resolveFresh).toBeTypeOf('function'));
      await act(async () => resolveFresh([clip]));
    }
    expect(await screen.findByText('New clip')).toBeInTheDocument();
    await act(async () => resolveOld([]));
    expect(screen.getByText('New clip')).toBeInTheDocument();
  });

  it.each(['javascript:placeholder', 'data:,placeholder'])('renders source URL %s as text', async (sourceUrl) => {
    const webUrl = 'https://example.test/video';
    listVideoDownloads.mockResolvedValueOnce([
      { id: 'a', filename: 'a.mp4', title: 'Clip A', sourceUrl },
      { id: 'b', filename: 'b.mp4', title: 'Clip B', sourceUrl: webUrl },
    ]);
    render(<VideoDownloaderPage />);

    expect((await screen.findByText(sourceUrl)).closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: webUrl })).toHaveAttribute('href', webUrl);
  });

  it('shows and copies the local path for a completed download', async () => {
    render(<VideoDownloaderPage />);
    await screen.findByText('Clip A');
    act(() => download.onComplete({ id: 'new', filename: 'new.mp4', title: 'New clip', filePath: '/example/data/videos/new.mp4' }));
    expect(screen.getByText('File: /example/data/videos/new.mp4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy file path for New clip' }));
    expect(copyToClipboard).toHaveBeenCalledWith('/example/data/videos/new.mp4', 'Path copied');
    expect(screen.queryByRole('button', { name: 'Copy file path for Clip A' })).not.toBeInTheDocument();
  });

  it('prepends a completed download immediately when the list is ready', async () => {
    const reads = listVideoDownloads.mock.calls.length;
    render(<VideoDownloaderPage />);
    await screen.findByText('Clip A');
    act(() => download.onComplete({ id: 'new', filename: 'new.mp4', title: 'New clip' }));
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('New clip');
    expect(listVideoDownloads).toHaveBeenCalledTimes(reads + 1);
  });

  it('swaps only the failed thumbnail for the placeholder', async () => {
    listVideoDownloads.mockResolvedValueOnce([
      { id: 'a', filename: 'a.mp4', thumbnail: 'a.jpg', title: 'Clip A', createdAt: new Date().toISOString() },
      { id: 'b', filename: 'b.mp4', thumbnail: 'b.jpg', title: 'Clip B', createdAt: new Date().toISOString() },
    ]);
    const { container } = render(<VideoDownloaderPage />);
    await waitFor(() => expect(container.querySelectorAll('img').length).toBe(2));
    const rows = screen.getAllByRole('listitem');
    const rowA = within(rows[0]);
    const thumbnailLink = rowA.getByRole('link', { name: 'Clip A' });
    const imgA = thumbnailLink.querySelector('img');
    expect(rows[0].querySelector('svg.lucide-video')).toBeNull();
    expect(imgA.getAttribute('src')).toBe('/data/video-poster-thumbnails/a.webp');
    expect(imgA.getAttribute('loading')).toBe('lazy');
    // The small version fails first; the original poster is tried before the placeholder.
    fireEvent.error(imgA);
    expect(rows[0].querySelector('img').getAttribute('src')).toBe('/data/video-thumbnails/a.jpg');
    fireEvent.error(rows[0].querySelector('img'));
    expect(thumbnailLink).toHaveAccessibleName('Clip A');
    expect(rows[0].querySelector('img')).toBeNull();
    expect(rows[0].querySelector('svg.lucide-video')).not.toBeNull();
    expect(rows[1].querySelector('img')).not.toBeNull();
    expect(rowA.getByText('Clip A')).toBeTruthy();
  });

  it('renders ListLoadError with retry on failed downloads load, and empty copy on real empty list', async () => {
    listVideoDownloads.mockRejectedValueOnce(new Error('Downloads 500 error'));
    render(<VideoDownloaderPage />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load downloads — Downloads 500 error');
    expect(screen.getByRole('heading', { level: 1, name: 'Video Downloader' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No videos downloaded yet.')).not.toBeInTheDocument();

    listVideoDownloads.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(screen.getByText('No videos downloaded yet.')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // Uniquely catches a downloader row that cannot show or withdraw its pending delete.
  it('shows a loaded pending delete with the peer name and cancels it through the API', async () => {
    listVideoDownloads.mockResolvedValueOnce([
      { id: 'a', filename: 'a.mp4', title: 'Clip A', createdAt: new Date().toISOString(), pendingDelete: { peerId: 'rec-peer' } },
    ]);
    render(<VideoDownloaderPage />);
    expect(await screen.findByText('Delete pending on Example Peer')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel pending delete' })); });
    expect(cancelVideoPendingDelete).toHaveBeenCalledWith('a', { silent: true });
    await waitFor(() => expect(screen.queryByText(/Delete pending on/)).toBeNull());
    expect(screen.getByText('Clip A')).toBeInTheDocument();
  });

  describe('delete', () => {
    beforeEach(() => { confirmState.confirming = true; });
    afterEach(() => { confirmState.confirming = false; });
    const confirmDeleteOf = async (title) => {
      const group = await screen.findByRole('group', { name: `Delete ${title}` });
      // The delete settles on promises; resolve them inside act.
      await act(async () => { fireEvent.click(within(group).getByRole('button', { name: 'Delete' })); });
    };

    it('removes a download deleted on this machine', async () => {
      deleteVideoDownload.mockResolvedValueOnce({ ok: true, status: 'deleted' });
      render(<VideoDownloaderPage />);
      await confirmDeleteOf('Clip A');
      await waitFor(() => expect(screen.queryByText('Clip A')).toBeNull());
      expect(screen.getByText('Clip B')).toBeInTheDocument();
    });

    // Uniquely catches a refused delete vanishing into a toast with no way to override, or the override not reaching the server.
    it('names what uses a download and deletes it only after Delete anyway', async () => {
      deleteVideoDownload
        .mockRejectedValueOnce(Object.assign(new Error('In use by Video timeline "Cut A". Swap it out there first, or use Delete anyway.'), { code: 'MEDIA_IN_USE' }))
        .mockResolvedValueOnce({ ok: true, status: 'deleted' });
      render(<VideoDownloaderPage />);
      await confirmDeleteOf('Clip A');
      expect(await screen.findByRole('alert')).toHaveTextContent('In use by Video timeline "Cut A"');
      expect(deleteVideoDownload).toHaveBeenLastCalledWith('a', { silent: true, force: false });
      expect(screen.getByText('Clip A')).toBeInTheDocument();
      const group = screen.getByRole('group', { name: 'Delete Clip A anyway' });
      await act(async () => { fireEvent.click(within(group).getByRole('button', { name: 'Delete' })); });
      await waitFor(() => expect(screen.queryByText('Clip A')).toBeNull());
      expect(deleteVideoDownload).toHaveBeenLastCalledWith('a', { silent: true, force: true });
    });

    // Uniquely catches the page dropping a peer's download whose delete is
    // still waiting on its owner.
    it('keeps a download whose delete is pending on its owner and says so', async () => {
      deleteVideoDownload.mockResolvedValueOnce({ ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-02T00:00:00.000Z' }, peerName: 'Example Peer' });
      render(<VideoDownloaderPage />);
      await confirmDeleteOf('Clip A');
      await waitFor(() => expect(toast).toHaveBeenCalledWith('Delete pending until Example Peer is reachable'));
      expect(screen.getByText('Clip A')).toBeInTheDocument();
    });
  });
});
