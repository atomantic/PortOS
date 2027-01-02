import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const pool = [
  { kind: 'image', assetId: 'mine.png', sceneId: 's8', prompt: 'Film strip held to the lamp', clipIds: [] },
  { kind: 'image', assetId: 'other.png', sceneId: 's12', prompt: 'Splicer close-up', clipIds: ['clip-12'] },
  { kind: 'image', assetId: 'floor.png', sceneId: null, prompt: 'Reel on the floor', clipIds: [] },
  { kind: 'image', assetId: 'blurry.png', sceneId: null, prompt: 'Out of focus', clipIds: [], mark: 'bad' },
  { kind: 'image', assetId: 'bird.png', sceneId: null, prompt: null, clipIds: [] },
  { kind: 'video', assetId: 'clip-12', sceneId: 's12', sourceImageId: 'other.png' },
];
vi.mock('../../../services/apiMusicVideo.js', () => ({
  getMusicVideoMediaPool: vi.fn(async () => ({ items: pool })),
  markMusicVideoPoolAssets: vi.fn(async () => ({})),
  deleteMusicVideoPoolAssets: vi.fn(async () => ({ deleted: 1 })),
  searchMusicVideoMediaPool: vi.fn(async () => ({ items: [] })),
  selectMusicVideoSceneTake: vi.fn(async () => ({ sceneId: 's7' })),
}));
const { default: SceneTakePicker } = await import('./SceneTakePicker.jsx');
const { Toaster } = await import('../../ui/Toast.jsx');
const api = await import('../../../services/apiMusicVideo.js');

describe('Swap from unused', () => {
  // Uniquely catches the picker offering the wrong kind or group, a shot-number search missing, or the partner clip dropped.
  it('groups unused stills by where they came from, finds a shot by number, and uses a still with its clip', async () => {
    const onPlace = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onClose={onClose} onPlace={onPlace}
      shotNumbers={new Map([['s8', 8], ['s12', 12]])} />);
    expect(await screen.findByRole('tab', { name: /This shot/ })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));

    fireEvent.click(screen.getByRole('tab', { name: /Other shots/ }));
    const tab = screen.getByRole('tab', { name: /Other shots/, selected: true });
    const panel = screen.getByRole('tabpanel', { name: /Other shots/ });
    expect(tab).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    fireEvent.change(screen.getByLabelText('Search prompts or shot number'), { target: { value: '#12' } });
    fireEvent.click(screen.getByRole('button', { name: /still from shot 12/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Use still + its clip' }));
    expect(onPlace).toHaveBeenCalledWith({ kind: 'image', assetId: 'other.png', withAssetId: 'clip-12' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: /Floor/ }));
    fireEvent.change(screen.getByLabelText('Search prompts or shot number'), { target: { value: 'reel' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  // Uniquely catches Swap's search missing a still whose prompt only the file itself carries (no take left to hold it).
  it('finds a floor still by the prompt it was made from', async () => {
    api.searchMusicVideoMediaPool.mockResolvedValueOnce({ items: [{ kind: 'image', assetId: 'bird.png' }] });
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()} shotNumbers={new Map([['s8', 8]])} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Floor/ }));
    fireEvent.change(screen.getByLabelText('Search prompts or shot number'), { target: { value: 'Falcon' } });
    await waitFor(() => expect(api.searchMusicVideoMediaPool).toHaveBeenCalledWith('mv-1', 'Falcon', { silent: true }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
  });

  // Uniquely catches a mark that never reaches the server, a Bad filter that misses a mark, or a delete that skips its confirm.
  it('marks a floor still as an ingredient, and deletes the bad ones after a confirm', async () => {
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()} shotNumbers={new Map([['s8', 8]])} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Floor/ }));
    fireEvent.click(screen.getByRole('button', { name: /still: Reel on the floor/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Ingredient' }));
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'floor.png' }], 'ingredient', { silent: true }));
    expect(await screen.findByRole('button', { name: '★ Ingredients 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /still.*, ingredient: Reel on the floor/ })).toBeTruthy();
    // Tapping the active mark clears it.
    fireEvent.click(screen.getByRole('button', { name: 'Ingredient' }));
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenLastCalledWith('mv-1', [{ kind: 'image', assetId: 'floor.png' }], null, { silent: true }));
    expect(await screen.findByRole('button', { name: '★ Ingredients 0' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '✕ Bad 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1 bad' }));
    expect(api.deleteMusicVideoPoolAssets).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }));
    await waitFor(() => expect(api.deleteMusicVideoPoolAssets).toHaveBeenCalledWith('mv-1', [{ kind: 'image', assetId: 'blurry.png' }], { silent: true, force: false }));
    expect(await screen.findByRole('button', { name: '✕ Bad 0' })).toBeTruthy();
  });

  // Uniquely catches an open delete question moving to the next tile picked, so Yes deletes the wrong one.
  it('drops the delete question when another still is picked', async () => {
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()} shotNumbers={new Map([['s8', 8]])} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Floor/ }));
    fireEvent.click(screen.getByRole('button', { name: /still: Reel on the floor/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('button', { name: 'Yes, delete' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /still, bad: Out of focus/ }));
    expect(screen.queryByRole('button', { name: 'Yes, delete' })).toBeNull();
  });

  // Uniquely catches a peer-owned asset vanishing from the pool before its owner has deleted it.
  it('keeps an asset whose delete is pending on its owner, marked as pending', async () => {
    api.deleteMusicVideoPoolAssets.mockResolvedValueOnce({ deleted: 0, items: [{ kind: 'image', assetId: 'blurry.png', status: 'pending', pendingDelete: { peerId: 'p1' }, peerName: 'Example Peer' }] });
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()} shotNumbers={new Map([['s8', 8]])} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Floor/ }));
    fireEvent.click(screen.getByRole('button', { name: '✕ Bad 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1 bad' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }));
    expect(await screen.findByText('Delete pending')).toBeTruthy();
    expect(screen.getByRole('button', { name: /still.*, bad, delete pending/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '✕ Bad 1' })).toBeTruthy();
  });

  // Uniquely catches a frame another shot uses dropping out of the picker, or one this slot holds being offered back.
  it('offers a still another shot uses, says where, and never offers to delete it', async () => {
    api.getMusicVideoMediaPool.mockImplementationOnce(async () => ({ items: [
      { kind: 'image', assetId: 'start-12.png', sceneId: 's12', prompt: 'Splicer close-up', clipIds: [], inUseBy: ['s12'], mark: 'bad' },
      { kind: 'image', assetId: 'mine-now.png', sceneId: 's8', prompt: 'Current still', clipIds: [], inUseBy: ['s8'] },
    ] }));
    const onPlace = vi.fn(async () => {});
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8', referenceImageId: 'mine-now.png' }} kind="image" onPlace={onPlace}
      shotNumbers={new Map([['s8', 8], ['s12', 12]])} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Other shots/ }));
    fireEvent.click(screen.getByRole('button', { name: /still from shot 12, used on #12/ }));
    expect(screen.getByText('Used on #12')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '✕ Bad 1' }));
    expect(screen.queryByRole('button', { name: /Delete 1 bad/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use still' }));
    expect(onPlace).toHaveBeenCalledWith({ kind: 'image', assetId: 'start-12.png' });
    // The still already in this slot isn't offered back.
    fireEvent.click(screen.getByRole('tab', { name: /This shot/ }));
    expect(screen.queryByRole('button', { name: /Current still/ })).toBeNull();
  });

  // Uniquely catches the grid stopping at its first page instead of loading more as its bottom scrolls into view.
  it('loads the next page of stills when the bottom of the grid comes into view', async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ kind: 'image', assetId: `f${i}.png`, sceneId: null, prompt: `Frame ${i}`, clipIds: [] }));
    api.getMusicVideoMediaPool.mockImplementationOnce(async () => ({ items: many }));
    const observers = [];
    vi.stubGlobal('IntersectionObserver', function IntersectionObserver(callback) {
      const self = { observe: () => observers.push(self), disconnect: () => {}, fire: () => callback([{ isIntersecting: true }]) };
      return self;
    });
    render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()} shotNumbers={new Map()} />);
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(60));
    // The footer starts observing in an effect that can land after the first page paints.
    await waitFor(() => expect(observers.length).toBeGreaterThan(0));
    act(() => observers.at(-1).fire());
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(70));
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe('Bad from the picker', () => {
  const shared = { kind: 'image', assetId: 'shared.png', sceneId: 's7', prompt: 'Shared still', clipIds: [], inUseBy: ['s7'] };
  const takes = { applyPoolMarks: vi.fn(), applySceneEdit: vi.fn() };
  const pickShared = async () => {
    api.getMusicVideoMediaPool.mockResolvedValueOnce({ items: [shared] });
    render(<><SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's3' }} kind="image" onPlace={vi.fn()} takes={takes}
      shotNumbers={new Map([['s3', 3], ['s7', 7]])} /><Toaster /></>);
    fireEvent.click(await screen.findByRole('button', { name: /Shared still/ }));
  };

  // Uniquely catches the picker moving another shot without saying so, or its Undo leaving the mark or the take behind.
  it('says which shot moved, and Undo restores the mark and the take', async () => {
    api.markMusicVideoPoolAssets.mockClear();
    api.markMusicVideoPoolAssets.mockResolvedValueOnce({ changes: [{ sceneId: 's7', action: 'moved', previousTakeId: 'take-7', toAssetId: 'next.png' }] });
    await pickShared();
    const bad = screen.getByRole('button', { name: 'Bad' });
    // Two fast clicks send one request.
    act(() => { bad.click(); bad.click(); });
    expect(await screen.findByText('Shot 7 moved to next take')).toBeTruthy();
    expect(api.markMusicVideoPoolAssets).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenLastCalledWith('mv-1', [{ kind: 'image', assetId: 'shared.png' }], null, { expectedMark: 'bad', silent: true }));
    await waitFor(() => expect(api.selectMusicVideoSceneTake).toHaveBeenCalledWith('mv-1', 's7', 'take-7', { expectedSelectedAssetId: 'next.png', silent: true }));
    await waitFor(() => expect(takes.applySceneEdit).toHaveBeenCalledWith('mv-1', { sceneId: 's7' }));
    expect(bad).toHaveAttribute('aria-pressed', 'false');
    expect(await screen.findByText('Undone: bad mark removed, shot 7 back on its earlier take')).toBeTruthy();
  });

  // Uniquely catches the picker lacking the override that marks a used file without moving its shots.
  it('offers Mark bad, keep in use for a file in use', async () => {
    await pickShared();
    fireEvent.click(screen.getByRole('button', { name: 'Mark bad, keep in use' }));
    await waitFor(() => expect(api.markMusicVideoPoolAssets).toHaveBeenLastCalledWith('mv-1', [{ kind: 'image', assetId: 'shared.png' }], 'bad', { keepInUse: true, silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark bad, keep in use' })).toBeNull());
  });
});

describe("the shot's own other frame", () => {
  // Uniquely catches the picker hiding the shot's end frame (in use, so not in the unused pool) when swapping its start.
  it('lists the end frame first on This shot when swapping the start, and places it', async () => {
    const onPlace = vi.fn(async () => {});
    const scene = { sceneId: 's8', referenceImageId: 'start.png', endImageId: 'end.png', endFramePrompt: 'Door shut',
      takes: [{ takeId: 't1', kind: 'endImage', assetId: 'end.png', prompt: 'Door shut', status: 'candidate' }] };
    render(<SceneTakePicker open projectId="mv-1" scene={scene} kind="image" onClose={vi.fn()} onPlace={onPlace} shotNumbers={new Map([['s8', 8]])} />);
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    const first = screen.getAllByRole('listitem')[0];
    expect(first.textContent).toContain('End frame');
    fireEvent.click(screen.getByRole('button', { name: "This shot's end frame: Door shut" }));
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use still' }));
    expect(onPlace).toHaveBeenCalledWith({ kind: 'image', assetId: 'end.png' });
  });
});

describe('keyboard and screen reader', () => {
  const stills = Array.from({ length: 70 }, (_, i) => ({ kind: 'image', assetId: `k${i}.png`, sceneId: 's12', prompt: `Frame ${i}`, clipIds: ['c'], takeStatus: 'rejected', mark: 'bad' }));
  const tiles = () => screen.getAllByRole('listitem').map((li) => li.querySelector('button'));
  const tabStops = () => tiles().filter((tile) => tile.tabIndex === 0);
  const press = (key) => fireEvent.keyDown(document.activeElement, { key });
  const open = () => render(<SceneTakePicker open projectId="mv-1" scene={{ sceneId: 's8' }} kind="image" onPlace={vi.fn()}
    shotNumbers={new Map([['s8', 8], ['s12', 12]])} />);

  // Uniquely catches the grid returning to one Tab stop per tile, arrows that pick, or Use ending up far behind the grid.
  it('is one Tab stop that the arrow keys move through, with Use close behind it', async () => {
    api.getMusicVideoMediaPool.mockImplementationOnce(async () => ({ items: stills }));
    open();
    await waitFor(() => expect(tiles()).toHaveLength(60));
    expect(screen.getByRole('list', { name: /arrow keys/ })).toBeTruthy();
    // jsdom lays nothing out: give the tiles rows of six.
    tiles().forEach((tile, i) => Object.defineProperty(tile, 'offsetTop', { value: Math.floor(i / 6) * 100 }));
    expect(tabStops()).toEqual([tiles()[0]]);

    act(() => tiles()[0].focus());
    for (const [key, index] of [['ArrowRight', 1], ['ArrowDown', 7], ['ArrowLeft', 6], ['ArrowUp', 0], ['ArrowUp', 0], ['ArrowLeft', 0], ['End', 59], ['ArrowUp', 53], ['ArrowDown', 59], ['Home', 0], ['ArrowDown', 6]]) {
      press(key);
      expect(document.activeElement).toBe(tiles()[index]);
      expect(tabStops()).toEqual([tiles()[index]]);
    }
    expect(screen.queryByRole('button', { name: 'Use still' })).toBeNull();

    // Picked, then focus leaves the grid: the picked tile keeps the Tab stop.
    act(() => tiles()[29].focus());
    fireEvent.click(tiles()[29]);
    act(() => tiles()[29].blur());
    expect(tabStops()).toEqual([tiles()[29]]);
    // The most controls a preview holds: marks, delete, six reasons, and the bad filter's delete button.
    fireEvent.click(screen.getByRole('button', { name: /✕ Bad \d/ }));
    const buttons = [...screen.getByRole('dialog').querySelectorAll('button:not([disabled]):not([tabindex="-1"])')];
    const back = buttons.indexOf(tiles()[29]) - buttons.indexOf(screen.getByRole('button', { name: 'Use still' }));
    expect(back).toBeGreaterThan(0);
    expect(back).toBeLessThanOrEqual(7);

    // A new page leaves focus and the single Tab stop where they are.
    act(() => tiles()[29].focus());
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    expect(tiles()).toHaveLength(70);
    expect(document.activeElement).toBe(tiles()[29]);
    expect(tabStops()).toEqual([tiles()[29]]);

    // A search that drops the picked tile still leaves one.
    fireEvent.change(screen.getByLabelText('Search prompts or shot number'), { target: { value: 'Frame 6' } });
    expect(tabStops()).toEqual([tiles()[0]]);
  });

  // Uniquely catches loading, a pick or a search outcome going unsaid, or a count said before the search has answered.
  it('says when it is loading, what was picked, and what a settled search found', async () => {
    open();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Gathering every still made for this video…');
    await waitFor(() => expect(status).toHaveTextContent(/^$/));
    fireEvent.click(screen.getByRole('tab', { name: /Floor/ }));
    fireEvent.click(screen.getByRole('button', { name: /still: Reel on the floor/ }));
    expect(status).toHaveTextContent('Selected still. Use it with the buttons before the list.');
    const said = status.firstChild;
    // The same words for another tile are still a new announcement.
    fireEvent.click(screen.getByRole('button', { name: /still, bad: Out of focus/ }));
    expect(status.firstChild).not.toBe(said);

    const search = screen.getByLabelText('Search prompts or shot number');
    fireEvent.change(search, { target: { value: 'reel' } });
    expect(status).toHaveTextContent(/^$/);
    await waitFor(() => expect(status).toHaveTextContent('1 still matches'));
    fireEvent.change(search, { target: { value: 'reels' } });
    expect(status).toHaveTextContent(/^$/);
    await waitFor(() => expect(status).toHaveTextContent('No stills match'));
    expect(screen.getByRole('status')).toBe(status);
  });
});
