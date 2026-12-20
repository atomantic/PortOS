import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import DevelopAsMenu from './DevelopAsMenu';
import DevelopedAsLinks from './DevelopedAsLinks';
import { developIdea, listThreads } from '../../services/apiBrainThreads.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn(), listThreads: vi.fn() }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('../../lib/router/index.js', async (orig) => ({ ...(await orig()), useNavigate: () => navigate }));
vi.mock('../ui/Toast');

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DevelopAsMenu', () => {
  beforeEach(() => vi.clearAllMocks());

  it('develops the idea as a Music Video and opens its setup page', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1/setup' } });
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Music Video/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/music-video/mv-1/setup'));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'idea-1' }, 'music-video');
  });

  it('stays put when the request fails', async () => {
    developIdea.mockRejectedValue(new Error('nope'));
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Screenplay/ }));
    await waitFor(() => expect(developIdea).toHaveBeenCalled());
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('DevelopedAsLinks', () => {
  it('links the screenplay and Music Video from threads that reference the idea', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'brain.idea', id: 'idea-1', label: 'Idea' },
      { kind: 'work', id: 'w1', label: 'Lighthouse' },
      { kind: 'music-video', id: 'm1', label: 'Lighthouse MV' },
    ] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="idea-1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(screen.getByRole('link', { name: 'Lighthouse MV' })).toHaveAttribute('href', '/music-video/m1/setup');
    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ refKind: 'brain.idea', refId: 'idea-1' }), { silent: true });
  });

  it('keeps the development link after its thread is done', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', status: 'done', refs: [{ kind: 'work', id: 'w1', label: 'Lighthouse' }] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="idea-1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(listThreads.mock.calls[0][0]).not.toHaveProperty('status');
  });
});
