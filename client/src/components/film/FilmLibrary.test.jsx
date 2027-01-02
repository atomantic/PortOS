import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import FilmLibrary from './FilmLibrary.jsx';

const scene = (sceneId, startSec) => ({
  sceneId, startSec, endSec: startSec + 4, takes: [{ src: `/data/images/${sceneId}.png`, video: false }],
});

const libraryQueries = [];
const harbor = { id: 'work-1', title: 'Harbor', kind: 'screenplay', wordCount: 10, draftCount: 1, status: 'draft', updatedAt: '2026-01-01T00:00:00Z' };
const film = { shots: 12, runtimeSec: 75, poster: 'door.png', byStatus: { none: 4, still: 5, 'still-approved': 2, clip: 0, 'clip-approved': 1 } };
let libraryItems = [harbor];
const removeItem = vi.fn();
vi.mock('../../hooks/useWritingLibrary', () => ({
  default: (query) => (libraryQueries.push(query), {
    items: libraryItems,
    total: 1, loaded: true, error: null,
    removeItem, replaceFirst: vi.fn(),
  }),
}));
const resourceOptions = [];
let openThreads = [];
let featured = { activeDraftBody: 'x', drafts: [], activeDraftVersionId: null };
vi.mock('../../hooks/useSocketResource', () => ({
  useSocketResource: (_fetch, options) => (resourceOptions.push(options), options?.events?.includes('brain:threads:changed')
    ? { data: { threads: openThreads }, error: null, refetch: vi.fn() }
    : { data: featured, error: null, refetch: vi.fn() }),
}));
const remove = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('../../services/apiWritersRoom', () => ({ getWritersRoomWork: vi.fn(), deleteWritersRoomWork: remove }));
vi.mock('../../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn() }));
vi.mock('../../lib/filmScript.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    filmScript: (body) => body === 'x'
      ? { scenes: [scene('door', 0), scene('table', 4)], sections: [], duration: 8, issues: [] }
      : actual.filmScript(body),
  };
});

describe('FilmLibrary preview stills', () => {
  it('uses the active draft’s clip starts in the preview strip', () => {
    const previous = featured;
    featured = {
      activeDraftBody: '[[SHOT a 4s]]\n[[TAKE long.mp4]]\nOne.\n\n[[SHOT b 4s]]\n[[TAKE long.mp4]]\nTwo.',
      activeDraftVersionId: 'd1',
      drafts: [{ id: 'd1', finishing: { shots: { a: { clipStartSec: 0.5 }, b: { clipStartSec: 4.5 } } } }],
    };
    try {
      render(<MemoryRouter><FilmLibrary /></MemoryRouter>);
      const strip = screen.getByRole('group', { name: 'Preview stills' });
      const [first, second] = strip.querySelectorAll('img');
      expect(first).toHaveAttribute('src', '/data/video-poster-thumbnails/long.at-5.webp');
      expect(second).toHaveAttribute('src', '/data/video-poster-thumbnails/long.at-45.webp');
      fireEvent.error(second);
      expect(second).toHaveAttribute('src', '/data/video-poster-thumbnails/long.webp');
    } finally { featured = previous; }
  });

  it('uses thumbnails for the strip and the cover derivative, then the original, for the featured cover', () => {
    render(<MemoryRouter><FilmLibrary /></MemoryRouter>);
    const cover = document.querySelector('.film-cover');
    expect(cover.getAttribute('src')).toBe('/data/image-covers/door.webp');
    fireEvent.error(cover);
    expect(cover.getAttribute('src')).toBe('/data/images/door.png');
    const strip = screen.getByRole('group', { name: 'Preview stills' });
    const tile = strip.querySelector('button[aria-label="Preview shot table"] img');
    expect(tile.getAttribute('src')).toBe('/data/image-thumbnails/table.webp');
    fireEvent.error(tile);
    expect(tile.getAttribute('src')).toBe('/data/images/table.png');
  });
});

function SearchProbe() {
  return <div data-testid="search">{useLocation().search}</div>;
}
const renderAt = (entry) => render(<MemoryRouter initialEntries={[entry]}><SearchProbe /><FilmLibrary /></MemoryRouter>);
const lastQuery = () => libraryQueries.at(-1);

describe('FilmLibrary chosen poster', () => {
  it('leads the featured cover over the first shot, then falls back to the shot still when its file fails', () => {
    featured = { ...featured, posterFile: 'hero.png' };
    try {
      render(<MemoryRouter><FilmLibrary /></MemoryRouter>);
      const cover = document.querySelector('.film-cover');
      expect(cover.getAttribute('src')).toBe('/data/image-covers/hero.webp');
      fireEvent.error(cover);
      fireEvent.error(cover);
      expect(document.querySelector('.film-cover').getAttribute('src')).toBe('/data/image-covers/door.webp');
    } finally { featured = { activeDraftBody: 'x', drafts: [], activeDraftVersionId: null }; }
  });

  it('shows a row the cover the server resolved from the chosen poster', () => {
    libraryItems = [{ ...harbor, posterFile: 'hero.png', film: { ...film, poster: 'hero.png' } }];
    renderAt('/film?kind=all');
    expect(screen.getByText('Harbor').closest('li').querySelector('img').getAttribute('src')).toBe('/data/image-thumbnails/hero.webp');
    libraryItems = [harbor];
  });
});

describe('FilmLibrary featured film', () => {
  it('re-reads when the film\'s own work changes and ignores other works', () => {
    render(<MemoryRouter><FilmLibrary /></MemoryRouter>);
    const { events, matchesEvent } = resourceOptions.at(-1);
    expect(events).toContain('writers-room:work-changed');
    expect(matchesEvent({ workId: 'work-1', part: 'body' })).toBe(true);
    expect(matchesEvent({ workId: 'work-2', part: 'body' })).toBe(false);
  });
});

describe('FilmLibrary URL filters', () => {
  it('opens on in-progress screenplays and asks the server for active works', () => {
    renderAt('/film');
    expect(lastQuery()).toEqual({ kind: 'screenplay', q: undefined, sort: 'recent', status: 'active' });
    expect(screen.getByRole('combobox', { name: 'Project status' })).toHaveValue('in-progress');
  });

  it('restores search, type, sort and status from the URL', () => {
    renderAt('/film?q=harbor&kind=essay&sort=title&status=archived');
    expect(lastQuery()).toEqual({ kind: 'essay', q: 'harbor', sort: 'title', status: 'archived' });
    expect(screen.getByRole('searchbox', { name: 'Search projects' })).toHaveValue('harbor');
    expect(screen.getByRole('combobox', { name: 'Project type' })).toHaveValue('essay');
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveValue('title');
    expect(screen.getByRole('combobox', { name: 'Project status' })).toHaveValue('archived');
  });

  it('writes changed filters to the URL and drops the defaults', async () => {
    renderAt('/film');
    fireEvent.change(screen.getByRole('combobox', { name: 'Project status' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project type' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: 'title' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('status=all'));
    expect(screen.getByTestId('search')).toHaveTextContent('kind=all');
    expect(screen.getByTestId('search')).toHaveTextContent('sort=title');
    expect(lastQuery()).toEqual({ kind: undefined, q: undefined, sort: 'title', status: undefined });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project status' }), { target: { value: 'in-progress' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project type' }), { target: { value: 'screenplay' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: 'recent' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent(/^$/));
  });

  it('debounces typed search into the URL', async () => {
    renderAt('/film');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search projects' }), { target: { value: ' dock ' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?q=dock'));
    expect(lastQuery().q).toBe('dock');
  });
});

describe('FilmLibrary row summary', () => {
  it('shows runtime, a coverage text and the poster thumbnail for a work with a summary', () => {
    libraryItems = [harbor, { ...harbor, id: 'work-2', title: 'Quay', film }];
    renderAt('/film?kind=all');
    const row = screen.getByText('Quay').closest('li');
    expect(row).toHaveTextContent('1:15');
    expect(row).toHaveTextContent('12 shots · 8 with picture · 3 approved');
    expect(row.querySelector('img').getAttribute('src')).toBe('/data/image-thumbnails/door.webp');
    expect(row.querySelectorAll('[data-testid="film-card-coverage"] > span')).toHaveLength(4);
  });

  it('covers a film with no still by the poster frame of its first clip', () => {
    libraryItems = [harbor, { ...harbor, id: 'work-2', title: 'Quay', film: { ...film, poster: null, clip: 'quay-1' } }];
    renderAt('/film?kind=all');
    expect(screen.getByText('Quay').closest('li').querySelector('img').getAttribute('src')).toBe('/data/video-poster-thumbnails/quay-1.webp');
  });

  it('shows the matching script line under a row found by its script', () => {
    libraryItems = [harbor, { ...harbor, id: 'work-2', title: 'Quay', scriptMatch: 'A beam from the lighthouse sweeps the water.' }];
    renderAt('/film?kind=all&q=lighthouse');
    expect(screen.getByText('Quay').closest('li')).toHaveTextContent('A beam from the lighthouse sweeps the water.');
    expect(screen.getByText('Harbor').closest('li').querySelector('[data-testid="film-card-script-match"]')).toBeNull();
    expect(screen.getByPlaceholderText('Search titles and scripts')).toBeInTheDocument();
  });

  it('shows the open thread next step on the row of the film it references', () => {
    openThreads = [{ id: 'th-1', title: 'Final cut', status: 'open', nextAction: 'Lock the picture', refs: [{ kind: 'work', id: 'work-2' }] }];
    libraryItems = [harbor, { ...harbor, id: 'work-2', title: 'Quay' }];
    renderAt('/film?kind=all');
    expect(screen.getByText('Quay').closest('li')).toHaveTextContent('Next: Lock the picture');
    expect(screen.getByText('Harbor').closest('li')).not.toHaveTextContent('Next:');
    openThreads = [];
  });

  it('renders a work without a summary as before, with no zeros', () => {
    libraryItems = [harbor];
    renderAt('/film?kind=all');
    const row = screen.getByText('Harbor').closest('li');
    expect(row).not.toHaveTextContent('with picture');
    expect(row.querySelector('img')).toBeNull();
    libraryItems = [{ ...harbor, film: { shots: 0, runtimeSec: 0, byStatus: {}, poster: null } }];
    renderAt('/film?kind=all');
    expect(screen.queryByText(/with picture/)).toBeNull();
  });
});

it('lists an edit-first Film without screenplay coverage and opens its owned cut', () => {
  libraryItems = [{ ...harbor, title: 'Imported edit', timelineImport: { projectId: 'cut-1' } }];
  renderAt('/film');
  const row = screen.getByText('Imported edit').closest('li');
  expect(row).toHaveTextContent('Independent cut · Local only');
  expect(row.querySelector('a')).toHaveAttribute('href', '/film/work-1/cut/cut-1');
  expect(row).not.toHaveTextContent('with picture');
  libraryItems = [harbor];
});

it('offers Remove, not Edit cut, for a Film whose timeline is gone', async () => {
  libraryItems = [{ ...harbor, title: 'Orphan edit', timelineImport: { projectId: 'cut-1', missing: true } }];
  renderAt('/film');
  fireEvent.click(screen.getByRole('button', { name: 'More actions for Orphan edit' }));
  expect(screen.queryByRole('menuitem', { name: 'Edit cut' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^Remove/ }));
  await waitFor(() => expect(removeItem).toHaveBeenCalledWith('work-1'));
  expect(remove).toHaveBeenCalledWith('work-1', { silent: true });
  libraryItems = [harbor];
});

describe('FilmLibrary release link', () => {
  it('offers Watch in the card menu for an http(s) release link and never links a javascript: value', () => {
    libraryItems = [harbor, { ...harbor, id: 'work-2', title: 'Quay', releaseUrl: 'https://example.com/watch?v=1' }, { ...harbor, id: 'work-3', title: 'Pier', releaseUrl: 'javascript:alert(1)' }];
    renderAt('/film?kind=all');
    const openMenu = (title) => fireEvent.click(screen.getByRole('button', { name: `More actions for ${title}` }));
    openMenu('Quay');
    const watch = screen.getByRole('menuitem', { name: 'Watch' });
    expect(watch).toHaveAttribute('href', 'https://example.com/watch?v=1');
    expect(watch).toHaveAttribute('target', '_blank');
    expect(watch).toHaveAttribute('rel', 'noopener noreferrer');
    openMenu('Quay');
    for (const title of ['Pier', 'Harbor']) {
      openMenu(title);
      expect(screen.getByRole('menuitem', { name: 'Edit script' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Watch' })).toBeNull();
      openMenu(title);
    }
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  });
});
