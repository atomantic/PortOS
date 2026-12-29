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
const AppAutomationOptimizerCard = (await import('../apps/AppAutomationOptimizerCard')).default;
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
  settings: { portosMaintainer: false, excludedAppIds: [], runWindow: null, weekdaysOnly: false, avoidOverlap: true, minGapMinutes: 15, applyMode: 'auto' },
  maintainer: { effective: false },
  apps: [
    { id: 'portos-default', name: 'PortOS', isPortos: true, included: false, reason: 'not-maintainer' },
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

  it.each([
    ['CoS config', () => <AutomationOptimizerSettings />, 'Include PortOS'],
    ['PortOS app overview', () => <AppAutomationOptimizerCard app={{ id: 'portos-default', name: 'PortOS' }} />, 'Let the optimizer tune PortOS'],
  ])('starts off and saves an explicit opt-in from %s', async (_surface, makeComponent, scopeLabel) => {
    api.updateAutomationOptimizerSettings.mockImplementation(async (patch) => {
      const next = state();
      next.settings.portosMaintainer = patch.portosMaintainer;
      next.maintainer.effective = patch.portosMaintainer;
      next.apps[0].included = patch.portosMaintainer;
      return next;
    });
    renderIn(makeComponent());
    const toggle = await screen.findByRole('switch', { name: 'PortOS maintainer' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    if (_surface === 'CoS config') {
      fireEvent.click(screen.getByRole('heading', { name: 'Automation optimizer' }).closest('summary'));
      fireEvent.click(screen.getByRole('button', { name: 'Apps the optimizer tunes' }));
    }
    const scopeToggle = screen.getByRole('switch', { name: scopeLabel });
    expect(scopeToggle.disabled).toBe(true);
    expect(toggle).toHaveClass('port-toggle-track-off');
    expect(scopeToggle).toHaveClass('port-toggle-track-off');
    expect(screen.queryByRole('button', { name: 'Use automatic' })).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(toggle).toHaveClass('bg-port-accent');
    expect(api.updateAutomationOptimizerSettings).toHaveBeenCalledWith({ portosMaintainer: true }, { silent: true });
    expect(screen.getByRole('switch', { name: scopeLabel }).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Use automatic' })).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(api.updateAutomationOptimizerSettings).toHaveBeenCalledWith({ portosMaintainer: false }, { silent: true });
  });

  it('shows loading, not the never-run copy, while the first optimizer read is in flight', async () => {
    api.getAutomationOptimizer.mockReturnValue(new Promise(() => {}));
    renderIn(<AutomationOptimizerChanges />);
    expect(await screen.findByText('Loading optimizer changes…')).toBeTruthy();
    expect(screen.queryByText(/has not run yet/)).toBeNull();
  });

  it('turns a failed first read into an alert with a working Retry, not the never-run copy', async () => {
    api.getAutomationOptimizer.mockRejectedValueOnce(new Error('boom'));
    renderIn(<AutomationOptimizerChanges />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Could not load optimizer changes — boom/);
    expect(screen.queryByText(/has not run yet/)).toBeNull();

    api.getAutomationOptimizer.mockResolvedValueOnce(state());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Slow PR review on quiet apps')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps loaded runs visible with a Retry when a later refresh fails', async () => {
    renderIn(<AutomationOptimizerChanges />);
    expect(await screen.findByText('Slow PR review on quiet apps')).toBeTruthy();

    // Fire the optimizer change event the hook subscribes to; the re-read rejects.
    api.getAutomationOptimizer.mockRejectedValueOnce(new Error('network down'));
    const handler = socket.on.mock.calls.find(([event]) => event === 'cos:automation-optimizer:changed')?.[1];
    expect(handler).toBeTypeOf('function');
    handler({});
    expect(await screen.findByText(/Could not load optimizer changes — network down/)).toBeTruthy();
    expect(screen.getByText('Slow PR review on quiet apps')).toBeTruthy();
    expect(screen.queryByText(/has not run yet/)).toBeNull();

    api.getAutomationOptimizer.mockResolvedValueOnce(state());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByText('Slow PR review on quiet apps')).toBeTruthy();
  });

  it('gives the settings load failure a Retry that re-reads the optimizer', async () => {
    api.getAutomationOptimizer.mockRejectedValueOnce(new Error('boom'));
    renderIn(<AutomationOptimizerSettings />);
    expect(await screen.findByText(/Could not load optimizer settings — boom/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('switch', { name: 'PortOS maintainer' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('can still edit scope for other apps while PortOS maintainer is off', async () => {
    api.updateAutomationOptimizerSettings.mockImplementation(async (patch) => state({ settings: { ...state().settings, ...patch } }));
    renderIn(<AutomationOptimizerSettings />);
    fireEvent.click(screen.getByRole('heading', { name: 'Automation optimizer' }).closest('summary'));
    const scope = await screen.findByRole('button', { name: 'Apps the optimizer tunes' });
    expect(scope).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('switch', { name: 'Include Quiet App' })).toBeNull();
    fireEvent.click(scope);
    expect(api.triggerCosJob).not.toHaveBeenCalled();
    expect(api.updateAutomationOptimizerSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch', { name: 'Include Quiet App' }));
    await waitFor(() => expect(api.updateAutomationOptimizerSettings).toHaveBeenCalledWith({ excludedAppIds: ['quiet'] }, { silent: true }));
  });
});
