import { useEffect, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { FAKE_LIVE_SESSION, installFakeVivixLive, removeFakeVivixLive } from '../test/fakeVivixLive.js';

const api = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn(), save: vi.fn(), listVoices: vi.fn() }));
const catalogStore = vi.hoisted(() => {
  const listeners = new Set();
  return {
    value: { keyConfigured: true },
    set(next) {
      this.value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock('../services/apiVivixLive.js', () => ({
  VIVIX_LIVE_PLAYER_URL: '/api/video-gen/vivix-live/player.js', prepareVivixLivePlayer: vi.fn(), uploadVivixLiveAudio: vi.fn(),
  listVivixLiveVoices: api.listVoices,
  startVivixLiveSession: api.start, closeVivixLiveSession: api.close, saveVivixLiveRecording: api.save,
}));
vi.mock('../hooks/useVivixCatalog.js', () => ({
  useVivixCatalog: () => {
    const [catalog, setCatalog] = useState(() => catalogStore.value);
    useEffect(() => catalogStore.subscribe(() => setCatalog(catalogStore.value)), []);
    return { catalog };
  },
}));
vi.mock('../components/videoGen/VivixCatalogStatus.jsx', () => ({ default: () => null }));
vi.mock('../components/imageGen/GalleryImagePicker.jsx', () => ({
  default: ({ open, onSelect }) => open && <button type="button" onClick={() => onSelect({ filename: 'portrait.png' })}>Pick portrait.png</button>,
}));

const { default: AvatarStudio } = await import('./AvatarStudio.jsx');

let fake;
let router;
const click = (name) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const leave = () => act(async () => { await router.navigate('/away'); });

async function openLiveSession() {
  router = createMemoryRouter([{ path: '/studio', element: <AvatarStudio /> }, { path: '/away', element: <p>Another page</p> }], { initialEntries: ['/studio'] });
  render(<RouterProvider router={router} />);
  await click('Choose portrait');
  await click('Pick portrait.png');
  fireEvent.change(screen.getByLabelText('Persona'), { target: { value: 'A calm narrator.' } });
  await screen.findByRole('option', { name: 'Example voice' });
  await click('Start live session');
  await waitFor(() => expect(fake.sockets).toHaveLength(1));
  act(() => fake.showAvatar());
}

beforeEach(() => {
  fake = installFakeVivixLive();
  catalogStore.value = { keyConfigured: true };
  api.listVoices.mockReset().mockResolvedValue({ voices: [{ id: 'voice-1', name: 'Example voice' }] });
  api.start.mockReset().mockResolvedValue(FAKE_LIVE_SESSION);
  api.close.mockReset().mockResolvedValue({ status: 'closed' });
  api.save.mockReset().mockResolvedValue({ id: 'take-1' });
});
afterEach(removeFakeVivixLive);

describe('AvatarStudio unsaved take', () => {
  it('leaves without asking, and closes the session, when nothing was recorded', async () => {
    await openLiveSession();
    await leave();
    expect(screen.getByText('Another page')).toBeInTheDocument();
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sess_1', { silent: true });
  });

  it('holds a navigation while recording: staying keeps the session and take, saving lets it go', async () => {
    await openLiveSession();
    await click('Record take');
    await leave();
    const confirm = screen.getByRole('group', { name: 'Discard the unsaved avatar take' });
    expect(confirm).toHaveTextContent('Leave and discard the take you are recording?');
    await click('Stay');
    expect(confirm).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop and save take' })).toBeEnabled();
    expect(api.close).not.toHaveBeenCalled();

    // A failed save keeps the take, so leaving still asks.
    api.save.mockRejectedValueOnce(new Error('disk full'));
    await click('Stop and save take');
    expect(screen.getByText('Could not save the take: disk full')).toBeInTheDocument();
    await leave();
    expect(screen.getByRole('group', { name: 'Discard the unsaved avatar take' })).toHaveTextContent('Leave and discard your unsaved take?');
    await click('Save take');
    expect(await screen.findByText('Another page')).toBeInTheDocument();
    expect(api.save).toHaveBeenLastCalledWith(expect.any(Blob), expect.objectContaining({ persona: 'A calm narrator.' }), { silent: true });
  });

  it('discarding stops the recording, leaves and closes the session', async () => {
    await openLiveSession();
    await click('Record take');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await leave();
    await click('Discard take');
    expect(await screen.findByText('Another page')).toBeInTheDocument();
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sess_1', { silent: true });
    expect(api.save).not.toHaveBeenCalled();
  });

  it('recovers from a voice-list load failure via ListLoadError Retry without losing form inputs', async () => {
    api.listVoices
      .mockRejectedValueOnce(new Error('Voice service offline'))
      .mockResolvedValueOnce({ voices: [{ id: 'voice-1', name: 'Example voice' }] });

    router = createMemoryRouter([{ path: '/studio', element: <AvatarStudio /> }], { initialEntries: ['/studio'] });
    render(<RouterProvider router={router} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load voices — Voice service offline');

    await click('Choose portrait');
    await click('Pick portrait.png');
    fireEvent.change(screen.getByLabelText('Persona'), { target: { value: 'A calm narrator.' } });
    expect(screen.getByRole('button', { name: 'Start live session' })).toBeDisabled();

    await click('Retry');
    expect(await screen.findByRole('option', { name: 'Example voice' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('portrait.png')).toBeInTheDocument();
    expect(screen.getByLabelText('Persona')).toHaveValue('A calm narrator.');
    expect(screen.getByRole('button', { name: 'Start live session' })).toBeEnabled();
    expect(api.listVoices).toHaveBeenCalledTimes(2);
  });

  it('skips fetching voices while catalog is null or keyConfigured is false and loads them once keyConfigured becomes true', async () => {
    catalogStore.value = null;
    router = createMemoryRouter([{ path: '/studio', element: <AvatarStudio /> }], { initialEntries: ['/studio'] });
    render(<RouterProvider router={router} />);

    expect(api.listVoices).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { name: 'Loading voices…' })).toBeInTheDocument();

    act(() => catalogStore.set({ keyConfigured: false, error: 'no Vivix API key is configured (Settings → Credentials)' }));

    expect(api.listVoices).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { name: 'Add a Vivix API key first' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => catalogStore.set({ keyConfigured: true }));

    expect(await screen.findByRole('option', { name: 'Example voice' })).toBeInTheDocument();
    expect(api.listVoices).toHaveBeenCalledTimes(1);
  });

  it('still fetches voices and preserves Retry when catalog fails with a network error (keyConfigured undefined)', async () => {
    catalogStore.value = { available: null, balances: [], unsupported: [], stale: true, error: 'Failed to fetch' };
    api.listVoices
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ voices: [{ id: 'voice-1', name: 'Example voice' }] });

    router = createMemoryRouter([{ path: '/studio', element: <AvatarStudio /> }], { initialEntries: ['/studio'] });
    render(<RouterProvider router={router} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load voices — Network down');
    await click('Retry');
    expect(await screen.findByRole('option', { name: 'Example voice' })).toBeInTheDocument();
    expect(api.listVoices).toHaveBeenCalledTimes(2);
  });

  it('clears a stale voicesError when catalog refreshes to keyConfigured false and reloads when a key is added', async () => {
    api.listVoices
      .mockRejectedValueOnce(new Error('Add a Vivix API key in Settings → Credentials first'))
      .mockResolvedValueOnce({ voices: [{ id: 'voice-1', name: 'Example voice' }] });

    router = createMemoryRouter([{ path: '/studio', element: <AvatarStudio /> }], { initialEntries: ['/studio'] });
    render(<RouterProvider router={router} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load voices');

    act(() => catalogStore.set({ keyConfigured: false }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Add a Vivix API key first' })).toBeInTheDocument();

    await act(async () => catalogStore.set({ keyConfigured: true }));

    expect(await screen.findByRole('option', { name: 'Example voice' })).toBeInTheDocument();
    expect(api.listVoices).toHaveBeenCalledTimes(2);
  });
});
