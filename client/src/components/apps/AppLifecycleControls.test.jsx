import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiApps.js', () => ({
  handleSelfRestart: vi.fn(),
  restartApp: vi.fn(),
  startApp: vi.fn(),
  stopApp: vi.fn(),
}));

import { handleSelfRestart, restartApp, startApp, stopApp } from '../../services/apiApps.js';
import AppLifecycleControls from './AppLifecycleControls';
import { useAppLifecycleActions } from './useAppLifecycleActions';

const APP = { id: 'app-1', name: 'Example App', type: 'node', overallStatus: 'stopped' };

function Harness({ app, density, onRefresh, hooks, showPendingIndicator }) {
  const lifecycle = useAppLifecycleActions(hooks);
  return (
    <AppLifecycleControls
      app={app}
      lifecycle={lifecycle}
      density={density}
      onRefresh={onRefresh}
      showPendingIndicator={showPendingIndicator}
    />
  );
}

const renderControls = (app, density, extra = {}) => render(<Harness app={{ ...APP, ...app }} density={density} {...extra} />);
const buttonNames = () => screen.queryAllByRole('button').map((b) => b.getAttribute('aria-label')).sort();

// Every surface must offer the same controls for the same app state.
const STATES = [
  ['pending', { overallStatus: 'pending' }, ['Checking Example App status']],
  ['stopped', { overallStatus: 'stopped' }, ['Start Example App']],
  ['crashed', { overallStatus: 'error' }, ['Start Example App']],
  ['online', { overallStatus: 'online' }, ['Restart Example App', 'Stop Example App']],
  ['degraded', { overallStatus: 'unknown', degraded: true }, ['Example App status unavailable — refresh', 'Why Example App status is unavailable']],
  ['non-PM2', { type: 'xcode', overallStatus: 'n/a' }, []],
  ['non-PM2 with lifecycle', { type: 'xcode', lifecycle: { start: 'x' }, overallStatus: 'stopped' }, ['Start Example App']],
];

describe('AppLifecycleControls', () => {
  beforeEach(() => vi.clearAllMocks());

  describe.each(['row', 'header', 'tile'])('%s density', (density) => {
    it.each(STATES)('offers the same controls for a %s app', (_name, overrides, expected) => {
      renderControls(overrides, density);
      expect(buttonNames()).toEqual(expected);
    });
  });

  it.each(['row', 'header', 'tile'])('marks the running action busy and disables the others (%s)', async (density) => {
    const user = userEvent.setup();
    let resolveStart;
    startApp.mockReturnValue(new Promise((resolve) => { resolveStart = resolve; }));
    renderControls({}, density);

    await user.click(screen.getByRole('button', { name: 'Start Example App' }));
    const button = screen.getByRole('button', { name: 'Start Example App' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.disabled).toBe(true);
    resolveStart({});
    await screen.findByRole('button', { name: 'Start Example App', busy: false });
  });

  it('disables PM2-dependent lifecycle controls while live status is pending', () => {
    renderControls({ overallStatus: 'pending' }, 'row');
    const button = screen.getByRole('button', { name: 'Checking Example App status' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  it('omits the pending button when showPendingIndicator is false', () => {
    renderControls({ overallStatus: 'pending' }, 'row', { showPendingIndicator: false });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('refreshes from the Retry status button and exposes an accessible reason tooltip', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderControls({ overallStatus: 'unknown', degraded: true }, 'row', { onRefresh });

    const refreshButton = screen.getByRole('button', { name: 'Example App status unavailable — refresh' });
    expect(refreshButton).toHaveTextContent('Retry status');
    expect(refreshButton).not.toHaveAttribute('title');
    await user.click(refreshButton);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(startApp).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Why Example App status is unavailable' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent(/Background process \(PM2\) status could not be read/);
  });

  it('hands off to the self-restart flow and stays busy', async () => {
    const user = userEvent.setup();
    restartApp.mockResolvedValue({ selfRestart: true });
    renderControls({ overallStatus: 'online' }, 'header');

    await user.click(screen.getByRole('button', { name: 'Restart Example App' }));
    expect(handleSelfRestart).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Restart Example App' }).getAttribute('aria-busy')).toBe('true');
  });

  it('reports start and stop results to the caller', async () => {
    const user = userEvent.setup();
    const onStarted = vi.fn();
    const onStopped = vi.fn();
    startApp.mockResolvedValue({ started: true });
    stopApp.mockResolvedValue({});
    const { rerender } = renderControls({}, 'row', { hooks: { onStarted, onStopped } });

    await user.click(screen.getByRole('button', { name: 'Start Example App' }));
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: APP.id }), { started: true });

    rerender(<Harness app={{ ...APP, overallStatus: 'online' }} density="row" hooks={{ onStarted, onStopped }} />);
    await user.click(screen.getByRole('button', { name: 'Stop Example App' }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(APP.id);
    expect(onStopped).toHaveBeenCalledTimes(1);
  });
});
