import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from '../ui/Toast';
import AddToCollectionMenu from './AddToCollectionMenu';

const api = vi.hoisted(() => ({
  listMediaCollectionSummaries: vi.fn(),
  createMediaCollection: vi.fn(),
  addMediaCollectionItem: vi.fn(),
  removeMediaCollectionItem: vi.fn(),
}));

vi.mock('../../services/apiImageVideo.js', () => ({
  listMediaCollectionSummaries: api.listMediaCollectionSummaries,
  createMediaCollection: api.createMediaCollection,
  addMediaCollectionItem: api.addMediaCollectionItem,
  removeMediaCollectionItem: api.removeMediaCollectionItem,
}));
vi.mock('../ui/Toast');

const item = { kind: 'image', key: 'image:hero.png', filename: 'hero.png' };

// Six collections make the search input available.
const collections = [
  { id: 'cd-1', name: 'Creative Director: Zephyr Drift', source: 'auto', itemCount: 0, updatedAt: '2026-01-05T00:00:00Z' },
  { id: 'c-keep', name: 'Keepers', source: 'user', itemCount: 1, hasMember: true, updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'cd-2', name: 'Creative Director: Amber Loop', source: 'auto', itemCount: 1, updatedAt: '2026-01-04T00:00:00Z' },
  { id: 'uc-1', name: 'Universe: Example Universe', source: 'auto', itemCount: 0, updatedAt: '2026-01-03T00:00:00Z' },
  { id: 'c-ref', name: 'Reference Shots', source: 'user', itemCount: 1, updatedAt: '2026-01-02T00:00:00Z' },
  { id: 'c-wall', name: 'Wallpapers', source: 'user', itemCount: 0, updatedAt: '2025-12-31T00:00:00Z' },
];

const openMenu = async () => {
  render(<AddToCollectionMenu item={item} />);
  fireEvent.click(screen.getByTitle('Add to collection'));
  await screen.findByRole('button', { name: /Keepers/ });
};

// The rows live in the picker's <ul>; the trigger and the create-form submit
// are also buttons, so scope the query to the list.
const rowTitles = () =>
  within(screen.getByRole('list')).getAllByRole('button').map((el) => el.textContent.trim());

beforeEach(() => {
  vi.clearAllMocks();
  api.listMediaCollectionSummaries.mockResolvedValue(collections);
});

describe('AddToCollectionMenu summary loading and membership', () => {
  it('requests the summary form scoped to this item and toggles the row in place', async () => {
    api.addMediaCollectionItem.mockResolvedValue({ id: 'c-wall', name: 'Wallpapers', items: [{ kind: 'image', ref: 'hero.png' }] });
    api.removeMediaCollectionItem.mockResolvedValue({ id: 'c-keep', name: 'Keepers', items: [] });
    await openMenu();

    expect(api.listMediaCollectionSummaries).toHaveBeenCalledWith({ member: 'image:hero.png' }, { silent: true });
    const keepers = screen.getByRole('button', { name: /Keepers/ });
    const wallpapers = screen.getByRole('button', { name: /Wallpapers/ });
    expect(keepers).toHaveAttribute('aria-pressed', 'true');
    expect(wallpapers).toHaveAttribute('aria-pressed', 'false');

    await act(async () => { fireEvent.click(wallpapers); });
    expect(api.addMediaCollectionItem).toHaveBeenCalledWith('c-wall', { kind: 'image', ref: 'hero.png' }, { silent: true });
    expect(screen.getByRole('button', { name: /Wallpapers/ })).toHaveAttribute('aria-pressed', 'true');

    await act(async () => { fireEvent.click(keepers); });
    expect(api.removeMediaCollectionItem).toHaveBeenCalledWith('c-keep', 'image:hero.png', { silent: true });
    expect(screen.getByRole('button', { name: /Keepers/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows the load error with Retry, never the empty message, when the read rejects', async () => {
    api.listMediaCollectionSummaries.mockRejectedValueOnce(new Error('boom'));
    render(<AddToCollectionMenu item={item} />);
    fireEvent.click(screen.getByTitle('Add to collection'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load collections — boom');
    expect(screen.queryByText(/No collections yet/)).not.toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByRole('button', { name: /Keepers/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.listMediaCollectionSummaries).toHaveBeenCalledTimes(2);
  });
});

describe('AddToCollectionMenu row presentation', () => {
  it('sorts by the displayed title across collection sources and item counts, with the holding collection first', async () => {
    await openMenu();

    expect(rowTitles()).toEqual([
      'Keepers',
      'Creative DirectorAmber Loop',
      'UniverseExample Universe',
      'Reference Shots',
      'Wallpapers',
      'Creative DirectorZephyr Drift',
    ]);

    fireEvent.change(screen.getByPlaceholderText('Search collections…'), { target: { value: 'creative director' } });
    expect(rowTitles()).toEqual(['Creative DirectorAmber Loop', 'Creative DirectorZephyr Drift']);
  });

  it('lifts the auto-creator prefix into a badge and keeps the full name as the tooltip', async () => {
    await openMenu();

    const row = screen.getByRole('button', { name: /Zephyr Drift/ });
    expect(row.querySelector('[title]')).toHaveAttribute('title', 'Creative Director: Zephyr Drift');
    // The badge is its own element so the distinguishing tail owns the row width.
    expect(screen.getAllByText('Creative Director')).toHaveLength(2);
    expect(screen.getByText('Zephyr Drift')).toBeInTheDocument();
  });

  it('still lists empty collections — filing INTO an empty collection is the point', async () => {
    await openMenu();

    expect(screen.getByRole('button', { name: /Wallpapers/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Example Universe/ })).toBeInTheDocument();
  });

  it('matches search tokens in any order (AND-token, not a single substring)', async () => {
    await openMenu();

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('Search collections…'), { target: { value: 'loop amber' } });
    });

    expect(rowTitles()).toEqual(['Creative DirectorAmber Loop']);
  });

  it('keeps matching a plain substring of the prefixed name', async () => {
    await openMenu();

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('Search collections…'), { target: { value: 'wallpaper' } });
    });

    expect(rowTitles()).toEqual(['Wallpapers']);
  });
});

describe('AddToCollectionMenu holding collections first', () => {
  it('lists the collection that holds the picture first, out of 100, and keeps the order when a row is ticked', async () => {
    const many = Array.from({ length: 100 }, (_, n) => ({
      id: `c-${n}`, name: `Album ${String(n).padStart(3, '0')}`, source: 'user', itemCount: 0,
      hasMember: n === 90,
    }));
    api.listMediaCollectionSummaries.mockResolvedValue(many);
    api.addMediaCollectionItem.mockResolvedValue({ id: 'c-5', name: 'Album 005', items: [{ kind: 'image', ref: 'hero.png' }] });
    render(<AddToCollectionMenu item={item} />);
    fireEvent.click(screen.getByTitle('Add to collection'));
    await screen.findByRole('button', { name: /Album 090/ });

    const before = rowTitles();
    expect(before[0]).toBe('Album 090');
    expect(before.slice(1, 4)).toEqual(['Album 000', 'Album 001', 'Album 002']);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Album 005/ })); });
    expect(screen.getByRole('button', { name: /Album 005/ })).toHaveAttribute('aria-pressed', 'true');
    expect(rowTitles()).toEqual(before);
  });

  it('lists the collections of the next picture first when the menu opens again for it', async () => {
    const albums = (holder) => ['A', 'B', 'C'].map((name) => ({ id: name, name, source: 'user', itemCount: 0, hasMember: name === holder }));
    api.listMediaCollectionSummaries.mockResolvedValueOnce(albums('C')).mockResolvedValueOnce(albums('B'));
    const { rerender } = render(<AddToCollectionMenu item={item} />);
    fireEvent.click(screen.getByTitle('Add to collection'));
    await waitFor(() => expect(rowTitles()).toEqual(['C', 'A', 'B']));
    fireEvent.click(screen.getByTitle('Add to collection'));

    rerender(<AddToCollectionMenu item={{ ...item, id: 'next', key: 'image:next.png', ref: 'next.png', filename: 'next.png' }} />);
    fireEvent.click(screen.getByTitle('Add to collection'));
    await waitFor(() => expect(rowTitles()).toEqual(['B', 'A', 'C']));
  });

  it('shows a collection created from the picker at the top, since the picture goes into it', async () => {
    api.createMediaCollection.mockResolvedValue({ id: 'c-new', name: 'Brand New' });
    api.addMediaCollectionItem.mockResolvedValue({ id: 'c-new', name: 'Brand New', items: [{ kind: 'image', ref: 'hero.png' }] });
    await openMenu();

    fireEvent.change(screen.getByPlaceholderText('New collection name'), { target: { value: 'Brand New' } });
    await act(async () => { fireEvent.submit(screen.getByPlaceholderText('New collection name').closest('form')); });

    expect(await screen.findByRole('button', { name: /Brand New/ })).toHaveAttribute('aria-pressed', 'true');
    expect(rowTitles()[0]).toBe('Brand New');
  });
});

describe('AddToCollectionMenu typing at once (#26672)', () => {
  const search = () => screen.queryByRole('textbox', { name: 'Search collections…' });
  const newName = () => screen.getByRole('textbox', { name: 'New collection name' });
  const openLate = async () => {
    let arrive;
    api.listMediaCollectionSummaries.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    const user = userEvent.setup();
    render(<AddToCollectionMenu item={item} />);
    await user.click(screen.getByTitle('Add to collection'));
    return { user, arrive: (list) => act(async () => arrive(list)) };
  };

  it('searches with what is typed before the list arrives, and Enter creates nothing', async () => {
    const { user, arrive } = await openLate();
    await user.keyboard('keepers{Enter}');
    expect(search()).toHaveValue('keepers');
    await arrive(collections);
    expect(rowTitles()).toEqual(['Keepers']);
    expect(search()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(api.createMediaCollection).not.toHaveBeenCalled();
  });

  it('creates nothing from the field for a new name until the list has loaded', async () => {
    const { user, arrive } = await openLate();
    await user.type(newName(), 'Fresh');
    expect(screen.getByRole('button', { name: 'Create and add' })).toBeDisabled();
    fireEvent.submit(newName().closest('form'));
    expect(api.createMediaCollection).not.toHaveBeenCalled();
    await arrive(collections);
    expect(newName()).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Create and add' })).toBeEnabled();
  });

  it('moves the focus to the field for a new name when there are no collections', async () => {
    const { arrive } = await openLate();
    expect(search()).toHaveFocus();
    await arrive([]);
    expect(search()).toBeNull();
    expect(newName()).toHaveFocus();
  });

  it('keeps a search in use when the list turns out short', async () => {
    const { user, arrive } = await openLate();
    await user.keyboard('wall');
    await arrive(collections.slice(3));
    expect(search()).toHaveFocus();
    expect(rowTitles()).toEqual(['Wallpapers']);
    await user.clear(search());
    expect(search()).toHaveFocus();
    expect(rowTitles()).toHaveLength(3);
  });

  it('shows the row of a name that exists, in any capitals, and creates nothing', async () => {
    await openMenu();
    const user = userEvent.setup();
    await user.type(newName(), '  wallPAPERS {Enter}');
    expect(api.createMediaCollection).not.toHaveBeenCalled();
    expect(rowTitles()).toEqual(['Wallpapers']);
    expect(toast).toHaveBeenCalledWith('You already have a collection with this name. Pick it in the list.');
  });

  it('keeps the focus in the window through a failed load and Retry', async () => {
    api.listMediaCollectionSummaries.mockRejectedValueOnce(new Error('boom'));
    const user = userEvent.setup();
    render(<AddToCollectionMenu item={item} />);
    await user.click(screen.getByTitle('Add to collection'));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: /Keepers/ });
    expect(search()).toHaveFocus();
  });
});
