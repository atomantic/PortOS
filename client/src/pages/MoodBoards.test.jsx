import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiMoodBoard.js', () => ({
  listMoodBoards: vi.fn(),
  createMoodBoard: vi.fn(),
  deleteMoodBoard: vi.fn(),
}));

import MoodBoards from './MoodBoards';
import { listMoodBoards, createMoodBoard, deleteMoodBoard } from '../services/apiMoodBoard.js';

const renderPage = async () => {
  const result = render(<MemoryRouter><MoodBoards /></MemoryRouter>);
  await act(async () => {});
  return result;
};

// A `GET /api/mood-boards?view=summary` row: counts, flags and previews instead of items.
const summary = (overrides = {}) => ({
  id: 'x', name: 'X', description: '', posterImageRef: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  itemCounts: { images: 0, videos: 0, texts: 0, total: 0 }, analysis: { analyzed: 0, media: 0 },
  hasTaste: false, hasStyle: false, visualCount: 0, previewItems: [], ...overrides,
});

describe('MoodBoards index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createMoodBoard.mockResolvedValue({ id: 'board-1' });
    deleteMoodBoard.mockResolvedValue({ success: true });
  });

  it('keeps the server recency order by default and sorts by name on request', async () => {
    listMoodBoards.mockResolvedValue(Object.freeze([
      summary({ id: 'z', name: 'Zebra' }),
      summary({ id: 'b', name: 'birch' }),
      summary({ id: 'a', name: 'Amber' }),
    ]));
    await renderPage();
    const deleteOrder = () => screen.getAllByRole('button', { name: /^Delete / }).map(button => button.getAttribute('aria-label'));
    expect(deleteOrder()).toEqual(['Delete Zebra', 'Delete birch', 'Delete Amber']);

    await userEvent.selectOptions(screen.getByLabelText('Sort'), 'name');
    expect(deleteOrder()).toEqual(['Delete Amber', 'Delete birch', 'Delete Zebra']);
  });

  it('shows analysis coverage and design-reference status on each card', async () => {
    listMoodBoards.mockResolvedValue([
      summary({ id: 'a', name: 'Amber', hasTaste: true, itemCounts: { images: 1, videos: 1, texts: 1, total: 3 }, analysis: { analyzed: 2, media: 2 } }),
      summary({ id: 'b', name: 'Birch', itemCounts: { images: 2, videos: 0, texts: 0, total: 2 }, analysis: { analyzed: 1, media: 2 } }),
    ]);
    await renderPage();
    const [amber, birch] = screen.getAllByTestId('mood-board-status');
    expect(amber).toHaveTextContent('All analyzed');
    expect(amber).toHaveTextContent('Design reference');
    expect(amber).not.toHaveTextContent('No design reference');
    expect(birch).toHaveTextContent('1/2 analyzed');
    expect(birch).toHaveTextContent('No design reference');
  });

  it('offers a call to action with an accessible name when no boards exist', async () => {
    listMoodBoards.mockResolvedValue([]);
    await renderPage();
    expect(await screen.findByText('No mood boards yet')).toBeInTheDocument();
    // Scope to the empty state's own button — the header "New Board" control is
    // a separate element with its own name, so a conversion that drops
    // actionLabel would leave a dead-end empty state this assertion catches.
    const cta = await screen.findByRole('button', { name: 'Create your first board' });
    await userEvent.click(cta);
    await waitFor(() => expect(createMoodBoard).toHaveBeenCalled());
  });

  it('renders the board cards with cover and item thumbnails once boards exist', async () => {
    // The server keeps the first five visual items; visualCount covers all six.
    listMoodBoards.mockResolvedValue([
      summary({
        id: 'board-1',
        name: 'Retro Sci-Fi',
        description: 'Neon aesthetics and space vibes',
        itemCounts: { images: 5, videos: 1, texts: 1, total: 7 },
        visualCount: 6,
        previewItems: [
          { id: 'it-1', type: 'image', imageUrl: '/data/images/cover.png', caption: 'Cyber city' },
          { id: 'it-2', type: 'image', imageUrl: '/data/images/thumb1.png', caption: 'Neon sign' },
          { id: 'it-3', type: 'video', mediaKey: 'video:clip.mp4', imageUrl: '/data/video-thumbnails/clip.jpg', caption: 'Hovercar' },
          { id: 'it-5', type: 'image', imageUrl: '/data/images/thumb3.png', caption: 'Spaceship' },
          { id: 'it-6', type: 'image', imageUrl: '/data/images/thumb4.png', caption: 'Terminal' },
        ],
      }),
    ]);
    await renderPage();
    expect(await screen.findByText('Retro Sci-Fi')).toBeInTheDocument();
    expect(screen.getByText('Neon aesthetics and space vibes')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create your first board' })).toBeNull();

    // Cover image check
    const cover = screen.getByAltText('Retro Sci-Fi');
    expect(cover).toBeInTheDocument();
    expect(cover.getAttribute('src')).toBe('/data/image-thumbnails/cover.webp');

    // Sub-thumbnails check (it-2, it-3, it-5, it-6)
    expect(screen.getByAltText('Neon sign')).toBeInTheDocument();
    expect(screen.getByAltText('Hovercar')).toBeInTheDocument();
    expect(screen.getByAltText('Spaceship')).toBeInTheDocument();
    expect(screen.getByAltText('Terminal')).toBeInTheDocument();

    // Overflow badge check: 6 visual items total, 1 cover + 4 sub-thumbnails = 1 remaining (+1 badge)
    expect(screen.getByText('+1')).toBeInTheDocument();

    // Stats check: 5 images, 1 video, 1 text
    expect(screen.getByText('7 items')).toBeInTheDocument();
  });

  it('uses the canonical poster as the cover and keeps the first pin in the strip', async () => {
    listMoodBoards.mockResolvedValue([
      summary({
        id: 'board-2',
        name: 'Ink',
        posterImageRef: 'board poster.png',
        itemCounts: { images: 1, videos: 0, texts: 0, total: 1 },
        visualCount: 1,
        previewItems: [{ id: 'it-1', type: 'image', imageUrl: '/data/images/pin.png', caption: 'First pin' }],
      }),
    ]);
    await renderPage();
    expect((await screen.findByAltText('Ink')).getAttribute('src')).toBe('/data/image-thumbnails/board%20poster.webp');
    expect(screen.getByAltText('First pin')).toBeInTheDocument();
  });

  it('allows deleting a board with confirmation', async () => {
    listMoodBoards.mockResolvedValue([
      summary({ id: 'board-1', name: 'Board To Delete' }),
    ]);
    await renderPage();
    expect(await screen.findByText('Board To Delete')).toBeInTheDocument();

    const deleteBtn = screen.getByRole('button', { name: 'Delete Board To Delete' });
    await userEvent.click(deleteBtn);

    // Confirmation row appears
    expect(screen.getByText('Delete "Board To Delete"? This can\'t be undone.')).toBeInTheDocument();
    const confirmBtn = screen.getByRole('button', { name: 'Delete' });
    await userEvent.click(confirmBtn);

    await waitFor(() => expect(deleteMoodBoard).toHaveBeenCalledWith('board-1'));
    expect(screen.queryByText('Board To Delete')).toBeNull();
  });

  it('gives cover-less board links an accessible name', async () => {
    listMoodBoards.mockResolvedValue([summary({ id: 'empty-1', name: 'Quiet Studies' })]);
    await renderPage();
    expect(await screen.findByRole('link', { name: 'Open Quiet Studies' })).toHaveAttribute(
      'href',
      '/mood-boards/empty-1',
    );
  });
});

describe('MoodBoards failed list read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a Retry instead of the onboarding copy, and recovers on Retry', async () => {
    listMoodBoards.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue([summary({ id: 'a', name: 'Amber' })]);
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load mood boards');
    expect(screen.queryByText('No mood boards yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Combine boards' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Delete Amber' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
