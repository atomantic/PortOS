/**
 * Board game studio page — index/create, path-based tabs, and the writer's curate-then-add contract.
 *
 * The writer must never save a proposal the designer unticked: only the kept
 * proposals reach the create route.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const baseGame = {
  id: 'tabletop-1',
  name: 'Harbor Lights',
  pitch: 'Guide ships home',
  theme: '',
  artStyle: '',
  players: { min: 2, max: 4 },
  playTimeMinutes: 45,
  minAge: 10,
  writerLlm: null,
  components: [
    { id: 'cmp-1', kind: 'card', name: 'Storm Surge', group: 'Event deck', quantity: 3, text: 'Move back 2.', notes: '', prompt: 'a wave', size: null, status: 'approved', imageRefs: [], primaryImageRef: null, render: null },
  ],
  rulebook: [{ id: 'sec-1', title: 'Setup', body: 'Place the board.', status: 'draft' }],
  writerHistory: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

vi.mock('../services/apiTabletop.js', () => ({
  listTabletopGames: vi.fn(async () => [baseGame]),
  getTabletopGame: vi.fn(async () => baseGame),
  createTabletopGame: vi.fn(async () => ({ ...baseGame, id: 'tabletop-new' })),
  updateTabletopGame: vi.fn(),
  deleteTabletopGame: vi.fn(),
  addTabletopComponents: vi.fn(),
  updateTabletopComponent: vi.fn(),
  deleteTabletopComponent: vi.fn(),
  addTabletopSections: vi.fn(async (_id, sections) => ({
    ...baseGame,
    rulebook: [...baseGame.rulebook, ...sections.map((s, i) => ({ ...s, id: `sec-new-${i}`, body: s.body || '' }))],
  })),
  updateTabletopSection: vi.fn(),
  deleteTabletopSection: vi.fn(),
  setTabletopRules: vi.fn(async (_id, rules) => ({ ...baseGame, rules })),
  importTabletopDeck: vi.fn(async () => ({ game: { ...baseGame, id: 'tabletop-new' }, added: 55, updated: 0, source: 'Playing cards roster' })),
  downloadTabletopPrintPdf: vi.fn(async () => ({ blob: new Blob(['%PDF-1.7']), filename: 'harbor-lights-print.pdf' })),
  renderTabletopComponents: vi.fn(),
  previewTabletopWriter: vi.fn(),
  runTabletopWriter: vi.fn(async () => ({
    sections: [
      { title: 'Turn order', body: 'Clockwise.', status: 'draft' },
      { title: 'Scoring', body: 'Most ships wins.', status: 'draft' },
    ],
    sentPrompt: 'full prompt',
    promptAdditions: [{ id: 'tabletop-game-context', label: 'Game context', text: 'ctx' }],
    llm: { providerId: 'provider-a', model: 'model-a' },
  })),
}));

vi.mock('../services/apiMediaJobs.js', () => ({
  getMediaJob: vi.fn(async () => ({ status: 'running' })),
}));

vi.mock('../services/apiDecks.js', () => ({
  listDeckNames: vi.fn(async () => [{ id: 'deck-1', name: 'Night Deck' }]),
}));
vi.mock('../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../components/decks/DeckLlmPinPicker', () => ({ default: () => null }));
vi.mock('../hooks/useImageRenderSettings', () => ({ default: () => ({ imageCfg: { mode: 'local' }, backends: [] }) }));
vi.mock('../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}), refreshMediaUsages: async () => {} }));
vi.mock('../services/apiImageVideo', async (importOriginal) => ({
  ...(await importOriginal()),
  getGalleryImages: vi.fn(async () => []),
  listImageVariants: vi.fn(async () => ({ items: [] })),
}));

const failures = vi.hoisted(() => ({ newMatch: null, bot: null }));
const simulationStarted = vi.hoisted(() => vi.fn());
vi.mock('../lib/tabletop.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createTabletopEngine: (...args) => {
      const engine = actual.createTabletopEngine(...args);
      return {
        ...engine,
        newMatch: (options) => {
          if (failures.newMatch) throw new Error(failures.newMatch);
          return engine.newMatch(options);
        },
      };
    },
    createTabletopSimulation: (...args) => {
      simulationStarted();
      return actual.createTabletopSimulation(...args);
    },
    chooseTabletopMove: (...args) => {
      if (failures.bot) throw new Error(failures.bot);
      return actual.chooseTabletopMove(...args);
    },
  };
});

import * as api from '../services/apiTabletop.js';
import socket from '../services/socket';
import { listDeckNames } from '../services/apiDecks.js';
import { downloadBlob } from '../lib/downloadBlob';
import { starterTabletopRules } from '../lib/tabletop.js';
import { playerRange } from '../components/tabletop/TabletopPlayPanel.jsx';
import Tabletop from './Tabletop.jsx';

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/tabletop" element={<Tabletop />} />
      <Route path="/tabletop/:id" element={<Tabletop />} />
      <Route path="/tabletop/:id/:tab" element={<Tabletop />} />
    </Routes>
  </MemoryRouter>,
);

// A panel mounts only after the game read, so `findBy*` can return before its effects run: a socket
// event sent then finds no listener (#28270). Mounting inside async act runs them first.
const renderSettledAt = (path) => act(async () => { renderAt(path); });

describe('Tabletop page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.assign(failures, { newMatch: null, bot: null });
    socket.removeAllListeners();
  });

  it('shows art filed by a render this page did not start, and ignores other games', async () => {
    renderAt('/tabletop/tabletop-1/components');
    expect(await screen.findByRole('button', { name: 'Render missing art (1)' })).toBeInTheDocument();
    expect(screen.getByText(/1 component \(3 pieces\)/)).toBeInTheDocument();
    const rendered = { ...baseGame, components: [{ ...baseGame.components[0], imageRefs: ['job-a.png'], primaryImageRef: 'job-a.png', render: { jobId: 'job-a', status: 'completed' } }] };
    api.getTabletopGame.mockResolvedValueOnce(rendered);

    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-other' }); });
    expect(api.getTabletopGame).toHaveBeenCalledTimes(1);

    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });
    expect(await screen.findByText(/1 with art/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render missing art (0)' })).toBeInTheDocument();
    expect(api.getTabletopGame).toHaveBeenCalledTimes(2);
  });

  it('keeps an unsaved draft mounted when an event refresh fails', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    fireEvent.change(name, { target: { value: 'Unsaved harbor' } });
    api.getTabletopGame.mockRejectedValueOnce(new Error('Connection reset'));

    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });

    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Unsaved harbor');
    expect(api.getTabletopGame).toHaveBeenCalledTimes(2);
  });

  it('reconciles a newer event read when a local save response arrives late', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    const saved = { ...baseGame, name: 'Saved harbor' };
    const rendered = {
      ...saved,
      components: [{ ...saved.components[0], imageRefs: ['job-a.png'], primaryImageRef: 'job-a.png' }],
    };
    let finishSave;
    api.updateTabletopGame.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    fireEvent.change(name, { target: { value: saved.name } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    api.getTabletopGame.mockResolvedValueOnce(rendered).mockResolvedValueOnce(rendered);
    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });
    expect(await screen.findByText(/1 with art/)).toBeInTheDocument();

    await act(async () => { finishSave(saved); });

    expect(await screen.findByText(/1 with art/)).toBeInTheDocument();
    expect(api.getTabletopGame).toHaveBeenCalledTimes(3);
  });

  it.each(['tabletop:changed', 'connect'])('keeps the games grid loaded when %s refresh fails and retries', async (event) => {
    renderAt('/tabletop');
    expect(await screen.findByText('Harbor Lights')).toBeInTheDocument();
    api.listTabletopGames.mockRejectedValueOnce(new Error('Connection reset'));

    await act(async () => { socket.emit(event); });

    expect(await screen.findByText(/could not refresh your games/i)).toBeInTheDocument();
    expect(screen.getByText('Harbor Lights')).toBeInTheDocument();
    api.listTabletopGames.mockResolvedValueOnce([{ ...baseGame, name: 'Updated harbor' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Updated harbor')).toBeInTheDocument();
    expect(screen.queryByText(/could not refresh your games/i)).not.toBeInTheDocument();
  });

  it.each([
    ['overview', 'Name', 'New harbor'],
    ['components?component=cmp-1', 'Deck or set', 'New deck'],
    ['rulebook', 'Section text', 'New setup'],
    ['rules', 'Rules spec JSON', '{"draft":true}'],
  ])('protects the draft on %s during tab switches, route exits and reload', async (tab, label, value) => {
    renderAt(`/tabletop/tabletop-1/${tab}`);
    const field = await screen.findByLabelText(label);
    const original = field.value;
    fireEvent.change(field, { target: { value } });
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(field).toHaveValue(value);
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${tab.split('?')[0]}`, 'i') }));
    if (tab.startsWith('components')) fireEvent.click(await screen.findByRole('button', { name: /^Storm Surge/ }));
    const reopened = await screen.findByLabelText(label);
    expect(reopened).toHaveValue(original);

    fireEvent.change(reopened, { target: { value } });
    fireEvent.click(screen.getByRole('link', { name: 'All games' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Harbor Lights')).toBeInTheDocument();
    const cleanUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it('allows navigation after successfully saving a draft, including a parked exit', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    const field = await screen.findByLabelText('Name');
    fireEvent.change(field, { target: { value: 'Saved harbor' } });
    api.updateTabletopGame.mockResolvedValueOnce({ ...baseGame, name: 'Saved harbor' });
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    expect(await screen.findByRole('button', { name: 'Discard' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });

  it('keeps the Rulebook guard until every edited section has been saved', async () => {
    const game = {
      ...baseGame,
      rulebook: [...baseGame.rulebook, { id: 'sec-2', title: 'Turns', body: 'Clockwise.', status: 'draft' }],
    };
    api.getTabletopGame.mockResolvedValueOnce(game);
    renderAt('/tabletop/tabletop-1/rulebook');
    const [first, second] = await screen.findAllByLabelText('Section text');
    fireEvent.change(first, { target: { value: 'First draft' } });
    fireEvent.change(second, { target: { value: 'Second draft' } });
    const savedFirst = { ...game, rulebook: [{ ...game.rulebook[0], body: 'First draft' }, game.rulebook[1]] };
    api.updateTabletopSection.mockResolvedValueOnce(savedFirst);
    const [firstSave, secondSave] = screen.getAllByRole('button', { name: 'Save' });
    fireEvent.click(firstSave);
    await waitFor(() => expect(firstSave).toBeDisabled());
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    expect(await screen.findByRole('button', { name: 'Discard' })).toBeInTheDocument();
    api.updateTabletopSection.mockResolvedValueOnce({
      ...savedFirst, rulebook: [savedFirst.rulebook[0], { ...game.rulebook[1], body: 'Second draft' }],
    });
    fireEvent.click(secondSave);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });

  it('guards switching, closing and browser Back from a dirty component and leaves filters usable', async () => {
    api.getTabletopGame.mockResolvedValueOnce({
      ...baseGame,
      components: [baseGame.components[0], { ...baseGame.components[0], id: 'cmp-2', name: 'Tide Turn' }],
    });
    const route = '/tabletop/tabletop-1/components';
    const router = createMemoryRouter([
      { path: '/tabletop/:id/:tab', element: <Tabletop /> },
    ], { initialEntries: [route, `${route}?component=cmp-1`], initialIndex: 1 });
    render(<RouterProvider router={router} />);
    const first = await screen.findByRole('form', { name: 'Edit Storm Surge' });
    const deck = within(first).getByLabelText('Deck or set');
    fireEvent.change(deck, { target: { value: 'Dirty deck' } });
    fireEvent.click(screen.getByRole('button', { name: /^Cards/ }));
    expect(deck).toHaveValue('Dirty deck');
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Tide Turn/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(deck).toHaveValue('Dirty deck');
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(deck).toHaveValue('Dirty deck');

    // Back first reverses the filter, then closes the editor.
    await act(async () => { await router.navigate(-1); });
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    await act(async () => { await router.navigate(-1); });
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(deck).toHaveValue('Dirty deck');

    fireEvent.click(screen.getByRole('button', { name: /^Tide Turn/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('form', { name: 'Edit Tide Turn' })).toBeInTheDocument();
    expect(screen.getByLabelText('Deck or set')).toHaveValue('Event deck');
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Tide Turn' })).not.toBeInTheDocument());
  });

  it('lists games and creates a new one', async () => {
    renderAt('/tabletop');
    expect(await screen.findByText('Harbor Lights')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Tide Turners' } });
    fireEvent.click(screen.getByRole('button', { name: /create board game/i }));
    await waitFor(() => expect(api.createTabletopGame).toHaveBeenCalledWith({ name: 'Tide Turners', pitch: '', format: 'board' }, { silent: true }));
    expect(api.importTabletopDeck).not.toHaveBeenCalled();
  });

  it('renders completion counts from projected summary cards without full component or rulebook arrays', async () => {
    api.listTabletopGames.mockResolvedValueOnce([{
      id: 'tabletop-summary',
      name: 'Projected Harbor',
      format: 'card',
      pitch: 'Compact list card',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      completion: {
        components: 12,
        approved: 7,
        withArt: 5,
        pieces: 54,
        byKind: { board: 0, card: 12, piece: 0, token: 0, die: 0, box: 0, other: 0 },
        sections: 4,
        sectionsApproved: 2,
      },
    }]);
    renderAt('/tabletop');
    const card = (await screen.findByText('Projected Harbor')).closest('a');
    expect(within(card).getByText('Card game')).toBeInTheDocument();
    expect(within(card).getByText('Compact list card')).toBeInTheDocument();
    expect(within(card).getByText(/12 components · 7 approved · 4 rulebook sections · updated/)).toBeInTheDocument();
  });

  it('starts a card game from the standard 52 + 2 jokers deck or a deck from Decks', async () => {
    renderAt('/tabletop');
    await screen.findByText('Harbor Lights');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Moonlit Court' } });
    fireEvent.click(screen.getByLabelText('Card game'));
    const start = await screen.findByLabelText('Cards to start with');
    expect(await screen.findByRole('option', { name: 'From Decks: Night Deck' })).toBeInTheDocument();
    fireEvent.change(start, { target: { value: 'roster:playing' } });
    fireEvent.click(screen.getByRole('button', { name: /create card game/i }));
    await waitFor(() => expect(api.importTabletopDeck).toHaveBeenCalledWith('tabletop-new', { roster: 'playing' }, { silent: true }));
    expect(api.createTabletopGame).toHaveBeenCalledWith({ name: 'Moonlit Court', pitch: '', format: 'card' }, { silent: true });
  });

  it.each([['/tabletop', true], ['/tabletop/tabletop-1/components', false]])(
    'recovers the saved-deck picker after a failed lookup on %s',
    async (path, index) => {
      listDeckNames.mockRejectedValueOnce(new Error('Decks unavailable'));
      if (!index) api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, format: 'card' });
      renderAt(path);
      if (index) fireEvent.click(await screen.findByLabelText('Card game'));
      expect(await screen.findByText(/couldn’t load saved decks/i)).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /standard deck/i })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading decks' }));
      expect(await screen.findByRole('option', { name: 'From Decks: Night Deck' })).toBeInTheDocument();
      expect(screen.queryByText(/couldn’t load saved decks/i)).not.toBeInTheDocument();
    },
  );

  it('downloads a PDF when only rulebook sections are printable', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, components: [] });
    renderAt('/tabletop/tabletop-1/print');
    expect(await screen.findByText(/rulebook sections? to print/i)).toBeInTheDocument();
    const download = screen.getByRole('button', { name: /download print pdf/i });
    expect(download).toBeEnabled();
    fireEvent.click(download);
    await waitFor(() => expect(api.downloadTabletopPrintPdf).toHaveBeenCalledWith('tabletop-1', expect.objectContaining({ rulebook: '1' })));
  });

  it('opens the tab named in the path, plans the sheets and downloads the print PDF', async () => {
    renderAt('/tabletop/tabletop-1/print');
    const download = await screen.findByRole('button', { name: /download print pdf/i });
    // Three copies of the card, nine poker cards to a Letter sheet.
    expect(screen.getByText(/3 to print · 9 per US Letter sheet · 1 sheet/)).toBeInTheDocument();
    expect(screen.getByText(/No art yet \(prints as a labelled outline\): Storm Surge/)).toBeInTheDocument();
    expect(screen.getByText('Every component is approved.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Printing on'), { target: { value: 'shop' } });
    fireEvent.click(download);
    await waitFor(() => expect(api.downloadTabletopPrintPdf).toHaveBeenCalledWith('tabletop-1', expect.objectContaining({ paper: 'letter', bleed: '3', margin: '10', backs: '1', rulebook: '1' })));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'harbor-lights-print.pdf', 'application/pdf'));
  });

  it('names a card back that would print without a review', async () => {
    api.getTabletopGame.mockResolvedValueOnce({
      ...baseGame,
      components: [baseGame.components[0], { ...baseGame.components[0], id: 'cmp-back', name: 'Storm back', cardBack: true, status: 'draft', imageRefs: ['back.png'], primaryImageRef: 'back.png' }],
    });
    renderAt('/tabletop/tabletop-1/print');
    expect(await screen.findByText(/^1 card back still in draft/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /card backs/i }));
    expect(screen.queryByText(/card back still in draft/)).not.toBeInTheDocument();
  });

  it('drops the Approved badge as soon as a re-render files a new image', async () => {
    api.getTabletopGame.mockResolvedValueOnce({
      ...baseGame,
      components: [{ ...baseGame.components[0], imageRefs: ['first.png'], primaryImageRef: 'first.png', render: { jobId: 'job-r', status: 'running' } }],
    });
    await renderSettledAt('/tabletop/tabletop-1/components');
    expect(await screen.findByText('Approved')).toBeInTheDocument();

    await act(async () => { socket.emit('image-gen:completed', { generationId: 'job-r', filename: 'second.png' }); });

    expect(await screen.findByText('Draft', { selector: 'button span span' })).toBeInTheDocument();
    expect(screen.queryByText('Approved')).not.toBeInTheDocument();
  });

  it('renders only the missing-art components that are not already rendering', async () => {
    const twoComponents = {
      ...baseGame,
      components: [
        baseGame.components[0],
        { ...baseGame.components[0], id: 'cmp-2', name: 'Tide Turn', imageRefs: [], render: { jobId: 'job-9', status: 'running' } },
        { ...baseGame.components[0], id: 'cmp-3', name: 'Calm Sea', imageRefs: [], render: null },
      ],
    };
    api.getTabletopGame.mockResolvedValueOnce(twoComponents);
    api.renderTabletopComponents.mockResolvedValueOnce({ mode: 'local', jobs: [{ componentId: 'cmp-1', jobId: 'job-a' }, { componentId: 'cmp-3', jobId: 'job-b' }], skipped: 1 });
    renderAt('/tabletop/tabletop-1/components');
    const button = await screen.findByRole('button', { name: 'Render missing art (2)' });
    fireEvent.click(button);
    await waitFor(() => expect(api.renderTabletopComponents).toHaveBeenCalledWith('tabletop-1', expect.objectContaining({ onlyMissing: true, componentIds: ['cmp-1', 'cmp-3'] }), expect.anything()));
  });

  it('preserves a long rulebook request and blocks the writer and prompt preview', async () => {
    renderAt('/tabletop/tabletop-1/rulebook');
    const request = await screen.findByLabelText(/draft with ai/i);
    const text = 'x'.repeat(100_000);
    fireEvent.change(request, { target: { value: text } });
    expect(request).toHaveValue(text);
    expect(request).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: /^draft$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Show prompt' })).toBeDisabled();
    expect(api.runTabletopWriter).not.toHaveBeenCalled();
  });

  it('adds only the writer proposals the designer kept', async () => {
    renderAt('/tabletop/tabletop-1/rulebook');
    fireEvent.change(await screen.findByLabelText(/draft with ai/i), { target: { value: 'Write the turn rules' } });
    fireEvent.click(screen.getByRole('button', { name: /^draft$/i }));
    expect(await screen.findByText('Scoring')).toBeInTheDocument();
    expect(api.runTabletopWriter).toHaveBeenCalledWith('tabletop-1', { target: 'rulebook', request: 'Write the turn rules' }, { silent: true });
    // Nothing is saved until the designer adds.
    expect(api.addTabletopSections).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: /scoring/i }));
    fireEvent.click(screen.getByRole('button', { name: /add 1 selected/i }));
    await waitFor(() => expect(api.addTabletopSections).toHaveBeenCalledWith(
      'tabletop-1',
      [{ title: 'Turn order', body: 'Clockwise.', status: 'draft' }],
      { silent: true },
    ));
    expect(await screen.findByDisplayValue('Turn order')).toBeInTheDocument();
  });

  it('keeps a draft in flight and its ticked proposals across filter, gallery and tab changes', async () => {
    let finish;
    api.runTabletopWriter.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    api.addTabletopComponents.mockResolvedValueOnce(baseGame);
    renderAt('/tabletop/tabletop-1/components?kind=card');
    fireEvent.change(await screen.findByLabelText(/draft with ai/i), { target: { value: 'Two storms' } });
    fireEvent.click(screen.getByRole('button', { name: /^draft$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Tokens/ }));
    expect(screen.getByRole('button', { name: 'Drafting…' })).toBeDisabled();
    expect(screen.getByLabelText(/draft with ai/i)).toHaveValue('Two storms');

    fireEvent.click(screen.getByRole('tab', { name: /rulebook/i }));
    const proposal = (name) => ({ kind: 'card', name, group: '', quantity: 1, text: '', prompt: '', size: null, status: 'draft' });
    await act(async () => { finish({ components: [proposal('Squall'), proposal('Gale')], sentPrompt: 'full prompt', promptAdditions: [], llm: { providerId: 'provider-a' } }); });
    fireEvent.click(screen.getByRole('tab', { name: /components/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /gale/i }));

    fireEvent.click(screen.getByRole('button', { name: /^Boxes/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Gallery' }));
    fireEvent.click(screen.getByRole('button', { name: 'Gallery' }));
    expect(screen.getByRole('checkbox', { name: /squall/i })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /gale/i })).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Add 1 selected' }));
    await waitFor(() => expect(api.addTabletopComponents).toHaveBeenCalledWith('tabletop-1', [proposal('Squall')], { silent: true }));
  });

  it('gates art rendering on unsaved component edits and adopts the saved values', async () => {
    api.updateTabletopComponent.mockImplementationOnce(async (_game, _id, patch) => ({
      ...baseGame,
      components: [{ ...baseGame.components[0], ...patch, group: patch.group.trim() }],
    }));
    renderAt('/tabletop/tabletop-1/components?component=cmp-1');
    const save = await screen.findByRole('button', { name: /^save$/i });
    const renderArt = screen.getByRole('button', { name: 'Render art' });
    expect(save).toBeDisabled();
    expect(renderArt).toBeEnabled();

    fireEvent.change(screen.getByLabelText('Deck or set'), { target: { value: 'Storm deck  ' } });
    expect(save).toBeEnabled();
    expect(renderArt).toBeDisabled();
    expect(renderArt).toHaveAttribute('title', 'Save your changes first');

    fireEvent.click(save);
    await waitFor(() => expect(renderArt).toBeEnabled());
    expect(screen.getByLabelText('Deck or set')).toHaveValue('Storm deck');
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Storm Surge' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });

  it('saves the starter rules spec from the Rules tab', async () => {
    renderAt('/tabletop/tabletop-1/rules');
    fireEvent.click(await screen.findByRole('button', { name: /start from template/i }));
    expect(await screen.findByText(/no issues — ready to play/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(api.setTabletopRules).toHaveBeenCalledWith('tabletop-1', starterTabletopRules(baseGame), { silent: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled());
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });

  it('asks before the template replaces unsaved rules', async () => {
    renderAt('/tabletop/tabletop-1/rules');
    const editor = await screen.findByLabelText('Rules spec JSON');
    fireEvent.change(editor, { target: { value: 'hand-written' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start from template' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(editor).toHaveValue('hand-written');

    fireEvent.click(screen.getByRole('button', { name: 'Start from template' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(editor.value).toContain('"version"');
  });

  it('keeps rules typed while a save is in flight', async () => {
    let finish;
    api.setTabletopRules.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderAt('/tabletop/tabletop-1/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Start from template' }));
    const editor = screen.getByLabelText('Rules spec JSON');
    const submitted = editor.value;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(editor, { target: { value: `${submitted} ` } });

    await act(async () => { finish({ ...baseGame, rules: JSON.parse(submitted) }); });

    expect(editor).toHaveValue(`${submitted} `);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('reports a partial rules spec as errors instead of crashing the Rules tab', async () => {
    renderAt('/tabletop/tabletop-1/rules');
    const editor = await screen.findByLabelText('Rules spec JSON');
    const partial = '{"turn":{"phases":[{"id":"main","name":"Main"}]}}';
    fireEvent.change(editor, { target: { value: partial } });
    expect(await screen.findByText(/errors? \(the game can't start until fixed\)/)).toBeInTheDocument();
    expect(screen.getByText('resources')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /rules summary/i })).not.toBeInTheDocument();
    expect(editor).toHaveValue(partial);
  });

  it('keeps a declared player count inside the playable range', () => {
    expect(playerRange({ players: { min: 10, max: 12 } })).toEqual({ min: 10, max: 12 });
    expect(playerRange({ players: { min: null, max: null } })).toEqual({ min: 2, max: 4 });
    expect(playerRange({ players: { min: 3, max: 1 } })).toEqual({ min: 3, max: 3 });
  });

  it.each([
    ['removes the phase the match is in', (rules) => ({ ...rules, turn: { phases: rules.turn.phases.slice(0, 1) } })],
    ['adds a zone the match was not set up with', (rules) => ({
      ...rules,
      zones: [...rules.zones, { id: 'bench', name: 'Bench', owner: 'player', visibility: 'owner', refillFrom: null }],
    })],
  ])('resets a running match instead of crashing when the saved rules change and %s', async (_label, changeRules) => {
    const rules = starterTabletopRules(baseGame);
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    expect(await screen.findByRole('button', { name: 'Play a card: Storm Surge' })).toBeInTheDocument();

    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: changeRules(rules) });
    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });

    expect(await screen.findByRole('button', { name: /start match/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play a card: Storm Surge' })).not.toBeInTheDocument();
  });

  it('keeps a running match when an unrelated game edit refreshes the page', async () => {
    const rules = starterTabletopRules(baseGame);
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));
    expect(await screen.findByText('P1 plays Storm Surge')).toBeInTheDocument();

    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, name: 'Renamed harbor', rules: structuredClone(rules) });
    await act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });

    await waitFor(() => expect(api.getTabletopGame).toHaveBeenCalledTimes(2));
    expect(screen.getByText('P1 plays Storm Surge')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /restart/i })).toBeInTheDocument();
  });

  it('keeps a running match across a tab change', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.change(await screen.findByLabelText('Player 2'), { target: { value: 'human' } });
    fireEvent.click(screen.getByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));

    fireEvent.click(screen.getByRole('tab', { name: /rulebook/i }));
    fireEvent.click(screen.getByRole('tab', { name: 'Play' }));

    expect(screen.getByText('P1 plays Storm Surge')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Player 2' })).toHaveValue('human');
  });

  it('clears a bot error when Undo steps back', async () => {
    failures.bot = 'bot exploded';
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent('bot exploded');

    failures.bot = null;
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('clears a bot error once resumed bots complete their move', async () => {
    failures.bot = 'bot exploded';
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent('bot exploded');

    failures.bot = null;
    fireEvent.click(screen.getByRole('button', { name: /resume bots/i }));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument(), { timeout: 3000 });
    expect(screen.getByRole('button', { name: /pause bots/i })).toBeInTheDocument();
  });

  it('plays a human move from the saved rules', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));
    expect(await screen.findByText('P1 plays Storm Surge')).toBeInTheDocument();
  });

  it('shows why a match could not start', async () => {
    failures.newMatch = 'setup exploded';
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('setup exploded');
  });

  it('pauses the bots and shows why when the bot lookahead fails', async () => {
    failures.bot = 'lookahead exploded';
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.change(await screen.findByLabelText('Player 1'), { target: { value: 'greedy' } });
    fireEvent.click(screen.getByRole('button', { name: /start match/i }));
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent('lookahead exploded');
    expect(screen.getByRole('button', { name: /resume bots/i })).toBeInTheDocument();
  });

  it('points to the rules spec when there is none to play', async () => {
    renderAt('/tabletop/tabletop-1/simulate');
    expect(await screen.findByText('This game has no rules spec yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open the rules spec/i })).toHaveAttribute('href', '/tabletop/tabletop-1/rules');
  });

  it('runs a bot-vs-bot simulation and shows win rates', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/simulate');
    fireEvent.change(await screen.findByLabelText('Matches'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /run simulation/i }));
    expect(await screen.findByText(/^20 matches/)).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Win rate' })).toBeInTheDocument();
  });

  it('lets the match count and first seed be retyped without snapping to the fallback', async () => {
    const user = userEvent.setup();
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/simulate');
    const matches = await screen.findByLabelText('Matches');
    await user.clear(matches);
    await user.type(matches, '50');
    expect(matches).toHaveValue(50);
    const seed = screen.getByLabelText('First seed');
    await user.clear(seed);
    await user.type(seed, '42');
    expect(seed).toHaveValue(42);
    await user.tab();
    expect(seed).toHaveValue(42);
  });

  it('starts one simulation for a double click and keeps the previous run comparison', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/simulate');
    fireEvent.change(await screen.findByLabelText('Matches'), { target: { value: '20' } });
    const runButton = () => screen.getByRole('button', { name: /run simulation/i });
    fireEvent.click(runButton());
    expect(await screen.findByText(/^20 matches/)).toBeInTheDocument();
    simulationStarted.mockClear();

    // One act() so React cannot swap in the Stop button between the two clicks.
    const button = runButton();
    act(() => {
      button.click();
      button.click();
    });

    expect(await screen.findByRole('columnheader', { name: 'Previous run' })).toBeInTheDocument();
    expect(simulationStarted).toHaveBeenCalledTimes(1);
  });

  it('compares a simulation with the run before a trip to the Rules tab', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/simulate');
    fireEvent.change(await screen.findByLabelText('Matches'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /run simulation/i }));
    expect(await screen.findByText(/^20 matches/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Rules' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Simulate' }));
    expect(screen.getByLabelText('Matches')).toHaveValue(20);
    fireEvent.click(screen.getByRole('button', { name: /run simulation/i }));

    expect(await screen.findByRole('columnheader', { name: 'Previous run' })).toBeInTheDocument();
  });

  it('toggles metadata-free gallery view, respects kind filters and density, and opens the lightbox editor handoff', async () => {
    const withArt = {
      ...baseGame,
      components: [
        { ...baseGame.components[0], id: 'cmp-1', kind: 'card', name: 'Storm Surge', imageRefs: ['storm-1.png'], primaryImageRef: 'storm-1.png' },
        { ...baseGame.components[0], id: 'cmp-2', kind: 'board', name: 'Harbor Map', group: '', quantity: 1, imageRefs: ['harbor-map.png'], primaryImageRef: 'harbor-map.png' },
        { ...baseGame.components[0], id: 'cmp-3', kind: 'card', name: 'Unrendered Card', imageRefs: [], primaryImageRef: null },
      ],
    };
    api.getTabletopGame.mockResolvedValueOnce(withArt);
    renderAt('/tabletop/tabletop-1/components');

    // Default components view shows forms and component metadata.
    expect(await screen.findByText('Add a component')).toBeInTheDocument();
    expect(screen.getByText('Storm Surge')).toBeInTheDocument();

    const galleryBtn = screen.getByRole('button', { name: /^gallery$/i });
    expect(galleryBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(galleryBtn);

    // Gallery view hides creation forms, card metadata, and unrendered components.
    expect(galleryBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Add a component')).not.toBeInTheDocument();
    expect(screen.queryByText('Storm Surge')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Preview Unrendered Card' })).not.toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Component art gallery' });
    expect(list).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview Storm Surge' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview Harbor Map' })).toBeInTheDocument();

    // Density toggle switches the gallery grid layout.
    fireEvent.click(screen.getByRole('button', { name: 'S' }));
    expect(screen.getByRole('button', { name: 'S' })).toHaveAttribute('aria-pressed', 'true');
    expect(list.className).toContain('lg:grid-cols-8');

    // Kind filter narrows the gallery tiles.
    fireEvent.click(screen.getByRole('button', { name: /^Boards/i }));
    expect(screen.queryByRole('button', { name: 'Preview Storm Surge' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview Harbor Map' })).toBeInTheDocument();

    // Clicking a gallery tile opens the MediaPreview lightbox with an Edit component action.
    fireEvent.click(screen.getByRole('button', { name: 'Preview Harbor Map' }));
    const editBtn = await screen.findByRole('button', { name: /edit component/i });
    fireEvent.click(editBtn);

    // Edit component closes the lightbox, exits gallery mode, and opens the component editor.
    expect(await screen.findByRole('form', { name: 'Edit Harbor Map' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^gallery$/i })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows an empty gallery state with a return button when no visible components have art', async () => {
    renderAt('/tabletop/tabletop-1/components');
    fireEvent.click(await screen.findByRole('button', { name: /^gallery$/i }));
    expect(await screen.findByText('No rendered component art yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show component list' }));
    expect(await screen.findByText('Add a component')).toBeInTheDocument();
  });

  it('opens a ?component deep link in the editor even when gallery mode is saved', async () => {
    localStorage.setItem('portos:tabletopComponentsGalleryView', '1');
    renderAt('/tabletop/tabletop-1/components?component=cmp-1');
    expect(await screen.findByRole('form', { name: 'Edit Storm Surge' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Component art gallery' })).not.toBeInTheDocument();
  });

  it('previews and edits the component whose record is named, when components share artwork', async () => {
    const shared = {
      ...baseGame,
      components: [
        { ...baseGame.components[0], id: 'cmp-a', kind: 'card', name: 'Clone A', imageRefs: ['shared.png'], primaryImageRef: 'shared.png' },
        { ...baseGame.components[0], id: 'cmp-b', kind: 'card', name: 'Clone B', imageRefs: ['shared.png'], primaryImageRef: 'shared.png' },
      ],
    };
    api.getTabletopGame.mockResolvedValueOnce(shared);
    renderAt('/tabletop/tabletop-1/components');
    fireEvent.click(await screen.findByRole('button', { name: /^gallery$/i }));

    fireEvent.click(screen.getByRole('button', { name: 'Preview Clone B' }));
    expect(await screen.findByText('Clone B', { selector: 'div' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /edit component/i }));

    expect(await screen.findByRole('form', { name: 'Edit Clone B' })).toBeInTheDocument();
  });
});

describe('Tabletop editors follow external updates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.assign(failures, { newMatch: null, bot: null });
    socket.removeAllListeners();
  });

  const emitChanged = () => act(async () => { socket.emit('tabletop:changed', { id: 'tabletop-1' }); });
  const expectNavigationOpen = async () => {
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument());
    expect(screen.getByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true');
  };

  it('adopts an external overview update while clean and does not block navigation', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, name: 'Renamed elsewhere', playTimeMinutes: 90 });

    await emitChanged();

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Renamed elsewhere'));
    expect(screen.getByLabelText('Play time (minutes)')).toHaveValue(90);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(name).toBeInTheDocument();
    await expectNavigationOpen();
  });

  it('keeps local overview edits when an external update arrives', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: 'Mine' } });
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, name: 'Renamed elsewhere', minAge: 12 });

    await emitChanged();

    expect(api.getTabletopGame).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Mine');
    expect(screen.getByLabelText('Minimum age')).toHaveValue(12);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('keeps overview text typed while a save is in flight', async () => {
    renderAt('/tabletop/tabletop-1/overview');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    let finishSave;
    api.updateTabletopGame.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    fireEvent.change(name, { target: { value: 'First' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(name, { target: { value: 'Second' } });

    await act(async () => { finishSave({ ...baseGame, name: 'First' }); });

    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Second');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it.each([
    ['overview', 'Name', 'updateTabletopGame', (value) => ({ ...baseGame, name: value })],
    ['components?component=cmp-1', 'Deck or set', 'updateTabletopComponent', (value) => ({ ...baseGame, components: [{ ...baseGame.components[0], group: value }] })],
    ['rulebook', 'Section text', 'updateTabletopSection', (value) => ({ ...baseGame, rulebook: [{ ...baseGame.rulebook[0], body: value }] })],
    ['rules', 'Rules spec JSON', 'setTabletopRules', (value) => ({ ...baseGame, rules: JSON.parse(value) })],
  ])('keeps an edit on %s that is undone while its save is in flight', async (tab, label, route, savedGame) => {
    renderAt(`/tabletop/tabletop-1/${tab}`);
    const field = await screen.findByLabelText(label);
    const original = field.value;
    const edited = tab === 'rules' ? '{"draft":true}' : 'Edited';
    let finishSave;
    api[route].mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    fireEvent.change(field, { target: { value: edited } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(field, { target: { value: original } });

    // The save's own event is read back before its response arrives.
    api.getTabletopGame.mockResolvedValueOnce(savedGame(edited)).mockResolvedValueOnce(savedGame(edited));
    await emitChanged();
    await act(async () => { finishSave(savedGame(edited)); });

    expect(screen.getByLabelText(label)).toHaveValue(original);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('adopts an external component update while clean, keeping Render art enabled', async () => {
    renderAt('/tabletop/tabletop-1/components?component=cmp-1');
    const editor = await screen.findByRole('form', { name: 'Edit Storm Surge' });
    expect(within(editor).getByRole('button', { name: /render art/i })).toBeEnabled();
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, components: [{ ...baseGame.components[0], group: 'Deck from import', quantity: 5 }] });

    await emitChanged();

    const updated = screen.getByRole('form', { name: 'Edit Storm Surge' });
    await waitFor(() => expect(within(updated).getByLabelText('Deck or set')).toHaveValue('Deck from import'));
    expect(within(updated).getByLabelText('Copies in the box')).toHaveValue(5);
    expect(within(updated).getByRole('button', { name: /render art/i })).toBeEnabled();
    expect(within(updated).queryByText(/save your changes first/i)).not.toBeInTheDocument();
    await expectNavigationOpen();
  });

  it('keeps local component edits when an external update arrives', async () => {
    renderAt('/tabletop/tabletop-1/components?component=cmp-1');
    const editor = await screen.findByRole('form', { name: 'Edit Storm Surge' });
    fireEvent.change(within(editor).getByLabelText('Deck or set'), { target: { value: 'My deck' } });
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, components: [{ ...baseGame.components[0], group: 'Other deck', notes: 'Imported note' }] });

    await emitChanged();

    expect(api.getTabletopGame).toHaveBeenCalledTimes(2);
    const kept = screen.getByRole('form', { name: 'Edit Storm Surge' });
    expect(within(kept).getByLabelText('Deck or set')).toHaveValue('My deck');
    expect(within(kept).getByLabelText('Design notes (not printed)')).toHaveValue('Imported note');

    api.updateTabletopComponent.mockResolvedValueOnce(baseGame);
    fireEvent.click(within(kept).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateTabletopComponent).toHaveBeenCalledWith(
      'tabletop-1', 'cmp-1', expect.objectContaining({ group: 'My deck', notes: 'Imported note' }), expect.anything(),
    ));
  });

  it('adopts an external rulebook update while clean and does not block navigation', async () => {
    renderAt('/tabletop/tabletop-1/rulebook');
    expect(await screen.findByLabelText('Section text')).toHaveValue('Place the board.');
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rulebook: [{ ...baseGame.rulebook[0], title: 'Setup v2', body: 'Place the board and ships.' }] });

    await emitChanged();

    await waitFor(() => expect(screen.getByLabelText('Section text')).toHaveValue('Place the board and ships.'));
    expect(screen.getByLabelText('Section title')).toHaveValue('Setup v2');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expectNavigationOpen();
  });

  it('keeps local section edits when an external update arrives', async () => {
    renderAt('/tabletop/tabletop-1/rulebook');
    fireEvent.change(await screen.findByLabelText('Section text'), { target: { value: 'My setup' } });
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rulebook: [{ ...baseGame.rulebook[0], title: 'Setup v2', body: 'Elsewhere' }] });

    await emitChanged();

    expect(api.getTabletopGame).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Section title')).toHaveValue('Setup v2');
    expect(screen.getByLabelText('Section text')).toHaveValue('My setup');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('keeps section text typed while a save is in flight', async () => {
    renderAt('/tabletop/tabletop-1/rulebook');
    const body = await screen.findByLabelText('Section text');
    let finishSave;
    api.updateTabletopSection.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    fireEvent.change(body, { target: { value: 'First draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(body, { target: { value: 'Second draft' } });

    await act(async () => { finishSave({ ...baseGame, rulebook: [{ ...baseGame.rulebook[0], body: 'First draft' }] }); });

    expect(screen.getByLabelText('Section text')).toHaveValue('Second draft');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});

describe('Tabletop delete with unsaved changes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    socket.removeAllListeners();
  });

  it('deletes a dirty game and navigates to the index without a discard prompt or beforeunload', async () => {
    api.deleteTabletopGame.mockResolvedValueOnce(undefined);
    renderAt('/tabletop/tabletop-1/overview');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Unsaved harbor' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('Start a game')).toBeInTheDocument();
    expect(api.deleteTabletopGame).toHaveBeenCalledWith('tabletop-1', expect.anything());
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    expect(screen.queryByText('This game may have been deleted.')).not.toBeInTheDocument();
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });

  it('keeps the unsaved draft and the guard when the delete request fails', async () => {
    api.deleteTabletopGame.mockRejectedValueOnce(new Error('server down'));
    renderAt('/tabletop/tabletop-1/overview');
    const field = await screen.findByLabelText('Name');
    fireEvent.change(field, { target: { value: 'Unsaved harbor' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(api.deleteTabletopGame).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved harbor');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));
    expect(await screen.findByRole('button', { name: 'Discard' })).toBeInTheDocument();
  });
});

describe('Tabletop inline add forms guard duplicate submits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    socket.removeAllListeners();
    api.addTabletopComponents.mockImplementation(async (_id, components) => ({
      ...baseGame,
      components: [...baseGame.components, ...components.map((c, i) => ({ ...baseGame.components[0], id: `cmp-new-${i}`, name: c.name, kind: c.kind }))],
    }));
    api.addTabletopSections.mockImplementation(async (_id, sections) => ({
      ...baseGame,
      rulebook: [...baseGame.rulebook, ...sections.map((s, i) => ({ id: `sec-new-${i}`, title: s.title, body: '', status: 'draft' }))],
    }));
  });

  // Unmount inside act: teardown after a submit otherwise reports state updates outside act.
  const unmountInAct = (view) => act(async () => view.unmount());

  it('sends one component request for double-click and double-Enter, disabling Add while in flight', async () => {
    let resolveAdd;
    api.addTabletopComponents.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    const view = renderAt('/tabletop/tabletop-1/components');
    const form = (await screen.findByText('Add a component')).closest('form');
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Tide Chart' } });

    const add = within(form).getByRole('button', { name: /^add$/i });
    fireEvent.click(add);
    fireEvent.click(add);
    fireEvent.submit(form);
    expect(api.addTabletopComponents).toHaveBeenCalledTimes(1);
    expect(within(form).getByRole('button', { name: 'Adding…' })).toBeDisabled();

    await act(async () => resolveAdd({
      ...baseGame,
      components: [...baseGame.components, { ...baseGame.components[0], id: 'cmp-new', name: 'Tide Chart' }],
    }));
    expect(api.addTabletopComponents).toHaveBeenCalledTimes(1);
    await unmountInAct(view);
  });

  it('keeps a typed component name and section title across a tab change', async () => {
    renderAt('/tabletop/tabletop-1/components');
    const addForm = async () => within((await screen.findByText('Add a component')).closest('form'));
    fireEvent.change((await addForm()).getByLabelText('Kind'), { target: { value: 'token' } });
    fireEvent.change((await addForm()).getByLabelText('Name'), { target: { value: 'Tide Chart' } });
    fireEvent.click(screen.getByRole('tab', { name: /rulebook/i }));
    fireEvent.change(screen.getByLabelText('New section title'), { target: { value: 'Scoring' } });
    fireEvent.click(screen.getByRole('tab', { name: /components/i }));

    expect((await addForm()).getByLabelText('Name')).toHaveValue('Tide Chart');
    expect((await addForm()).getByLabelText('Kind')).toHaveValue('token');
    fireEvent.click(screen.getByRole('tab', { name: /rulebook/i }));
    expect(screen.getByLabelText('New section title')).toHaveValue('Scoring');
  });

  it('does not pull the user back to Components when an add finishes on another tab', async () => {
    let resolveAdd;
    api.addTabletopComponents.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    renderAt('/tabletop/tabletop-1/components');
    const form = (await screen.findByText('Add a component')).closest('form');
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Tide Chart' } });
    fireEvent.click(within(form).getByRole('button', { name: /^add$/i }));
    fireEvent.click(screen.getByRole('tab', { name: 'Print' }));

    await act(async () => resolveAdd({
      ...baseGame,
      components: [...baseGame.components, { ...baseGame.components[0], id: 'cmp-new', name: 'Tide Chart' }],
    }));

    expect(screen.getByRole('tab', { name: 'Print' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: /components/i }));
    expect(within((await screen.findByText('Add a component')).closest('form')).getByLabelText('Name')).toHaveValue('');
  });

  it('sends one section request for double-click and double-Enter, disabling Add section while in flight', async () => {
    let resolveAdd;
    api.addTabletopSections.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    const view = renderAt('/tabletop/tabletop-1/rulebook');
    const form = (await screen.findByLabelText('New section title')).closest('form');
    fireEvent.change(within(form).getByLabelText('New section title'), { target: { value: 'Scoring' } });

    const add = within(form).getByRole('button', { name: /^add section$/i });
    fireEvent.click(add);
    fireEvent.click(add);
    fireEvent.submit(form);
    expect(api.addTabletopSections).toHaveBeenCalledTimes(1);
    expect(within(form).getByRole('button', { name: 'Adding…' })).toBeDisabled();

    await act(async () => resolveAdd({
      ...baseGame,
      rulebook: [...baseGame.rulebook, { id: 'sec-new', title: 'Scoring', body: '', status: 'draft' }],
    }));
    expect(api.addTabletopSections).toHaveBeenCalledTimes(1);
    await unmountInAct(view);
  });

  it('releases the component lock after a failed add and keeps the typed name', async () => {
    api.addTabletopComponents.mockRejectedValueOnce(new Error('save failed'));
    const view = renderAt('/tabletop/tabletop-1/components');
    const form = (await screen.findByText('Add a component')).closest('form');
    const input = within(form).getByLabelText('Name');
    fireEvent.change(input, { target: { value: 'Tide Chart' } });
    await act(async () => fireEvent.click(within(form).getByRole('button', { name: /^add$/i })));

    expect(within(form).getByRole('button', { name: /^add$/i })).toBeEnabled();
    expect(input).toHaveValue('Tide Chart');
    fireEvent.click(within(form).getByRole('button', { name: /^add$/i }));
    expect(api.addTabletopComponents).toHaveBeenCalledTimes(2);
    await unmountInAct(view);
  });

  it('releases the section lock after a failed add and keeps the typed title', async () => {
    api.addTabletopSections.mockRejectedValueOnce(new Error('save failed'));
    const view = renderAt('/tabletop/tabletop-1/rulebook');
    const form = (await screen.findByLabelText('New section title')).closest('form');
    const input = within(form).getByLabelText('New section title');
    fireEvent.change(input, { target: { value: 'Scoring' } });
    await act(async () => fireEvent.click(within(form).getByRole('button', { name: /^add section$/i })));

    expect(within(form).getByRole('button', { name: /^add section$/i })).toBeEnabled();
    expect(input).toHaveValue('Scoring');
    fireEvent.click(within(form).getByRole('button', { name: /^add section$/i }));
    expect(api.addTabletopSections).toHaveBeenCalledTimes(2);
    await unmountInAct(view);
  });
});

describe('Tabletop gallery toggle with a dirty component editor', () => {
  const GALLERY_KEY = 'portos:tabletopComponentsGalleryView';

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    socket.removeAllListeners();
  });

  const openDirtyEditor = async () => {
    await renderSettledAt('/tabletop/tabletop-1/components?component=cmp-1');
    const field = await screen.findByLabelText('Deck or set');
    fireEvent.change(field, { target: { value: 'New deck' } });
    return field;
  };

  it('leaves the toggle, storage and later close untouched after Keep editing', async () => {
    const field = await openDirtyEditor();
    const galleryBtn = screen.getByRole('button', { name: /^gallery$/i });
    fireEvent.click(galleryBtn);

    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(field).toHaveValue('New deck');
    expect(galleryBtn).toHaveAttribute('aria-pressed', 'false');
    expect(localStorage.getItem(GALLERY_KEY)).toBeNull();

    // Reverting the edit lets the editor close cleanly without jumping into gallery.
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^Storm Surge/ }));
    expect(screen.queryByRole('list', { name: 'Component art gallery' })).not.toBeInTheDocument();
    expect(localStorage.getItem(GALLERY_KEY)).toBeNull();
  });

  it('enters gallery and persists the choice after Discard', async () => {
    await openDirtyEditor();
    fireEvent.click(screen.getByRole('button', { name: /^gallery$/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(screen.getByRole('button', { name: /^gallery$/i })).toHaveAttribute('aria-pressed', 'true'));
    expect(localStorage.getItem(GALLERY_KEY)).toBe('1');
    expect(screen.queryByLabelText('Deck or set')).not.toBeInTheDocument();
  });

  it('switches straight to gallery from a clean editor', async () => {
    await renderSettledAt('/tabletop/tabletop-1/components?component=cmp-1');
    await screen.findByLabelText('Deck or set');
    fireEvent.click(screen.getByRole('button', { name: /^gallery$/i }));

    await waitFor(() => expect(screen.getByRole('button', { name: /^gallery$/i })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    expect(localStorage.getItem(GALLERY_KEY)).toBe('1');
  });
});
