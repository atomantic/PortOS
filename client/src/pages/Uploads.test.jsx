import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  listUploads: vi.fn(),
  uploadFile: vi.fn(),
  deleteUpload: vi.fn(),
  deleteAllUploads: vi.fn(),
  getUploadUrl: vi.fn(name => `/uploads/${name}`),
}));
vi.mock('../services/apiMedia.js', () => ({
  listUploads: api.listUploads,
  uploadFile: api.uploadFile,
  deleteUpload: api.deleteUpload,
  deleteAllUploads: api.deleteAllUploads,
  getUploadUrl: api.getUploadUrl,
}));
vi.mock('../components/ui/Toast');

import Uploads from './Uploads';

const oneFile = {
  items: [{ filename: 'a.txt', mimeType: 'text/plain', sizeFormatted: '1 B', size: 1, createdAt: '2026-01-01T00:00:00Z' }],
  total: 1,
  totalSize: 1,
};

describe('Uploads inventory states', () => {
  beforeEach(() => vi.clearAllMocks());

  it('initial read failure shows unavailable state, not the empty claim; retry recovers', async () => {
    api.listUploads.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ items: [], total: 0, totalSize: 0 });
    render(<Uploads />);
    expect(await screen.findByText('Uploads could not be loaded')).toBeTruthy();
    expect(screen.getByText('Upload totals unavailable')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'File Uploads' })).toBeInTheDocument();
    expect(screen.getByLabelText('Refresh')).toBeTruthy();
    expect(screen.queryByText('No files uploaded yet')).toBeNull();
    expect(screen.queryByText(/0 files/)).toBeNull();

    fireEvent.click(screen.getByText('Retry upload inventory'));
    expect(await screen.findByText('No files uploaded yet')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.uploadFile).not.toHaveBeenCalled();
    expect(api.deleteUpload).not.toHaveBeenCalled();
  });

  it('failed refresh keeps last-good rows and labels them stale', async () => {
    api.listUploads.mockResolvedValueOnce(oneFile).mockRejectedValueOnce(new Error('boom'));
    render(<Uploads />);
    expect(await screen.findByText('a.txt')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Refresh'));
    expect(await screen.findByText(/could not be refreshed/)).toBeTruthy();
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.getByText('1 file (1 B)')).toBeTruthy();
    expect(screen.queryByText('No files uploaded yet')).toBeNull();

    api.listUploads.mockResolvedValueOnce(oneFile);
    fireEvent.click(screen.getByText('Retry upload inventory'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('applies delete and upload responses in place without re-reading the inventory', async () => {
    api.listUploads.mockResolvedValueOnce(oneFile);
    api.deleteUpload.mockResolvedValue({ success: true, filename: 'a.txt', size: 1 });
    api.uploadFile.mockResolvedValue({ filename: 'b.txt', mimeType: 'text/plain', sizeFormatted: '2 B', size: 2, createdAt: '2026-01-02T00:00:00Z' });
    const { container } = render(<Uploads />);
    await screen.findByText('a.txt');

    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['xx'], 'b.txt')] } });
    expect(await screen.findByText('b.txt')).toBeTruthy();
    expect(screen.getByText('2 files (3 B)')).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText('Delete')[1]);
    fireEvent.click(within(await screen.findByLabelText('Confirm delete a.txt')).getByRole('button', { name: /delete/i }));
    await waitFor(() => expect(api.deleteUpload).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('a.txt')).toBeNull());
    expect(screen.getByText('1 file (2 B)')).toBeTruthy();
    expect(api.listUploads).toHaveBeenCalledTimes(1);
  });

  it('empty-state Select Files CTA uses a native keyboard-accessible FilePickerButton wired to the upload handler', async () => {
    let resolveUpload;
    api.listUploads.mockResolvedValueOnce({ items: [], total: 0, totalSize: 0 });
    api.uploadFile.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));

    render(<Uploads />);
    expect(await screen.findByRole('heading', { level: 2, name: 'No files uploaded yet' })).toBeTruthy();

    const browseLabel = screen.getByText('Browse Files');
    const selectLabel = screen.getByText('Select Files');
    expect(selectLabel.tagName).toBe('LABEL');
    expect(screen.queryByRole('button', { name: 'Select Files' })).toBeNull();

    const selectInput = screen.getByLabelText('Select Files');
    const browseInput = screen.getByLabelText('Browse Files');
    expect(selectInput.tagName).toBe('INPUT');
    expect(selectInput.type).toBe('file');
    expect(selectInput.multiple).toBe(true);
    expect(selectLabel.getAttribute('for')).toBe(selectInput.id);
    expect(selectInput.id).not.toBe(browseInput.id);
    expect(browseLabel.getAttribute('for')).toBe(browseInput.id);

    // Keyboard access: native file input stays focusable in the tab order and a11y tree,
    // and its label displays the peer-focus-visible ring.
    expect(selectInput.getAttribute('aria-hidden')).toBeNull();
    expect(selectInput.getAttribute('tabindex')).toBeNull();
    expect(selectInput.className).not.toMatch(/\bhidden\b/);
    expect(selectLabel.className).toContain('peer-focus-visible:ring-2');
    selectInput.focus();
    expect(document.activeElement).toBe(selectInput);

    // Selecting a file through the empty-state picker uses the same upload handler and disabled state.
    const picked = new File(['hi'], 'first.txt', { type: 'text/plain' });
    fireEvent.change(selectInput, { target: { files: [picked] } });
    expect(api.uploadFile).toHaveBeenCalledTimes(1);
    expect(api.uploadFile).toHaveBeenCalledWith(picked, 'first.txt', { silent: true });
    expect(selectInput.disabled).toBe(true);
    expect(selectLabel.className).toContain('pointer-events-none');
    expect(selectLabel.textContent).toBe('Uploading...');

    resolveUpload({
      filename: 'first.txt',
      mimeType: 'text/plain',
      sizeFormatted: '2 B',
      size: 2,
      createdAt: '2026-01-03T00:00:00Z',
    });

    expect(await screen.findByText('first.txt')).toBeTruthy();
    expect(screen.queryByText('No files uploaded yet')).toBeNull();
    expect(screen.getByText('1 file (2 B)')).toBeTruthy();
  });
});

describe('Uploads paging', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows server totals and loads the next page from the loaded offset', async () => {
    const second = { filename: 'b.txt', mimeType: 'text/plain', sizeFormatted: '2 B', size: 2, createdAt: '2025-12-31T00:00:00Z' };
    api.listUploads.mockResolvedValueOnce({ ...oneFile, total: 2, totalSize: 3 }).mockResolvedValueOnce({ items: [second], total: 2, totalSize: 3 });
    render(<Uploads />);
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(screen.getByText('2 files (3 B)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('b.txt')).toBeTruthy();
    expect(api.listUploads).toHaveBeenLastCalledWith({ limit: 50, offset: 1, silent: true });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
