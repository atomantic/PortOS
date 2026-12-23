import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import IdeaMatchLine from './IdeaMatchLine';
import { developIdea } from '../../services/apiBrainThreads.js';
import { refuseIdeaMatch } from '../../services/apiBrainIdeas.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn() }));
vi.mock('../../services/apiBrainIdeas.js', () => ({ refuseIdeaMatch: vi.fn() }));
vi.mock('../ui/Toast');

const match = {
  ideaId: 'i1', target: 'music-video', reason: 'Both say “the lighthouse counts every ship”',
  project: { kind: 'music-video', id: 'mv-1', name: 'Harbor', url: '/music-video/mv-1' },
};
const show = () => render(<MemoryRouter><IdeaMatchLine match={match} /></MemoryRouter>);

describe('IdeaMatchLine', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says which project and why, and links it with one click', async () => {
    developIdea.mockResolvedValue({ thread: {} });
    show();
    expect(screen.getByText(/Looks like this became/)).toHaveTextContent('Looks like this became Harbor. Both say “the lighthouse counts every ship”.');
    fireEvent.click(screen.getByRole('button', { name: 'Link to Harbor' }));
    await waitFor(() => expect(screen.queryByText(/Looks like this became/)).toBeNull());
    expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'i1' }, 'music-video', { targetId: 'mv-1' });
  });

  it('keeps asking when the refusal could not be saved', async () => {
    refuseIdeaMatch.mockRejectedValueOnce(new Error('offline'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Not Harbor' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Not Harbor' })).toBeEnabled());
    refuseIdeaMatch.mockResolvedValueOnce({ id: 'i1' });
    fireEvent.click(screen.getByRole('button', { name: 'Not Harbor' }));
    await waitFor(() => expect(screen.queryByText(/Looks like this became/)).toBeNull());
    expect(refuseIdeaMatch).toHaveBeenLastCalledWith('i1', 'mv-1');
  });
});
