import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { Toaster } from '../ui/Toast';
import IdeaMatchLine from './IdeaMatchLine';
import { resolveReviewQueueItem } from '../../services/apiReview.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn() }));
vi.mock('../../services/apiReview.js', () => ({ resolveReviewQueueItem: vi.fn(), triageReviewQueueItem: vi.fn() }));

const match = {
  ideaId: 'i1', target: 'music-video', reason: 'Both say “the lighthouse counts every ship”',
  project: { kind: 'music-video', id: 'mv-1', name: 'Harbor', url: '/music-video/mv-1' },
};
const show = () => render(<MemoryRouter><IdeaMatchLine match={match} /><Toaster /></MemoryRouter>);

describe('IdeaMatchLine', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says which project and why, links it with one click, and takes the link back', async () => {
    resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    show();
    expect(screen.getByText(/Looks like this became/)).toHaveTextContent('Looks like this became Harbor. Both say “the lighthouse counts every ship”.');
    fireEvent.click(screen.getByRole('button', { name: 'Link: Harbor' }));
    await waitFor(() => expect(screen.queryByText(/Looks like this became/)).toBeNull());
    expect(resolveReviewQueueItem).toHaveBeenLastCalledWith('brain-question:match:i1:music-video:mv-1', { operation: 'link' });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(/Looks like this became/)).toBeInTheDocument();
    expect(resolveReviewQueueItem).toHaveBeenLastCalledWith('brain-question:match:i1:music-video:mv-1', { operation: 'undo-link' });
  });

  it('keeps asking when the refusal could not be saved', async () => {
    resolveReviewQueueItem.mockRejectedValueOnce(new Error('offline'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Not this: Harbor' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Not this: Harbor' })).toBeEnabled());
    expect(screen.getByText(/Looks like this became/)).toBeInTheDocument();
  });
});
