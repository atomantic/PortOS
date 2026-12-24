import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('../imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('../ui/Toast');
vi.mock('../../hooks/useMediaJobProgress', () => ({ default: () => ({ status: 'idle' }) }));
const copyToClipboard = vi.fn(async () => true);
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: (...a) => copyToClipboard(...a) }));

const listArtists = vi.fn();
const createArtist = vi.fn();
const updateArtist = vi.fn();
const getArtistSubmissionProfile = vi.fn();
vi.mock('../../services/apiArtists.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listArtists: (...a) => listArtists(...a),
  createArtist: (...a) => createArtist(...a),
  updateArtist: (...a) => updateArtist(...a),
  getArtistSubmissionProfile: (...a) => getArtistSubmissionProfile(...a),
}));

import ArtistsManager from './ArtistsManager';

// A record saved before the press & submission profile existed: no profile keys.
const LEGACY = { id: 'artist-1', name: 'Nova Vale', genre: 'dream pop', bio: 'Long bio.' };

const renderAt = async (path) => {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/music/artists" element={<ArtistsManager />} />
        <Route path="/music/artists/:id" element={<ArtistsManager />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  listArtists.mockResolvedValue([LEGACY]);
});
afterEach(cleanup);

it('shows the first-artist prompt only after Retry returns an empty list', async () => {
  let rejectRead;
  listArtists.mockReturnValueOnce(new Promise((_, reject) => { rejectRead = reject; }))
    .mockResolvedValueOnce([]);
  await renderAt('/music/artists');
  expect(screen.getByLabelText('Loading…')).toBeInTheDocument();
  expect(screen.queryByText(/Create your first artist/)).toBeNull();
  await act(async () => { rejectRead(new Error('offline')); });
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load artists');
  expect(screen.queryByText(/Create your first artist/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/Create your first artist/)).toBeInTheDocument();
});

describe('<ArtistsManager> press & submission profile', () => {
  it('edits a bio on an older artist, saves it with the record, then copies the saved profile', async () => {
    await renderAt('/music/artists/artist-1');
    expect(screen.getByText('Bios').closest('summary')).toHaveTextContent('1/3 filled');
    expect(screen.getByLabelText('Full bio')).toHaveValue('Long bio.');

    const shortBio = screen.getByLabelText('Short bio');
    const overLimit = 'x'.repeat(1501);
    fireEvent.change(shortBio, { target: { value: overLimit } });
    expect(shortBio).toHaveValue(overLimit);
    expect(shortBio).toHaveAccessibleDescription('About 50–100 words, for most festival forms. 1,501 / 1,500 · 1 character over the limit');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    fireEvent.change(shortBio, { target: { value: 'Writes folk songs.' } });
    expect(screen.getByText('3 words')).toBeTruthy();
    const copy = screen.getByRole('button', { name: /Copy profile/ });
    expect(copy).toBeDisabled();

    updateArtist.mockImplementation(async (id, patch) => ({ ...LEGACY, ...patch, id }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateArtist).toHaveBeenCalledWith('artist-1', { bioShort: 'Writes folk songs.' }, { silent: true });
    expect(copy).not.toBeDisabled();

    getArtistSubmissionProfile.mockResolvedValue({ markdown: '# Nova Vale\n' });
    await act(async () => { fireEvent.click(copy); });
    expect(getArtistSubmissionProfile).toHaveBeenCalledWith('artist-1', { silent: true });
    expect(copyToClipboard).toHaveBeenCalledWith('# Nova Vale\n', 'Profile copied');
  });

  it('saves without a request when nothing was edited, because the server refuses an empty patch', async () => {
    await renderAt('/music/artists/artist-1');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateArtist).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Full bio')).toHaveValue('Long bio.');
  });

  it('keeps copying disabled while a save is in flight even if the form matches the old record', async () => {
    await renderAt('/music/artists/artist-1');
    let finishSave;
    updateArtist.mockImplementation((id, patch) => new Promise((resolve) => {
      finishSave = () => resolve({ ...LEGACY, ...patch, id });
    }));

    const bio = screen.getByLabelText('Short bio');
    const copy = screen.getByRole('button', { name: /Copy profile/ });
    fireEvent.change(bio, { target: { value: 'New bio' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(bio, { target: { value: '' } });
    expect(copy).toBeDisabled();

    await act(async () => { finishSave(); });
    expect(bio).toHaveValue(''); // An edit made during the save is preserved.
    expect(copy).toBeDisabled(); // The saved record now differs from the current form.
  });

  it('shows the normalized saved profile and enables copying after a save', async () => {
    await renderAt('/music/artists/artist-1');
    updateArtist.mockImplementation(async (id, patch) => ({ ...LEGACY, ...patch, id, bioShort: patch.bioShort.trim() }));

    const bio = screen.getByLabelText('Short bio');
    fireEvent.change(bio, { target: { value: '  Writes folk songs.  ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

    expect(bio).toHaveValue('Writes folk songs.');
    expect(screen.getByRole('button', { name: /Copy profile/ })).not.toBeDisabled();
  });

  it('keeps a different selected artist intact when an earlier save finishes', async () => {
    listArtists.mockResolvedValue([LEGACY, { ...LEGACY, id: 'artist-2', name: 'Second' }]);
    await renderAt('/music/artists/artist-1');
    let finishSave;
    updateArtist.mockImplementation((id, patch) => new Promise((resolve) => {
      finishSave = () => resolve({ ...LEGACY, ...patch, id, bioShort: patch.bioShort.trim() });
    }));

    fireEvent.change(screen.getByLabelText('Short bio'), { target: { value: '  Shared bio  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: /^Second/ }));
    const bio = screen.getByLabelText('Short bio');
    fireEvent.change(bio, { target: { value: '  Shared bio  ' } });
    await act(async () => { finishSave(); });

    expect(bio).toHaveValue('  Shared bio  ');
    expect(screen.getByLabelText('Name')).toHaveValue('Second');
  });

  it('preserves edits made while a new artist is being created', async () => {
    await renderAt('/music/artists/new');
    let finishCreate;
    createArtist.mockImplementation((patch) => new Promise((resolve) => {
      finishCreate = () => resolve({ ...patch, id: 'artist-new', bioShort: patch.bioShort.trim() });
    }));

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New artist' } });
    const bio = screen.getByLabelText('Short bio');
    fireEvent.change(bio, { target: { value: 'First version' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.change(bio, { target: { value: 'Edited during save' } });
    await act(async () => { finishCreate(); });

    expect(screen.getByLabelText('Short bio')).toHaveValue('Edited during save');
    expect(screen.getByRole('button', { name: /Copy profile/ })).toBeDisabled();
  });

  it('does not navigate away from another artist when creation finishes', async () => {
    await renderAt('/music/artists/new');
    let finishCreate;
    createArtist.mockImplementation((patch) => new Promise((resolve) => {
      finishCreate = () => resolve({ ...patch, id: 'artist-new' });
    }));

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New artist' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: /^Nova Vale/ }));
    await act(async () => { finishCreate(); });

    expect(screen.getByLabelText('Name')).toHaveValue('Nova Vale');
    expect(screen.getByLabelText('Full bio')).toHaveValue('Long bio.');
  });

  it('keeps a new draft opened after leaving an in-flight creation', async () => {
    await renderAt('/music/artists/new');
    let finishCreate;
    createArtist.mockImplementation((patch) => new Promise((resolve) => {
      finishCreate = () => resolve({ ...patch, id: 'artist-new' });
    }));

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'First draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: /^Nova Vale/ }));
    fireEvent.click(screen.getByRole('button', { name: 'New Artist' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Second draft' } });
    await act(async () => { finishCreate(); });

    expect(screen.getByLabelText('Name')).toHaveValue('Second draft');
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });
});
