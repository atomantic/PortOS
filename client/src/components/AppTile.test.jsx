import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiApps.js', () => ({
  handleSelfRestart: vi.fn(),
  launchNativeApp: vi.fn(),
  restartApp: vi.fn(),
  startApp: vi.fn(() => Promise.resolve({})),
  stopApp: vi.fn(),
}));

import { startApp } from '../services/apiApps.js';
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
