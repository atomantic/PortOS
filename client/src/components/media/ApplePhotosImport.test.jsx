import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import socket from '../../services/socket';
import * as api from '../../services/apiApplePhotos.js';
import ApplePhotosImport from './ApplePhotosImport';

vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../../services/apiApplePhotos.js', () => ({
  getApplePhotosStatus: vi.fn(), listApplePhotosAlbums: vi.fn(),
  importApplePhotosAlbum: vi.fn(), cancelApplePhotosImport: vi.fn(),
}));

const running = {
  runId: 'run-1', running: true, cancelling: false, canceled: false,
  albumName: null, collectionId: null, total: 0, existing: 0, imported: 0, failed: 0, error: null,
};
const setStatus = (run, supported = true) => api.getApplePhotosStatus.mockResolvedValue({ supported, run });
const push = async (run) => {
  setStatus(run);
  await act(async () => { socket.emit('media:apple-photos:changed', {}); });
};
const show = () => render(<MemoryRouter><ApplePhotosImport /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  setStatus(null);
  api.listApplePhotosAlbums.mockResolvedValue({ albums: [
    { id: 'a', name: 'Lake Trip', folder: 'Trips', count: 12 },
    { id: 'b', name: 'Empty one', folder: '', count: 0 },
  ] });
  api.importApplePhotosAlbum.mockResolvedValue({ run: running });
});

describe('ApplePhotosImport', () => {
  it('imports the picked album, follows its progress and links the collection', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Import from Photos' }));
    const dialog = await screen.findByRole('dialog', { name: 'Import a Photos album' });
    const album = await within(dialog).findByRole('button', { name: /Lake Trip/ });
    expect(within(dialog).getByRole('button', { name: /Empty one/ })).toBeDisabled();
    setStatus(running);
    await user.click(album);
    expect(api.importApplePhotosAlbum).toHaveBeenCalledWith('a', { silent: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Import from Photos' })).toBeDisabled();

    await push({ ...running, albumName: 'Lake Trip', collectionId: 'col-1', total: 12, existing: 2, imported: 4 });
    expect(await screen.findByText('6 of 12')).toBeTruthy();

    await push({ ...running, running: false, albumName: 'Lake Trip', collectionId: 'col-1', total: 12, existing: 2, imported: 9, failed: 1 });
    expect(await screen.findByText('Lake Trip: 9 imported, 2 already here, 1 could not be imported.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open collection' }).getAttribute('href')).toBe('/media/collections/col-1');
  });

  it('shows why Photos could not be read, and reads again on Retry', async () => {
    const user = userEvent.setup();
    api.listApplePhotosAlbums.mockRejectedValueOnce(new Error('macOS is not letting PortOS control Photos.'));
    show();
    await user.click(await screen.findByRole('button', { name: 'Import from Photos' }));
    expect(await screen.findByText(/not letting PortOS control Photos/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Lake Trip/ })).toBeTruthy();
  });

  it('is absent off a Mac and does not report an import that ended before the page opened', async () => {
    setStatus({ ...running, running: false, albumName: 'Old', imported: 3 });
    const { unmount } = show();
    await screen.findByRole('button', { name: 'Import from Photos' });
    expect(screen.queryByText(/Old/)).toBeNull();
    unmount();

    setStatus(null, false);
    const { container } = show();
    await waitFor(() => expect(api.getApplePhotosStatus).toHaveBeenCalledTimes(2));
    expect(container.textContent).toBe('');
  });
});
