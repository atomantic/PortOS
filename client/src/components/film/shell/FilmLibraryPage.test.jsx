import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ developIdea: vi.fn(), undevelopIdea: vi.fn(), deleteWritersRoomWork: vi.fn() }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/router/index.js', async (load) => ({ ...(await load()), useNavigate: () => navigate }));
vi.mock('../../../services/apiBrainThreads.js', () => ({ developIdea: api.developIdea, undevelopIdea: api.undevelopIdea }));
vi.mock('../../../services/apiWritersRoom', () => ({ createWritersRoomWork: vi.fn(), importFilmBundle: vi.fn(), deleteWritersRoomWork: api.deleteWritersRoomWork }));
vi.mock('../FilmLibrary.jsx', () => ({ default: () => null }));
const idea = { source: { kind: 'brain.idea', id: 'i1' }, title: 'Paper boats' };
vi.mock('../../threads/StartFromIdea', () => ({ default: ({ onPick }) => <button type="button" onClick={() => onPick(idea)}>Pick</button> }));

import { Toaster } from '../../ui/Toast';
import FilmLibraryPage from './FilmLibraryPage';

beforeEach(() => vi.clearAllMocks());

describe('FilmLibraryPage', () => {
  it('starts a screenplay from an idea, and one click removes it and frees the idea', async () => {
    api.developIdea.mockResolvedValue({ target: { kind: 'work', id: 'w1', openPath: '/film/w1' } });
    api.undevelopIdea.mockResolvedValue({ unlinked: true });
    api.deleteWritersRoomWork.mockResolvedValue({ ok: true });
    render(<MemoryRouter><FilmLibraryPage /><Toaster /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'New screenplay' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('/film/w1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/film'));
    expect(api.undevelopIdea).toHaveBeenCalledExactlyOnceWith(idea.source, { kind: 'work', id: 'w1' });
    expect(api.deleteWritersRoomWork).toHaveBeenCalledExactlyOnceWith('w1');
  });
});
