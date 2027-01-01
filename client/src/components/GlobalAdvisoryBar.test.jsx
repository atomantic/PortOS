import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const mockApi = vi.hoisted(() => ({
  getCapabilities: vi.fn(),
  getDatabaseConnectivity: vi.fn(),
  invalidateReads: vi.fn(),
}));

vi.mock('../services/apiAppShell.js', () => ({
  getCapabilities: mockApi.getCapabilities,
}));
vi.mock('../services/apiDatabase.js', () => ({
  getDatabaseConnectivity: mockApi.getDatabaseConnectivity,
}));
vi.mock('../services/apiCore.js', () => ({
  invalidateReads: mockApi.invalidateReads,
}));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  const socket = new EventEmitter();
  return { default: Object.assign(socket, { emit: vi.fn(socket.emit.bind(socket)) }) };
});

import GlobalAdvisoryBar, {
  GlobalAdvisoryProvider,
  useRegisterGlobalAdvisory,
} from './GlobalAdvisoryBar.jsx';
import DatabaseStatusBanner from './DatabaseStatusBanner.jsx';
import SetupBanner from './SetupBanner.jsx';
import {
  reportDatabaseAvailable,
  reportDatabaseUnavailable,
  resetDatabaseStatus,
} from '../services/databaseStatus.js';
import { setFirstRunCardVisible } from '../lib/firstRunMissions.js';

const INCOMPLETE_SETUP = {
  setup: { total: 2, ready: 0, remaining: 2, complete: false },
  network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
  capabilities: [
    { id: 'network', setupRequired: true, setupComplete: false },
    { id: 'providers', setupRequired: true, setupComplete: false },
  ],
};

function MockAdvisoryProducer({ id, severity, order, tone, text, active = true }) {
  useRegisterGlobalAdvisory(
    id,
    active
      ? {
          severity,
          order,
          tone: tone || severity,
          content: <span>{text}</span>,
        }
      : null,
  );
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  resetDatabaseStatus();
  setFirstRunCardVisible(false);
  mockApi.getCapabilities.mockResolvedValue(INCOMPLETE_SETUP);
});

afterEach(() => {
  cleanup();
});

describe('GlobalAdvisoryBar', () => {
  it('ranks active advisories by severity (error, then warning, then info) and caps visible banners to one', () => {
    render(
      <GlobalAdvisoryProvider>
        <MockAdvisoryProducer id="info-item" severity="info" order={60} text="Update available: v2.0.0" />
        <MockAdvisoryProducer id="warn-item" severity="warning" order={50} text="Finish setup: Install Tailscale" />
        <MockAdvisoryProducer id="err-item" severity="error" order={10} text="PostgreSQL is unreachable" />
        <GlobalAdvisoryBar />
      </GlobalAdvisoryProvider>,
    );

    const bar = screen.getByTestId('global-advisory-bar');
    expect(within(bar).getByText('PostgreSQL is unreachable')).toBeInTheDocument();
    expect(screen.queryByText('Finish setup: Install Tailscale')).not.toBeInTheDocument();
    expect(screen.queryByText('Update available: v2.0.0')).not.toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: /\+2 more/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.className).toContain('port-hit-target-24');
    expect(toggle.className).toContain('pointer-coarse:min-h-11');
    expect(toggle.className).toContain('pointer-coarse:min-w-11');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const queue = screen.getByTestId('global-advisory-queue');
    const items = within(queue).getAllByRole('status');
    expect(items[0]).toHaveTextContent('Finish setup: Install Tailscale');
    expect(items[1]).toHaveTextContent('Update available: v2.0.0');
  });

  it('shows only DatabaseStatusBanner with +1 more when SetupBanner is also active, reveals full SetupBanner on expand, and promotes SetupBanner on dismiss', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');

    render(
      <MemoryRouter initialEntries={['/cos/dashboard']}>
        <GlobalAdvisoryProvider>
          <SetupBanner />
          <DatabaseStatusBanner />
          <GlobalAdvisoryBar />
          <Routes>
            <Route path="/cos/dashboard" element={<main>Chief of Staff</main>} />
            <Route path="/capabilities" element={<main>Capabilities</main>} />
          </Routes>
        </GlobalAdvisoryProvider>
      </MemoryRouter>,
    );

    // Wait for SetupBanner to fetch capabilities and register with the coordinator.
    const toggle = await screen.findByRole('button', { name: /\+1 more/ });
    expect(screen.getByTestId('database-status-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-banner')).not.toBeInTheDocument();
    expect(toggle.className).toContain('port-hit-target-24');
    expect(toggle.className).toContain('pointer-coarse:min-h-11');
    expect(toggle.className).toContain('pointer-coarse:min-w-11');
    const dismissButton = screen.getByRole('button', { name: 'Dismiss database status banner' });
    expect(toggle.parentElement).toBe(dismissButton.parentElement);

    // Expand +1 more to reveal full untruncated SetupBanner copy and actions.
    fireEvent.click(toggle);
    const setupBanner = screen.getByTestId('setup-banner');
    const setupMessage = within(setupBanner).getByText('Finish setup: Install Tailscale and a ready AI provider.');
    expect(setupMessage).toBeInTheDocument();
    expect(setupMessage.className).not.toContain('line-clamp-2');
    expect(within(setupBanner).getByRole('button', { name: 'Review setup' })).toBeInTheDocument();
    expect(within(setupBanner).getByRole('button', { name: 'Later' })).toBeInTheDocument();

    // Collapse back before dismissing the primary advisory.
    fireEvent.click(toggle);
    expect(screen.queryByTestId('setup-banner')).not.toBeInTheDocument();

    // Dismiss DatabaseStatusBanner -> SetupBanner automatically promotes into the primary slot.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss database status banner' }));
    await waitFor(() => {
      expect(screen.queryByTestId('database-status-banner')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('setup-banner')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+\d+ more/ })).not.toBeInTheDocument();
  });

  it('promotes the next queued advisory when the highest-priority advisory resolves automatically', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');

    render(
      <MemoryRouter initialEntries={['/cos/dashboard']}>
        <GlobalAdvisoryProvider>
          <SetupBanner />
          <DatabaseStatusBanner />
          <GlobalAdvisoryBar />
        </GlobalAdvisoryProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: /\+1 more/ })).toBeInTheDocument();
    expect(screen.queryByTestId('setup-banner')).not.toBeInTheDocument();

    act(() => reportDatabaseAvailable());

    await waitFor(() => {
      expect(screen.queryByTestId('database-status-banner')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('setup-banner')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+\d+ more/ })).not.toBeInTheDocument();
  });
});
