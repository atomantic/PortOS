/**
 * Game studio page: `games:changed` pushes reconcile the open page without a
 * reload, never overwrite typed text, and never double-announce the page's own writes.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const live = vi.hoisted(() => ({ handlers: {}, reconcile: null, rows: [] }));

vi.mock('../hooks/useSocketEvent', () => ({
  useSocketEvent: vi.fn((event, handler, options) => {
    live.handlers[event] = handler;
    live.reconcile = options?.reconcile;
  }),
}));
vi.mock('../services/apiGames.js', () => ({
  listGames: vi.fn(async () => live.rows.map((entry) => ({
    id: entry.id,
    appId: entry.appId,
    name: entry.name,
    spriteCount: entry.spriteBindings.length,
    musicCount: entry.musicBindings.length,
    artworkCount: entry.artworkBindings.length,
    createdAt: entry.updatedAt,
    updatedAt: entry.updatedAt,
  }))),
  getGame: vi.fn(async (id) => live.rows.find((entry) => entry.id === id) ?? null),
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
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => []) }));
vi.mock('../services/apiImageVideo.js', () => ({ getGalleryImages: vi.fn(async () => []) }));

const { default: toast } = await import('../components/ui/Toast');
const games = await import('../services/apiGames.js');
const { default: Game } = await import('./Game.jsx');

const makeGame = (id, name, updatedAt = '2026-07-28T12:00:00.000Z') => ({
  id, appId: 'app-1', name, spriteBindings: [], musicBindings: [], artworkBindings: [],
  feedbackHistory: [], compiledManifest: null, updatedAt,
});

const renderAt = (path) => {
  let nav;
  function NavCapture() {
    nav = useNavigate();
    return null;
  }
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <NavCapture />
      <Routes>
        <Route path="/game" element={<Game />} />
        <Route path="/game/:id" element={<Game />} />
      </Routes>
    </MemoryRouter>,
  );
  return { ...utils, navigate: (to) => act(() => { nav(to); }) };
};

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
    await waitFor(() => expect(games.getGame).toHaveBeenCalledTimes(2));
    expect(games.listGames).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Typed draft')).toBeInTheDocument();
  });

  it('ignores events for another game on /game/:id without refetching /api/games or /api/games/:id', async () => {
    renderAt('/game/game-alpha');
    await screen.findByDisplayValue('Alpha');
    const integrityCalls = games.getGameIntegrity.mock.calls.length;
    live.rows = [makeGame('game-alpha', 'Alpha'), makeGame('game-beta', 'Beta', '2026-07-28T13:00:00.000Z')];
    await push({ id: 'game-beta', change: 'updated' });
    expect(games.listGames).not.toHaveBeenCalled();
    expect(games.getGame).toHaveBeenCalledTimes(1);
    expect(games.getGameIntegrity.mock.calls).toHaveLength(integrityCalls);
    expect(screen.getByDisplayValue('Alpha')).toBeInTheDocument();
  });

  it('adds a game created elsewhere to the index list via summary refresh', async () => {
    renderAt('/game');
    await screen.findByText('Alpha');
    live.rows = [...live.rows, makeGame('game-gamma', 'Gamma')];
    await push({ id: 'game-gamma', change: 'created' });
    expect(await screen.findByText('Gamma')).toBeInTheDocument();
    expect(games.listGames).toHaveBeenLastCalledWith({ silent: true, view: 'summary' });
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
    await waitFor(() => expect(games.getGame).toHaveBeenCalledTimes(2));
    expect(games.listGames).not.toHaveBeenCalled();
    expect(games.getGameIntegrity.mock.calls).toHaveLength(integrityCalls);
  });

  const withMusic = (id, name, destinationPath, updatedAt) => ({
    ...makeGame(id, name, updatedAt),
    musicBindings: [{ id: 'music-1', trackId: 'track-example', destinationPath, boundAt: updatedAt }],
  });

  it('keeps a binding destination typed in this tab when another tab changes it, and adopts it on a clean row', async () => {
    live.rows = [withMusic('game-alpha', 'Alpha', 'game/a.ogg', '2026-07-28T12:00:00.000Z')];
    renderAt('/game/game-alpha?gameTab=assets');
    const input = await screen.findByDisplayValue('game/a.ogg');
    fireEvent.change(input, { target: { value: 'game/typed.ogg' } });
    live.rows = [withMusic('game-alpha', 'Alpha', 'game/elsewhere.ogg', '2026-07-28T13:00:00.000Z')];
    await push({ id: 'game-alpha', change: 'updated' });
    await waitFor(() => expect(games.getGame).toHaveBeenCalledTimes(2));
    expect(document.getElementById('music-dest-music-1')).toHaveValue('game/typed.ogg');

    // A clean row adopts the value another tab saved.
    fireEvent.change(document.getElementById('music-dest-music-1'), { target: { value: 'game/elsewhere.ogg' } });
    live.rows = [withMusic('game-alpha', 'Alpha', 'game/third.ogg', '2026-07-28T14:00:00.000Z')];
    await push({ id: 'game-alpha', change: 'updated' });
    await waitFor(() => expect(document.getElementById('music-dest-music-1')).toHaveValue('game/third.ogg'));
  });

  it('runs one integrity check for the page\'s own compile and its echo event', async () => {
    live.rows = [makeGame('game-alpha', 'Alpha')];
    games.getGameIntegrity.mockResolvedValue({
      readyToCompile: true, canLaunch: false, bundle: { status: 'missing' }, issues: [],
      counts: { spriteReady: 0, spriteTotal: 0, musicReady: 0, musicTotal: 0, artworkReady: 0, artworkTotal: 0, verifiedFiles: 0 },
      assets: { sprites: [], music: [], artwork: [] },
    });
    const built = makeGame('game-alpha', 'Alpha', '2026-07-28T13:00:00.000Z');
    let finish;
    games.compileGameAssets.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderAt('/game/game-alpha');
    const build = await screen.findByRole('button', { name: /build & verify/i });
    const before = games.getGameIntegrity.mock.calls.length;
    fireEvent.click(build);
    live.rows = [built];
    await push({ id: 'game-alpha', change: 'updated' });
    await waitFor(() => expect(games.getGame).toHaveBeenCalledTimes(2));
    await act(async () => { finish({ created: true, version: 1 }); });
    await waitFor(() => expect(games.getGame).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(games.listGames).not.toHaveBeenCalled();
    expect(games.getGameIntegrity.mock.calls.length - before).toBe(1);
  });

  it('shows no error toast for a request that fails after the game was deleted elsewhere', async () => {
    const error = vi.spyOn(toast, 'error');
    const info = vi.spyOn(toast, 'info');
    live.rows = [withMusic('game-alpha', 'Alpha', 'game/a.ogg', '2026-07-28T12:00:00.000Z')];
    let fail;
    games.unbindGameMusic.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    renderAt('/game/game-alpha?gameTab=assets');
    fireEvent.click(await screen.findByRole('button', { name: /^Unbind/ }));
    await waitFor(() => expect(games.unbindGameMusic).toHaveBeenCalled());
    expect(games.unbindGameMusic.mock.calls[0].at(-1)).toEqual({ silent: true });
    live.rows = [];
    await push({ id: 'game-alpha', change: 'deleted' });
    expect(await screen.findByText('Create a Game workspace')).toBeInTheDocument();
    await act(async () => { fail(Object.assign(new Error('Game not found'), { status: 404 })); });
    expect(info).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('still reports a failed write with the server message while the game is open', async () => {
    const error = vi.spyOn(toast, 'error');
    live.rows = [withMusic('game-alpha', 'Alpha', 'game/a.ogg', '2026-07-28T12:00:00.000Z')];
    games.unbindGameMusic.mockRejectedValueOnce(new Error('Binding is locked'));
    renderAt('/game/game-alpha?gameTab=assets');
    fireEvent.click(await screen.findByRole('button', { name: /^Unbind/ }));
    await waitFor(() => expect(error).toHaveBeenCalledWith('Binding is locked'));
  });

  it('does not leave Game B stuck loading when a deferred delete of Game A fails cross-route', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => {});
    let rejectDeleteA;
    let resolveGetB;
    games.deleteGame.mockImplementationOnce(() => new Promise((_, reject) => { rejectDeleteA = reject; }));
    const { navigate } = renderAt('/game/game-alpha');
    expect(await screen.findByDisplayValue('Alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    const confirmRow = await screen.findByRole('group', { name: 'Delete Alpha' });
    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(games.deleteGame).toHaveBeenCalledWith('game-alpha', { silent: true }));

    // Defer B's initial read, then navigate in the same mounted route component to B.
    games.getGame.mockImplementationOnce(() => new Promise((resolve) => { resolveGetB = resolve; }));
    navigate('/game/game-beta');
    expect(await screen.findByLabelText('Loading Game workspace')).toBeInTheDocument();

    // Reject A's delete while B's initial GET is still in flight.
    await act(async () => { rejectDeleteA(new Error('Game is busy')); });
    expect(error).not.toHaveBeenCalled();

    // Resolve B's GET; B must settle and render rather than stay stuck on the skeleton.
    await act(async () => { resolveGetB(makeGame('game-beta', 'Beta')); });
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading Game workspace')).not.toBeInTheDocument();
  });

  it('does not leave Game B stuck loading or redirect away when a deferred delete of Game A succeeds cross-route', async () => {
    const success = vi.spyOn(toast, 'success').mockImplementation(() => {});
    let resolveDeleteA;
    let resolveGetB;
    games.deleteGame.mockImplementationOnce(() => new Promise((resolve) => { resolveDeleteA = resolve; }));
    const { navigate } = renderAt('/game/game-alpha');
    expect(await screen.findByDisplayValue('Alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    const confirmRow = await screen.findByRole('group', { name: 'Delete Alpha' });
    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(games.deleteGame).toHaveBeenCalledWith('game-alpha', { silent: true }));

    // Defer B's initial read, then navigate in the same mounted route component to B.
    games.getGame.mockImplementationOnce(() => new Promise((resolve) => { resolveGetB = resolve; }));
    navigate('/game/game-beta');
    expect(await screen.findByLabelText('Loading Game workspace')).toBeInTheDocument();

    // Resolve A's delete while B's initial GET is still in flight.
    await act(async () => { resolveDeleteA({ id: 'game-alpha' }); });
    expect(success).not.toHaveBeenCalled();
    expect(screen.queryByText('Create a Game workspace')).not.toBeInTheDocument();

    // Resolve B's GET; B must settle and remain on Game B.
    await act(async () => { resolveGetB(makeGame('game-beta', 'Beta')); });
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading Game workspace')).not.toBeInTheDocument();
  });

  it('reloads and settles safely when a mutation response supersedes an in-flight initial load on the same route', async () => {
    let resolveRenameA;
    let resolveStaleGetA;
    let resolveFreshGetA;
    const renamedA = makeGame('game-alpha', 'Alpha Renamed', '2026-07-28T13:00:00.000Z');
    games.updateGame.mockImplementationOnce(() => new Promise((resolve) => { resolveRenameA = resolve; }));

    const { navigate } = renderAt('/game/game-alpha');
    const input = await screen.findByDisplayValue('Alpha');
    fireEvent.change(input, { target: { value: 'Alpha Renamed' } });
    fireEvent.blur(input);
    await waitFor(() => expect(games.updateGame).toHaveBeenCalledWith('game-alpha', { name: 'Alpha Renamed' }, { silent: true }));

    // Navigate away to B and back to A while A's rename is still in flight.
    navigate('/game/game-beta');
    expect(await screen.findByDisplayValue('Beta')).toBeInTheDocument();

    games.getGame
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleGetA = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFreshGetA = resolve; }));
    navigate('/game/game-alpha');
    expect(await screen.findByLabelText('Loading Game workspace')).toBeInTheDocument();

    // A's rename resolves while A's initial load is in flight, superseding it and triggering a fresh load.
    await act(async () => { resolveRenameA(renamedA); });
    // Even if the superseded initial read lands with stale data, it must be ignored.
    await act(async () => { resolveStaleGetA(makeGame('game-alpha', 'Alpha')); });
    // The fresh load settles loading and displays the renamed game.
    await act(async () => { resolveFreshGetA(renamedA); });
    expect(await screen.findByDisplayValue('Alpha Renamed')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading Game workspace')).not.toBeInTheDocument();
  });
});
