import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiCatalog', () => ({
  listCatalogIngredients: vi.fn(),
  listCatalogIngredientsForRef: vi.fn(),
}));
vi.mock('../services/apiCatalogTypes', () => ({
  listCatalogTypes: vi.fn(async () => ({
    types: [{ id: 'vehicle', label: 'Vehicle', system: false, fields: [{ key: 'description', kind: 'longtext' }] }],
  })),
}));

import IngredientPicker from './IngredientPicker';
import { listCatalogIngredients, listCatalogIngredientsForRef } from '../services/apiCatalog';

const sample = [
  { id: 'i-1', name: 'Ada Lovelace', type: 'character', payload: { description: 'Mathematician, programmer, dreamer.' }, tags: ['historical'] },
  { id: 'i-2', name: 'Babbage Hall', type: 'place', payload: { description: 'A drafty workshop full of brass.' } },
];

const renderPicker = (props = {}) => render(
  <MemoryRouter>
    <IngredientPicker open onClose={() => {}} onSelect={() => {}} {...props} />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  listCatalogIngredients.mockResolvedValue({ items: sample });
});

describe('IngredientPicker', () => {
  it('does not fetch or render its chrome while closed', () => {
    render(
      <MemoryRouter>
        <IngredientPicker open={false} onClose={() => {}} onSelect={() => {}} />
      </MemoryRouter>,
    );
    expect(listCatalogIngredients).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: /Pick an ingredient/i })).toBeNull();
  });

  it('fetches and renders the ingredient rows when open', async () => {
    renderPicker();
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());
    expect(screen.getByText('Babbage Hall')).toBeTruthy();
    expect(screen.getByText(/Mathematician, programmer/i)).toBeTruthy();
    // The first fetch goes out with no query and silent mode.
    expect(listCatalogIngredients).toHaveBeenCalledWith(
      expect.objectContaining({ q: undefined, limit: 50, silent: true }),
    );
  });

  it('scopes the fetch to the supplied type and labels the heading', async () => {
    renderPicker({ type: 'character' });
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());
    expect(listCatalogIngredients).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'character' }),
    );
    expect(screen.getByText('(character)')).toBeTruthy();
  });

  it('lists the preferred universe first, including entries the search page has not reached', async () => {
    const inUniverse = { id: 'i-9', name: 'Zed in the Glass City', type: 'character', payload: {} };
    listCatalogIngredientsForRef.mockResolvedValue([{ ingredient: inUniverse, role: 'owner' }]);
    listCatalogIngredients.mockResolvedValue({ items: [...sample, { id: 'i-3', name: 'Cora', type: 'character', payload: {}, owningUniverse: { id: 'uni-1', name: 'Glass City' } }] });
    renderPicker({ preferUniverseId: 'uni-1' });
    await waitFor(() => expect(screen.getByText('Zed in the Glass City')).toBeTruthy());
    expect(listCatalogIngredientsForRef).toHaveBeenCalledWith('universe', 'uni-1', { view: 'summary', silent: true });
    const names = screen.getAllByRole('listitem').map((row) => row.querySelector('.truncate')?.textContent);
    expect(names).toEqual(['Cora', 'Zed in the Glass City', 'Ada Lovelace', 'Babbage Hall']);
    expect(screen.getAllByText('In the linked universe')).toHaveLength(2);
  });

  it('keeps a linked universe entry that matches the search by alias or tag only', async () => {
    const byAlias = { id: 'i-8', name: 'Gray Warden', type: 'character', payload: { aliases: ['Noir Keeper'] } };
    const byTag = { id: 'i-9', name: 'Zed', type: 'character', payload: {}, tags: ['noir'] };
    listCatalogIngredientsForRef.mockResolvedValue([{ ingredient: byAlias }, { ingredient: byTag }]);
    listCatalogIngredients.mockImplementation(async ({ q }) => ({ items: q ? [] : sample }));
    renderPicker({ preferUniverseId: 'uni-1' });
    await screen.findByText('Zed');
    fireEvent.change(screen.getByLabelText('Search ingredients'), { target: { value: 'noir' } });
    await waitFor(() => expect(screen.queryByText('Ada Lovelace')).toBeNull());
    expect(screen.getByText('Gray Warden')).toBeTruthy();
    expect(screen.getByText('Zed')).toBeTruthy();
  });

  it('keeps plain alphabetical order and reads no universe without a preference', async () => {
    renderPicker();
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());
    expect(listCatalogIngredientsForRef).not.toHaveBeenCalled();
    expect(screen.queryByText('In the linked universe')).toBeNull();
  });

  it('shows only the thumbnail of a row picture, and none without a picture', async () => {
    listCatalogIngredients.mockResolvedValue({ items: [{ ...sample[0], thumbnailKey: 'ada.png' }, sample[1]] });
    renderPicker();
    await screen.findByText('Ada Lovelace');
    const pictures = [...document.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(pictures).toEqual(['/data/image-thumbnails/ada.webp']);
  });

  it('filters by a type of this install', async () => {
    renderPicker();
    await screen.findByRole('option', { name: 'Vehicle' });
    fireEvent.change(screen.getByLabelText('Filter ingredients by type'), { target: { value: 'vehicle' } });
    await waitFor(() => expect(listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'vehicle' })));
  });

  it('offers only the allowed types, in the search, the filter and the universe rows', async () => {
    listCatalogIngredientsForRef.mockResolvedValue([
      { ingredient: { id: 'i-8', name: 'Spare idea', type: 'idea', payload: {} } },
      { ingredient: { id: 'i-9', name: 'Zed', type: 'object', payload: {} } },
    ]);
    renderPicker({ types: ['character', 'place', 'object'], preferUniverseId: 'uni-1' });
    await screen.findByText('Zed');
    expect(screen.queryByText('Spare idea')).toBeNull();
    expect(listCatalogIngredients).toHaveBeenCalledWith(expect.objectContaining({ types: ['character', 'place', 'object'] }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All types', 'Character', 'Place', 'Object']);
  });

  it('hides ingredients listed in excludeIds', async () => {
    renderPicker({ excludeIds: ['i-1'] });
    await waitFor(() => expect(screen.getByText('Babbage Hall')).toBeTruthy());
    expect(screen.queryByText('Ada Lovelace')).toBeNull();
  });

  it('single-select fires onSelect with the row then closes', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    renderPicker({ onSelect, onClose });
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());

    fireEvent.click(screen.getByText('Ada Lovelace'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'i-1' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('multi-select collects checked rows and fires onSelect with an array', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    renderPicker({ multi: true, onSelect, onClose });
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());

    fireEvent.click(screen.getByLabelText(/Select Ada Lovelace/i));
    fireEvent.click(screen.getByLabelText(/Select Babbage Hall/i));
    expect(screen.getByText('2 selected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Add Selected/i }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 'i-1' }),
        expect.objectContaining({ id: 'i-2' }),
      ]),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('toggles once from the row and from Space with one checkbox tab stop per row', async () => {
    const user = userEvent.setup();
    renderPicker({ multi: true });

    const ada = await screen.findByRole('checkbox', { name: 'Select Ada Lovelace' });
    const babbage = screen.getByRole('checkbox', { name: 'Select Babbage Hall' });
    const inspectAda = screen.getByRole('link', { name: 'Inspect Ada Lovelace ownership, usages and forks' });

    screen.getByRole('searchbox', { name: 'Search ingredients' }).focus();
    await user.tab();
    expect(screen.getByRole('combobox', { name: 'Filter ingredients by type' })).toHaveFocus();
    await user.tab();
    expect(ada).toHaveFocus();
    await user.keyboard('[Space]');
    expect(ada).toBeChecked();
    expect(screen.getByText('1 selected')).toBeTruthy();

    await user.tab();
    expect(inspectAda).toHaveFocus();
    await user.tab();
    expect(babbage).toHaveFocus();

    await user.click(screen.getByText('historical'));
    expect(ada).not.toBeChecked();
    expect(screen.getByText('0 selected')).toBeTruthy();
  });

  it('keeps picks from earlier searches, and a chip removes one and frees its slot', async () => {
    const found = {
      '': [sample[0]],
      babbage: [sample[1]],
      cora: [{ id: 'i-3', name: 'Cora', type: 'character', payload: {} }],
    };
    listCatalogIngredients.mockImplementation(({ q }) => Promise.resolve({ items: found[q || ''] }));
    const onSelect = vi.fn();
    renderPicker({ multi: true, maxSelected: 2, onSelect });
    const search = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search ingredients' }), { target: { value } });

    fireEvent.click(await screen.findByLabelText('Select Ada Lovelace'));
    search('babbage');
    fireEvent.click(await screen.findByLabelText('Select Babbage Hall'));
    search('cora');
    const cora = await screen.findByLabelText('Select Cora');
    expect(cora).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Ada Lovelace' }));
    expect(screen.getByText('1 selected of up to 2')).toBeTruthy();
    expect(cora).toBeEnabled();

    // Nothing in the current results is ticked; the earlier pick is still added.
    fireEvent.click(screen.getByRole('button', { name: 'Add Selected' }));
    expect(onSelect).toHaveBeenCalledWith([sample[1]]);
  });

  it('adds picks from both sides of a search', async () => {
    listCatalogIngredients.mockImplementation(({ q }) => Promise.resolve({ items: [sample[q ? 1 : 0]] }));
    const onSelect = vi.fn();
    renderPicker({ multi: true, onSelect });
    fireEvent.click(await screen.findByLabelText('Select Ada Lovelace'));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search ingredients' }), { target: { value: 'babbage' } });
    fireEvent.click(await screen.findByLabelText('Select Babbage Hall'));
    fireEvent.click(screen.getByRole('button', { name: 'Add Selected' }));
    expect(onSelect).toHaveBeenCalledWith(sample);
  });

  it('loads later pages and retains selected rows when a page fails and is retried', async () => {
    const first = Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}`, name: `Item ${i}`, type: 'object', payload: {} }));
    listCatalogIngredients.mockImplementation(({ offset }) => {
      if (!offset) return Promise.resolve({ items: first, nextOffset: 50 });
      return Promise.reject(new Error('later page unavailable'));
    });
    const onSelect = vi.fn();
    renderPicker({ multi: true, onSelect });
    fireEvent.click(await screen.findByLabelText('Select Item 0'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more ingredients' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('later page unavailable');
    expect(screen.getByLabelText('Select Item 0')).toBeChecked();
    listCatalogIngredients.mockResolvedValue({ items: [{ id: 'item-50', name: 'Older item', type: 'object', payload: {} }], nextOffset: 51 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    fireEvent.click(await screen.findByLabelText('Select Older item'));
    fireEvent.click(screen.getByRole('button', { name: 'Add Selected' }));
    expect(onSelect).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ id: 'item-0' }), expect.objectContaining({ id: 'item-50' }),
    ]));
  });

  it('renders the empty state with a link to the catalog when nothing matches', async () => {
    listCatalogIngredients.mockResolvedValue({ items: [] });
    renderPicker();
    await waitFor(() => expect(screen.getByText(/No matching ingredients/i)).toBeTruthy());
    expect(screen.getByRole('link', { name: /Create new in Catalog/i })).toBeTruthy();
  });

  it('shows a load error with Retry instead of the empty-catalog copy when the fetch rejects', async () => {
    listCatalogIngredients.mockRejectedValueOnce(new Error('catalog 500'));
    renderPicker();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load ingredients — catalog 500');
    expect(screen.queryByText(/No matching ingredients/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /Create new in Catalog/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('disables Add Selected until at least one row is checked', async () => {
    renderPicker({ multi: true });
    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeTruthy());
    const addBtn = screen.getByRole('button', { name: /Add Selected/i });
    expect(addBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Select Ada Lovelace/i));
    await act(async () => {}); // flush state
    expect(addBtn.disabled).toBe(false);
  });
});
