import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../lib/router/index.js';
import { afterEach } from 'vitest';

// Stub the manager panels — this suite pins the tab/route wiring
// (URL param → active tab, redirect on an unknown tab, TabPills → navigate),
// not the managers' own internals.
vi.mock('../components/music/ArtistsManager', () => ({ default: () => <div data-testid="artists-manager" /> }));
vi.mock('../components/music/AlbumsManager', () => ({ default: () => <div data-testid="albums-manager" /> }));
vi.mock('../components/music/MusicDesigner', () => ({ default: () => <div data-testid="music-designer" /> }));
vi.mock('../components/music/daw/DawStudio', () => ({
  default: ({ initialPanel }) => <div data-testid="daw-studio" data-initial-panel={initialPanel || ''} />,
}));

import Music, { TABS } from './Music.jsx';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';

// Sibling readout of the current route, rendered alongside the page so a
// redirect's resulting pathname is directly observable (mirrors the
// `EditorLanding`-style helper in PipelineFindingRedirect.test.jsx).
function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/music" element={<><LocationDisplay /><Music /></>} />
      <Route path="/music/:tab" element={<><LocationDisplay /><Music /></>} />
      <Route path="/music/daw/library/:trackId" element={<><LocationDisplay /><Music daw initialPanel="track" /></>} />
      <Route path="/music/tracks/:trackId" element={<><LocationDisplay /><Music daw initialPanel="track" /></>} />
      <Route path="/music/daw/code/:language" element={<><LocationDisplay /><Music daw /></>} />
      <Route path="/music/:tab/:id" element={<><LocationDisplay /><Music /></>} />
    </Routes>
  </MemoryRouter>,
);

describe('<Music>', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Every Music tab ends with exactly one level-one heading. The studios hide
  // the visible title bar, so their heading is the visually hidden one.
  const levelOneHeadings = () => screen.queryAllByRole('heading', { level: 1 });

  it('gives the DAW studio one sr-only level-one heading', async () => {
    renderAt('/music/daw/daw-00000000-0000-4000-8000-000000000000');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(levelOneHeadings()).toHaveLength(1);
    expect(levelOneHeadings()[0]).toHaveTextContent('Music DAW');
    expect(levelOneHeadings()[0]).toHaveClass('sr-only');
  });

  it('keeps one visible level-one "Music" heading on a normal tab', async () => {
    renderAt('/music/albums');
    expect(await screen.findByTestId('albums-manager')).toBeInTheDocument();
    expect(levelOneHeadings()).toHaveLength(1);
    expect(levelOneHeadings()[0]).toHaveTextContent('Music');
    expect(levelOneHeadings()[0]).not.toHaveClass('sr-only');
  });

  it('renders the matching manager for a known tab', async () => {
    renderAt('/music/albums');
    expect(await screen.findByTestId('albums-manager')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Music' })).toBeTruthy();
    expect(screen.queryByTestId('artists-manager')).toBeNull();
    expect(screen.queryByTestId('daw-studio')).toBeNull();
  });

  it('keeps code editing under the active DAW section', async () => {
    renderAt('/music/daw/code/synth');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/code/synth');
    expect(screen.getByRole('heading', { name: 'Music DAW' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'DAW' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Code' })).not.toBeInTheDocument();
  });

  it('opens a DAW session full-screen, with the session in the URL', async () => {
    renderAt('/music/daw/daw-00000000-0000-4000-8000-000000000000');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Music' })).toBeNull();
    expect(screen.getByRole('tab', { name: /DAW/ })).toBeTruthy();
  });

  it('opens legacy track links inside the DAW with the Track panel focused and no separate Tracks tab', async () => {
    renderAt('/music/daw/library/track-example');
    const studio = await screen.findByTestId('daw-studio');
    expect(studio).toHaveAttribute('data-initial-panel', 'track');
    expect(screen.getByRole('tab', { name: 'DAW' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Tracks' })).not.toBeInTheDocument();
  });

  it('defaults bare /music into the DAW project browser with a visible Music page header', async () => {
    renderAt('/music');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'DAW' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('music-designer')).toBeNull();
    expect(levelOneHeadings()).toHaveLength(1);
    expect(levelOneHeadings()[0]).toHaveTextContent('Music');
    expect(levelOneHeadings()[0]).not.toHaveClass('sr-only');
  });

  it('keeps the visible Music page header on /music/daw project browser landing view', async () => {
    renderAt('/music/daw');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(levelOneHeadings()).toHaveLength(1);
    expect(levelOneHeadings()[0]).toHaveTextContent('Music');
    expect(levelOneHeadings()[0]).not.toHaveClass('sr-only');
  });

  it('redirects an unknown tab param to /music/daw', async () => {
    renderAt('/music/bogus');
    expect(screen.getByTestId('location')).toHaveTextContent('/music/daw');
    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
  });

  it('clicking a TabPill navigates the URL to the matching tab route', async () => {
    renderAt('/music/artists');
    expect(screen.getByTestId('location')).toHaveTextContent('/music/artists');
    expect(await screen.findByTestId('artists-manager')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'DAW' }));

    expect(await screen.findByTestId('daw-studio')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/music/daw');
    expect(screen.queryByTestId('artists-manager')).toBeNull();
  });
});

// Music derives its tab bar from the nav manifest's `tabGroup: 'music'` (#6383)
// — this pins the id/label/order the page means to render, and that every
// manifest tab has a presentation entry (icon) in Music.jsx, which would
// otherwise only surface as a thrown import-time error. The short labels come
// from the manifest's `tabLabel`; ⌘K and voice still show "Music Designer",
// "Music Artists", … so they don't collide with the Create-section pages.
describe('Music TABS ↔ nav manifest', () => {
  it('renders the music tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(TABS, [
      'daw:DAW', 'generate:Generate', 'artists:Artists', 'albums:Albums',
    ]);
  });
});
