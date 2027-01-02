import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

// Spy on navigation so the "Remix into…" handoff can assert the target route +
// the generic `remix.ingredientIds` state payload. MemoryRouter still supplies
// the real Link/router context.
const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('../lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useNavigate: () => navigateMock };
});

vi.mock('../services/apiCatalog', () => ({
  listCatalogIngredients: vi.fn(),
  createCatalogIngredient: vi.fn(),
  deleteCatalogIngredient: vi.fn(),
  restoreCatalogIngredient: vi.fn(),
  listDeletedCatalogIngredients: vi.fn(),
  linkCatalogIngredient: vi.fn(),
  getCatalogStats: vi.fn(),
  getCatalogFacets: vi.fn(),
  rerunCatalogMigration: vi.fn(),
  queueSelectedCatalogIdeaReviews: vi.fn(),
  tagCatalogIngredients: vi.fn(),
  getCatalogExportUrl: ({ refKind, refId, format }) => `/api/catalog/export?refKind=${refKind}&refId=${refId}&format=${format}`,
}));

const { socketEvents } = vi.hoisted(() => ({ socketEvents: new Map() }));
vi.mock('../services/socket', () => ({ default: { on: (name, handler) => socketEvents.set(name, handler), off: (name) => socketEvents.delete(name) } }));

// Bulk "Add to universe/series" sources its menu from the FULL live lists (so
// empty universes/series are valid destinations), not the facet arrays.
vi.mock('../services/apiUniverseBuilder', () => ({
  listUniverseNames: vi.fn(),
}));
vi.mock('../services/apiPipeline', () => ({
  listPipelineSeriesNames: vi.fn(),
}));

vi.mock('../components/ui/Toast');

// useCatalogTypes (via Catalog) fetches the type registry — mock the API so a
// user-defined type surfaces as a filter chip + dropdown option.
vi.mock('../services/apiCatalogTypes', () => ({
  listCatalogTypes: vi.fn(),
  createCatalogType: vi.fn(),
  updateCatalogType: vi.fn(),
  deleteCatalogType: vi.fn(),
}));

// MediaImage pulls in the socket service; stub it to a plain <img> so the card
// thumbnail's src/alt are assertable without the socket wiring.
vi.mock('../components/MediaImage', async () => {
  const { imageThumbnailSrc } = await import('../lib/imageThumbnailSrc');
  return {
    default: ({ src, thumbnail, alt, ...rest }) => <img src={(thumbnail && imageThumbnailSrc(src)) || src} alt={alt} {...rest} />,
  };
});

import Catalog from './Catalog';
import {
  listCatalogIngredients,
  createCatalogIngredient,
  deleteCatalogIngredient,
  restoreCatalogIngredient,
  listDeletedCatalogIngredients,
  linkCatalogIngredient,
  getCatalogStats,
  getCatalogFacets,
  rerunCatalogMigration,
  queueSelectedCatalogIdeaReviews,
  tagCatalogIngredients,
} from '../services/apiCatalog';
import { listCatalogTypes } from '../services/apiCatalogTypes';
import { __resetCatalogTypes } from '../hooks/useCatalogTypes.jsx';
import { listUniverseNames } from '../services/apiUniverseBuilder';
import { listPipelineSeriesNames } from '../services/apiPipeline';
import toast from '../components/ui/Toast';

const sample = [
  { id: 'i-1', name: 'Echo Saint', type: 'character', payload: { physicalDescription: 'A wiry figure in a long coat.' }, tags: ['noir'] },
  { id: 'i-2', name: 'Old Harbor', type: 'place', payload: { description: 'Brine and rust.' }, tags: [] },
];

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="catalog-location">{`${pathname}${search}`}</div>;
}

const renderCatalog = (initialEntry = '/catalog') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <Catalog />
    <LocationProbe />
  </MemoryRouter>,
);

const sampleFacets = {
  types: [{ type: 'character', count: 1 }, { type: 'place', count: 1 }],
  universes: [{ refId: 'u-1', name: 'Echo Saints', count: 1 }],
  series: [{ refId: 's-1', name: 'Season 1', universeId: 'u-1', count: 1 }],
  tags: [{ tag: 'noir', count: 1 }],
  unlinkedCount: 1,
  orphanedCount: 0,
  total: 2,
};

beforeEach(() => {
  __resetCatalogTypes();
  vi.clearAllMocks();
  listCatalogIngredients.mockResolvedValue({ items: sample, nextOffset: sample.length });
  linkCatalogIngredient.mockResolvedValue({ success: true });
  getCatalogStats.mockResolvedValue({ total: 2, byType: { character: 1, place: 1 } });
  getCatalogFacets.mockResolvedValue(sampleFacets);
  listUniverseNames.mockResolvedValue([{ id: 'u-1', name: 'Echo Saints' }]);
  listPipelineSeriesNames.mockResolvedValue([{ id: 's-1', name: 'Season 1', universeId: 'u-1' }]);
  rerunCatalogMigration.mockResolvedValue({ stats: { promoted: 0 } });
  // Default: system registry only (the hook merges with the static fallback).
  listCatalogTypes.mockResolvedValue({ types: [] });
});

describe('Catalog page', () => {
  it('caps the titles listed per skip reason', async () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ id: `idea-${i}`, name: `Idea ${i}`, type: 'idea', payload: {}, tags: [] }));
    listCatalogIngredients.mockResolvedValue({ items, nextOffset: 7 });
    queueSelectedCatalogIdeaReviews.mockResolvedValue({ queued: 0, alreadyCurrent: 0, skipped: 7,
      skippedIdeas: items.map((item) => ({ id: item.id, title: item.name, reason: 'no-text' })) });
    renderCatalog();
    await screen.findByText('Idea 0');
    for (const item of items) fireEvent.click(screen.getByLabelText(`Select ${item.name}`));
    fireEvent.click(screen.getByRole('button', { name: 'Assess 7 with Inkling' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith('Queued 0 for local Inkling · 7 with no text: Idea 0, Idea 1, Idea 2, Idea 3, Idea 4 and 2 more');
  });

  it('names each idea the batch assessment skipped and why', async () => {
    listCatalogIngredients.mockResolvedValue({ items: [
      { id: 'idea-1', name: 'Tide Clock', type: 'idea', payload: {}, tags: [] },
      { id: 'idea-2', name: 'Paper Moon', type: 'idea', payload: {}, tags: [] },
    ], nextOffset: 2 });
    queueSelectedCatalogIdeaReviews.mockResolvedValue({ queued: 0, alreadyCurrent: 0, skipped: 2, skippedIdeas: [
      { id: 'idea-1', title: 'Tide Clock', reason: 'over-limit', tokens: 20000, characters: 80000, limit: 16000 },
      { id: 'idea-2', title: 'Paper Moon', reason: 'no-text' },
    ] });
    renderCatalog();
    await screen.findByText('Tide Clock');
    fireEvent.click(screen.getByLabelText('Select Tide Clock'));
    fireEvent.click(screen.getByLabelText('Select Paper Moon'));
    fireEvent.click(screen.getByRole('button', { name: 'Assess 2 with Inkling' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith(
      'Queued 0 for local Inkling · 1 too long to review (limit 16000 tokens): Tide Clock · 1 with no text: Paper Moon',
    );
  });

  it('offers slice exports only when scoped to a universe or series', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    expect(screen.queryByLabelText('Export this slice')).toBeNull();
  });

  it.each([
    ['/catalog?series=s-1', 'series', 's-1'],
    ['/catalog?universe=u-1', 'universe', 'u-1'],
  ])('links JSON/Markdown/YAML downloads for %s', async (entry, refKind, refId) => {
    renderCatalog(entry);
    await waitFor(() => expect(screen.getByLabelText('Export this slice')).toBeTruthy());
    for (const [label, format] of [['JSON', 'json'], ['Markdown', 'markdown'], ['YAML', 'yaml']]) {
      const link = screen.getByRole('link', { name: label, hidden: true });
      expect(link.getAttribute('href')).toBe(`/api/catalog/export?refKind=${refKind}&refId=${refId}&format=${format}`);
      expect(link.hasAttribute('download')).toBe(true);
    }
  });

  it('opens catalog type settings in a deep-linkable feature drawer', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    expect(screen.queryByRole('dialog', { name: 'Catalog settings' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Catalog settings' }));

    expect(await screen.findByRole('dialog', { name: 'Catalog settings' })).toBeTruthy();
    expect(screen.getByText(/Define custom ingredient types for the Catalog/i)).toBeTruthy();
    expect(screen.getByTestId('catalog-location').textContent).toBe('/catalog?settings=1');

    fireEvent.click(screen.getByRole('button', { name: 'Close Catalog settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Catalog settings' })).toBeNull());
    expect(screen.getByTestId('catalog-location').textContent).toBe('/catalog');
  });

  it('opens catalog type settings from the compatibility deep link', async () => {
    renderCatalog('/catalog?settings=1');
    expect(await screen.findByRole('dialog', { name: 'Catalog settings' })).toBeTruthy();
  });

  it('renders the fetched ingredient cards with snippet + count', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    expect(screen.getByText('Old Harbor')).toBeTruthy();
    expect(screen.getByText(/wiry figure in a long coat/i)).toBeTruthy();
    // Total count comes from stats.
    expect(screen.getByText(/2 ingredients/i)).toBeTruthy();
  });

  it('filters by type when a type chip is clicked', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /^Character/i }));
    await waitFor(() => {
      expect(listCatalogIngredients).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'character' }),
      );
    });
  });

  it('keeps category filters and source clear controls touch-friendly on coarse pointers', async () => {
    renderCatalog('/catalog?scrap=cat-scrap-1');
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    const allFilter = screen.getByRole('button', { name: /^All/i });
    const characterFilter = screen.getByRole('button', { name: /^Character/i });
    const clearSource = screen.getByRole('button', { name: 'Clear' });
    expect(allFilter.className).toContain('pointer-coarse:min-h-11');
    expect(characterFilter.className).toContain('pointer-coarse:min-h-11');
    expect(allFilter.className).toContain('sm:py-1.5');
    expect(characterFilter.className).toContain('sm:py-1.5');
    expect(clearSource.className).toContain('pointer-coarse:min-h-11');
    expect(clearSource.className).toContain('pointer-coarse:min-w-11');
  });

  it('debounces search input into the list fetch', async () => {
    vi.useFakeTimers();
    renderCatalog();
    // Drain the initial mount fetch.
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });

    fireEvent.change(screen.getByLabelText(/Search catalog/i), { target: { value: 'harbor' } });
    // Before the debounce window elapses, q hasn't been pushed yet.
    expect(listCatalogIngredients).not.toHaveBeenCalledWith(
      expect.objectContaining({ q: 'harbor' }),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(listCatalogIngredients).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: 'harbor' }),
    );
    vi.useRealTimers();
  });

  it('creates an ingredient and optimistically prepends it', async () => {
    createCatalogIngredient.mockResolvedValue({
      id: 'i-3', name: 'New Idea', type: 'idea', payload: { summary: 'spark' }, tags: [],
    });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /^New$/i }));
    fireEvent.change(screen.getByLabelText(/^Name$/i), { target: { value: 'New Idea' } });
    await screen.findByRole('option', { name: 'Echo Saints' });
    fireEvent.change(screen.getByLabelText(/Owning universe/), { target: { value: 'u-1' } });

    await act(async () => {
      fireEvent.submit(screen.getByLabelText(/^Name$/i).closest('form'));
    });

    expect(createCatalogIngredient).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New Idea' }),
      { silent: true },
    );
    await waitFor(() => expect(screen.getByText('New Idea')).toBeTruthy());
    // Assert the PREPEND contract (not just existence): the new card must
    // render before the pre-existing "Echo Saint" card in document order.
    const newEl = screen.getByText('New Idea');
    const echoEl = screen.getByText('Echo Saint');
    expect(newEl.compareDocumentPosition(echoEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toast.success).toHaveBeenCalled();
  });

  it('starts an unscoped create at the required universe and keeps the controls in tab order', async () => {
    const user = userEvent.setup();
    renderCatalog();
    await screen.findByText('Echo Saint');

    const openForm = screen.getByRole('button', { name: 'New' });
    openForm.focus();
    await user.keyboard('{Enter}');
    const universe = screen.getByLabelText(/Owning universe/);
    expect(universe).toHaveFocus();
    expect(universe).toHaveValue('');

    await screen.findByRole('option', { name: 'Echo Saints' });
    await user.selectOptions(universe, 'u-1');
    expect(universe).toHaveFocus();
    await user.tab();
    const babbleLink = screen.getByRole('link', { name: /Babble and Prune/ });
    expect(babbleLink).toHaveFocus();
    expect(babbleLink).toHaveAttribute('href', '/catalog/ingest?mode=babble');
    await user.tab();
    expect(screen.getByLabelText('Type', { exact: true })).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText('Name', { exact: true })).toHaveFocus();
  });

  it('keeps what was typed when the form is closed before it is created', async () => {
    const user = userEvent.setup();
    renderCatalog();
    await screen.findByText('Echo Saint');
    const toggle = screen.getByRole('button', { name: 'New' });
    await user.click(toggle);
    await user.type(screen.getByLabelText('Name', { exact: true }), 'Glass orchard');
    await user.click(toggle);
    expect(screen.queryByLabelText('Name', { exact: true })).toBeNull();
    await user.click(toggle);
    expect(screen.getByLabelText('Name', { exact: true })).toHaveValue('Glass orchard');
  });

  it('prefills the filtered universe, starts at the name, and immediately prepends the created ingredient', async () => {
    const user = userEvent.setup();
    const created = { id: 'i-3', name: 'New Character', type: 'character', payload: {}, tags: [] };
    createCatalogIngredient.mockResolvedValue(created);
    listCatalogIngredients.mockResolvedValue({ items: [sample[0]] });
    renderCatalog('/catalog?universe=u-1');
    await screen.findByText('Echo Saint');

    await user.click(screen.getByRole('button', { name: 'New' }));
    const name = screen.getByLabelText('Name', { exact: true });
    expect(name).toHaveFocus();
    await screen.findByRole('option', { name: 'Echo Saints' });
    expect(screen.getByLabelText(/Owning universe/)).toHaveValue('u-1');

    await user.type(name, created.name);
    await user.click(screen.getByRole('button', { name: 'Create', exact: true }));

    expect(createCatalogIngredient).toHaveBeenCalledWith(
      { name: created.name, type: 'character', payload: {}, tags: [], universeId: 'u-1' },
      { silent: true },
    );
    const newCard = await screen.findByText(created.name);
    expect(within(newCard.closest('li')).getByText('Universe: Echo Saints')).toBeInTheDocument();
    expect(newCard.compareDocumentPosition(screen.getByText('Echo Saint')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(listCatalogIngredients).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/catalog?universe=u-1', 'u-2'],
    ['/catalog?universe=u-1&series=s-1', 'u-1'],
    ['/catalog?scrap=scrap-1', 'u-1'],
  ])('keeps a nonmatching new ingredient out of %s', async (entry, universeId) => {
    const user = userEvent.setup();
    listUniverseNames.mockResolvedValue([{ id: 'u-1', name: 'Echo Saints' }, { id: 'u-2', name: 'Otherworld' }]);
    createCatalogIngredient.mockResolvedValue({ id: 'i-3', type: 'character', name: 'New Character', payload: {}, tags: [] });
    renderCatalog(entry);
    await screen.findByText('Echo Saint');

    await user.click(screen.getByRole('button', { name: 'New' }));
    await screen.findByRole('option', { name: 'Otherworld' });
    await user.selectOptions(screen.getByLabelText(/Owning universe/), universeId);
    await user.type(screen.getByLabelText('Name', { exact: true }), 'New Character');
    await user.click(screen.getByRole('button', { name: 'Create', exact: true }));

    expect(createCatalogIngredient).toHaveBeenCalledWith(expect.objectContaining({ universeId }), { silent: true });
    expect(toast.success).toHaveBeenCalled();
    expect(screen.queryByText('New Character')).not.toBeInTheDocument();
    expect(screen.getByText('Echo Saint')).toBeInTheDocument();
  });

  it('applies the current universe filter when creation finishes after a filter change', async () => {
    const user = userEvent.setup();
    const pendingCreate = Promise.withResolvers();
    createCatalogIngredient.mockReturnValue(pendingCreate.promise);
    listUniverseNames.mockResolvedValue([{ id: 'u-1', name: 'Echo Saints' }, { id: 'u-2', name: 'Otherworld' }]);
    getCatalogFacets.mockResolvedValue({
      ...sampleFacets,
      universes: [...sampleFacets.universes, { refId: 'u-2', name: 'Otherworld', count: 1 }],
    });
    listCatalogIngredients.mockImplementation(async ({ refId }) => ({
      items: refId === 'u-1' ? [sample[0]] : [sample[1]],
    }));
    renderCatalog('/catalog?universe=u-1');
    await screen.findByText('Echo Saint');

    await user.click(screen.getByRole('button', { name: 'New' }));
    await screen.findByRole('option', { name: 'Echo Saints' });
    await user.type(screen.getByLabelText('Name', { exact: true }), 'New Character');
    await user.click(screen.getByRole('button', { name: 'Create', exact: true }));
    await user.selectOptions(screen.getByLabelText('Universe', { exact: true }), 'u-2');
    await screen.findByText('Old Harbor');

    await act(() => pendingCreate.resolve({ id: 'i-3', type: 'character', name: 'New Character', payload: {}, tags: [] }));
    expect(toast.success).toHaveBeenCalled();
    expect(screen.queryByText('New Character')).not.toBeInTheDocument();
    expect(screen.getByText('Old Harbor')).toBeInTheDocument();
    expect(listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ refKind: 'universe', refId: 'u-2' }));
  });

  it('two-click-arms then deletes a card, removing it locally', async () => {
    deleteCatalogIngredient.mockResolvedValue({ success: true });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    // Arm: the per-card Delete button reveals the Delete/Cancel confirm.
    fireEvent.click(screen.getByLabelText(/Delete Echo Saint/i));
    const yesBtn = await screen.findByRole('button', { name: /^Delete$/i });

    await act(async () => { fireEvent.click(yesBtn); });

    await waitFor(() => expect(screen.queryByText('Echo Saint')).toBeNull());
    expect(screen.getByText('Old Harbor')).toBeTruthy();
    expect(deleteCatalogIngredient).toHaveBeenCalledWith('i-1', { silent: true });
  });

  it('offers Undo after a delete and brings the card back without blanking the grid', async () => {
    deleteCatalogIngredient.mockResolvedValue({ success: true });
    restoreCatalogIngredient.mockResolvedValue({ id: 'i-1' });
    listCatalogIngredients.mockResolvedValueOnce({ items: sample }).mockResolvedValue({ items: sample });
    renderCatalog();
    await screen.findByText('Echo Saint');
    fireEvent.click(screen.getByLabelText(/Delete Echo Saint/i));
    const yesBtn = await screen.findByRole('button', { name: /^Delete$/i });
    await act(async () => { fireEvent.click(yesBtn); });
    await waitFor(() => expect(screen.queryByText('Echo Saint')).toBeNull());

    render(toast.mock.calls.at(-1)[0]({ id: 'toast-1' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });

    expect(restoreCatalogIngredient).toHaveBeenCalledWith('i-1', { silent: true });
    expect(screen.getByText('Old Harbor')).toBeTruthy();
    expect(await screen.findByText('Echo Saint')).toBeTruthy();
  });

  it('lists recently deleted items from the URL and restores one', async () => {
    listDeletedCatalogIngredients
      .mockResolvedValueOnce({ items: [{ id: 'i-9', name: 'Lost Lamp', type: 'object', deletedAt: '2026-01-02T00:00:00.000Z' }], total: 1 })
      .mockResolvedValue({ items: [], total: 0 });
    restoreCatalogIngredient.mockResolvedValue({ id: 'i-9' });
    renderCatalog('/catalog?view=deleted');
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Restore Lost Lamp' })); });

    expect(restoreCatalogIngredient).toHaveBeenCalledWith('i-9', { silent: true });
    expect(await screen.findByText('No deleted items.')).toBeTruthy();
  });

  it('restores the row when delete fails', async () => {
    deleteCatalogIngredient.mockRejectedValue(new Error('nope'));
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByLabelText(/Delete Echo Saint/i));
    const yesBtn = await screen.findByRole('button', { name: /^Delete$/i });
    await act(async () => { fireEvent.click(yesBtn); });

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    // Optimistic removal is rolled back.
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
  });

  it('shows the empty state when the catalog has no ingredients', async () => {
    listCatalogIngredients.mockResolvedValue({ items: [] });
    getCatalogStats.mockResolvedValue({ total: 0, byType: {} });
    renderCatalog();
    await waitFor(() => expect(screen.getByText(/Your catalog is empty/i)).toBeTruthy());
  });

  it('shows a retryable first-page error and unknown counts until the reads recover', async () => {
    listCatalogIngredients.mockRejectedValueOnce(new Error('load failed'));
    getCatalogStats.mockRejectedValueOnce(new Error('stats failed'));
    getCatalogFacets.mockRejectedValueOnce(new Error('facets failed'));
    renderCatalog();

    expect((await screen.findByRole('alert')).textContent).toContain('load failed');
    expect(screen.queryByText(/Your catalog is empty/i)).toBeNull();
    expect(screen.getByText('— ingredients')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'All —' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Character.*—$/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Echo Saint')).toBeTruthy();
    expect(screen.getByText('2 ingredients')).toBeTruthy();
    expect(screen.getByText('Showing 2 of 2')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('removes stale cards and their bulk selection when a filter read fails', async () => {
    renderCatalog();
    await screen.findByText('Echo Saint');
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    expect(screen.getByText('1 selected')).toBeTruthy();
    listCatalogIngredients.mockRejectedValueOnce(new Error('filter failed'));

    fireEvent.click(screen.getByRole('button', { name: /^Character/i }));
    expect((await screen.findByRole('alert')).textContent).toContain('filter failed');
    expect(screen.queryByText('Echo Saint')).toBeNull();
    expect(screen.queryByLabelText('Select Echo Saint')).toBeNull();
    expect(screen.queryByText('1 selected')).toBeNull();
    expect(screen.queryByText('No ingredients match the current filter.')).toBeNull();
  });

  it('keeps the loaded cards and pagination when Load more fails', async () => {
    const firstPage = Array.from({ length: 60 }, (_, i) => ({
      ...sample[0], id: `page-${i}`, name: `Ingredient ${i}`,
    }));
    listCatalogIngredients.mockResolvedValueOnce({ items: firstPage })
      .mockRejectedValueOnce(new Error('page failed'));
    renderCatalog();
    await screen.findByText('Ingredient 59');

    const loadMore = screen.getByRole('button', { name: 'Load more' });
    await act(async () => { fireEvent.click(loadMore); });
    expect(toast.error).toHaveBeenCalledWith('page failed');
    expect(screen.getByText('Ingredient 0')).toBeTruthy();
    expect(screen.getByText('Ingredient 59')).toBeTruthy();
    expect(loadMore.disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('syncs from universes and reloads the list when items were promoted', async () => {
    rerunCatalogMigration.mockResolvedValue({ stats: { promoted: 3 } });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    const callsBefore = listCatalogIngredients.mock.calls.length;

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Sync from Universes/i }));
    });

    expect(rerunCatalogMigration).toHaveBeenCalledWith(
      expect.objectContaining({ force: true, silent: true }),
    );
    // A non-zero promote count reloads the list + stats so new items appear.
    await waitFor(() => expect(listCatalogIngredients.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Synced 3 canon items/i));
  });

  it('reports an up-to-date catalog without reloading when nothing was promoted', async () => {
    rerunCatalogMigration.mockResolvedValue({ stats: { promoted: 0 } });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    const callsBefore = listCatalogIngredients.mock.calls.length;

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Sync from Universes/i }));
    });

    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/already up to date/i));
    expect(listCatalogIngredients.mock.calls.length).toBe(callsBefore);
  });

  it('surfaces an error toast (not a success) when the sync reports errors', async () => {
    rerunCatalogMigration.mockResolvedValue({ stats: { promoted: 0, errors: 2 } });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Sync from Universes/i }));
    });

    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Sync hit 2 errors/i));
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringMatching(/up to date/i));
  });

  it('renders a card thumbnail when the ingredient has a thumbnail key', async () => {
    listCatalogIngredients.mockResolvedValue({
      items: [{ ...sample[0], thumbnailKey: 'hero.png' }],
    });
    renderCatalog();
    const img = await screen.findByAltText('Echo Saint');
    expect(img.getAttribute('src')).toBe('/data/image-thumbnails/hero.webp');
  });

  it('multi-selects ingredients and remixes them into Story Builder with a generic state payload', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    // No action bar until something is selected.
    expect(screen.queryByText(/selected$/i)).toBeNull();

    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByLabelText('Select Old Harbor'));
    await waitFor(() => expect(screen.getByText('2 selected')).toBeTruthy());

    // Open the Remix menu and choose Story Builder.
    fireEvent.click(screen.getByRole('button', { name: /Remix into/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Story Builder' }));

    expect(navigateMock).toHaveBeenCalledWith('/story-builder', {
      state: { remix: { ingredientIds: ['i-1', 'i-2'] } },
    });
  });

  it('toggling a selection checkbox does not navigate to the card detail', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    // Selection is a distinct gesture from opening the card — no navigation.
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('drops a deleted ingredient from the selection so the count stays honest', async () => {
    deleteCatalogIngredient.mockResolvedValue({ success: true });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByLabelText('Select Old Harbor'));
    expect(screen.getByText('2 selected')).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Delete Echo Saint/i));
    const yesBtn = await screen.findByRole('button', { name: /^Delete$/i });
    await act(async () => { fireEvent.click(yesBtn); });

    await waitFor(() => expect(screen.getByText('1 selected')).toBeTruthy());
  });

  it('renders a user-defined type as a filter chip from the merged registry', async () => {
    listCatalogTypes.mockResolvedValue({
      types: [{ id: 'faction', label: 'Faction', system: false, badgeColor: 'bg-gray-500/20 text-gray-300 border-gray-500/40', primaryContentKey: 'creed', primaryContentLabel: 'Creed', snippetFallbackKeys: ['creed'], fields: [] }],
    });
    renderCatalog();
    // The built-in chips render synchronously; the user chip appears after the
    // type-registry fetch resolves.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Faction/i })).toBeTruthy());
  });

  it('filters by universe via the dropdown, passing a ref filter to the list fetch', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.change(screen.getByLabelText(/^Universe$/i), { target: { value: 'u-1' } });
    await waitFor(() => {
      expect(listCatalogIngredients).toHaveBeenLastCalledWith(
        expect.objectContaining({ refKind: 'universe', refId: 'u-1' }),
      );
    });
  });

  it('filters to a source scrap via `?scrap=`, shows the filter banner, and clears it on demand (#7617)', async () => {
    renderCatalog('/catalog?scrap=cat-scrap-1');
    await waitFor(() => {
      expect(listCatalogIngredients).toHaveBeenLastCalledWith(
        expect.objectContaining({ scrapId: 'cat-scrap-1' }),
      );
    });
    expect(screen.getByText(/Filtered by source/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(screen.getByTestId('catalog-location').textContent).toBe('/catalog'));
    expect(screen.queryByText(/Filtered by source/)).toBeNull();
  });

  it('shows the source scrap title in the filter banner when it arrives via router state', async () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: '/catalog', search: '?scrap=cat-scrap-1', state: { scrapTitle: 'Notebook Page Three' } }]}>
        <Catalog />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('Notebook Page Three')).toBeTruthy());
  });

  it('paginates with "Load more", appending the next page at the right offset', async () => {
    const firstPage = Array.from({ length: 60 }, (_, i) => ({
      id: `p-${i}`, name: `Item ${i}`, type: 'idea', payload: {}, tags: [],
    }));
    listCatalogIngredients
      .mockResolvedValueOnce({ items: firstPage, nextOffset: 60 })
      .mockResolvedValueOnce({ items: [{ id: 'p-60', name: 'Item 60', type: 'idea', payload: {}, tags: [] }], nextOffset: 61 });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Item 0')).toBeTruthy());

    const loadMore = screen.getByRole('button', { name: /Load more/i });
    await act(async () => { fireEvent.click(loadMore); });

    expect(listCatalogIngredients).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 60 }),
    );
    await waitFor(() => expect(screen.getByText('Item 60')).toBeTruthy());
  });

  it('returns from an entry of the third page to that entry, and starts another filter at the top', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `e-${i}`, name: `Entry ${i}`, type: 'idea', payload: {}, tags: [] }));
    listCatalogIngredients.mockImplementation(({ limit, offset }) => Promise.resolve({ items: all.slice(offset, offset + limit), nextOffset: offset + limit }));
    const scrolledTo = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function record() { scrolledTo.push(this.dataset.ingredientId); });
    function EntryPage() {
      const { search } = useLocation();
      return <Link to={new URLSearchParams(search).get('returnTo')}>Back</Link>;
    }
    render(
      <MemoryRouter initialEntries={['/catalog?type=idea']}>
        <Routes>
          <Route path="/catalog" element={<Catalog />} />
          <Route path="*" element={<EntryPage />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>,
    );
    await screen.findByText('Entry 0');
    for (const last of ['Entry 119', 'Entry 179']) {
      fireEvent.click(screen.getByRole('button', { name: /Load more/i }));
      await screen.findByText(last);
    }
    await waitFor(() => expect(screen.getByTestId('catalog-location')).toHaveTextContent('loaded=180'));
    expect(scrolledTo).toEqual([]);

    fireEvent.click(screen.getByText('Entry 150'));
    listCatalogIngredients.mockClear();
    fireEvent.click(await screen.findByRole('link', { name: 'Back' }));
    await screen.findByText('Entry 150');
    expect(listCatalogIngredients.mock.calls.map(([{ limit, offset }]) => [offset, limit])).toEqual([[0, 180]]);
    expect(scrolledTo).toEqual(['e-150']);
    await waitFor(() => expect(screen.getByTestId('catalog-location')).toHaveTextContent('/catalog?type=idea&loaded=180'));

    listCatalogIngredients.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^All/ }));
    await waitFor(() => expect(listCatalogIngredients).toHaveBeenCalled());
    expect(listCatalogIngredients.mock.calls.map(([{ limit, offset }]) => [offset, limit])).toEqual([[0, 60]]);
    await waitFor(() => expect(screen.getByTestId('catalog-location').textContent).toBe('/catalog'));
  });

  it('drops a stale Load more page when filters change mid-flight', async () => {
    const firstPage = Array.from({ length: 60 }, (_, i) => ({
      id: `pg-${i}`, name: `Page ${i}`, type: 'idea', payload: {}, tags: [],
    }));
    let resolveStale;
    const stalePromise = new Promise((r) => { resolveStale = r; });
    listCatalogIngredients.mockImplementation((params = {}) => {
      if (params.offset === 60 && !params.type) return stalePromise;          // the in-flight loadMore
      if (params.type === 'character') {
        return Promise.resolve({ items: [{ id: 'flt', name: 'Filtered Only', type: 'character', payload: {}, tags: [] }], nextOffset: 1 });
      }
      return Promise.resolve({ items: firstPage, nextOffset: 60 });           // initial full page
    });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Page 0')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));      // offset 60 → pending
    fireEvent.click(screen.getByRole('button', { name: /^Character/i }));     // filter changes mid-flight
    await waitFor(() => expect(screen.getByText('Filtered Only')).toBeTruthy());

    await act(async () => {
      resolveStale({ items: [{ id: 'stale', name: 'Stale Page Item', type: 'idea', payload: {}, tags: [] }], nextOffset: 61 });
    });
    // The stale page must NOT leak into the now-character-filtered grid.
    expect(screen.queryByText('Stale Page Item')).toBeNull();
    expect(screen.getByText('Filtered Only')).toBeTruthy();
  });

  it('offers a Retry when the Albums view cannot load its facets', async () => {
    getCatalogFacets.mockRejectedValueOnce(new Error('facets unavailable'));
    renderCatalog('/catalog?view=albums');

    expect(screen.getByRole('status', { name: 'Loading albums' }).getAttribute('aria-busy')).toBe('true');
    expect((await screen.findByRole('alert')).textContent).toContain('facets unavailable');
    expect(screen.queryByText(/No albums yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Unsorted / Raw')).toBeTruthy();
  });

  it('switches to the Albums view and lazy-loads the Raw album', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /^Albums$/i }));
    // Raw album is pinned + default-expanded → it fetches the unlinked set, and
    // the live universe album header shows from /facets.
    await waitFor(() => expect(screen.getByText('Unsorted / Raw')).toBeTruthy());
    expect(screen.getByText('Echo Saints')).toBeTruthy();
    await waitFor(() => {
      expect(listCatalogIngredients).toHaveBeenCalledWith(
        expect.objectContaining({ unlinked: true }),
      );
    });
  });

  it('paginates an album past one page with its own Load more', async () => {
    const rawPage = Array.from({ length: 60 }, (_, i) => ({
      id: `raw-${i}`, name: `Raw ${i}`, type: 'idea', payload: {}, tags: [],
    }));
    // Grid loads return the default sample; the Raw album (unlinked) gets a full
    // first page then a short second page.
    listCatalogIngredients.mockImplementation((params = {}) => {
      if (params.unlinked && params.offset === 0) return Promise.resolve({ items: rawPage, nextOffset: 60 });
      if (params.unlinked && params.offset === 60) return Promise.resolve({ items: [{ id: 'raw-60', name: 'Raw 60', type: 'idea', payload: {}, tags: [] }], nextOffset: 61 });
      return Promise.resolve({ items: sample, nextOffset: sample.length });
    });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /^Albums$/i }));
    await waitFor(() => expect(screen.getByText('Raw 0')).toBeTruthy());

    const loadMore = await screen.findByRole('button', { name: /Load more/i });
    await act(async () => { fireEvent.click(loadMore); });

    expect(listCatalogIngredients).toHaveBeenCalledWith(
      expect.objectContaining({ unlinked: true, offset: 60 }),
    );
    await waitFor(() => expect(screen.getByText('Raw 60')).toBeTruthy());
  });

  it('bulk-places the selection into a universe with type-derived roles', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByLabelText('Select Old Harbor'));
    expect(screen.getByText('2 selected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Add to universe\/series/i }));
    // The menu lazy-loads the full universe/series lists; wait for it to populate.
    const item = await screen.findByRole('button', { name: 'Echo Saints' });
    await act(async () => { fireEvent.click(item); });

    // Universe membership uses the canonical bible role vocabulary.
    expect(linkCatalogIngredient).toHaveBeenCalledWith(
      'i-1', { refKind: 'universe', refId: 'u-1', role: 'canon-character' }, { silent: true },
    );
    expect(linkCatalogIngredient).toHaveBeenCalledWith(
      'i-2', { refKind: 'universe', refId: 'u-1', role: 'canon-place' }, { silent: true },
    );
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Added 2 ingredients to Echo Saints/i));
  });

  it.each([
    ['Remix into…', 'list', 'Remix targets'],
    ['Set owning universe…', 'group', 'Set owning universe'],
    ['Add to universe/series…', 'group', 'Add to universe or series'],
  ])('toggles and dismisses %s and restores focus to its trigger', async (name, role, panelName) => {
    const user = userEvent.setup();
    renderCatalog();
    await user.click(await screen.findByLabelText('Select Echo Saint'));
    const trigger = screen.getByRole('button', { name });
    const getPanel = () => screen.queryByRole(role, { name: panelName });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger.parentElement).toContainElement(getPanel());
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(getPanel()).toBeNull();

    await user.click(trigger);
    const action = await within(getPanel()).findAllByRole('button');
    await user.tab();
    expect(action[0]).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(getPanel()).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    await user.click(getPanel());
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByText('1 selected'));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(getPanel()).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('switches placement modes and only shows the empty series notice for membership', async () => {
    const user = userEvent.setup();
    listPipelineSeriesNames.mockResolvedValue([]);
    renderCatalog();
    await user.click(await screen.findByLabelText('Select Echo Saint'));
    const membership = screen.getByRole('button', { name: 'Add to universe/series…' });
    const owner = screen.getByRole('button', { name: 'Set owning universe…' });

    await user.click(membership);
    expect(await screen.findByText('No series yet.')).toBeInTheDocument();
    await user.click(owner);
    expect(owner).toHaveAttribute('aria-expanded', 'true');
    expect(membership).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/series yet|Loading series/)).toBeNull();
    expect(await within(screen.getByRole('group', { name: 'Set owning universe' })).findByRole('button', { name: 'Echo Saints' })).toBeInTheDocument();

    await user.click(membership);
    expect(membership).toHaveAttribute('aria-expanded', 'true');
    expect(owner).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByText('No series yet.')).toBeInTheDocument();
  });

  it('shows and retries universe and series target read errors in the add menu', async () => {
    listUniverseNames.mockRejectedValueOnce(new Error('universe offline')).mockResolvedValueOnce([]);
    listPipelineSeriesNames.mockRejectedValueOnce(new Error('series offline')).mockResolvedValueOnce([]);
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByRole('button', { name: /Add to universe\/series/i }));

    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(screen.queryByText('No universes or series yet.')).toBeNull();
    fireEvent.click(within(screen.getByText(/Could not load universes/).closest('[role="alert"]')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not load universes/)).toBeNull());
    fireEvent.click(within(screen.getByText(/Could not load series/).closest('[role="alert"]')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await screen.findByText('No universes or series yet.')).toBeInTheDocument();
  });

  it('scopes the Albums view to a single album when a universe is selected', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^Albums$/i }));
    await waitFor(() => expect(screen.getByText('Unsorted / Raw')).toBeTruthy());

    fireEvent.change(screen.getByLabelText(/^Universe$/i), { target: { value: 'u-1' } });
    // Raw/Orphaned/other albums collapse to just the selected universe's album.
    await waitFor(() => expect(screen.queryByText('Unsorted / Raw')).toBeNull());
    expect(screen.getByText('Echo Saints')).toBeTruthy();
  });

  it('shows an inline error + Retry (no retry loop) when an album load fails', async () => {
    listCatalogIngredients.mockImplementation((params = {}) => {
      if (params.unlinked) return Promise.reject(new Error('boom'));
      return Promise.resolve({ items: sample, nextOffset: sample.length });
    });
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^Albums$/i }));

    // The default-expanded Raw album fails → inline error + Retry, not a loop.
    expect(await screen.findByRole('button', { name: /^Retry$/i })).toBeTruthy();
    const unlinkedCalls = () => listCatalogIngredients.mock.calls.filter(([p]) => p?.unlinked).length;
    const before = unlinkedCalls();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(unlinkedCalls()).toBe(before); // bounded — no tight retry loop
  });

  it('lists empty (link-less) universes in the Add-to menu so they can be seeded', async () => {
    // A brand-new universe with zero catalog links is absent from /facets but
    // must still be a valid placement target.
    listUniverseNames.mockResolvedValue([
      { id: 'u-1', name: 'Echo Saints' },
      { id: 'u-empty', name: 'Fresh Empty Universe' },
    ]);
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByRole('button', { name: /Add to universe\/series/i }));

    expect(await screen.findByRole('button', { name: 'Fresh Empty Universe' })).toBeTruthy();
  });

  // These buttons hide the tail of their label on a narrow viewport, so the full
  // wording has to live in aria-label or the accessible name silently shortens
  // with the screen. jsdom applies no CSS, so the existing name-based queries
  // elsewhere in this file would still pass with the aria-label deleted — only
  // an explicit attribute assertion catches that. The paired textContent check
  // holds the visible text to a prefix of the name (WCAG 2.5.3 label-in-name).
  it('keeps the full accessible name on buttons whose visible label shortens on a narrow viewport', async () => {
    renderCatalog();
    await waitFor(() => expect(screen.getByText('Echo Saint')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));

    for (const [visiblePrefix, fullName] of [
      ['Sync', 'Sync from Universes'],
      ['Remix', 'Remix into…'],
      ['Add', 'Add to universe/series…'],
    ]) {
      const btn = screen.getByRole('button', { name: fullName });
      expect(btn.getAttribute('aria-label')).toBe(fullName);
      expect(btn.textContent.startsWith(visiblePrefix)).toBe(true);
    }
  });

  it('renders section navigation tabs linking to Catalog, Casting, Environments, and Objects', async () => {
    renderCatalog();
    await act(async () => {});
    expect(screen.getByRole('tab', { name: 'Catalog' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Casting' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: 'Environments' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: 'Objects' })).toHaveAttribute('aria-selected', 'false');
  });
});

describe('Catalog sorting and bulk tags', () => {
  it('orders the list from the sort menu and keeps the choice in the address', async () => {
    renderCatalog('/catalog?loaded=120');
    await screen.findByText('Echo Saint');
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'name' } });
    await waitFor(() => expect(listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'name', offset: 0 })));
    expect(screen.getByTestId('catalog-location')).toHaveTextContent('/catalog?sort=name');
  });

  it('tags the selection in one call, then re-reads the list in place', async () => {
    tagCatalogIngredients.mockResolvedValue({
      updated: [{ id: 'i-2', tags: ['noir'] }], unchanged: 1, skipped: { readOnly: 1, full: 0, missing: 0 },
    });
    renderCatalog();
    await screen.findByText('Echo Saint');
    fireEvent.click(screen.getByLabelText('Select Echo Saint'));
    fireEvent.click(screen.getByLabelText('Select Old Harbor'));
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    fireEvent.change(screen.getByLabelText('Tag to add'), { target: { value: ' noir ' } });
    const reads = listCatalogIngredients.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Added "noir" to 1 item · 1 item needed no change · skipped 1 item that is read-only'));
    expect(tagCatalogIngredients).toHaveBeenCalledWith({ ids: ['i-1', 'i-2'], tag: 'noir', action: 'add' }, { silent: true });
    await waitFor(() => expect(listCatalogIngredients.mock.calls.length).toBeGreaterThan(reads));

    fireEvent.click(screen.getByRole('button', { name: 'Remove tag' }));
    expect(within(screen.getByRole('group', { name: 'Remove tag' })).getByRole('button', { name: 'noir' })).toBeInTheDocument();
  });

  it('shows a change made elsewhere without a reload', async () => {
    renderCatalog();
    await screen.findByText('Echo Saint');
    listCatalogIngredients.mockResolvedValue({ items: [{ ...sample[0], name: 'Renamed Saint' }] });
    await act(async () => socketEvents.get('catalog:primitive-changed')({ ingredientId: 'i-1' }));
    expect(await screen.findByText('Renamed Saint')).toBeInTheDocument();
  });
});
