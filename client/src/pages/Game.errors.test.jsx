/**
 * Game studio page: a refused write shows the server's reason, never a fixed guess.
 * The bind call runs through the real request(), so its own toast is what the user sees.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import toast from '../components/ui/Toast';

vi.mock('../services/apiApps.js', () => ({
  getApps: vi.fn(async () => [{ id: 'app-1', name: 'Example App' }]),
  startApp: vi.fn(),
  launchNativeApp: vi.fn(),
}));
vi.mock('../services/apiSprites.js', () => ({
  listSpriteRecords: vi.fn(async () => [{ id: 'hero', name: 'Hero', kind: 'character', status: 'ready' }]),
}));
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => []) }));
vi.mock('../services/apiImageVideo.js', () => ({ getGalleryImages: vi.fn(async () => []) }));

const { default: Game } = await import('./Game.jsx');

const REFUSAL = 'Sprite hero has no verified frames to bind';
const GAME = {
  id: 'example-game',
  appId: 'app-1',
  name: 'Example Game',
  spriteBindings: [],
  musicBindings: [],
  artworkBindings: [],
  feedbackHistory: [],
  compiledManifest: null,
  updatedAt: '2026-07-28T12:00:00.000Z',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Game page write failures', () => {
  it('shows the server message when a sprite bind is refused', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const path = String(url);
      if (init?.method === 'POST' && path.endsWith('/sprites')) {
        return Response.json({ error: REFUSAL, code: 'VALIDATION_ERROR' }, { status: 400 });
      }
      if (path.endsWith('/integrity')) return Response.json(null);
      return Response.json([GAME]);
    }));
    render(
      <MemoryRouter initialEntries={['/game/example-game?gameTab=assets']}>
        <Routes><Route path="/game/:id" element={<Game />} /></Routes>
      </MemoryRouter>,
    );

    fireEvent.change(await screen.findByLabelText('Sprite record'), { target: { value: 'hero' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bind' })[0]);

    await waitFor(() => expect(errorToast).toHaveBeenCalledWith(REFUSAL));
    expect(errorToast).not.toHaveBeenCalledWith('Game update failed');
    expect(errorToast).toHaveBeenCalledTimes(1);
  });

  const renderGame = () => render(
    <MemoryRouter initialEntries={['/game/example-game']}>
      <Routes>
        <Route path="/game/:id" element={<Game />} />
        <Route path="/game" element={<div>Games index</div>} />
      </Routes>
    </MemoryRouter>,
  );

  it('renames a Game and shows the server message when the rename is refused', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => {});
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const path = String(url);
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body);
        calls.push(body);
        return body.name === 'Taken'
          ? Response.json({ error: 'That name is taken', code: 'VALIDATION_ERROR' }, { status: 400 })
          : Response.json({ ...GAME, name: body.name });
      }
      if (path.endsWith('/integrity')) return Response.json(null);
      return Response.json([GAME]);
    }));
    renderGame();

    const input = await screen.findByLabelText('Game name');
    fireEvent.change(input, { target: { value: 'Renamed Game' } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByLabelText('Game name')).toHaveValue('Renamed Game'));
    expect(calls).toEqual([{ name: 'Renamed Game' }]);

    fireEvent.change(screen.getByLabelText('Game name'), { target: { value: 'Taken' } });
    fireEvent.blur(screen.getByLabelText('Game name'));
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('Could not rename the Game: That name is taken'));
    // The refused name stays in the field to correct, and the next blur sends it again.
    expect(screen.getByLabelText('Game name')).toHaveValue('Taken');
    fireEvent.blur(screen.getByLabelText('Game name'));
    await waitFor(() => expect(calls).toEqual([{ name: 'Renamed Game' }, { name: 'Taken' }, { name: 'Taken' }]));
  });

  it('deletes a Game only after inline confirmation and returns to the index', async () => {
    vi.spyOn(toast, 'success').mockImplementation(() => {});
    const deletes = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const path = String(url);
      if (init?.method === 'DELETE') { deletes.push(path); return Response.json({ id: GAME.id }); }
      if (path.endsWith('/integrity')) return Response.json(null);
      return Response.json([GAME]);
    }));
    renderGame();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Game' }));
    expect(deletes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Delete Game' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Game' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Games index')).toBeInTheDocument();
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatch(/\/games\/example-game$/);
  });

  it('keeps the Game and shows the server message when delete is refused', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const path = String(url);
      if (init?.method === 'DELETE') {
        return Response.json({ error: 'Game is busy', code: 'CONFLICT' }, { status: 409 });
      }
      if (path.endsWith('/integrity')) return Response.json(null);
      return Response.json([GAME]);
    }));
    renderGame();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Game' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('Could not delete the Game: Game is busy'));
    expect(screen.getByLabelText('Game name')).toBeInTheDocument();
    expect(screen.queryByText('Games index')).not.toBeInTheDocument();
  });
});
