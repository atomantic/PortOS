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
vi.mock('../services/apiTracks.js', () => ({ listTracks: vi.fn(async () => []) }));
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
});
