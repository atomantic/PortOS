import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from '../lib/router/index.js';
import socket from '../services/socket';
import { typeSettled } from '../test/settledInput';
import useBusyControlFocus from '../hooks/useBusyControlFocus.js';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

// ── Spy on the shared cancelable-debounce boundary ───────────────────────────
// Wraps the REAL hook (not a stand-in) so its actual schedule/cancel
// semantics stay in force — a spy that merely recorded a call, without also
// exercising real cancellation, would pass even if `cancel()` were a no-op.
// This lets a rendered test assert both that MediaCollections calls cancel
// before navigating to a newly-created collection AND that doing so actually
// stops the pending query→URL mirror from firing afterward (#8187) — a
// stale write left free to fire after that navigation can land later and
// clobber the detail route back to the list route.
const { cancelQueryMirrorSpy } = vi.hoisted(() => ({ cancelQueryMirrorSpy: vi.fn() }));
vi.mock('../hooks/useCancelableDebounce', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    default: (...args) => {
      const [schedule, cancel] = actual.default(...args);
      return [schedule, (...cancelArgs) => { cancelQueryMirrorSpy(...cancelArgs); return cancel(...cancelArgs); }];
    },
  };
});

// ── Mock API calls ───────────────────────────────────────────────────────────
vi.mock('../services/apiImageVideo.js', () => ({
  listMediaCollectionSummaries: vi.fn().mockResolvedValue([
    { id: 'col-1', name: 'Alpha', itemCount: 1, counts: { image: 1, video: 0 } },
    { id: 'col-2', name: 'Beta', itemCount: 0 },
    {
      id: 'col-3',
      name: 'Creative Director: Nightly Surreal Landscapes — 2026-08-01',
      description: 'Auto-created for project col-3',
      itemCount: 0,
    },
  ]),
  createMediaCollection: vi.fn(),
  joinMediaCollections: vi.fn(),
  autoOrganizeMediaCollections: vi.fn(),
  deleteMediaCollection: vi.fn(),
  listVideoHistory: vi.fn().mockResolvedValue([]),
  listGalleryCollectionSummaries: vi.fn(async () => [{ id: 'unsorted', total: mockUnsortedItems.length,
    counts: { image: mockUnsortedItems.length, video: 0 }, cover: null }]),
}));

vi.mock('../services/apiApplePhotos.js', () => ({ getApplePhotosStatus: vi.fn(async () => ({ supported: false, run: null })) }));

// ── Mock useSyncIntegrity ────────────────────────────────────────────────────
const statusById = new Map([['col-1', 'in-parity'], ['col-2', 'diverged']]);
vi.mock('../hooks/useSyncIntegrity', () => ({
  useSyncIntegrity: () => ({
    statusById,
    noSyncingPeers: false,
    integrityUnavailable: false,
    loading: false,
    error: null,
    refresh: vi.fn(),
    byPeer: new Map(),
  }),
  // Mirror the real precedence helper so badge-status assertions stay valid.
  syncBadgeStatus: (sync, recordId) => (
    sync.noSyncingPeers
      ? 'not-syncing'
      : (sync.statusById.get(recordId) ?? (sync.integrityUnavailable ? 'unknown' : undefined))
  ),
}));

// ── Mock buildUnsortedCollection ─────────────────────────────────────────────
// Read at call time (inside the factory's returned function), so a test can
// empty it to simulate a fresh install with no media at all.
let mockUnsortedItems = [{ kind: 'image', ref: 'loose.png', addedAt: '2024-01-02' }];
vi.mock('../lib/unsorted', () => ({
  buildUnsortedCollection: () => ({
    id: '__unsorted__',
    name: 'Unsorted',
    items: mockUnsortedItems,
    synthetic: true,
  }),
}));

import MediaCollections from './MediaCollections';

// Surfaces the live URL search string and lets a test drive an EXTERNAL
// navigation (Back/Forward, a ⌘K deep-link) while the page stays mounted — the
// only way to exercise the adopt-the-URL effect.
function RouteProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <div data-testid="search-string">{location.search}</div>
      <div data-testid="pathname">{location.pathname}</div>
      <button type="button" onClick={() => navigate('/media/collections?q=alpha')}>external nav</button>
    </>
  );
}

function renderPage(entry = '/media/collections') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/media/collections" element={<MediaCollections />} />
        <Route path="/media/collections/:id" element={<div>Collection detail</div>} />
      </Routes>
      <RouteProbe />
    </MemoryRouter>,
  );
}

describe('MediaCollections', () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    vi.clearAllMocks();
    cancelQueryMirrorSpy.mockClear();
    // clearAllMocks resets calls, not implementations — restore the shared
    // fixture so a test that emptied it can't leak into the next one.
    mockUnsortedItems = [{ kind: 'image', ref: 'loose.png', addedAt: '2024-01-02' }];
  });

  it.each([
    'media-collection:changed',
    'media:history:changed',
    'media:collection-primary:changed',
    'peerSync:asset-arrived',
    'connect',
  ])('refreshes counts and covers on %s', async (event) => {
    const { listGalleryCollectionSummaries } = await import('../services/apiImageVideo.js');
    renderPage();
    await screen.findByText('Alpha');
    listGalleryCollectionSummaries.mockResolvedValueOnce([
      { id: 'unsorted', total: 2, counts: { image: 0, video: 2 }, cover: '/data/images/cover.png' },
    ]);

    await act(async () => { socket.emit(event); });

    const unsorted = screen.getByTitle('Unsorted').closest('.bg-port-card');
    expect(within(unsorted).getByText('2')).toBeInTheDocument();
    expect(within(unsorted).getByRole('img', { name: 'Unsorted' })).toHaveAttribute('src', '/data/image-thumbnails/cover.webp');
    expect(listGalleryCollectionSummaries).toHaveBeenCalledTimes(2);
  });

  it.each(['image-gen:completed', 'video-gen:completed'])('refreshes on %s only for a render filed into a listed collection', async (event) => {
    const { listGalleryCollectionSummaries } = await import('../services/apiImageVideo.js');
    renderPage();
    await screen.findByText('Alpha');

    await act(async () => { socket.emit(event, { filename: 'loose.png' }); });
    await act(async () => { socket.emit(event, { collectionId: 'not-listed' }); });
    expect(listGalleryCollectionSummaries).toHaveBeenCalledTimes(1);

    await act(async () => { socket.emit(event, { collectionId: 'col-1' }); });
    expect(listGalleryCollectionSummaries).toHaveBeenCalledTimes(2);
  });

  it('coalesces events into one trailing refresh and discards the superseded snapshot', async () => {
    const { listMediaCollectionSummaries, listGalleryCollectionSummaries } = await import('../services/apiImageVideo.js');
    const stale = Promise.withResolvers();
    const fresh = Promise.withResolvers();
    renderPage();
    await screen.findByText('Alpha');
    listMediaCollectionSummaries.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

    await act(async () => {
      socket.emit('image-gen:completed', { collectionId: 'col-1' });
      socket.emit('media:history:changed');
    });
    expect(listMediaCollectionSummaries).toHaveBeenCalledTimes(2);
    await act(async () => {
      socket.emit('peerSync:asset-arrived');
      socket.emit('media:collection-primary:changed');
    });
    expect(listMediaCollectionSummaries).toHaveBeenCalledTimes(2);
    expect(listGalleryCollectionSummaries).toHaveBeenCalledTimes(2);

    await act(async () => { stale.resolve([{ id: 'old', name: 'Stale', itemCount: 1 }]); });
    expect(listMediaCollectionSummaries).toHaveBeenCalledTimes(3);
    expect(listGalleryCollectionSummaries).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();

    await act(async () => { fresh.resolve([{ id: 'new', name: 'Fresh', itemCount: 1 }]); });
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
  });

  it('runs auto-organize once and refreshes the collection list after it settles', async () => {
    const { autoOrganizeMediaCollections, listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    let finish;
    autoOrganizeMediaCollections.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPage();
    await screen.findByText('Alpha');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Auto-organize' }));
    expect(screen.getByRole('button', { name: 'Organizing…' })).toBeDisabled();
    expect(autoOrganizeMediaCollections).toHaveBeenCalledTimes(1);

    listMediaCollectionSummaries.mockResolvedValueOnce([
      { id: 'deck-example', name: 'Deck: Example', itemCount: 1 },
    ]);
    finish({ added: 1, updatedCollections: 1, missingAssets: 0, failedCollections: 0 });
    expect(await screen.findByText('Example')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto-organize' })).toBeEnabled();
  });

  it('renders non-empty collection names after loading', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Alpha')).toBeInTheDocument();
    });
  });

  it('loads the summary form and never the full collection list', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    renderPage();
    await screen.findByText('Alpha');
    expect(listMediaCollectionSummaries).toHaveBeenCalled();
  });

  it('renders a SyncBadge per visible non-synthetic collection row', async () => {
    renderPage('/media/collections?empty=1');
    await waitFor(() => screen.getByText('Alpha'));
    // in-parity col-1 shows no badge; diverged col-2 shows an icon-only badge named by its label
    expect(screen.queryByRole('button', { name: 'In sync' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Diverged' })).toBeInTheDocument();
    expect(screen.queryByText('Diverged')).not.toBeInTheDocument();
  });

  it('does not render a SyncBadge for the synthetic Unsorted collection', async () => {
    renderPage('/media/collections?empty=1');
    await waitFor(() => screen.getByText('Alpha'));
    // Unsorted is synthetic. Of the real collections, only col-2 (diverged) shows
    // a badge: col-1 is in parity and renders nothing, col-3 has no status.
    const badges = screen.getAllByRole('button', { name: /in sync|diverged|assets missing|local only|on peer only|not syncing/i });
    expect(badges.length).toBe(1);
  });

  it('hides empty collections by default and says how many it hid', async () => {
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.getByText(/2 empty collections hidden/)).toBeInTheDocument();
  });

  it('reveals the empty collections from the "Show" affordance', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(await screen.findByText('Beta')).toBeInTheDocument();
  });

  it('keeps the keyboard on the page when Show goes away with its line', async () => {
    // `App` mounts `useBusyControlFocus` for every page.
    const Page = () => { useBusyControlFocus(); return <main><MediaCollections /></main>; };
    render(<MemoryRouter initialEntries={['/media/collections']}><Page /></MemoryRouter>);
    const show = await screen.findByRole('button', { name: 'Show' });
    show.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(show).not.toBeInTheDocument());
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('main')).toContainElement(document.activeElement);
  });

  it('gives the controls above the grid a full touch target', async () => {
    renderPage();
    const show = await screen.findByRole('button', { name: 'Show' });
    const select = screen.getByRole('button', { name: 'Select collections' });
    for (const control of [show, select, screen.getByRole('button', { name: 'Auto-organize' }),
      screen.getByRole('combobox', { name: 'Sort collections' }), screen.getByRole('checkbox', { name: 'Hide empty' }).parentElement]) {
      expect(control).toHaveClass('pointer-coarse:min-h-11');
    }
    fireEvent.click(select);
    expect(screen.getByRole('button', { name: 'Cancel selection' })).toHaveClass('pointer-coarse:min-h-11');
  });

  it('toggles empty collections back in from the Hide empty checkbox', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    await user.click(screen.getByLabelText('Hide empty'));
    expect(await screen.findByText('Beta')).toBeInTheDocument();
  });

  it('honours ?empty=1 so a shared filtered URL restores the view', async () => {
    renderPage('/media/collections?empty=1');
    expect(await screen.findByText('Beta')).toBeInTheDocument();
  });

  it('filters by the search box', async () => {
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await waitFor(() => screen.getByText('Alpha'));
    await user.type(screen.getByLabelText('Search collections'), 'beta');
    await waitFor(() => expect(screen.queryByText('Alpha')).not.toBeInTheDocument());
    expect(screen.getByText('Beta')).toBeInTheDocument();
  });

  it('lifts the shared auto-creator prefix into a badge and keeps the name tail visible', async () => {
    renderPage('/media/collections?empty=1');
    await waitFor(() => screen.getByText('Alpha'));
    expect(screen.getByText('Creative Director')).toBeInTheDocument();
    // The trailing date survives — an end-clip would have eaten it.
    expect(screen.getByText(/2026-08-01$/)).toBeInTheDocument();
    // The full name is still available on hover.
    expect(screen.getByTitle('Creative Director: Nightly Surreal Landscapes — 2026-08-01')).toBeInTheDocument();
  });

  it('hydrates the search box, sort, and empty toggle from the URL', async () => {
    renderPage('/media/collections?q=a&sort=name&empty=1');
    await waitFor(() => screen.getByText('Alpha'));
    expect(screen.getByLabelText('Search collections')).toHaveValue('a');
    expect(screen.getByLabelText('Sort collections')).toHaveValue('name');
    expect(screen.getByLabelText('Hide empty')).not.toBeChecked();
    // `q=a` matches Alpha and Beta but not Unsorted, and empty=1 keeps Beta.
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.queryByText('Unsorted')).not.toBeInTheDocument();
  });

  it('mirrors the typed query into the URL after the debounce', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    await user.type(screen.getByLabelText('Search collections'), 'beta');
    await waitFor(() => expect(screen.getByTestId('search-string')).toHaveTextContent('q=beta'));
  });

  it('writes the sort to the URL and drops the param at the default', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    await user.selectOptions(screen.getByLabelText('Sort collections'), 'name');
    await waitFor(() => expect(screen.getByTestId('search-string')).toHaveTextContent('sort=name'));
    await user.selectOptions(screen.getByLabelText('Sort collections'), 'updated');
    await waitFor(() => expect(screen.getByTestId('search-string')).not.toHaveTextContent('sort='));
  });

  it('adopts an externally-changed ?q= while the page stays mounted', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    await user.click(screen.getByRole('button', { name: 'external nav' }));
    await waitFor(() => expect(screen.getByLabelText('Search collections')).toHaveValue('alpha'));
  });

  it('says every match is empty rather than claiming there was no match', async () => {
    // `beta` matches exactly one collection, which "Hide empty" then removes —
    // reporting "no match" here would send the user hunting for a real record.
    renderPage('/media/collections?q=beta');
    await waitFor(() => screen.getByText(/1 empty collection hidden/));
    expect(screen.getByText(/Every collection here is empty/)).toBeInTheDocument();
    expect(screen.queryByText(/No collections match that search/)).not.toBeInTheDocument();
  });

  it('opens the new collection after creating it, even under an active search', async () => {
    const { createMediaCollection } = await import('../services/apiImageVideo.js');
    createMediaCollection.mockResolvedValueOnce({ id: 'col-4', name: 'Fresh Bucket', items: [] });
    const user = userEvent.setup();
    // `?q=alpha` is the hostile case: a brand-new collection is always empty
    // AND doesn't match the search, so any grid-local feedback would be
    // swallowed and the create would look like it failed.
    renderPage('/media/collections?q=alpha');
    await waitFor(() => screen.getByText('Alpha'));
    await typeSettled(user, screen.getByLabelText('New collection name'), 'Fresh Bucket');
    await user.click(screen.getByRole('button', { name: /create/i }));
    // The mocked response fixes the id, so the navigation assertion alone would
    // pass on a half-typed name — assert what was actually sent.
    await waitFor(() => expect(createMediaCollection).toHaveBeenCalledWith({ name: 'Fresh Bucket' }, { silent: true }));
    await waitFor(() => expect(screen.getByTestId('pathname')).toHaveTextContent('/media/collections/col-4'));
  });

  it('cancels the pending query-mirror write before navigating to a new collection', async () => {
    // #8187 regression: the 300ms query→URL mirror is armed on mount (and
    // re-armed on every keystroke) and is still pending — not yet fired —
    // when create resolves. React's own unmount cleanup for that timer runs
    // asynchronously relative to the `navigate()` call in `handleCreate`
    // (it waits for the router to re-render and commit), so under load the
    // stale write can still land AFTER the navigation and clobber the
    // detail route back to the list route. Creating a collection must
    // cancel the pending mirror synchronously, before navigating, rather
    // than relying on that unmount race to resolve in its favor.
    const { createMediaCollection } = await import('../services/apiImageVideo.js');
    createMediaCollection.mockResolvedValueOnce({ id: 'col-4', name: 'Fresh Bucket', items: [] });
    vi.useFakeTimers();
    // An active search keeps the mirror's debounce genuinely armed (a
    // change from the mounted `?q=alpha`) at the moment create fires.
    await act(async () => { renderPage('/media/collections?q=alpha'); });
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search collections'), { target: { value: 'alph' } });
    expect(cancelQueryMirrorSpy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('New collection name'), { target: { value: 'Fresh Bucket' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /create/i })));
    expect(screen.getByTestId('pathname')).toHaveTextContent('/media/collections/col-4');
    expect(cancelQueryMirrorSpy).toHaveBeenCalled();

    // The cancel call is only meaningful if it actually stops the mirror
    // from firing — advance past its 300ms delay and confirm the detail route is still current
    // rather than having been clobbered back to the list route.
    await act(() => vi.advanceTimersByTimeAsync(350));
    expect(screen.getByTestId('pathname')).toHaveTextContent('/media/collections/col-4');
  });

  it('preserves sibling URL params when one filter changes', async () => {
    const user = userEvent.setup();
    renderPage('/media/collections?q=beta&sort=name&empty=1');
    await waitFor(() => screen.getByText('Beta'));
    await user.selectOptions(screen.getByLabelText('Sort collections'), 'count');
    await waitFor(() => expect(screen.getByTestId('search-string')).toHaveTextContent('sort=count'));
    // A params merge built from a stale/blank snapshot would silently drop the
    // search and the empty toggle the user set moments earlier.
    expect(screen.getByTestId('search-string')).toHaveTextContent('q=beta');
    expect(screen.getByTestId('search-string')).toHaveTextContent('empty=1');
  });

  it('shows the onboarding copy on a fresh install, not a hidden-empties notice', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockResolvedValueOnce([]);
    mockUnsortedItems = [];
    renderPage();
    expect(await screen.findByText(/No collections yet/)).toBeInTheDocument();
    // The synthetic "Unsorted" entry is always prepended, so a gate on the
    // enriched list would never fire this copy — and would instead tell a new
    // user that 1 empty collection they never made is hidden.
    expect(screen.queryByText(/empty collection/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Every collection here is empty/)).not.toBeInTheDocument();
  });

  it('gives the fresh-install empty state a call to action that focuses the create field', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockResolvedValueOnce([]);
    mockUnsortedItems = [];
    renderPage();
    const cta = await screen.findByRole('button', { name: 'Name your first collection' });
    await userEvent.click(cta);
    // Without the action the empty state is a dead end: the create form is
    // above the list, so the button has to point back up at it.
    expect(screen.getByLabelText('New collection name')).toHaveFocus();
  });

  it('reports a failed search as a failed search, not as a fresh install', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockResolvedValueOnce([]);
    // Loose media but no collections yet — the exact population the onboarding
    // copy is for. With a query active, that copy would answer the search with
    // "No collections yet" and give no sign a filter was even applied.
    renderPage('/media/collections?q=zzzz');
    expect(await screen.findByText(/No collections match that search/)).toBeInTheDocument();
    expect(screen.queryByText(/No collections yet/)).not.toBeInTheDocument();
  });

  it('reports a failed collections fetch instead of claiming there are none', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockRejectedValueOnce(new Error('Server error (500)'));
    renderPage();
    expect(await screen.findByText(/Couldn't load collections/)).toBeInTheDocument();
    expect(screen.getByText('Server error (500)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    // The onboarding copy would tell the user their collections never existed.
    expect(screen.queryByText(/No collections yet/)).not.toBeInTheDocument();
    // …and the synthetic bucket would hand them their whole library as unfiled.
    expect(screen.queryByText('Unsorted')).not.toBeInTheDocument();
    expect(screen.queryByText(/No collections match that search/)).not.toBeInTheDocument();
  });

  it('owns the failure UI, so the shared request() toast stays silent', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockRejectedValueOnce(new Error('Server error (500)'));
    renderPage();
    await screen.findByRole('button', { name: 'Retry' });
    expect(listMediaCollectionSummaries).toHaveBeenCalledWith({}, { silent: true, signal: expect.any(AbortSignal) });
  });

  it('recovers the grid when Retry succeeds', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockRejectedValueOnce(new Error('Server error (500)'));
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Couldn't load collections/)).not.toBeInTheDocument());
  });

  it('keeps the last good grid when a later refresh fails', async () => {
    const { listMediaCollectionSummaries, deleteMediaCollection } = await import('../services/apiImageVideo.js');
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await screen.findByText('Alpha');
    // A failed delete calls refresh() — the recovery path that re-reads the
    // list. If that read fails, the collections already on screen must survive
    // rather than collapsing back into the sentinel and blanking the grid.
    deleteMediaCollection.mockRejectedValueOnce(new Error('Delete failed'));
    listMediaCollectionSummaries.mockRejectedValueOnce(new Error('Server error (500)'));
    // Scope to the Alpha card — every card renders the same delete label, and
    // indexing a match list would silently target whichever row sorted first.
    const alphaCard = screen.getByTitle('Alpha').closest('.bg-port-card');
    expect(screen.getByRole('button', { name: 'Delete collection Beta' })).toBeInTheDocument();
    await user.click(within(alphaCard).getByRole('button', { name: 'Delete collection Alpha' }));
    await user.click(within(alphaCard).getByRole('button', { name: 'Delete', exact: true }));
    expect(await screen.findByText(/Couldn't load collections/)).toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
  });

  it('offers the three sort options', async () => {
    renderPage();
    await waitFor(() => screen.getByText('Alpha'));
    const select = screen.getByLabelText('Sort collections');
    expect([...select.options].map((o) => o.textContent))
      .toEqual(['Recently updated', 'Name', 'Item count']);
  });

  it('reveals newly unfiled images after deleting their only collection', async () => {
    const { listMediaCollectionSummaries, listGalleryCollectionSummaries, deleteMediaCollection } = await import('../services/apiImageVideo.js');
    mockUnsortedItems = [];
    listMediaCollectionSummaries.mockResolvedValueOnce([
      { id: 'col-1', name: 'Alpha', itemCount: 1 },
    ]).mockResolvedValueOnce([]);
    listGalleryCollectionSummaries.mockResolvedValueOnce([
      { id: 'unsorted', total: 0, counts: { image: 0, video: 0 }, cover: null },
      { id: 'col-1', total: 1, counts: { image: 1, video: 0 }, cover: '/data/images/img1.png' },
    ]).mockResolvedValueOnce([
      { id: 'unsorted', total: 1, counts: { image: 1, video: 0 }, cover: '/data/images/img1.png' },
    ]);
    deleteMediaCollection.mockResolvedValueOnce({ id: 'col-1' });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Alpha');
    expect(screen.queryByText('Unsorted')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Delete collection / }));
    expect(deleteMediaCollection).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    expect(deleteMediaCollection).not.toHaveBeenCalled();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete collection Alpha' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /^Delete collection / }));
    await user.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    expect(deleteMediaCollection).toHaveBeenCalledWith('col-1', { silent: true });
    const unsorted = await screen.findByTitle('Unsorted');
    expect(unsorted).toHaveAttribute('href', '/media/collections/unsorted');
    await waitFor(() => expect(screen.queryByText('Alpha')).not.toBeInTheDocument());
    expect(within(unsorted.closest('.bg-port-card')).getByText('1')).toBeInTheDocument();
    expect(listMediaCollectionSummaries).toHaveBeenCalledTimes(2);
  });

  it('joins selected collections under the entered name and opens the result', async () => {
    const { joinMediaCollections } = await import('../services/apiImageVideo.js');
    joinMediaCollections.mockResolvedValueOnce({ id: 'joined', name: 'Handpicked media', items: [], removedCollectionIds: [], keptCollectionIds: [] });
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await user.click(await screen.findByRole('button', { name: 'Select collections' }));
    expect(screen.queryByRole('checkbox', { name: 'Select Unsorted' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Select Alpha' }));
    await typeSettled(user, screen.getByLabelText('Joined collection name'), 'Handpicked media');
    const join = screen.getByRole('button', { name: 'Join collections' });
    expect(join).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
    await typeSettled(user, screen.getByLabelText('Search collections'), 'alpha');
    expect(screen.queryByRole('checkbox', { name: 'Select Beta' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 selected');
    await user.click(join);
    expect(joinMediaCollections).toHaveBeenCalledWith({
      name: 'Handpicked media', collectionIds: ['col-1', 'col-2'], keepOriginals: false,
    }, { silent: true });
    await waitFor(() => expect(screen.getByTestId('pathname')).toHaveTextContent('/media/collections/joined'));
  });

  it('ticks a collection by its name while selecting, instead of opening it and losing the selection', async () => {
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await user.click(await screen.findByRole('button', { name: 'Select collections' }));
    await user.click(screen.getByText('Alpha'));
    expect(screen.getByRole('checkbox', { name: 'Select Alpha' })).toBeChecked();
    expect(screen.queryByRole('link', { name: 'Alpha' })).toBeNull();
  });

  it('keeps the keyboard at the selection form and back at Select collections (#25938)', async () => {
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    (await screen.findByRole('button', { name: 'Select collections' })).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('form', { name: 'Join collections' })).toHaveFocus();
    screen.getByRole('button', { name: 'Cancel selection' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Select collections' })).toHaveFocus();
  });

  it('sends keepOriginals when the user keeps the original collections', async () => {
    const { joinMediaCollections } = await import('../services/apiImageVideo.js');
    joinMediaCollections.mockResolvedValueOnce({ id: 'col-1', name: 'Alpha', items: [], removedCollectionIds: ['col-2'], keptCollectionIds: [] });
    const user = userEvent.setup();
    renderPage('/media/collections?empty=1');
    await user.click(await screen.findByRole('button', { name: 'Select collections' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Alpha' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
    await user.click(screen.getByLabelText('Keep originals'));
    await typeSettled(user, screen.getByLabelText('Joined collection name'), 'Alpha');
    await user.click(screen.getByRole('button', { name: 'Join collections' }));
    expect(joinMediaCollections).toHaveBeenCalledWith({ name: 'Alpha', collectionIds: ['col-1', 'col-2'], keepOriginals: true }, { silent: true });
    await waitFor(() => expect(screen.getByTestId('pathname')).toHaveTextContent('/media/collections/col-1'));
  });

  it('gives coverless collection cover links an accessible name and labels item counts', async () => {
    renderPage('/media/collections?empty=1');
    await screen.findByText('Beta');
    const betaLinks = screen.getAllByRole('link', { name: 'Beta' });
    expect(betaLinks.length).toBe(2);
    expect(screen.getAllByText('image', { exact: false }).length).toBeGreaterThan(0);
  });

  it('caps the grid at 48 cards, expands on request, and resets when the search changes', async () => {
    const { listMediaCollectionSummaries } = await import('../services/apiImageVideo.js');
    listMediaCollectionSummaries.mockResolvedValueOnce(
      Array.from({ length: 100 }, (_, i) => ({ id: `bulk-${i}`, name: `Bulk ${String(i).padStart(3, '0')}`, itemCount: 1 })),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Bulk 000');
    const bulk = () => screen.queryAllByText(/^Bulk \d{3}$/);
    // 48 cards includes the pinned synthetic Unsorted entry.
    expect(bulk()).toHaveLength(47);
    await user.click(screen.getByRole('button', { name: /Show more collections \(53 remaining\)/ }));
    expect(bulk()).toHaveLength(95);
    await user.click(screen.getByRole('button', { name: /Show more collections \(5 remaining\)/ }));
    expect(bulk()).toHaveLength(100);
    expect(screen.queryByRole('button', { name: /Show more collections/ })).toBeNull();
    await user.type(screen.getByLabelText('Search collections'), 'Bulk 0');
    await waitFor(() => expect(bulk()).toHaveLength(48));
  });
});
