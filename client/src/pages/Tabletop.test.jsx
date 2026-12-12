/**
 * Board game studio page — index/create, path-based tabs, and the writer's curate-then-add contract.
 *
 * The writer must never save a proposal the designer unticked: only the kept
 * proposals reach the create route.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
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

vi.mock('../components/decks/DeckLlmPinPicker', () => ({ default: () => null }));
vi.mock('../hooks/useImageRenderSettings', () => ({ default: () => ({ imageCfg: { mode: 'local' }, backends: [] }) }));

import * as api from '../services/apiTabletop.js';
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

describe('Tabletop page', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists games and creates a new one', async () => {
    renderAt('/tabletop');
    expect(await screen.findByText('Harbor Lights')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Tide Turners' } });
    fireEvent.click(screen.getByRole('button', { name: /create board game/i }));
    await waitFor(() => expect(api.createTabletopGame).toHaveBeenCalledWith({ name: 'Tide Turners', pitch: '' }, { silent: true }));
  });

  it('opens the tab named in the path', async () => {
    renderAt('/tabletop/tabletop-1/print');
    expect(await screen.findByRole('button', { name: /print or save as pdf/i })).toBeInTheDocument();
    // Three copies of the card print.
    expect(screen.getAllByText('Storm Surge')).toHaveLength(3);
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

  it('saves the starter rules spec from the Rules tab', async () => {
    renderAt('/tabletop/tabletop-1/rules');
    fireEvent.click(await screen.findByRole('button', { name: /start from template/i }));
    expect(await screen.findByText(/no issues — ready to play/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(api.setTabletopRules).toHaveBeenCalledWith('tabletop-1', starterTabletopRules(baseGame), { silent: true }));
  });

  it('keeps a declared player count inside the playable range', () => {
    expect(playerRange({ players: { min: 10, max: 12 } })).toEqual({ min: 10, max: 12 });
    expect(playerRange({ players: { min: null, max: null } })).toEqual({ min: 2, max: 4 });
    expect(playerRange({ players: { min: 3, max: 1 } })).toEqual({ min: 3, max: 3 });
  });

  it('plays a human move from the saved rules', async () => {
    api.getTabletopGame.mockResolvedValueOnce({ ...baseGame, rules: starterTabletopRules(baseGame) });
    renderAt('/tabletop/tabletop-1/play');
    fireEvent.click(await screen.findByRole('button', { name: /start match/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play a card: Storm Surge' }));
    expect(await screen.findByText('P1 plays Storm Surge')).toBeInTheDocument();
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
});
