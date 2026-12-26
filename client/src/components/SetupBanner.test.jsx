import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../lib/router/index.js';

vi.mock('../services/apiAppShell.js', () => ({
  getCapabilities: vi.fn(),
}));

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  const socket = new EventEmitter();
  return { default: Object.assign(socket, { emit: vi.fn(socket.emit.bind(socket)) }) };
});

import socket from '../services/socket';
import * as api from '../services/apiAppShell.js';
import { setFirstRunCardVisible } from '../lib/firstRunMissions.js';
import SetupBanner from './SetupBanner';

const incomplete = {
  setup: { total: 2, ready: 0, remaining: 2, complete: false },
  network: { setup: { nextStep: { id: 'magic-dns', title: 'Enable MagicDNS' } } },
  capabilities: [
    { id: 'network', setupRequired: true, setupComplete: false },
    { id: 'providers', setupRequired: true, setupComplete: false },
  ],
};

const renderBanner = (initialEntry = '/') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <SetupBanner />
    <Routes>
      <Route path="/" element={null} />
      <Route path="/apps" element={<div>Apps</div>} />
      <Route path="/capabilities" element={<Link to="/">Leave setup</Link>} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  setFirstRunCardVisible(false);
});

describe('SetupBanner', () => {
  it('names the next network blocker and missing provider, then opens setup', async () => {
    api.getCapabilities.mockResolvedValue(incomplete);
    renderBanner();

    const messageEl = await screen.findByText('Finish setup: Enable MagicDNS and a ready AI provider.');
    expect(messageEl).toBeInTheDocument();
    expect(messageEl.className).not.toContain('line-clamp-2');
    await userEvent.click(screen.getByRole('button', { name: 'Review setup' }));
    expect(await screen.findByRole('link', { name: 'Leave setup' })).toBeInTheDocument();
    expect(api.getCapabilities).toHaveBeenCalledTimes(2);
    await userEvent.click(screen.getByRole('link', { name: 'Leave setup' }));
    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalledTimes(3));
  });

  it('dismisses only the current setup state for the browser session', async () => {
    api.getCapabilities.mockResolvedValue(incomplete);
    const { unmount } = renderBanner();
    await userEvent.click(await screen.findByRole('button', { name: 'Later' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument());

    unmount();
    renderBanner();
    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument();
  });

  it('reappears when setup progresses to a different incomplete state', async () => {
    api.getCapabilities.mockResolvedValue(incomplete);
    const { unmount } = renderBanner();
    await userEvent.click(await screen.findByRole('button', { name: 'Later' }));
    unmount();

    api.getCapabilities.mockResolvedValue({
      ...incomplete,
      capabilities: incomplete.capabilities.map((entry) => entry.id === 'providers'
        ? { ...entry, summary: '1 enabled · sign-in required' }
        : entry),
    });
    renderBanner();

    expect(await screen.findByRole('button', { name: 'Review setup' })).toBeInTheDocument();
  });

  it('stays hidden after essential setup is complete', async () => {
    api.getCapabilities.mockResolvedValue({
      ...incomplete,
      setup: { total: 2, ready: 2, remaining: 0, complete: true },
    });
    renderBanner();
    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument();
    expect(socket.emit).not.toHaveBeenCalledWith('readiness:subscribe');
  });

  it('hides on a readiness event and releases the subscription', async () => {
    api.getCapabilities.mockResolvedValue(incomplete);
    renderBanner();
    expect(await screen.findByRole('button', { name: 'Review setup' })).toBeInTheDocument();
    // The room is joined in an effect, which can run after the banner is already on screen.
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('readiness:subscribe'));

    api.getCapabilities.mockResolvedValue({ ...incomplete, setup: { complete: true } });
    await act(async () => { socket.emit('capabilities:changed', {}); });

    expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument();
    expect(socket.emit).toHaveBeenCalledWith('readiness:unsubscribe');
    socket.emit.mockClear();
    await act(async () => { socket.emit('connect'); });
    expect(socket.emit).not.toHaveBeenCalledWith('readiness:subscribe');
  });

  it('suppresses itself on / while FirstRunCard is visible, and appears on other routes', async () => {
    api.getCapabilities.mockResolvedValue(incomplete);
    setFirstRunCardVisible(true);
    const { unmount } = renderBanner('/');
    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument();

    await act(async () => { setFirstRunCardVisible(false); });
    expect(await screen.findByRole('button', { name: 'Review setup' })).toBeInTheDocument();
    unmount();

    setFirstRunCardVisible(true);
    renderBanner('/apps');
    const reviewBtn = await screen.findByRole('button', { name: 'Review setup' });
    const laterBtn = screen.getByRole('button', { name: 'Later' });
    expect(reviewBtn.parentElement).toHaveClass('flex-row');
    expect(reviewBtn.parentElement).not.toHaveClass('flex-col');
    expect(reviewBtn).toHaveClass('min-h-[44px]');
    expect(laterBtn).toHaveClass('min-h-[44px]');
  });

  it('does not warn about Tailscale on non-Dashboard routes when network has setupRequired: false', async () => {
    api.getCapabilities.mockResolvedValue({
      setup: { total: 1, ready: 0, remaining: 1, complete: false },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false, summary: 'HTTP only' },
        { id: 'providers', setupRequired: true, setupComplete: false, summary: 'No AI providers configured' },
      ],
    });
    renderBanner('/apps');

    const messageEl = await screen.findByText('Finish setup: a ready AI provider.');
    expect(messageEl).toBeInTheDocument();
    expect(screen.queryByText(/Tailscale/i)).not.toBeInTheDocument();
  });

  it('stays hidden on non-Dashboard routes when all required capabilities are complete and only optional Tailscale is incomplete', async () => {
    api.getCapabilities.mockResolvedValue({
      setup: { total: 1, ready: 1, remaining: 0, complete: true },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false, summary: 'HTTP only' },
        { id: 'providers', setupRequired: true, setupComplete: true, summary: '1 enabled · 1 ready' },
      ],
    });
    renderBanner('/apps');

    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalled());
    expect(screen.queryByTestId('setup-banner')).not.toBeInTheDocument();
    expect(screen.queryByText(/Tailscale/i)).not.toBeInTheDocument();
  });

  it('keeps dismissal active when only optional network state changes', async () => {
    const freshInstall = {
      setup: { total: 1, ready: 0, remaining: 1, complete: false },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false, summary: 'HTTP only' },
        { id: 'providers', setupRequired: true, setupComplete: false, summary: 'No AI providers configured' },
      ],
    };
    api.getCapabilities.mockResolvedValue(freshInstall);
    const { unmount } = renderBanner('/apps');
    await userEvent.click(await screen.findByRole('button', { name: 'Later' }));
    unmount();

    api.getCapabilities.mockResolvedValue({
      ...freshInstall,
      network: { setup: { nextStep: { id: 'magic-dns', title: 'Enable MagicDNS' } } },
      capabilities: freshInstall.capabilities.map((entry) => (
        entry.id === 'network' ? { ...entry, summary: 'Tailscale installed' } : entry
      )),
    });
    renderBanner('/apps');
    await waitFor(() => expect(api.getCapabilities).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole('button', { name: 'Review setup' })).not.toBeInTheDocument();
  });
});
