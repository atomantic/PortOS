import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import FilmLibrary from './FilmLibrary.jsx';

const scene = (sceneId, startSec) => ({
  sceneId, startSec, endSec: startSec + 4, takes: [{ src: `/data/images/${sceneId}.png`, video: false }],
});

vi.mock('../../hooks/useWritingLibrary', () => ({
  default: () => ({
    items: [{ id: 'work-1', title: 'Harbor', kind: 'screenplay', wordCount: 10, draftCount: 1, status: 'draft', updatedAt: '2026-01-01T00:00:00Z' }],
    total: 1, loaded: true, error: null,
  }),
}));
vi.mock('../../hooks/useSocketResource', () => ({
  useSocketResource: () => ({ data: { activeDraftBody: 'x', drafts: [], activeDraftVersionId: null }, error: null, refetch: vi.fn() }),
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
