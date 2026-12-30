import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { allDraftsLink, cabinLine, draft, open, pushSocket, pushWorkChanged, rehearseButton, savedWork, settleFilm, stepShot } from '../../../test/filmPageMocks.jsx';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from '../../../lib/router/index.js';
import Film from '../../../pages/Film.jsx';
import { getFilmIngredients, rateFilmIngredient } from '../../../services/apiFilm.js';
import { getWritersRoomWork, saveWritersRoomDraft } from '../../../services/apiWritersRoom.js';

vi.mock('../../../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}), refreshMediaUsages: vi.fn() }));

const film = savedWork({}, { activeDraftBody: draft.activeDraftBody.replace('A door opens.', `[[TAKE test.mp4 | Alternate | rejected]]
[[TAKE night.webm | Night]]
[[TAKE pier.png | Second frame]]
A door opens.`) });
const frame = { kind: 'image', filename: 'pier.png', caption: 'Wave', rating: null, width: 900, height: 600 };
const clip = { kind: 'video', filename: 'test.mp4', caption: 'Boat', rating: null, width: 1920, height: 1080 };
const night = { kind: 'video', filename: 'night.webm', rating: 'good', thumbnail: 'still.webp', assetId: 'render', width: 1104, height: 816 };
const spare = { kind: 'video', filename: 'tide.mp4', caption: 'Tide', tags: ['raw'], rating: null };
const pool = { ingredientIds: ['collection'], items: [frame, clip, night, spare] };
const start = async (query = '') => {
  open(`/film/example/shot/pier?panel=ingredients${query}`, film);
  await settleFilm();
  await screen.findByLabelText('Media type');
};
const filter = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const press = name => fireEvent.click(screen.getByRole('button', { name }));
const ingredientsPane = () => within(screen.getByRole('tabpanel', { name: 'Ingredients' }));
const grid = () => within(screen.getByRole('list', { name: 'Film ingredients' }));
const cards = () => grid().getAllByRole('button', { name: /^Preview / }).map(button => button.getAttribute('aria-label'));

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', vi.fn(function () {
    this.observe = vi.fn();
    this.unobserve = vi.fn();
    this.disconnect = vi.fn();
  }));
  getFilmIngredients.mockResolvedValue(pool);
  rateFilmIngredient.mockImplementation(async (_id, change) => change);
});

describe('Film ingredients', () => {
  it('filters by the draft format or source dimensions and keeps nonstandard and unknown files reachable', async () => {
    const finishing = { shots: {}, revision: 'f1', frame: { aspect: '4:3', height: 1080 } };
    open('/film/example/shot/pier?panel=ingredients&format=project', savedWork({ finishing }, film));
    await settleFilm();
    expect(await screen.findByLabelText('Format')).toHaveDisplayValue('Project · 4:3');
    expect(cards()).toEqual(['Preview Night']);
    expect(grid().getByText('4:3 · 1104×816')).toBeVisible();
    filter('Format', '16:9');
    expect(cards()).toEqual(['Preview Boat']);
    expect(grid().getByText('16:9 · 1920×1080')).toBeVisible();
    filter('Format', 'other');
    expect(cards()).toEqual(['Preview Wave']);
    expect(grid().getByText('900×600')).toBeVisible();
    filter('Format', 'unknown');
    expect(cards()).toEqual(['Preview Tide']);
    expect(grid().getByText('Unknown size')).toBeVisible();
    filter('Format', '');
    expect(cards()).toHaveLength(4);
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    expect(rateFilmIngredient).not.toHaveBeenCalled();
  });

  it('joins the open cut and saved pool once per file, filters on independent axes and follows project changes', async () => {
    await start();
    expect(screen.getByRole('tab', { name: /Ingredients/ })).toHaveAttribute('aria-selected', 'true');
    expect(cards()).toEqual(['Preview Wave', 'Preview Boat', 'Preview Night', 'Preview Tide']);
    const preview = grid().getByRole('button', { name: 'Preview Boat' });
    expect(preview.querySelector('video')).toHaveAttribute('src', '/data/videos/test.mp4#t=0.001');
    filter('Search ingredients', 'second frame');
    expect(cards()).toEqual(['Preview Wave']);
    filter('Search ingredients', '');
    filter('Usage in open draft', 'used');
    expect(cards()).toEqual(['Preview Wave', 'Preview Night']);
    filter('Media type', 'clips');
    expect(cards()).toEqual(['Preview Night']);
    filter('Usage in open draft', 'unused');
    expect(cards()).toEqual(['Preview Boat', 'Preview Tide']);
    filter('Tag', 'raw');
    expect(cards()).toEqual(['Preview Tide']);
    filter('Tag', '');
    filter('Search ingredients', 'shot 2');
    expect(cards()).toEqual(['Preview Boat']);
    getFilmIngredients.mockResolvedValue({ ...pool, items: [frame, { ...clip, rating: 'good' }, night, spare] });
    await pushWorkChanged({ part: 'ingredients' });
    await waitFor(() => expect(grid().getByRole('button', { name: 'Good, Boat' })).toHaveAttribute('aria-pressed', 'true'));
    filter('Media type', 'frames');
    expect(screen.getByText('No ingredients match this view.')).toBeVisible();
  });

  it('shows only unattached media under Unassigned and places a clip in a single undoable edit', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    open('/film/example/shot/pier?panel=ingredients&kind=clips&usage=unassigned', savedWork(baseDraft, film));
    await settleFilm();
    expect(await screen.findByLabelText('Usage in open draft')).toHaveDisplayValue('Unassigned');
    // Boat is unrated on one shot and rejected on the other. Neither makes it unattached.
    expect(cards()).toEqual(['Preview Tide']);
    press('Use in shot 1, Tide');
    const changed = film.activeDraftBody.replace('[[TAKE pier.png | Frame]]', '[[TAKE tide.mp4 | Tide | approved]]\n[[TAKE pier.png | Frame]]');
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalledExactlyOnceWith('example', changed, { silent: true, baseDraft }));
    expect(screen.getByText('No ingredients match this view.')).toBeVisible();
    filter('Usage in open draft', 'used');
    expect(grid().getByRole('button', { name: 'Active in shot 1, Tide' })).toBeDisabled();
    expect(grid().getByText('Used · 1')).toBeVisible();
    expect(rateFilmIngredient).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', film.activeDraftBody, { silent: true, baseDraft }));
    filter('Usage in open draft', 'unassigned');
    expect(cards()).toEqual(['Preview Tide']);
  });

  it('follows the playhead, uses a frame from the viewer and keeps the other shot intact', async () => {
    const extra = { kind: 'image', filename: 'sky.png', caption: 'Sky', rating: null };
    getFilmIngredients.mockResolvedValue({ ...pool, items: [...pool.items, extra] });
    await start('&kind=frames&usage=unassigned');
    expect(cards()).toEqual(['Preview Sky']);
    stepShot('next');
    await screen.findByRole('button', { name: 'Use in shot 2, Sky' });
    press('Preview Sky');
    const viewer = within(await screen.findByRole('dialog', { name: 'Sky' }));
    fireEvent.click(viewer.getByRole('button', { name: 'Use in shot 2, Sky' }));
    const changed = film.activeDraftBody.replace('[[TAKE test.mp4 | Alternate | rejected]]',
      '[[TAKE sky.png | Sky | approved]]\n[[TAKE test.mp4 | Alternate | rejected]]');
    await waitFor(() => expect(saveWritersRoomDraft.mock.calls.at(-1)?.[1]).toBe(changed));
    expect(screen.queryByRole('dialog', { name: 'Sky' })).toBeNull();
    expect(ingredientsPane().getByLabelText('Usage in open draft')).toHaveValue('unassigned');
    filter('Usage in open draft', 'used');
    expect(grid().getByText('Used · 2')).toBeVisible();
  });

  it('reuses an existing take without duplicating it or overriding another shot’s rejection', async () => {
    await start('&kind=clips&usage=unused');
    press('Use in shot 1, Boat');
    const changed = film.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n[[TAKE test.mp4 | Motion]]',
      '[[TAKE test.mp4 | Motion | approved]]\n[[TAKE pier.png | Frame]]');
    await waitFor(() => expect(saveWritersRoomDraft.mock.calls.at(-1)?.[1]).toBe(changed));
    filter('Usage in open draft', '');
    stepShot('next');
    expect(await grid().findByRole('button', { name: 'Rejected in shot 2, Boat' })).toBeDisabled();
    expect(grid().getByRole('button', { name: 'Active in shot 2, Night' })).toBeDisabled();
    expect(saveWritersRoomDraft).toHaveBeenCalledTimes(1);
  });

  it('shows new linked media and puts credits-only artwork on the correct shot', async () => {
    const credits = encodeURIComponent(JSON.stringify({ credits: { title: 'End' }, artworkImageId: 'title.png' }));
    const title = { kind: 'image', filename: 'title.png', rating: null };
    const items = [...pool.items, title];
    getFilmIngredients.mockResolvedValue({ ...pool, items });
    open('/film/example/shot/pier?panel=ingredients&usage=used&kind=frames', {
      ...film, activeDraftBody: film.activeDraftBody + `\n\n[[SHOT outro 3s]]\n[[CREDITS ${credits}]]`,
    });
    await settleFilm();
    await screen.findByLabelText('Media type');
    expect(cards()).toEqual(['Preview Wave', 'Preview title.png']);
    expect(grid().getByText('Used · 3')).toBeVisible();
    filter('Usage in open draft', 'unassigned');
    expect(screen.getByText('No ingredients match this view.')).toBeVisible();
    filter('Usage in open draft', 'unused');
    getFilmIngredients.mockResolvedValue({ ...pool, items: [...items, { ...title, filename: 'extra.png' }] });
    await pushSocket('catalog:assets-changed', { ingredientId: 'collection' });
    await screen.findByLabelText('Preview extra.png');
    expect(cards()).toEqual(['Preview extra.png']);
    const extras = ['second.png', 'third.png'].map(filename => ({ ...title, filename, caption: 'Alternate' }));
    getFilmIngredients.mockResolvedValue({ ...pool, items: [...items, ...extras] });
    await pushSocket('catalog:identity-changed', { sourceId: 'other', survivorId: 'collection' });
    await screen.findByLabelText('Preview Alternate · second.png');
    expect(cards()).toEqual(['Preview Alternate · second.png', 'Preview Alternate · third.png']);
  });

  it('does not apply a card to a fallback shot when the linked shot is missing', async () => {
    open('/film/example/shot/missing?panel=ingredients&usage=unassigned', film);
    await settleFilm();
    await screen.findByLabelText('Usage in open draft');
    expect(cards()).toEqual(['Preview Tide']);
    expect(grid().queryByRole('button', { name: /Use in shot/ })).toBeNull();
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
  });

  it('keeps the pool accessible without guessing usage while the active draft is pending', async () => {
    getFilmIngredients.mockResolvedValue({ ...pool, pendingDrafts: true });
    open('/film/example?panel=ingredients&usage=unused', { ...film, activeDraftBody: '', activeDraftTextPending: true });
    await settleFilm();
    expect(await screen.findByLabelText('Usage in open draft')).toBeDisabled();
    expect(grid().queryByText('Unused')).toBeNull();
    expect(grid().getAllByText('Usage pending')).toHaveLength(4);
    expect(grid().queryByRole('button', { name: /Use in shot/ })).toBeNull();
    expect(screen.getByText(/Could not load every draft/)).toBeVisible();
  });

  it('keeps a used clip reversible on the cutting room floor without editing any shot', async () => {
    await start('&kind=clips');
    expect(cards()).toEqual(['Preview Boat', 'Preview Night', 'Preview Tide']);
    press('Bad, Night');
    await screen.findByText(/on the cutting room floor still in use/);
    expect(rateFilmIngredient).toHaveBeenCalledWith('example', { kind: 'video', filename: 'night.webm', rating: 'bad' }, { silent: true });
    expect(cards()).toEqual(['Preview Boat', 'Preview Tide']);
    press(/Cutting room floor/);
    expect(cards()).toEqual(['Preview Night']);
    expect(grid().queryByRole('button', { name: /Use in shot/ })).toBeNull();
    expect(grid().getByText('Used · 2')).toBeVisible();
    press('Restore');
    await screen.findByText('No ingredients match this view.');
    expect(rateFilmIngredient).toHaveBeenLastCalledWith('example', { kind: 'video', filename: 'night.webm', rating: null }, { silent: true });
    press(/^Unrated/);
    expect(cards()).toEqual(['Preview Boat', 'Preview Night', 'Preview Tide']);
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
  });

  it('fills the dock and restores its exact split, filters and preview order on Escape', async () => {
    await start('&kind=clips&format=4%3A3');
    filter('Search ingredients', 'night');
    const pane = screen.getByRole('tabpanel', { name: 'Ingredients' });
    const before = pane.style.cssText;
    const other = screen.getByRole('tabpanel', { name: 'Shots 2' });
    const toggle = screen.getByRole('button', { name: 'Maximize Ingredients' });
    toggle.focus();
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Restore Ingredients' })).toHaveFocus();
    expect(pane.style.cssText).not.toBe(before);
    expect(other).not.toBeVisible();
    expect(cards()).toEqual(['Preview Night']);
    press('Preview Night');
    await screen.findByRole('dialog', { name: 'Night' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Night' })).toBeNull());
    expect(other).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Restore Ingredients' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(other).toBeVisible();
    expect(pane.style.cssText).toBe(before);
    expect(cards()).toEqual(['Preview Night']);
    expect(screen.getByLabelText('Media type')).toHaveValue('clips');
    expect(screen.getByLabelText('Format')).toHaveValue('4:3');
    expect(screen.getByLabelText('Search ingredients')).toHaveValue('night');
    expect(getFilmIngredients).toHaveBeenCalledTimes(1);
  });

  it('deep-links on a phone, previews the original file, rates it and navigates to its shot', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    try {
      await start('&kind=clips&ingredient=video%3Anight.webm');
      const viewer = within(await screen.findByRole('dialog', { name: 'Night' }));
      expect(viewer.getByLabelText('Media preview video')).toHaveAttribute('src', '/data/videos/night.webm');
      expect(viewer.getByLabelText('Media preview video')).toHaveAttribute('poster', '/data/video-thumbnails/still.webp');
      fireEvent.click(viewer.getByRole('button', { name: 'Good' }));
      await waitFor(() => expect(viewer.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'false'));
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Night' })).toBeNull());
      press('Maximize Ingredients');
      expect(screen.queryByRole('tab', { name: /Stage/ })).toBeNull();
      press('Restore Ingredients');
      expect(screen.getByRole('tab', { name: /Ingredients/ })).toHaveAttribute('aria-selected', 'true');
      press('Maximize Ingredients');
      press('Preview Night');
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Night' })).getByRole('button', { name: 'Shot 2 · Used' }));
      await waitFor(() => expect(screen.getByRole('tab', { name: /Stage/ })).toHaveAttribute('aria-selected', 'true'));
      expect(screen.queryByRole('dialog', { name: 'Night' })).toBeNull();
      fireEvent.click(screen.getByRole('tab', { name: /Ingredients/ }));
      expect(await ingredientsPane().findByLabelText('Media type')).toHaveValue('clips');
      expect(cards()).toEqual(['Preview Boat', 'Preview Night', 'Preview Tide']);
    } finally { width.mockRestore(); }
  });

  it('preserves Ingredients filters, search text, and router state across typing, previewing, shot, and script navigation', async () => {
    open({
      pathname: '/film/example/shot/pier',
      search: '?panel=ingredients',
      state: { filmLibrary: '?status=draft' },
    }, film);
    await settleFilm();
    await ingredientsPane().findByLabelText('Media type');
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');

    filter('Media type', 'clips');
    filter('Usage in open draft', 'unused');
    filter('Tag', 'raw');
    filter('Search ingredients', 'tide');
    expect(cards()).toEqual(['Preview Tide']);
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');

    press('Preview Tide');
    await screen.findByRole('dialog', { name: 'Tide' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tide' })).toBeNull());
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');

    stepShot('next');
    await waitFor(() => expect(screen.getByRole('button', { name: /cabin ·/ })).toHaveAttribute('aria-current', 'true'));
    expect(ingredientsPane().getByLabelText('Media type')).toHaveValue('clips');
    expect(ingredientsPane().getByLabelText('Usage in open draft')).toHaveValue('unused');
    expect(ingredientsPane().getByLabelText('Tag')).toHaveValue('raw');
    expect(ingredientsPane().getByLabelText('Search ingredients')).toHaveValue('tide');
    expect(cards()).toEqual(['Preview Tide']);
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');

    fireEvent.click(screen.getByRole('button', { name: 'Read & edit script' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Script/ })).toHaveAttribute('aria-selected', 'true'));
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
    fireEvent.click(rehearseButton());
    await waitFor(() => expect(screen.getByRole('tab', { name: /Stage/ })).toHaveAttribute('aria-selected', 'true'));
    expect(cabinLine()).toBeVisible();
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
    fireEvent.click(screen.getByRole('tab', { name: /Ingredients/ }));
    expect(await ingredientsPane().findByLabelText('Media type')).toHaveValue('clips');
    expect(ingredientsPane().getByLabelText('Usage in open draft')).toHaveValue('unused');
    expect(ingredientsPane().getByLabelText('Tag')).toHaveValue('raw');
    expect(ingredientsPane().getByLabelText('Search ingredients')).toHaveValue('tide');
    expect(cards()).toEqual(['Preview Tide']);
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
  });

  it('syncs search text to the URL with replace semantics and restores filtered views from a deep link', async () => {
    let latestLocation = null;
    let latestNavType = null;
    function LocationProbe() {
      latestLocation = useLocation();
      latestNavType = useNavigationType();
      return null;
    }
    getWritersRoomWork.mockResolvedValue(film);
    const { unmount } = render(
      <MemoryRouter initialEntries={['/film/example/shot/pier?panel=ingredients']}>
        <LocationProbe />
        <Routes>
          <Route path="/film/:workId/shot/:shotId" element={<Film />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByLabelText('Media type');

    filter('Search ingredients', 'boat');
    expect(cards()).toEqual(['Preview Boat']);
    expect(new URLSearchParams(latestLocation.search).get('q')).toBe('boat');
    expect(latestNavType).toBe('REPLACE');

    filter('Search ingredients', '');
    expect(new URLSearchParams(latestLocation.search).has('q')).toBe(false);
    expect(latestNavType).toBe('REPLACE');
    unmount();

    await start('&kind=clips&usage=unused&q=boat');
    expect(screen.getByLabelText('Media type')).toHaveValue('clips');
    expect(screen.getByLabelText('Usage in open draft')).toHaveValue('unused');
    expect(screen.getByLabelText('Search ingredients')).toHaveValue('boat');
    expect(cards()).toEqual(['Preview Boat']);
  });

  it('clears ingredient preview and panel=ingredients on lightbox shot jump so reload stays on Stage while preserving filters', async () => {
    let latestLocation = null;
    function LocationProbe() {
      latestLocation = useLocation();
      return null;
    }
    getWritersRoomWork.mockResolvedValue(film);
    const { unmount } = render(
      <MemoryRouter initialEntries={[{
        pathname: '/film/example/shot/pier',
        search: '?panel=ingredients&kind=clips&q=night&ingredient=video%3Anight.webm',
        state: { filmLibrary: '?status=draft' },
      }]}>
        <LocationProbe />
        <Routes>
          <Route path="/film/:workId/shot/:shotId" element={<Film />} />
        </Routes>
      </MemoryRouter>,
    );
    const viewer = within(await screen.findByRole('dialog', { name: 'Night' }));
    fireEvent.click(viewer.getByRole('button', { name: 'Shot 2 · Used' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Night' })).toBeNull());
    await waitFor(() => expect(screen.getByRole('tab', { name: /Stage/ })).toHaveAttribute('aria-selected', 'true'));
    expect(cabinLine()).toBeVisible();
    expect(latestLocation.pathname).toBe('/film/example/shot/cabin');
    const search = new URLSearchParams(latestLocation.search);
    expect(search.has('ingredient')).toBe(false);
    expect(search.has('panel')).toBe(false);
    expect(search.get('kind')).toBe('clips');
    expect(search.get('q')).toBe('night');
    expect(latestLocation.state).toEqual({ filmLibrary: '?status=draft' });
    expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
    const reloadedUrl = `${latestLocation.pathname}${latestLocation.search}`;
    unmount();

    open(reloadedUrl, film);
    await settleFilm();
    expect(screen.getByRole('tab', { name: /Stage/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Ingredients/ })).toHaveAttribute('aria-selected', 'false');
    expect(cabinLine()).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: /Ingredients/ }));
    expect(await ingredientsPane().findByLabelText('Media type')).toHaveValue('clips');
    expect(ingredientsPane().getByLabelText('Search ingredients')).toHaveValue('night');
    expect(cards()).toEqual(['Preview Night']);
  });

  it('shows Clear filters in zero-match empty states when filters are active and resets all of them', async () => {
    await start('&kind=clips&usage=unused&format=16%3A9&tag=raw&group=good&q=missing');
    expect(screen.getByText('No ingredients match this view.')).toBeVisible();
    press('Clear filters');
    expect(screen.getByLabelText('Media type')).toHaveValue('');
    expect(screen.getByLabelText('Usage in open draft')).toHaveValue('');
    expect(screen.getByLabelText('Format')).toHaveValue('');
    expect(screen.getByLabelText('Tag')).toHaveValue('');
    expect(screen.getByLabelText('Search ingredients')).toHaveValue('');
    expect(cards()).toEqual(['Preview Wave', 'Preview Boat', 'Preview Night', 'Preview Tide']);
  });

  it('omits Clear filters in zero-match empty states when no filters or non-default group are active', async () => {
    getFilmIngredients.mockResolvedValue({ ...pool, items: pool.items.map(item => ({ ...item, rating: 'bad' })) });
    await start();
    expect(screen.getByText('No ingredients match this view.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('distinguishes a failed read from no ingredients and retains the previous rating on failed writes', async () => {
    getFilmIngredients.mockRejectedValueOnce(new Error('Studio offline'));
    open('/film/example/shot/pier', film);
    await settleFilm();
    expect(getFilmIngredients).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: /Ingredients/ }));
    await screen.findByText(/Could not load ingredients/);
    press('Retry');
    await screen.findByLabelText('Media type');
    rateFilmIngredient.mockRejectedValueOnce(new Error('Save failed'));
    press('Bad, Wave');
    await screen.findByText(/Could not save rating/);
    expect(grid().getByRole('button', { name: 'Bad, Wave' })).toHaveAttribute('aria-pressed', 'false');
    press('Retry');
    await waitFor(() => expect(screen.queryByText(/Could not save rating/)).toBeNull());
    await screen.findByText(/on the cutting room floor still in use/);
    press(/Cutting room floor/);
    press('Preview Wave');
    const viewer = within(await screen.findByRole('dialog', { name: 'Wave' }));
    expect(viewer.getByAltText('Wave')).toHaveAttribute('src', '/data/images/pier.png');
  });
});
