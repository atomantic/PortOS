import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import CatalogMediaTile from '../catalog/CatalogMediaTile';
import { ExploreKindContext } from './ExploreLink';

vi.mock('../catalog/CatalogImagePreview', () => ({ default: ({ alt }) => <span>{alt}</span> }));

const tile = (m) => <CatalogMediaTile m={m} />;

describe('Explore link on catalog media', () => {
  it('opens an image tile in the Explorer as the record kind', () => {
    render(<MemoryRouter><ExploreKindContext.Provider value="place">{tile({ mediaKey: 'a b.png', kind: 'reference' })}</ExploreKindContext.Provider></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Explore' }).getAttribute('href')).toBe('/explorer/a%20b.png?kind=place');
  });

  it('leaves the kind out for a record type the Explorer does not cover, and skips non-image media', () => {
    render(<MemoryRouter><ExploreKindContext.Provider value="voice">
      {tile({ mediaKey: 'a.png', kind: 'portrait' })}{tile({ mediaKey: 'memo.wav', kind: 'audio' })}
    </ExploreKindContext.Provider></MemoryRouter>);
    expect(screen.getAllByRole('link', { name: 'Explore' }).map((link) => link.getAttribute('href'))).toEqual(['/explorer/a.png']);
  });

  it('renders no link on a surface without a router', () => {
    render(tile({ mediaKey: 'a.png', kind: 'reference' }));
    expect(screen.queryByRole('link', { name: 'Explore' })).toBeNull();
  });
});
