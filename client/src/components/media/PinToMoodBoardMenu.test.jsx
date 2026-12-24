import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { REF_MAX_LENGTH } from '../../../../server/lib/mediaItemKey.js';
import userEvent from '@testing-library/user-event';
import toast from '../ui/Toast';
import PinToMoodBoardMenu from './PinToMoodBoardMenu';

// Mock the api surface the menu (and the shared shell) reach for.
const api = vi.hoisted(() => ({
  listMoodBoardPins: vi.fn(),
  createMoodBoard: vi.fn(),
  addMoodBoardItem: vi.fn(),
  removeMoodBoardItem: vi.fn(),
  // CollectionPickerShell imports these even though the mood-board path injects
  // its own loader/creator — keep them defined so the module resolves.
  listMediaCollectionSummaries: vi.fn(async () => []),
  createMediaCollection: vi.fn(),
}));

vi.mock('../../services/apiMoodBoard.js', () => ({
  listMoodBoardPins: api.listMoodBoardPins,
  createMoodBoard: api.createMoodBoard,
  addMoodBoardItem: api.addMoodBoardItem,
  removeMoodBoardItem: api.removeMoodBoardItem,
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  listMediaCollectionSummaries: api.listMediaCollectionSummaries,
  createMediaCollection: api.createMediaCollection,
}));
vi.mock('../ui/Toast');

const imageItem = {
  kind: 'image',
  key: 'image:hero.png',
  filename: 'hero.png',
  previewUrl: '/data/images/hero.png',
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PinToMoodBoardMenu', () => {
  it('lists boards and pins the media-key (with previewUrl thumbnail) on click', async () => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-1', type: 'image', mediaKey: 'image:hero.png' });

    render(<PinToMoodBoardMenu item={imageItem} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));

    const row = await screen.findByRole('button', { name: /Refs/ });
    expect(row).toHaveAttribute('aria-pressed', 'false');

    await act(async () => { fireEvent.click(row); });

    expect(api.addMoodBoardItem).toHaveBeenCalledWith(
      'b1',
      { type: 'image', mediaKey: 'image:hero.png', imageUrl: '/data/images/hero.png' },
      { silent: true },
    );
    expect(api.listMoodBoardPins).toHaveBeenCalledWith({ mediaKey: 'image:hero.png', imageUrl: '/data/images/hero.png' }, { silent: true });
    // Membership flips locally without a refetch.
    await waitFor(() => expect(row).toHaveAttribute('aria-pressed', 'true'));
  });

  it('includes prompt as caption when pinning gallery media with a prompt', async () => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-1', type: 'image', mediaKey: 'image:hero.png' });

    render(<PinToMoodBoardMenu item={{ ...imageItem, prompt: 'A cinematic cyberpunk alleyway' }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));

    const row = await screen.findByRole('button', { name: /Refs/ });
    await act(async () => { fireEvent.click(row); });

    expect(api.addMoodBoardItem).toHaveBeenCalledWith(
      'b1',
      {
        type: 'image',
        mediaKey: 'image:hero.png',
        imageUrl: '/data/images/hero.png',
        caption: 'A cinematic cyberpunk alleyway',
        prompt: 'A cinematic cyberpunk alleyway',
      },
      { silent: true },
    );
  });

  it('pins a clip as a video the board can play, and looks it up by its poster', async () => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-3', type: 'video', mediaKey: 'video:ferry.mp4' });
    const imageUrl = '/data/video-thumbnails/ferry.jpg';

    render(<PinToMoodBoardMenu item={{ kind: 'video', key: 'video:job-7', id: 'job-7', filename: 'ferry.mp4', previewUrl: imageUrl }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    const row = await screen.findByRole('button', { name: /Refs/ });
    await act(async () => { fireEvent.click(row); });

    expect(api.listMoodBoardPins).toHaveBeenCalledWith({ mediaKey: null, imageUrl }, { silent: true });
    expect(api.addMoodBoardItem).toHaveBeenCalledWith('b1', { type: 'video', mediaKey: 'video:ferry.mp4', imageUrl }, { silent: true });
  });

  it('unpins when the board already contains the media-key (toggle)', async () => {
    api.listMoodBoardPins.mockResolvedValue([
      { id: 'b1', name: 'Refs', pinnedItemId: 'mbi-9' },
    ]);
    api.removeMoodBoardItem.mockResolvedValue({ id: 'b1', name: 'Refs', pinnedItemId: null });

    render(<PinToMoodBoardMenu item={imageItem} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));

    const row = await screen.findByRole('button', { name: /Refs/ });
    expect(row).toHaveAttribute('aria-pressed', 'true');

    await act(async () => { fireEvent.click(row); });

    expect(api.removeMoodBoardItem).toHaveBeenCalledWith('b1', 'mbi-9', { silent: true });
    expect(api.addMoodBoardItem).not.toHaveBeenCalled();
    await waitFor(() => expect(row).toHaveAttribute('aria-pressed', 'false'));
  });

  it('pins mediaKey-only when previewUrl is a non-renderable (blob) URL', async () => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-2', type: 'image', mediaKey: 'video:job-7' });

    render(<PinToMoodBoardMenu item={{ kind: 'video', key: 'video:job-7', previewUrl: null }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    const row = await screen.findByRole('button', { name: /Refs/ });
    await act(async () => { fireEvent.click(row); });

    expect(api.addMoodBoardItem).toHaveBeenCalledWith(
      'b1',
      { type: 'image', mediaKey: 'video:job-7' },
      { silent: true },
    );
  });

  it.each([
    { reason: 'a synthetic non-media key', key: 'canon-sheet:hero:sheet.png' },
    { reason: 'an overlong media reference', key: `image:${'x'.repeat(REF_MAX_LENGTH + 1)}` },
  ])('pins imageUrl-only for $reason', async ({ key }) => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-3', type: 'image', imageUrl: '/data/image-refs/sheet.png' });

    render(<PinToMoodBoardMenu item={{
      kind: 'image', key, previewUrl: '/data/image-refs/sheet.png',
    }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    const row = await screen.findByRole('button', { name: /Refs/ });
    await act(async () => { fireEvent.click(row); });

    expect(api.addMoodBoardItem).toHaveBeenCalledWith(
      'b1',
      { type: 'image', imageUrl: '/data/image-refs/sheet.png' },
      { silent: true },
    );
  });

  it('matches existing imageUrl-only pins for membership/toggle (synthetic key)', async () => {
    api.listMoodBoardPins.mockResolvedValue([
      { id: 'b1', name: 'Refs', pinnedItemId: 'mbi-7' },
    ]);
    api.removeMoodBoardItem.mockResolvedValue({ id: 'b1', name: 'Refs', pinnedItemId: null });

    render(<PinToMoodBoardMenu item={{
      kind: 'image', key: 'canon-sheet:hero:sheet.png', previewUrl: '/data/image-refs/sheet.png',
    }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    const row = await screen.findByRole('button', { name: /Refs/ });
    expect(row).toHaveAttribute('aria-pressed', 'true');

    // The lookup is keyed by the URL the asset was pinned under, since the synthetic key is not a media key.
    expect(api.listMoodBoardPins).toHaveBeenCalledWith({ mediaKey: null, imageUrl: '/data/image-refs/sheet.png' }, { silent: true });

    await act(async () => { fireEvent.click(row); });
    expect(api.removeMoodBoardItem).toHaveBeenCalledWith('b1', 'mbi-7', { silent: true });
  });

  it('sorts by the full board name, including any prefix', async () => {
    api.listMoodBoardPins.mockResolvedValue([
      { id: 'b0', name: 'Universe: Refs', pinnedItemId: null },
      { id: 'b1', name: 'Sketches', pinnedItemId: 'mbi-1' },
    ]);

    render(<PinToMoodBoardMenu item={imageItem} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    await screen.findByRole('button', { name: /Sketches/ });

    // Rows are buttons inside the picker's <ul> — scoping to the list keeps
    // the trigger and create-form submit buttons out of the row order check.
    expect(within(screen.getByRole('list')).getAllByRole('button').map((el) => el.textContent.trim()))
      .toEqual(['Sketches', 'Universe: Refs']);
  });

  it('renders nothing when there is no valid media-key and no renderable thumbnail', () => {
    const { container } = render(
      <PinToMoodBoardMenu item={{ kind: 'image', key: 'canon-sheet:x.png', previewUrl: 'blob:abc' }} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTitle('Pin to mood board')).toBeNull();
  });

  it('drops a protocol-relative preview as a thumbnail (server rejects //host imageUrls)', async () => {
    api.listMoodBoardPins.mockResolvedValue([{ id: 'b1', name: 'Refs', pinnedItemId: null }]);
    api.addMoodBoardItem.mockResolvedValue({ id: 'mbi-4', type: 'image', mediaKey: 'image:hero.png' });

    // Valid media-key + a protocol-relative preview: pin the key, NOT the bad URL.
    render(<PinToMoodBoardMenu item={{ kind: 'image', key: 'image:hero.png', previewUrl: '//evil/x.png' }} />);
    fireEvent.click(screen.getByTitle('Pin to mood board'));
    const row = await screen.findByRole('button', { name: /Refs/ });
    await act(async () => { fireEvent.click(row); });

    expect(api.addMoodBoardItem).toHaveBeenCalledWith(
      'b1',
      { type: 'image', mediaKey: 'image:hero.png' },
      { silent: true },
    );
  });

  it('searches with what is typed at once, and shows the board of a name that exists (#26672)', async () => {
    let arrive;
    api.listMoodBoardPins.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    const user = userEvent.setup();
    render(<PinToMoodBoardMenu item={imageItem} />);
    await user.click(screen.getByTitle('Pin to mood board'));
    await user.keyboard('board 3{Enter}');
    await act(async () => arrive(Array.from({ length: 8 }, (_, n) => ({ id: `b${n}`, name: `Board ${n}`, pinnedItemId: null }))));
    const rows = () => within(screen.getByRole('list')).getAllByRole('button').map((el) => el.textContent);
    expect(rows()).toEqual(['Board 3']);

    await user.type(screen.getByRole('textbox', { name: 'New board name' }), 'BOARD 5{Enter}');
    expect(rows()).toEqual(['Board 5']);
    expect(toast).toHaveBeenCalledWith('You already have a mood board with this name. Pick it in the list.');
    expect(api.createMoodBoard).not.toHaveBeenCalled();
  });
});
