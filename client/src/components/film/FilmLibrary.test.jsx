import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import FilmLibrary from './FilmLibrary.jsx';

const scene = (sceneId, startSec) => ({
  sceneId, startSec, endSec: startSec + 4, takes: [{ src: `/data/images/${sceneId}.png`, video: false }],
});

const libraryQueries = [];
vi.mock('../../hooks/useWritingLibrary', () => ({
  default: (query) => (libraryQueries.push(query), {
    items: [{ id: 'work-1', title: 'Harbor', kind: 'screenplay', wordCount: 10, draftCount: 1, status: 'draft', updatedAt: '2026-01-01T00:00:00Z' }],
    total: 1, loaded: true, error: null,
  }),
}));
const resourceOptions = [];
vi.mock('../../hooks/useSocketResource', () => ({
  useSocketResource: (_fetch, options) => (resourceOptions.push(options), { data: { activeDraftBody: 'x', drafts: [], activeDraftVersionId: null }, error: null, refetch: vi.fn() }),
}));
vi.mock('../../lib/filmScript.js', async (importOriginal) => ({
  ...(await importOriginal()),
  filmScript: () => ({ scenes: [scene('door', 0), scene('table', 4)], sections: [], duration: 8, issues: [] }),
}));

describe('FilmLibrary preview stills', () => {
  it('uses thumbnails for the strip and the original for the featured cover', () => {
    render(<MemoryRouter><FilmLibrary /></MemoryRouter>);
    const cover = document.querySelector('.film-cover');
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
    expect(screen.getByRole('combobox', { name: 'Sort projects' })).toHaveValue('title');
    expect(screen.getByRole('combobox', { name: 'Project status' })).toHaveValue('archived');
  });

  it('writes changed filters to the URL and drops the defaults', async () => {
    renderAt('/film');
    fireEvent.change(screen.getByRole('combobox', { name: 'Project status' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project type' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort projects' }), { target: { value: 'title' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('status=all'));
    expect(screen.getByTestId('search')).toHaveTextContent('kind=all');
    expect(screen.getByTestId('search')).toHaveTextContent('sort=title');
    expect(lastQuery()).toEqual({ kind: undefined, q: undefined, sort: 'title', status: undefined });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project status' }), { target: { value: 'in-progress' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Project type' }), { target: { value: 'screenplay' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort projects' }), { target: { value: 'recent' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent(/^$/));
  });

  it('debounces typed search into the URL', async () => {
    renderAt('/film');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search projects' }), { target: { value: ' dock ' } });
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?q=dock'));
    expect(lastQuery().q).toBe('dock');
  });
});
