import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const {
  fetchPage,
  listMediaCollections,
  saveAnnotation,
  getGalleryImages,
  getVideoHistoryItem,
  listImageVariants,
  deleteImage,
  cancelImagePendingDelete,
  toast,
} = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  listMediaCollections: vi.fn(),
  saveAnnotation: vi.fn(),
  getGalleryImages: vi.fn(),
  getVideoHistoryItem: vi.fn(),
  listImageVariants: vi.fn(),
  deleteImage: vi.fn(),
  cancelImagePendingDelete: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('../services/apiImageVideo', () => ({
  listMediaGalleryPage: fetchPage,
  listMediaCollections,
  getGalleryImages,
  getVideoHistoryItem,
  listImageVariants,
  deleteImage,
  deleteVideoHistoryItem: vi.fn(),
  cancelVideoPendingDelete: vi.fn(),
  cancelImagePendingDelete,
}));
vi.mock('../services/apiSystem.js', () => ({ getInstances: vi.fn(async () => ({ peers: [{ id: 'rec-peer', name: 'Example Peer' }] })) }));
vi.mock('../services/apiMediaUsage.js', () => ({ getMediaUsages: vi.fn(async () => ({ items: {} })) }));
vi.mock('../components/ui/Toast', () => ({ default: toast }));
vi.mock('../hooks/useMediaCompletionRefresh', () => ({ useMediaCompletionRefresh: () => {} }));
vi.mock('../hooks/useMediaAnnotations', () => ({
  useMediaAnnotations: () => ({ annotations: {}, updateAnnotation: saveAnnotation, getCardProps: () => ({}) }),
}));
vi.mock('../hooks/useMediaPreviewActions', () => ({ default: () => ({}) }));
vi.mock('../components/media/MediaPreview', () => ({
  default: ({ preview, onDelete }) => (preview ? (
    <div role="dialog">
      {preview.prompt}
      <button type="button" onClick={() => onDelete(preview)}>Delete from preview</button>
    </div>
  ) : null),
}));
vi.mock('../components/media/MediaHistoryGrid', () => ({
  default: ({ items, gridClassName, gap, estimateExtra, children }) => (
    <div data-testid="gallery-grid" data-grid-class={gridClassName} data-gap={gap} data-estimate-extra={estimateExtra}>
      {items.map(children)}
    </div>
  ),
}));

import MediaGallery from './MediaGallery';

const rows = [
  { kind: 'image', data: { filename: 'shot-1.png', prompt: 'Sunrise over iron skyline', modelId: 'gemini-web-image', width: 1536, height: 864, createdAt: '2026-01-02' } },
  { kind: 'video', data: { id: 'vid-1', filename: 'clip-1.mp4', thumbnail: 'clip-1.jpg', prompt: 'Camera glide down avenue', modelId: 'ltx-2', createdAt: '2026-01-01' } },
];

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  listMediaCollections.mockResolvedValue([
    { id: 'col-1', name: 'Test Collection' },
  ]);
  saveAnnotation.mockResolvedValue({ ok: true });
  listImageVariants.mockResolvedValue({ items: [] });
  getGalleryImages.mockResolvedValue([rows[0].data]);
  getVideoHistoryItem.mockResolvedValue(rows[1].data);
  fetchPage.mockImplementation(async ({ kind = 'all', collectionId }) => {
    const filtered = rows.filter((row) => (kind === 'all' || row.kind === kind) && (!collectionId || row.kind === 'image'));
    return {
      items: filtered,
      total: filtered.length,
      offset: 0,
      limit: 60,
      counts: { all: rows.length, image: 1, video: 1 },
    };
  });
});

const open = (url = '/media/gallery') => render(
  <MemoryRouter initialEntries={[url]}>
    <MediaGallery />
  </MemoryRouter>,
);

describe('<MediaGallery>', () => {
  it('renders images and video thumbnails without card metadata or action buttons, and opens preview on click', async () => {
    open();
    const imgTile = await screen.findByRole('button', { name: 'Sunrise over iron skyline' });
    const vidTile = screen.getByRole('button', { name: 'Camera glide down avenue' });
    expect(imgTile).toBeInTheDocument();
    expect(vidTile).toBeInTheDocument();

    // Metadata chips and card action chrome stay completely hidden in the grid.
    expect(screen.queryByText('gemini-web-image')).toBeNull();
    expect(screen.queryByText('1536×864')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy ID' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remix' })).toBeNull();

    // Virtualized grid receives zero extra metadata height.
    expect(screen.getByTestId('gallery-grid')).toHaveAttribute('data-estimate-extra', '0');

    // Clicking a tile opens MediaPreview where full metadata lives.
    fireEvent.click(imgTile);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Sunrise over iron skyline');
  });

  it('filters by collection and persists grid density selection', async () => {
    open();
    await screen.findByRole('button', { name: 'Sunrise over iron skyline' });

    const collectionSelect = await screen.findByRole('combobox', { name: 'Filter by collection' });
    fireEvent.change(collectionSelect, { target: { value: 'col-1' } });
    await waitFor(() => {
      expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ collectionId: 'col-1' }), expect.any(Object));
    });

    const compactBtn = screen.getByRole('button', { name: 'S' });
    fireEvent.click(compactBtn);
    expect(compactBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('gallery-grid')).toHaveAttribute('data-gap', '6');
    expect(localStorage.getItem('portos:mediaGalleryDensity')).toBe('compact');
  });

  it('shows a queued peer delete on its tile and cancels it without leaving Gallery', async () => {
    deleteImage.mockResolvedValue({
      ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-03T00:00:00.000Z' }, peerName: 'Example Peer',
    });
    cancelImagePendingDelete.mockResolvedValue({ ok: true, cancelled: true });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Sunrise over iron skyline' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete from preview' }));

    expect((await screen.findByText('Delete pending on Example Peer')).closest('[role="status"]')).not.toBeNull();
    expect(deleteImage).toHaveBeenCalledWith('shot-1.png', { silent: true, force: false });
    expect(toast).toHaveBeenCalledWith('Delete pending until Example Peer is reachable');
    // Only the queued row carries the notice.
    expect(screen.getAllByRole('button', { name: 'Cancel pending delete' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel pending delete' }));
    await waitFor(() => expect(screen.queryByText(/^Delete pending on/)).toBeNull());
    expect(cancelImagePendingDelete).toHaveBeenCalledWith('shot-1.png', { silent: true });
    expect(screen.getByRole('button', { name: 'Sunrise over iron skyline' })).toBeInTheDocument();
  });
});
