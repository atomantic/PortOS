import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiApps.js', () => ({
  handleSelfRestart: vi.fn(),
  launchNativeApp: vi.fn(),
  restartApp: vi.fn(),
  startApp: vi.fn(() => Promise.resolve({})),
  stopApp: vi.fn(),
}));

import { startApp, stopApp } from '../services/apiApps.js';
import { PORTOS_APP_ID } from '../services/apiCore.js';
import { PORTOS_STOP_WARNING } from './apps/constants';
import AppTile from './AppTile';

const APP = { id: 'app-1', name: 'Example App', type: 'node', pm2ProcessNames: ['example'], overallStatus: 'stopped' };

const renderTile = (overrides) => render(
  <MemoryRouter><AppTile app={{ ...APP, ...overrides }} onUpdate={vi.fn()} /></MemoryRouter>,
);

describe('AppTile start controls', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the error badge and a working Start for a crashed app', async () => {
    const user = userEvent.setup();
    renderTile({ overallStatus: 'error' });

    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /status unavailable/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start Example App' }));
    expect(startApp).toHaveBeenCalledExactlyOnceWith(APP.id);
  });

  it('keeps Status unavailable, with no Start, for a degraded app', () => {
    renderTile({ overallStatus: 'unknown', degraded: true });

    expect(screen.getByRole('button', { name: 'Example App status unavailable — refresh' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start Example App' })).toBeNull();
  });
});

describe('AppTile stop and non-PM2 gating', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks before stopping PortOS itself and stops only on confirmation', async () => {
    const user = userEvent.setup();
    stopApp.mockResolvedValue({});
    renderTile({ id: PORTOS_APP_ID, name: 'PortOS', overallStatus: 'online' });

    await user.click(screen.getByRole('button', { name: 'Stop PortOS' }));
    expect(stopApp).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: PORTOS_STOP_WARNING })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(stopApp).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: PORTOS_STOP_WARNING })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Stop PortOS' }));
    await user.click(within(screen.getByRole('group', { name: PORTOS_STOP_WARNING })).getByRole('button', { name: 'Stop PortOS' }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(PORTOS_APP_ID);
  });

  it('stops other apps immediately', async () => {
    const user = userEvent.setup();
    stopApp.mockResolvedValue({});
    renderTile({ overallStatus: 'online' });

    await user.click(screen.getByRole('button', { name: 'Stop Example App' }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(APP.id);
  });

  it('offers no Start for a non-PM2 app but keeps its native launch', () => {
    renderTile({ type: 'xcode', overallStatus: 'n/a', nativeLaunch: { label: 'Open in Xcode' } });

    expect(screen.queryByRole('button', { name: 'Start Example App' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Launch Open in Xcode for Example App' })).toBeTruthy();
  });
});
