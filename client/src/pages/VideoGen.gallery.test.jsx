import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  loadVideoGenPage, renderVideoGenPage, resetVideoGenMockState, state,
  videoGenModel, videoGenModelContext, videoGenStatus,
} from '../test/videoGenPageMocks.jsx';

// Exercise the page's real gallery, card, and delete confirmation together.
vi.doUnmock('../components/videoGen/VideoGenGallery');
vi.doUnmock('../components/media/MediaJobsQueue');
vi.doMock('../services/apiMediaJobs.js', () => ({
  listQueueMediaJobs: vi.fn(async () => []),
  listMediaHolds: vi.fn(async () => []),
}));
vi.doMock('../hooks/useGpuQuietHours.js', () => ({ useGpuQuietHours: () => ({ data: null }) }));
vi.doMock('../components/media/AddToCollectionMenu', () => ({ default: () => null }));
vi.doMock('../components/media/PinToMoodBoardMenu', () => ({ default: () => null }));
await loadVideoGenPage();
const api = await import('../services/apiImageVideo.js');
const { default: toast } = await import('../components/ui/Toast');

const model = videoGenModel('example-video');
const record = { id: 'video-example', filename: 'example.mp4', prompt: 'A paper boat on a canal', modelId: model.id };

describe('VideoGen gallery', () => {
  beforeEach(() => {
    resetVideoGenMockState();
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([model]));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([model]));
    state.listVideoHistory.mockResolvedValue([record]);
    api.deleteVideoHistoryItem.mockReset();
    toast.error.mockClear();
  });

  it('shows the empty favorites state and restores the render when the filter is cleared', async () => {
    await renderVideoGenPage();
    await screen.findByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) });

    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));

    expect(screen.getByText('No favorited videos yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));

    expect(screen.getByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).toBeInTheDocument();
    expect(screen.queryByText('No favorited videos yet.')).not.toBeInTheDocument();
  });

  it('hides empty video queues so the gallery sits directly below the form', async () => {
    await renderVideoGenPage();
    expect(await screen.findByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Video Render Queues' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Upscale Render Queue' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Object Erase Render Queue' })).not.toBeInTheDocument();
  });

  it('keeps a failed deletion visible and removes it only after a successful retry', async () => {
    api.deleteVideoHistoryItem.mockRejectedValueOnce(new Error('Video could not be deleted'));
    await renderVideoGenPage();
    await screen.findByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) });

    fireEvent.click(screen.getByRole('button', { name: /^More actions for (video|image)\b/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });

    expect(toast.error).toHaveBeenCalledWith('Video could not be deleted');
    expect(screen.getByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).toBeInTheDocument();
    expect(screen.getByText('Recent renders (1 of 1)')).toBeInTheDocument();

    api.deleteVideoHistoryItem.mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole('button', { name: /^More actions for (video|image)\b/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });

    await waitFor(() => expect(screen.queryByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).not.toBeInTheDocument());
    expect(api.deleteVideoHistoryItem).toHaveBeenLastCalledWith(record.id, { silent: true, force: false });
  });

  // Uniquely catches the Video Gen strip dropping the pending marker/Cancel for a
  // row loaded already pending.
  it('shows a loaded pending delete with the peer name and clears it through the cancel API', async () => {
    state.peers = [{ id: 'rec-peer', name: 'Example Peer' }];
    state.listVideoHistory.mockResolvedValue([{ ...record, pendingDelete: { peerId: 'rec-peer' } }]);
    await renderVideoGenPage();
    expect(await screen.findByText('Delete pending on Example Peer')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel pending delete' })); });
    expect(api.cancelVideoPendingDelete).toHaveBeenCalledWith(record.id, { silent: true });
    await waitFor(() => expect(screen.queryByText(/Delete pending on/)).toBeNull());
    expect(screen.getByRole('button', { name: new RegExp(`^Preview video: ${record.prompt}`) })).toBeInTheDocument();
  });
});
