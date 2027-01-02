import { expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({ trust: vi.fn(), refresh: vi.fn() }));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: vi.fn() }));
vi.mock('../../hooks/useMusicVideoBlender.js', () => ({ default: () => ({ state: { importedCodeInert: true }, refresh: mocks.refresh }) }));
vi.mock('../../hooks/useHydratedPreviewRoute.js', () => ({ default: () => [null, vi.fn()] }));
vi.mock('../../hooks/useSocketResource', async () => {
  const React = await import('react');
  return { useSocketResource: (_load, options) => {
    const [data, updateData] = React.useState(options.resourceKey === 'film-history-film-1'
      ? [{ id: 'old-take', path: '/data/videos/old-take.mp4', prompt: 'Earlier take', createdAt: '2025-12-01' }]
      : options.namespace === 'catalog'
      ? [{ ingredient: { id: 'cat-new', type: 'character', name: 'Renamed cast member' }, role: 'cast' }]
      : { id: 'film-1', kind: 'film', title: 'Imported Film', film: { importedCodeInert: true, timeline: { durationSec: 6 }, settings: { fps: 24 }, audio: {} },
        bundleImport: { catalogReport: [{ referenceMismatch: true }] } });
    return { data, updateData, refetch: vi.fn() };
  } };
});
vi.mock('../../services/apiCodeAnimation.js', () => ({ getCodeAnimationProject: vi.fn(), codeAnimationFilmApi: {}, promoteFilm: vi.fn(),
  attachAudio: vi.fn(), patchFilm: vi.fn(), publishFilmShot: vi.fn(), listProductionFilmHistory: vi.fn(), trustImportedFilmSource: mocks.trust }));
vi.mock('../../services/apiCatalog.js', () => ({ listCatalogIngredientsForRef: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn() }));
vi.mock('../../services/apiMedia.js', () => ({ uploadFile: vi.fn() }));
vi.mock('../musicVideo/BlenderFilmPanel.jsx', () => ({ default: () => <div>Film workspace</div> }));
vi.mock('../musicVideo/blender/FilmLivePreview.jsx', () => ({ default: () => null }));
vi.mock('../music/AlbumTrackPicker', () => ({ default: () => null }));
vi.mock('../media/MediaPreview.jsx', () => ({ default: () => null }));
import ProductionFilm from './ProductionFilm.jsx';

it('shows the bundle download and linked Catalog match, and requires explicit trust', async () => {
  const user = userEvent.setup();
  mocks.trust.mockResolvedValue({ id: 'film-1', kind: 'film', title: 'Imported Film',
    film: { timeline: { durationSec: 6 }, settings: { fps: 24 }, audio: {} } });
  mocks.refresh.mockResolvedValue();
  render(<MemoryRouter initialEntries={['/code-animation/production/films/film-1/shots']}><Routes>
    <Route path="/code-animation/production/films/:filmId/:tab" element={<ProductionFilm />} />
  </Routes></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: 'Film actions' }));
  expect(await screen.findByRole('menuitem', { name: 'Export Film bundle' })).toHaveAttribute('href', '/api/code-animation/films/film-1/bundle-stream');
  await user.keyboard('{Escape}');
  expect(screen.getByRole('link', { name: 'Renamed cast member', hidden: true })).toHaveAttribute('href', '/casting/cat-new');
  expect(screen.getByText(/reference images differ/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Earlier take', hidden: true })).toHaveAttribute('href', '/media/history?preview=video%3Aold-take');
  const button = screen.getByRole('button', { name: 'Trust imported source' });
  expect(button).toBeDisabled();
  await user.click(screen.getByRole('checkbox', { name: /reviewed this source/ }));
  await user.click(button);
  expect(mocks.trust).toHaveBeenCalledWith('film-1', { silent: true });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust imported source' })).toBeNull());
});
