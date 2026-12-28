import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import SoftwareAutoMaintenancePanel from './SoftwareAutoMaintenancePanel';
import { getSoftwareAutoMaintenanceStatus, patchSettingsSlice } from '../../services/apiSystem.js';

const listeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: vi.fn((name, handler) => listeners.set(name, [...(listeners.get(name) || []), handler])),
    off: vi.fn(),
    connected: true,
  },
}));
const fire = (name, payload) => (listeners.get(name) || []).forEach((handler) => handler(payload));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));

vi.mock('../../services/apiSystem.js', () => ({
  getSoftwareAutoMaintenanceStatus: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));

const baseStatus = (overrides = {}) => ({
  config: {
    enabled: false,
    minIntervalHours: 24,
    autoRepairHomebrewFallout: false,
    upgradeSafeHomebrewFormulae: false,
    updateYtDlp: false,
    updateHarnesses: false,
    updateSplash: false,
    ...(overrides.config || {}),
  },
  bounds: { minIntervalHours: { min: 6, max: 168 }, repairCooldownMinutes: 60 },
  platform: { isMacOs: true, homebrewSupported: true, splashSupported: true, ...(overrides.platform || {}) },
  runtime: {
    armedAt: null,
    lastRunAt: null,
    lastCheckedAt: null,
    lastAttemptAt: null,
    lastRepairRunAt: null,
    lastSkip: null,
    lastOutcome: null,
    ...(overrides.runtime || {}),
  },
  nextRunAt: overrides.nextRunAt ?? null,
  nextRepairAt: overrides.nextRepairAt ?? null,
  activity: 'activity' in overrides ? overrides.activity : null,
});

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
  getSoftwareAutoMaintenanceStatus.mockResolvedValue(baseStatus());
  patchSettingsSlice.mockResolvedValue({
    softwareAutoMaintenance: {
      enabled: true,
      minIntervalHours: 24,
      autoRepairHomebrewFallout: false,
      upgradeSafeHomebrewFormulae: false,
      updateYtDlp: false,
      updateHarnesses: false,
      updateSplash: false,
    },
  });
});

describe('SoftwareAutoMaintenancePanel', () => {
  it('renders collapsed by default with Off badge and expands to reveal master, interval, and macOS Homebrew toggles', async () => {
    render(<SoftwareAutoMaintenancePanel />);
    const toggle = await screen.findByRole('button', { name: /Automatic maintenance/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Off')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Auto-repair Homebrew fallout/i)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('switch', { name: 'Automatic maintenance' })).not.toBeChecked();
    expect(screen.getByLabelText(/Minimum interval/i)).toHaveValue(24);
    expect(screen.getByLabelText(/Auto-repair Homebrew fallout/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Upgrade safe Homebrew formulae/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Update yt-dlp/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Update coding-agent harnesses/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Update Splash runtime/i)).toBeInTheDocument();
  });

  it('hides Homebrew and Splash category toggles when unsupported on this host', async () => {
    getSoftwareAutoMaintenanceStatus.mockResolvedValue(
      baseStatus({ platform: { isMacOs: false, homebrewSupported: false, splashSupported: false } }),
    );
    render(<SoftwareAutoMaintenancePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /Automatic maintenance/i }));

    expect(screen.queryByLabelText(/Auto-repair Homebrew fallout/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Upgrade safe Homebrew formulae/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Update Splash runtime/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Update yt-dlp/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Update coding-agent harnesses/i)).toBeInTheDocument();
  });

  it('saves toggle and clamped interval updates through patchSettingsSlice', async () => {
    render(<SoftwareAutoMaintenancePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /Automatic maintenance/i }));

    fireEvent.click(screen.getByRole('switch', { name: 'Automatic maintenance' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith(
      'softwareAutoMaintenance',
      expect.objectContaining({ enabled: true, minIntervalHours: 24 }),
      { silent: true },
    ));

    await waitFor(() => expect(screen.getByRole('switch', { name: 'Automatic maintenance' })).toBeEnabled());
    expect(screen.getByRole('switch', { name: 'Automatic maintenance' })).toBeChecked();

    const intervalInput = screen.getByLabelText(/Minimum interval/i);
    fireEvent.change(intervalInput, { target: { value: '2' } });
    fireEvent.blur(intervalInput);
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith(
      'softwareAutoMaintenance',
      expect.objectContaining({ minIntervalHours: 6 }),
      { silent: true },
    ));
  });

  it('saves the edited interval with Enter and keeps focus in the field', async () => {
    const user = userEvent.setup();
    const { config } = baseStatus();
    patchSettingsSlice.mockResolvedValueOnce({ softwareAutoMaintenance: { ...config, minIntervalHours: 36 } });
    render(<SoftwareAutoMaintenancePanel />);
    await user.click(await screen.findByRole('button', { name: /Automatic maintenance/i }));

    const interval = screen.getByRole('spinbutton', { name: 'Minimum interval' });
    await user.clear(interval);
    await user.type(interval, '36{Enter}');

    expect(patchSettingsSlice).toHaveBeenCalledTimes(1);
    expect(patchSettingsSlice).toHaveBeenCalledWith(
      'softwareAutoMaintenance',
      expect.objectContaining({ minIntervalHours: 36 }),
      { silent: true },
    );
    expect(interval).toHaveValue(36);
    expect(interval).toHaveFocus();
  });

  it('restores the saved switch position when the update fails', async () => {
    patchSettingsSlice.mockRejectedValueOnce(new Error('save failed'));
    render(<SoftwareAutoMaintenancePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /Automatic maintenance/i }));

    const control = screen.getByRole('switch', { name: 'Automatic maintenance' });
    fireEvent.click(control);
    expect(control).toBeChecked();
    await waitFor(() => expect(control).not.toBeChecked());
    expect(toast.error).toHaveBeenCalledWith('Could not save automatic maintenance: save failed');
  });

  it('shows live activity blockers, standby skip reason, last/next run times, and refreshes on socket events', async () => {
    getSoftwareAutoMaintenanceStatus.mockResolvedValue(baseStatus({
      config: { enabled: true, updateYtDlp: true },
      activity: {
        idle: false,
        blockers: [{ kind: 'agents-running', label: '2 CoS agents running', count: 2 }],
      },
      runtime: {
        lastRunAt: '2026-12-05T10:00:00.000Z',
        lastSkip: { reason: 'busy', detail: '2 CoS agents running', at: '2026-12-06T11:55:00.000Z' },
      },
      nextRunAt: '2026-12-06T14:00:00.000Z',
    }));

    render(<SoftwareAutoMaintenancePanel />);
    expect(await screen.findByText('On · 1 active')).toBeInTheDocument();
    expect(screen.getByText('Busy (1)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Automatic maintenance/i }));
    expect(screen.getByText(/Busy: 2 CoS agents running\./)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for the system to go idle/)).toBeInTheDocument();
    expect(screen.getByText(/Next window:/)).toBeInTheDocument();

    getSoftwareAutoMaintenanceStatus.mockResolvedValue(baseStatus({
      config: { enabled: true, updateYtDlp: true },
      activity: { idle: true, blockers: [] },
    }));
    await act(async () => fire('software:auto-maintenance:changed', {}));
    expect(await screen.findByText('System is idle.')).toBeInTheDocument();
  });

  it('saves the interval and then the category pressed while that save runs', async () => {
    getSoftwareAutoMaintenanceStatus.mockResolvedValue(baseStatus({ config: { enabled: true } }));
    let finishFirst;
    patchSettingsSlice.mockImplementation(async (_slice, sent) => ({ softwareAutoMaintenance: sent }));
    patchSettingsSlice.mockImplementationOnce((_slice, sent) => new Promise((resolve) => { finishFirst = () => resolve({ softwareAutoMaintenance: sent }); }));
    render(<SoftwareAutoMaintenancePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /Automatic maintenance/i }));
    const interval = screen.getByLabelText(/Minimum interval/i);
    fireEvent.change(interval, { target: { value: '48' } });
    fireEvent.blur(interval);
    const category = screen.getByLabelText(/Update yt-dlp/i);
    expect(category).toBeEnabled();
    fireEvent.click(category);
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledTimes(1));
    expect(interval).toHaveValue(48);
    expect(category).toBeChecked();
    await act(async () => { finishFirst(); });
    expect(patchSettingsSlice.mock.calls.map(([, { minIntervalHours, updateYtDlp }]) => [minIntervalHours, updateYtDlp]))
      .toEqual([[48, false], [48, true]]);
  });
});
