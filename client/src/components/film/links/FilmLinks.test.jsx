import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import FilmLinks from './FilmLinks.jsx';

const listMoodBoardNames = vi.fn();
const listUniverseNames = vi.fn();
const updateWritersRoomWork = vi.fn();
vi.mock('../../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: (...a) => listMoodBoardNames(...a) }));
vi.mock('../../../services/apiNavNames.js', () => ({ listUniverseNames: (...a) => listUniverseNames(...a) }));
vi.mock('../../../services/apiWritersRoom', () => ({ updateWritersRoomWork: (...a) => updateWritersRoomWork(...a) }));
vi.mock('../../ui/Toast');

const draft = () => ({ ownerKeyRef: { current: 'owner-1' }, publishMetadata: vi.fn(() => true) });
const renderLinks = (work, props = {}) => {
  const film = draft();
  render(<MemoryRouter><FilmLinks work={{ id: 'wr-work-1', ...work }} busy={false} draft={film} {...props} /></MemoryRouter>);
  return film;
};

describe('FilmLinks', () => {
  beforeEach(() => {
    listMoodBoardNames.mockReset().mockResolvedValue([{ id: 'mb-1', name: 'Neon alley' }]);
    listUniverseNames.mockReset().mockResolvedValue([{ id: 'uni-1', name: 'Glass City' }]);
    updateWritersRoomWork.mockReset().mockImplementation(async (id, patch) => ({ id, ...patch, updatedAt: 'now' }));
  });

  it('saves a chosen Mood Board and universe through the work update and publishes the response', async () => {
    const film = renderLinks({});
    await screen.findByRole('option', { name: 'Neon alley' });
    fireEvent.change(screen.getByLabelText('Mood Board'), { target: { value: 'mb-1' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('wr-work-1', { moodBoardId: 'mb-1' }, { silent: true }));
    await waitFor(() => expect(film.publishMetadata).toHaveBeenCalledWith(expect.objectContaining({ moodBoardId: 'mb-1' }), ['moodBoardId'], 'owner-1'));
    await screen.findByRole('option', { name: 'Glass City' });
    fireEvent.change(screen.getByLabelText('Universe'), { target: { value: 'uni-1' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('wr-work-1', { universeId: 'uni-1' }, { silent: true }));
  });

  it('unlinks with null and offers Open links only for a listed link', async () => {
    renderLinks({ moodBoardId: 'mb-1', universeId: 'uni-1' });
    await screen.findByRole('option', { name: 'Neon alley' });
    expect(screen.getAllByRole('link', { name: 'Open' }).map((link) => link.getAttribute('href'))).toEqual(['/mood-boards/mb-1', '/universes/uni-1']);
    fireEvent.change(screen.getByLabelText('Mood Board'), { target: { value: '' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('wr-work-1', { moodBoardId: null }, { silent: true }));
  });

  it('keeps a link whose record this install lacks selectable as Missing instead of dropping it', async () => {
    renderLinks({ moodBoardId: 'mb-gone' });
    expect(await screen.findByRole('option', { name: 'Missing mood board' })).toBeTruthy();
    expect(screen.getByLabelText('Mood Board').value).toBe('mb-gone');
    expect(screen.queryAllByRole('link', { name: 'Open' })).toHaveLength(0);
    expect(updateWritersRoomWork).not.toHaveBeenCalled();
  });
});
