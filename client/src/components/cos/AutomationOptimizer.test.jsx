import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getAutomationOptimizer: vi.fn(),
  updateAutomationOptimizerSettings: vi.fn(),
  applyAutomationOptimizerRun: vi.fn(),
  revertAutomationOptimizerRun: vi.fn(),
  dismissAutomationOptimizerRun: vi.fn(),
  triggerCosJob: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => api);
vi.mock('../../services/socket', () => ({ default: socket }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const AutomationOptimizerSettings = (await import('./AutomationOptimizerSettings')).default;
const AutomationOptimizerChanges = (await import('./AutomationOptimizerChanges')).default;

const proposedRun = {
  id: 'aor-run1',
  createdAt: '2026-12-04T10:00:00.000Z',
  status: 'proposed',
  summary: 'Slow PR review on quiet apps',
  notes: [],
  changes: [
    { appId: 'quiet', appName: 'Quiet App', taskType: 'pr-reviewer', status: 'proposed', reason: 'No PRs in 30 days', before: { enabled: true, interval: '0 * * * *' }, after: { enabled: true, interval: '0 9 * * 1' }, rejection: null },
    { appId: 'busy', appName: 'Busy App', taskType: 'pr-reviewer', status: 'rejected', reason: 'Night run', before: { enabled: true, interval: null }, after: null, rejection: 'launches at hour(s) 2 outside the allowed 8:00-22:00 window' },
  ],
};

const state = (patch = {}) => ({
  settings: { portosMaintainer: null, excludedAppIds: [], runWindow: null, weekdaysOnly: false, avoidOverlap: true, minGapMinutes: 15, applyMode: 'auto' },
  maintainer: { explicit: null, inferred: true, effective: true },
  apps: [
    { id: 'portos-default', name: 'PortOS', isPortos: true, included: true, reason: 'included' },
    { id: 'quiet', name: 'Quiet App', isPortos: false, included: true, reason: 'included' },
  ],
  runs: [proposedRun],
  ...patch,
});

const renderIn = (node) => render(<MemoryRouter>{node}</MemoryRouter>);

describe('automation optimizer UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getAutomationOptimizer.mockResolvedValue(state());
  });

  it('shows a waiting plan with its refusal reason and applies it in place', async () => {
    api.applyAutomationOptimizerRun.mockResolvedValue({ ...proposedRun, status: 'applied', changes: [{ ...proposedRun.changes[0], status: 'applied' }, proposedRun.changes[1]] });
    renderIn(<AutomationOptimizerChanges />);
    expect(await screen.findByText('Slow PR review on quiet apps')).toBeTruthy();
    expect(screen.getByText('1 waiting')).toBeTruthy();
    expect(screen.getByText(/outside the allowed 8:00-22:00 window/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(api.applyAutomationOptimizerRun).toHaveBeenCalledWith('aor-run1', { silent: true }));
    expect(await screen.findByRole('button', { name: /Revert this run/ })).toBeTruthy();
    expect(screen.queryByText('1 waiting')).toBeNull();
  });

  it('saves the maintainer choice and per-app scope', async () => {
    api.updateAutomationOptimizerSettings.mockImplementation(async (patch) => state({ settings: { ...state().settings, ...patch } }));
    renderIn(<AutomationOptimizerSettings />);
    expect(await screen.findByText(/Not chosen yet/)).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: 'PortOS maintainer' }));
    await waitFor(() => expect(api.updateAutomationOptimizerSettings).toHaveBeenCalledWith({ portosMaintainer: false }, { silent: true }));

    fireEvent.click(screen.getByRole('switch', { name: 'Include Quiet App' }));
    await waitFor(() => expect(api.updateAutomationOptimizerSettings).toHaveBeenCalledWith({ excludedAppIds: ['quiet'] }, { silent: true }));
  });
});
