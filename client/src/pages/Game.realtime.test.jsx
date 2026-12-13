/**
 * Game studio page: `games:changed` pushes reconcile the open page without a
 * reload, never overwrite typed text, and never double-announce the page's own writes.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const live = vi.hoisted(() => ({ handlers: {}, reconcile: null, rows: [] }));

vi.mock('../hooks/useSocketEvent', () => ({
  useSocketEvent: vi.fn((event, handler, options) => {
    live.handlers[event] = handler;
    live.reconcile = options?.reconcile;
  }),
}));
vi.mock('../services/apiGames.js', () => ({
  listGames: vi.fn(async () => live.rows),
  getGame: vi.fn(),
  getGameIntegrity: vi.fn(async () => null),
  updateGame: vi.fn(),
  deleteGame: vi.fn(),
  createGame: vi.fn(),
  compileGameAssets: vi.fn(),
  requestGameFeedback: vi.fn(),
  bindGameSprite: vi.fn(),
  bindGameMusic: vi.fn(),
  bindGameArtwork: vi.fn(),
  updateGameArtwork: vi.fn(),
  updateGameMusic: vi.fn(),
  publishGameArtwork: vi.fn(),
  publishGameMusic: vi.fn(),
  unbindGameSprite: vi.fn(),
  unbindGameMusic: vi.fn(),
  unbindGameArtwork: vi.fn(),
}));
vi.mock('../services/apiApps.js', () => ({
  getApps: vi.fn(async () => [{ id: 'app-1', name: 'Example App' }]),
  startApp: vi.fn(),
  launchNativeApp: vi.fn(),
}));
vi.mock('../services/apiSprites.js', () => ({ listSpriteRecords: vi.fn(async () => []) }));
vi.mock('../services/apiTracks.js', () => ({ listTracks: vi.fn(async () => []) }));
vi.mock('../services/apiImageVideo.js', () => ({ getGalleryImages: vi.fn(async () => []) }));

const { default: toast } = await import('../components/ui/Toast');
const games = await import('../services/apiGames.js');
const { default: Game } = await import('./Game.jsx');

const makeGame = (id, name, updatedAt = '2026-07-28T12:00:00.000Z') => ({
  id, appId: 'app-1', name, spriteBindings: [], musicBindings: [], artworkBindings: [],
  feedbackHistory: [], compiledManifest: null, updatedAt,
});

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/game" element={<Game />} />
      <Route path="/game/:id" element={<Game />} />
    </Routes>
  </MemoryRouter>,
);

const push = (payload) => act(async () => { live.handlers['games:changed'](payload); });

describe('Game page realtime reconcile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    live.rows = [makeGame('game-alpha', 'Alpha'), makeGame('game-beta', 'Beta')];
    games.getGameIntegrity.mockResolvedValue(null);
  });

  it('shows the new name when the open game is updated elsewhere', async () => {
    renderAt('/game/game-alpha');
    expect(await screen.findByDisplayValue('Alpha')).toBeInTheDocument();
    live.rows = [makeGame('game-alpha', 'Alpha Renamed', '2026-07-28T13:00:00.000Z'), makeGame('game-beta', 'Beta')];
    await push({ id: 'game-alpha', change: 'updated' });
    expect(await screen.findByDisplayValue('Alpha Renamed')).toBeInTheDocument();
  });

  it('leaves a game deleted elsewhere with a notice and no error toast', async () => {
    const info = vi.spyOn(toast, 'info');
    const error = vi.spyOn(toast, 'error');
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    live.rows = [makeGame('game-beta', 'Beta')];
    await push({ id: 'game-alpha', change: 'deleted' });
    expect(await screen.findByText('Create a Game workspace')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(info).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps typed rename text when an event re-reads the record', async () => {
    renderAt('/game/game-alpha');
    const input = await screen.findByDisplayValue('Alpha');
    fireEvent.change(input, { target: { value: 'Typed draft' } });
    live.rows = [makeGame('game-alpha', 'Alpha Renamed', '2026-07-28T13:00:00.000Z'), makeGame('game-beta', 'Beta')];
    await push({ id: 'game-alpha', change: 'updated' });
    await waitFor(() => expect(games.listGames).toHaveBeenCalledTimes(2));
    expect(screen.getByDisplayValue('Typed draft')).toBeInTheDocument();
  });

  it('re-reads only the list for another game and leaves the open game alone', async () => {
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    const integrityCalls = games.getGameIntegrity.mock.calls.length;
    live.rows = [makeGame('game-alpha', 'Alpha'), makeGame('game-beta', 'Beta', '2026-07-28T13:00:00.000Z')];
    await push({ id: 'game-beta', change: 'updated' });
    await waitFor(() => expect(games.listGames).toHaveBeenCalledTimes(2));
    expect(games.getGame).not.toHaveBeenCalled();
    expect(games.getGameIntegrity.mock.calls).toHaveLength(integrityCalls);
    expect(screen.getByDisplayValue('Alpha')).toBeInTheDocument();
  });

  it('adds a game created elsewhere to the index list', async () => {
    renderAt('/game');
    await screen.findByText('Alpha');
    live.rows = [...live.rows, makeGame('game-gamma', 'Gamma')];
    await push({ id: 'game-gamma', change: 'created' });
    expect(await screen.findByText('Gamma')).toBeInTheDocument();
  });

  it('reconciles on reconnect and leaves a game that vanished while offline', async () => {
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    live.rows = [makeGame('game-beta', 'Beta')];
    await act(async () => { await live.reconcile(); });
    expect(await screen.findByText('Create a Game workspace')).toBeInTheDocument();
  });

  it('does not announce the page\'s own delete a second time when its event arrives first', async () => {
    const info = vi.spyOn(toast, 'info');
    const success = vi.spyOn(toast, 'success');
    let finish;
    games.deleteGame.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    const confirmRow = await screen.findByRole('group', { name: 'Delete Alpha' });
    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(games.deleteGame).toHaveBeenCalled());
    live.rows = [makeGame('game-beta', 'Beta')];
    await push({ id: 'game-alpha', change: 'deleted' });
    await act(async () => { finish({ id: 'game-alpha' }); });
    expect(await screen.findByText('Create a Game workspace')).toBeInTheDocument();
    expect(info).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('does not re-check integrity for the echo of the page\'s own write', async () => {
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    const integrityCalls = games.getGameIntegrity.mock.calls.length;
    await push({ id: 'game-alpha', change: 'updated' });
    await waitFor(() => expect(games.listGames).toHaveBeenCalledTimes(2));
    expect(games.getGameIntegrity.mock.calls).toHaveLength(integrityCalls);
  });
});
