import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import socket from '../../../services/socket';
import { Toaster } from '../../ui/Toast.jsx';
import { locator } from '../../../test/locator.js';
import { addButton, alertBox, retryButton } from '../../../test/musicVideoControls.js';

const badButton = locator('Role', 'button', { name: 'Bad' });
const searchingText = locator('Text', 'Searching…');
const splicerCloseUpButton = locator('Role', 'button', { name: /Splicer close-up/ });
const stillFromShot1SplicerCloseButton = locator('Role', 'button', { name: /still from shot 1: Splicer close-up/ });
const undoButton = locator('Role', 'button', { name: /Undo/i });

vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const pool = [
  { kind: 'image', assetId: 'late.png', sceneId: 's2', prompt: 'Reel on the bench', clipIds: [], inUseBy: ['s2'] },
  { kind: 'image', assetId: 'floor.png', sceneId: null, prompt: 'Spare frame', clipIds: [] },
  { kind: 'image', assetId: 'early.png', sceneId: 's1', prompt: 'Splicer close-up', clipIds: [] },
  { kind: 'image', assetId: 'marked.png', sceneId: 's1', prompt: 'Out of focus', clipIds: [], mark: 'bad' },
  { kind: 'video', assetId: 'clip-1', sceneId: 's1', sourceImageId: 'early.png', inUseBy: ['s1'] },
];
vi.mock('../../../services/apiMusicVideo.js', () => ({
  getMusicVideoMediaPool: vi.fn(async () => ({ items: pool })),
  markMusicVideoPoolAssets: vi.fn(async () => ({ assetMarks: { 'image:early.png': 'bad' } })),
  selectMusicVideoSceneTake: vi.fn(async () => ({ sceneId: 's1' })),
  deleteMusicVideoPoolAssets: vi.fn(async () => ({ deleted: 1 })),
  searchMusicVideoMediaPool: vi.fn(async () => ({ items: [] })),
  listMusicVideoProjectPicker: vi.fn(async () => ({ items: [{ id: 'mv-1', name: 'This video' }, { id: 'mv-draft', name: 'Early draft' }] })),
  searchMusicVideoLibrary: vi.fn(async () => ({ items: [{ kind: 'image', assetId: 'sheet.png', prompt: 'Director sheet' }, { kind: 'video', assetId: 'old-clip', prompt: 'Director turns' }], more: false })),
  addMusicVideoLibraryMedia: vi.fn(async () => ({ added: 1, items: [...pool, { kind: 'image', assetId: 'sheet.png', sceneId: null, clipIds: [] }] })),
  importMusicVideoPool: vi.fn(async () => ({ added: 2, total: 3, items: [...pool, { kind: 'image', assetId: 'draft.png', sceneId: null, clipIds: [] }] })),
}));
const { default: AssetsStage } = await import('./AssetsStage.jsx');
const api = await import('../../../services/apiMusicVideo.js');

const project = { id: 'mv-1', scenes: [{ sceneId: 's2', startSec: 4 }, { sceneId: 's1', startSec: 0 }] };
const renderPage = (board = {}) => render(
  <MemoryRouter initialEntries={['/music-video/mv-1/assets']}>
    <AssetsStage board={{ project, takes: { applyPoolMarks: vi.fn(), applySceneEdit: vi.fn() }, onEditShot: vi.fn(), ...board }} />
    <Toaster />
  </MemoryRouter>,
);
const tiles = () => within(screen.getByRole('list', { name: 'Stills' })).getAllByRole('button').map((b) => b.getAttribute('aria-label').split(':')[0]);

describe('Music video Assets page', () => {
  it('labels the active Assets panel with its media type tab', async () => {
    renderPage();
    await splicerCloseUpButton.find();
    const tabs = within(screen.getByRole('tablist', { name: 'Asset types' }));
    for (const name of ['Stills', 'Clips']) {
      fireEvent.click(tabs.getByRole('tab', { name: new RegExp(name) }));
      const tab = tabs.getByRole('tab', { selected: true });
      const panel = screen.getByRole('tabpanel', { name: new RegExp(name) });
      expect(tab).toHaveAttribute('aria-controls', panel.id);
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
      expect(within(panel).getByRole('list', { name })).toBeInTheDocument();
      expect(screen.getAllByRole('tabpanel')).toEqual([panel]);
    }
  });

  it.each([
    ['image-gen:completed', undefined, 'image'],
    ['video-gen:completed', undefined, 'video'],
    ['music-video:project:changed', { id: 'mv-1' }, 'image'],
    ['music-video:media-pool:changed', { projectId: 'mv-1' }, 'image'],
    ['connect', undefined, 'image'],
  ])('refreshes the mounted assets on %s', async (event, payload, kind) => {
    renderPage();
    await splicerCloseUpButton.find();
    if (kind === 'video') fireEvent.click(screen.getByRole('tab', { name: /Clips/ }));
    api.getMusicVideoMediaPool.mockResolvedValueOnce({
      items: [...pool, { kind, assetId: 'fresh', prompt: 'Fresh render' }],
    });

    await act(async () => { socket.emit(event, payload); });

    expect(await screen.findByRole('button', { name: /Fresh render/ })).toBeVisible();
  });

  it('ignores other projects and keeps loaded assets through a failed refresh', async () => {
    renderPage();
    const asset = await splicerCloseUpButton.find();
    const readCount = api.getMusicVideoMediaPool.mock.calls.length;
    await act(async () => {
      socket.emit('music-video:project:changed', { id: 'mv-other' });
      socket.emit('music-video:media-pool:changed', { projectId: 'mv-other' });
    });
    expect(api.getMusicVideoMediaPool).toHaveBeenCalledTimes(readCount);

    api.getMusicVideoMediaPool.mockRejectedValueOnce(new Error('Connection lost'));
    await act(async () => { socket.emit('music-video:project:changed', { id: 'mv-1' }); });
    expect(await alertBox.find()).toHaveTextContent('Connection lost');
    expect(asset).toBeVisible();

    retryButton.click();
    await waitFor(() => expect(alertBox.query()).toBeNull());
    expect(asset).toBeVisible();
  });

  it('keeps a local mark when an older refresh finishes and reconciles the pending update', async () => {
    renderPage();
    fireEvent.click(await splicerCloseUpButton.find());
    const stale = Promise.withResolvers();
    const reconciled = Promise.withResolvers();
    api.getMusicVideoMediaPool.mockReturnValueOnce(stale.promise).mockReturnValueOnce(reconciled.promise);
    await act(async () => { socket.emit('image-gen:completed'); });

    const ingredient = screen.getByRole('button', { name: 'Ingredient' });
    fireEvent.click(ingredient);
    await waitFor(() => expect(ingredient).toHaveAttribute('aria-pressed', 'true'));
    await act(async () => { stale.resolve({ items: pool }); });
    expect(ingredient).toHaveAttribute('aria-pressed', 'true');

    const marked = pool.map((item) => item.assetId === 'early.png' ? { ...item, mark: 'ingredient' } : item);
    await act(async () => {
      reconciled.resolve({ items: [...marked, { kind: 'image', assetId: 'fresh.png', prompt: 'Fresh render' }] });
    });
    expect(await screen.findByRole('button', { name: /Fresh render/ })).toBeVisible();
    expect(ingredient).toHaveAttribute('aria-pressed', 'true');
  });

  it('stops searching after failure and clears the error as soon as the query changes', async () => {
    api.searchMusicVideoLibrary.mockRejectedValueOnce(new Error('Library unavailable'));
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Add from the media library' }));
    const input = screen.getByLabelText('Search the media library by prompt');

    fireEvent.change(input, { target: { value: 'reel' } });
    expect(searchingText.get()).toBeVisible();
    expect(await alertBox.find()).toHaveTextContent('Library unavailable');
    expect(searchingText.query()).toBeNull();

    fireEvent.change(input, { target: { value: 'director' } });
    expect(alertBox.query()).toBeNull();
    expect(searchingText.get()).toBeVisible();
    expect(await screen.findByRole('button', { name: 'still: Director sheet' })).toBeVisible();
    expect(searchingText.query()).toBeNull();
  });

  // The page holds cut prompts, so a word beyond the cut is found only by the server, also for a file that lands mid-search.
  it('finds a still by a word beyond its cut prompt, and searches again when a file arrives', async () => {
    api.searchMusicVideoMediaPool
      .mockResolvedValueOnce({ items: [{ kind: 'image', assetId: 'floor.png' }] })
      .mockResolvedValueOnce({ items: [{ kind: 'image', assetId: 'floor.png' }, { kind: 'image', assetId: 'fresh.png' }] });
    renderPage();
    await splicerCloseUpButton.find();
    fireEvent.change(screen.getByLabelText('Search prompts or shot number'), { target: { value: 'falcon' } });
    expect(await screen.findByRole('button', { name: /Spare frame/ })).toBeVisible();
    expect(splicerCloseUpButton.query()).toBeNull();

    api.getMusicVideoMediaPool.mockResolvedValueOnce({
      items: [...pool, { kind: 'image', assetId: 'fresh.png', prompt: 'Fresh render…' }],
    });
    await act(async () => { socket.emit('image-gen:completed'); });
    expect(await screen.findByRole('button', { name: /Fresh render/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /Spare frame/ })).toBeVisible();
  });

  it('loads the tile derivative first, falls back to its original, and opens the original directly', async () => {
    const { container } = renderPage();
    const button = await stillFromShot1SplicerCloseButton.find();
    const tile = button.querySelector('img');
    expect(tile).toHaveAttribute('src', '/data/image-thumbnails/early.webp');
    fireEvent.error(tile);
    expect(tile).toHaveAttribute('src', '/data/images/early.png');

    fireEvent.click(button);
    expect(container.querySelector('img:not(ul img)')).toHaveAttribute('src', '/data/images/early.png');
  });

  // Uniquely catches the page losing shot order, the floor's place, or the Unsorted queue counting used or marked files.
  it('lists stills in shot order with the floor last, and Unsorted holds only unused, unmarked ones', async () => {
    renderPage();
    await waitFor(() => expect(tiles()).toHaveLength(4));
    expect(tiles()).toEqual(['still from shot 1', 'still from shot 1', 'still from shot 2, used on #2', 'still on the floor']);
    fireEvent.click(screen.getByRole('button', { name: 'Unsorted 2' }));
    expect(tiles()).toEqual(['still from shot 1', 'still on the floor']);
    expect(screen.getByRole('tab', { name: /Clips/ })).toBeTruthy();
  });

  // Uniquely catches a tile whose mark is only visible, not spoken.
  it('says a tile is marked bad in its spoken name', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: 'still from shot 1: Out of focus, bad' })).toBeVisible();
  });

  // Uniquely catches a mark that skips the shots' take update, or Open shot losing which shot a file was made for.
  it('marks a still bad, updates the shots, and opens the shot it was made for', async () => {
    const applyPoolMarks = vi.fn();
    const onEditShot = vi.fn();
    renderPage({ takes: { applyPoolMarks }, onEditShot });
    fireEvent.click(await stillFromShot1SplicerCloseButton.find());
    badButton.click();
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'early.png' }], 'bad', { silent: true }));
    await waitFor(() => expect(applyPoolMarks).toHaveBeenCalledWith('mv-1', { assetMarks: { 'image:early.png': 'bad' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Open shot 1' }));
    expect(onEditShot).toHaveBeenCalledWith('s1');
  });

  // Uniquely catches the import offering this video as its own source, or the page not showing what it filed.
  // Uniquely catches a refused delete (other records pin the still) offering no way to override, or an override that never reaches the server.
  it('names what uses a still and deletes it only after Delete anyway', async () => {
    api.deleteMusicVideoPoolAssets
      .mockRejectedValueOnce(Object.assign(new Error('In use by Mood board "Moods". Swap it out there first, or use Delete anyway.'), { code: 'MEDIA_IN_USE' }))
      .mockResolvedValueOnce({ deleted: 1, items: [{ kind: 'image', assetId: 'floor.png', status: 'deleted' }] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Spare frame/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }));
    expect(await screen.findByText(/In use by Mood board "Moods"/)).toBeVisible();
    expect(api.deleteMusicVideoPoolAssets).toHaveBeenLastCalledWith('mv-1', [{ kind: 'image', assetId: 'floor.png' }], { silent: true, force: false });
    fireEvent.click(screen.getByRole('button', { name: 'Delete anyway' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Spare frame/ })).toBeNull());
    expect(api.deleteMusicVideoPoolAssets).toHaveBeenLastCalledWith('mv-1', [{ kind: 'image', assetId: 'floor.png' }], { silent: true, force: true });
  });

  it('adds an earlier draft\'s media from a picker of the other videos', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add media from another video' }));
    const picker = screen.getByLabelText('Add media from');
    await waitFor(() => expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['Pick a video', 'Early draft']));
    fireEvent.change(picker, { target: { value: 'mv-draft' } });
    addButton.click();
    await waitFor(() => expect(api.importMusicVideoPool).toHaveBeenCalledWith('mv-1', 'mv-draft', { silent: true }));
    expect(await screen.findByText('Added 2 stills and clips from Early draft (1 were already here).')).toBeTruthy();
    await waitFor(() => expect(tiles()).toHaveLength(5));
  });

  // Uniquely catches the library add sending files that weren't picked, or the page not showing what it filed.
  it('adds picked media from a library prompt search', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add from the media library' }));
    fireEvent.change(screen.getByLabelText('Search the media library by prompt'), { target: { value: 'director' } });
    fireEvent.click(await screen.findByRole('button', { name: 'still: Director sheet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1' }));
    await waitFor(() => expect(api.addMusicVideoLibraryMedia).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'sheet.png' }], { silent: true }));
    expect(await screen.findByText('Added 1 from the media library.')).toBeTruthy();
    await waitFor(() => expect(tiles()).toHaveLength(5));
  });

  // Uniquely catches a fallback not notifying the director or Undo failing to revert the take and mark.
  it('shows a toast with Undo when marking bad moves a shot, and clicking Undo restores it', async () => {
    api.markMusicVideoPoolAssets.mockResolvedValueOnce({
      assetMarks: { 'image:early.png': 'bad' },
      changes: [{ sceneId: 's1', slot: 'image', action: 'moved', fromAssetId: 'early.png', toAssetId: 'floor.png', previousTakeId: 'take-early' }],
    });
    const applyPoolMarks = vi.fn();
    const applySceneEdit = vi.fn();
    renderPage({ takes: { applyPoolMarks, applySceneEdit } });
    fireEvent.click(await stillFromShot1SplicerCloseButton.find());
    badButton.click();

    const toastEl = await screen.findByText(/Shot 1 moved to next take/);
    expect(toastEl).toBeTruthy();

    api.markMusicVideoPoolAssets.mockResolvedValueOnce({ assetMarks: {} });
    undoButton.click();
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'early.png' }], null, { expectedMark: 'bad', silent: true }));
    await waitFor(() => expect(api.selectMusicVideoSceneTake).toHaveBeenCalledWith('mv-1', 's1', 'take-early', { expectedSelectedAssetId: 'floor.png', silent: true }));
    await waitFor(() => expect(applySceneEdit).toHaveBeenCalledWith('mv-1', { sceneId: 's1' }));
  });

  // Uniquely catches Undo losing the ingredient mark that preceded a bad decision.
  it('restores the prior ingredient mark when undoing a bad mark', async () => {
    api.getMusicVideoMediaPool.mockResolvedValueOnce({ items: pool.map((item) => item.assetId === 'early.png' ? { ...item, mark: 'ingredient' } : item) });
    api.markMusicVideoPoolAssets.mockResolvedValueOnce({ changes: [{ sceneId: 's1', action: 'flagged' }] });
    renderPage();
    fireEvent.click(await stillFromShot1SplicerCloseButton.find());
    badButton.click();
    fireEvent.click(await undoButton.find());
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'early.png' }], 'ingredient', { expectedMark: 'bad', silent: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ingredient' })).toHaveAttribute('aria-pressed', 'true'));
  });

  it('keeps newer mark and take decisions when guarded Undo conflicts', async () => {
    api.markMusicVideoPoolAssets.mockResolvedValueOnce({ changes: [{ sceneId: 's1', action: 'moved', previousTakeId: 'take-early', toAssetId: 'floor.png' }] });
    const applyPoolMarks = vi.fn(), applySceneEdit = vi.fn();
    renderPage({ takes: { applyPoolMarks, applySceneEdit } });
    fireEvent.click(await stillFromShot1SplicerCloseButton.find());
    badButton.click();
    const undo = await undoButton.find();
    const conflict = Object.assign(new Error('A newer decision was saved'), { code: 'MUSIC_VIDEO_UNDO_CONFLICT' });
    api.markMusicVideoPoolAssets.mockRejectedValueOnce(conflict);
    api.selectMusicVideoSceneTake.mockRejectedValueOnce(conflict);
    applyPoolMarks.mockClear(); applySceneEdit.mockClear();
    fireEvent.click(undo);
    expect(await screen.findByText(/Kept newer decisions for asset mark, shot 1/)).toBeTruthy();
    expect(applyPoolMarks).not.toHaveBeenCalled();
    expect(applySceneEdit).not.toHaveBeenCalled();
  });

  // Uniquely catches an in-use file missing the keep-in-use override or the option not being sent.
  it('offers Mark bad, keep in use for a file currently in use', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /still from shot 2, used on #2/ }));
    const keepInUseBtn = screen.getByRole('button', { name: 'Mark bad, keep in use' });
    expect(keepInUseBtn).toBeTruthy();
    fireEvent.click(keepInUseBtn);
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenCalledWith(
      'mv-1',
      [{ kind: 'image', assetId: 'late.png' }],
      'bad',
      { keepInUse: true, silent: true },
    ));
  });
});
