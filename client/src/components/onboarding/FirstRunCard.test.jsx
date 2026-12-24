import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

const mock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getInstanceFeatures: vi.fn(),
  updateInstanceFeature: vi.fn(),
  getCapabilities: vi.fn(),
}));

// FirstRunCard and useInstanceFeatures import apiAppShell.js directly, not the api barrel (#16562, #16813).
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: mock.getSettings,
  updateSettings: mock.updateSettings,
  getInstanceFeatures: mock.getInstanceFeatures,
  updateInstanceFeature: mock.updateInstanceFeature,
  getCapabilities: mock.getCapabilities,
}));
vi.mock('../ui/Toast');

import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import {
  FIRST_RUN_HIDE_SETTING,
  FIRST_RUN_MISSIONS,
  FIRST_RUN_SESSION_KEY,
} from '../../lib/firstRunMissions.js';
import { PasswordRiskBlocksWelcome } from '../PasswordRiskWarning.jsx';
import FirstRunCard from './FirstRunCard.jsx';

const FEATURES = [
  { id: 'create', enabled: true },
  { id: 'brain', enabled: true },
  { id: 'models', enabled: true },
  { id: 'devtools', enabled: true },
  { id: 'identity', enabled: true },
  { id: 'calendar', enabled: true },
  { id: 'cos', enabled: true },
  { id: 'comms', enabled: true },
  { id: 'health', enabled: false },
  { id: 'gsd', enabled: false },
  { id: 'post', enabled: true },
];

const heading = 'Where do you want to start?';

const renderCard = async (path = '/', { passwordRisk = false } = {}) => {
  const router = createMemoryRouter([
    { path: '/', element: <FirstRunCard /> },
    { path: '/apps', element: <FirstRunCard /> },
    { path: '/start-story', element: <div>Start a story</div> },
    { path: '/brain/inbox', element: <div>Brain inbox</div> },
    { path: '/cos/tasks', element: <div>CoS tasks</div> },
    { path: '/settings/security', element: <div>Security settings</div> },
    { path: '/ai/presets', element: <div>AI presets</div> },
    { path: '/capabilities', element: <div>Capabilities</div> },
  ], { initialEntries: [path] });
  render(
    <PasswordRiskBlocksWelcome.Provider value={passwordRisk}>
      <RouterProvider router={router} />
    </PasswordRiskBlocksWelcome.Provider>,
  );
  await act(async () => {});
  return router;
};

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
  __resetInstanceFeatureCache();
  mock.getSettings.mockResolvedValue({});
  mock.updateSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
  mock.getInstanceFeatures.mockResolvedValue({ features: FEATURES });
  mock.getCapabilities.mockResolvedValue({
    capabilities: [
      { id: 'providers', status: 'unconfigured', setupComplete: false, settingsPath: '/ai/presets' },
      { id: 'network', status: 'unconfigured', setupComplete: false, settingsPath: '/capabilities' },
    ],
  });
  mock.updateInstanceFeature.mockImplementation(async (id, enabled) => ({
    features: FEATURES.map((feature) => (
      feature.id === id ? { ...feature, enabled } : feature
    )),
  }));
});

describe('FirstRunCard show/hide', () => {
  it('shows on / after settings load', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    for (const mission of FIRST_RUN_MISSIONS) {
      expect(screen.getByRole('button', { name: new RegExp(mission.label) })).toBeInTheDocument();
    }
  });

  it('never shows on a deep link, even when forced on', async () => {
    await renderCard('/apps?firstRun=1');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });

  it('persists Explore on my own for future sessions', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Explore on my own' }));
    await waitFor(() => {
      expect(mock.updateSettings).toHaveBeenCalledWith(
        { [FIRST_RUN_HIDE_SETTING]: true },
        { silent: true },
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    });
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
  });

  it('keeps the X dismissal session-only', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss for this session' }));
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
    expect(mock.updateSettings).not.toHaveBeenCalled();
  });

  it('lets ?firstRun=1 force the card on even when durably suppressed', async () => {
    mock.getSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
    await renderCard('/?firstRun=1');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
  });

  it('lets ?firstRun=0 force the card off', async () => {
    await renderCard('/?firstRun=0');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });
});

describe('FirstRunCard durable suppress', () => {
  it('stays hidden when general settings already suppress it', async () => {
    mock.getSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
    await renderCard('/');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });

  it('writes hideFirstRunCard on general settings, not localStorage', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "Don't show this again" }));
    await waitFor(() => {
      expect(mock.updateSettings).toHaveBeenCalledWith(
        { [FIRST_RUN_HIDE_SETTING]: true },
        { silent: true },
      );
    });
    expect(localStorage.getItem(FIRST_RUN_HIDE_SETTING)).toBe(null);
    expect(localStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe(null);
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    });
  });
});

describe('FirstRunCard mission feature writes', () => {
  it('enables and disables the scoped domain set for Personal knowledge, then lands on /brain/inbox', async () => {
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Personal knowledge/ }));
    await waitFor(() => {
      expect(mock.updateInstanceFeature).toHaveBeenCalledWith('health', true, { silent: true });
    });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('create', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('models', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('devtools', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('cos', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('comms', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('post', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledTimes(7);
    expect(mock.updateSettings).toHaveBeenCalledWith(
      { [FIRST_RUN_HIDE_SETTING]: true },
      { silent: true },
    );
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/brain/inbox');
    });
  });

  it('scopes domains for Creative studio and navigates to /start-story', async () => {
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Creative studio/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/start-story');
    });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('brain', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('calendar', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('cos', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('comms', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('devtools', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('identity', false, { silent: true });
    expect(mock.updateInstanceFeature).toHaveBeenCalledWith('post', false, { silent: true });
    // health is already false, create and models are already true -> 7 writes
    expect(mock.updateInstanceFeature).toHaveBeenCalledTimes(7);
    expect(mock.updateSettings).toHaveBeenCalledWith(
      { [FIRST_RUN_HIDE_SETTING]: true },
      { silent: true },
    );
  });

  it('highlights the active mission card when current features match its domain scope', async () => {
    mock.getInstanceFeatures.mockResolvedValue({
      features: FEATURES.map((feature) => ({
        ...feature,
        enabled: feature.id === 'create' || feature.id === 'models',
      })),
    });
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    const creativeButton = screen.getByRole('button', { name: /Creative studio/ });
    expect(creativeButton).toHaveAttribute('aria-pressed', 'true');
    expect(creativeButton).toHaveTextContent('Active');
  });

  it('persists the mission choice even when its feature cannot be enabled', async () => {
    mock.updateInstanceFeature.mockRejectedValue(new Error('feature unavailable'));
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Personal knowledge/ }));
    await waitFor(() => {
      expect(mock.updateSettings).toHaveBeenCalledWith(
        { [FIRST_RUN_HIDE_SETTING]: true },
        { silent: true },
      );
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/brain/inbox');
    });
  });
});

describe('FirstRunCard essential setup checklist', () => {
  it('renders inline without opening a modal and navigates to /settings/security when passwordRisk is true', async () => {
    const router = await renderCard('/', { passwordRisk: true });
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Essential setup')).toBeInTheDocument();
    expect(screen.getByText('Host security')).toBeInTheDocument();
    expect(screen.getByText('Action needed')).toBeInTheDocument();
    expect(screen.getByText('AI provider')).toBeInTheDocument();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.getByText('Tailscale HTTPS')).toBeInTheDocument();
    expect(screen.getByText('Optional')).toBeInTheDocument();

    const setPasswordLink = screen.getByRole('link', { name: 'Set password' });
    expect(setPasswordLink).toHaveAttribute('href', '/settings/security');
    fireEvent.click(setPasswordLink);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/settings/security');
    });
  });

  it('reflects ready capabilities and protected host security status', async () => {
    mock.getCapabilities.mockResolvedValue({
      capabilities: [
        { id: 'providers', status: 'ok', setupComplete: true, settingsPath: '/ai/presets' },
        { id: 'network', status: 'ok', setupComplete: true, settingsPath: '/capabilities' },
      ],
    });
    await renderCard('/', { passwordRisk: false });
    expect(await screen.findByText('Protected')).toBeInTheDocument();
    expect(await screen.findAllByText('Ready')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/settings/security');
  });
});
