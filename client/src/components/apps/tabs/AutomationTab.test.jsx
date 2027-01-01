import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { awaitEnabled } from '../../../test/enabledBarrier.js';
import { PRIVATE_SECURITY_DELIVERY, PRIVATE_SECURITY_TASK_TYPE } from '../../../../../server/lib/privateSecurityPolicy.js';
import { AGENT_OPTIONS } from '../../cos/constants';
import { FILE_ISSUES_DESCRIPTION } from '../../cos/tabs/schedule/scheduleConstants.js';

import { MemoryRouter, useLocation } from '../../../lib/router/index.js';

// ── Mock toast ────────────────────────────────────────────────────────────────
const mockToast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: mockToast }));

// ── Mock API ──────────────────────────────────────────────────────────────────
const api = vi.hoisted(() => ({
  getAppTaskTypes: vi.fn(),
  getCosSchedule: vi.fn(),
  getCosStatus: vi.fn(),
  getProviders: vi.fn(),
  updateAppTaskTypeOverride: vi.fn(),
  toggleAllAppTaskTypes: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
  resumeCos: vi.fn(),
  startCos: vi.fn(),
  // Consumed by the nested CustomTasksSection on mount.
  getCosJobs: vi.fn(),
  createCosJob: vi.fn(),
  updateCosJob: vi.fn(),
  toggleCosJob: vi.fn(),
  triggerCosJob: vi.fn(),
  deleteCosJob: vi.fn(),
  getSettings: vi.fn(),
}));
vi.mock('../../../services/apiApps.js', () => ({
  getAppTaskTypes: api.getAppTaskTypes,
  updateAppTaskTypeOverride: api.updateAppTaskTypeOverride,
  toggleAllAppTaskTypes: api.toggleAllAppTaskTypes,
}));
vi.mock('../../../services/apiAgents.js', () => ({
  getCosSchedule: api.getCosSchedule,
  getCosStatus: api.getCosStatus,
  triggerCosOnDemandTask: api.triggerCosOnDemandTask,
  resumeCos: api.resumeCos,
  startCos: api.startCos,
  getCosJobs: api.getCosJobs,
  createCosJob: api.createCosJob,
  updateCosJob: api.updateCosJob,
  toggleCosJob: api.toggleCosJob,
  triggerCosJob: api.triggerCosJob,
  deleteCosJob: api.deleteCosJob,
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));

const AutomationTab = (await import('./AutomationTab')).default;

const SCHEDULE = {
  tasks: {
    // Every row honors a per-app provider/model pin (#4783); the task's own pin
    // is what a row inherits when the app pins nothing.
    'feature-ideas': { type: 'daily', taskMetadata: {}, providerId: 'global-claude' },
    'app-improvement': { type: 'rotation', taskMetadata: {} },
    security: { type: 'weekly', taskMetadata: { fileIssues: false }, fileIssuesCapable: true, defaultFileIssues: false },
  },
};

const PROVIDERS = {
  providers: [
    { id: 'claude-cli', name: 'Claude Code', type: 'cli', enabled: true, models: ['opus', 'sonnet'] },
    { id: 'global-claude', name: 'Global Claude', type: 'api', enabled: true, models: ['gpt-5.5'] },
    { id: 'disabled-one', name: 'Disabled', type: 'api', enabled: false, models: [] },
  ],
};

let currentSearch = '';
const LocationProbe = () => { currentSearch = useLocation().search; return null; };
const mountTab = (entry = '/?show=all', app = {}) => render(
  <MemoryRouter initialEntries={[entry]}>
    <LocationProbe />
    <AutomationTab app={{ id: 'app-1', name: 'MyApp', ...app }} />
  </MemoryRouter>
);

const renderTab = async (overrides = {}, entry, app, schedule = SCHEDULE) => {
  api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: overrides });
  api.getCosSchedule.mockResolvedValue(schedule);
  api.getCosStatus.mockResolvedValue({ running: true, paused: false });
  api.getProviders.mockResolvedValue(PROVIDERS);
  api.getCosJobs.mockResolvedValue({ jobs: [] });
  api.getSettings.mockResolvedValue({ timezone: 'UTC' });
  api.updateAppTaskTypeOverride.mockResolvedValue({ success: true });
  mountTab(entry, app);
  await screen.findByRole('group', { name: 'Task visibility' });
  // Drain the remaining mount fetches (CustomTasksSection's getCosJobs etc.)
  // inside act — the schedule findByText above can win before they land.
  await act(async () => {});
};

// Find the task-row card that contains the given task-type label.
const rowFor = (taskType) => screen.getByText(taskType).closest('.bg-port-card');

beforeEach(() => {
  vi.clearAllMocks();
});

it('clears the stale pause banner when automation has already resumed elsewhere', async () => {
  api.getCosStatus.mockResolvedValueOnce({ paused: true });
  api.resumeCos.mockResolvedValueOnce({ success: true, unchanged: true });
  await renderTab();

  expect(screen.getByText('Scheduled automation is globally paused')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));

  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith('Scheduled automation resumed'));
  expect(screen.queryByText('Scheduled automation is globally paused')).not.toBeInTheDocument();
});

describe('AutomationTab app cadence', () => {
  const TASKS = {
    nightly: { type: 'cron', cronExpression: '0 7 * * *', taskMetadata: {} },
    audit: { type: 'on-demand', taskMetadata: {} },
    drain: { type: 'on-demand', perpetual: true, taskMetadata: {} },
  };

  it('reads an inherited cron as its time, never as the word cron', async () => {
    await renderTab({}, undefined, undefined, { tasks: TASKS });
    const row = rowFor('nightly');
    expect(within(row).getByText('at 07:00 (global schedule)')).toBeInTheDocument();
    expect(within(row).getByRole('switch', { name: 'Enable nightly for this app' })).toBeInTheDocument();
    expect(within(row).getByText('Runs on schedule for this app')).toBeInTheDocument();
    expect(within(row).queryByText('cron')).toBeNull();
  });

  it('does not say a manual-only task runs on schedule, and explains how to give it one', async () => {
    await renderTab({}, undefined, undefined, { tasks: TASKS });
    const row = rowFor('audit');
    expect(within(row).getByText('Manual trigger only')).toBeInTheDocument();
    expect(within(row).getByText('Allow automatic runs for this app')).toBeInTheDocument();
    expect(within(row).getByText('This task has no schedule. Choose Scheduled below to give it one.')).toBeInTheDocument();
    expect(within(row).queryByText('Runs on schedule for this app')).toBeNull();
  });

  it('says an inherited perpetual task drains on its own', async () => {
    await renderTab({}, undefined, undefined, { tasks: TASKS });
    const row = rowFor('drain');
    expect(within(row).getByText('runs until its work is done')).toBeInTheDocument();
    expect(within(row).getByText('Runs on schedule for this app')).toBeInTheDocument();
  });
});

describe('AutomationTab per-app options', () => {
  it.each([true, false])('names the bulk switch the same whether every task is on or off (on: %s)', async (enabled) => {
    await renderTab(Object.fromEntries(Object.keys(SCHEDULE.tasks).map((type) => [type, { enabled }])));
    expect(screen.getByRole('switch', { name: 'Enable every scheduled task for this app' }))
      .toHaveAttribute('aria-checked', String(enabled));
  });

  it('leaves out the tasks that never run for an app', async () => {
    await renderTab({}, undefined, undefined, { tasks: { ...SCHEDULE.tasks, 'universe-bible-images': { type: 'cron', programmatic: true }, 'error-log-triage': { type: 'cron', installWide: true } } });
    expect(screen.getByText('security')).toBeInTheDocument();
    expect(screen.queryByText('universe-bible-images')).toBeNull();
    expect(screen.queryByText('error-log-triage')).toBeNull();
  });

  it('labels the bulk toggle and confirms the affected task count before enabling all', async () => {
    await renderTab();
    const toggle = screen.getByRole('switch', { name: 'Enable every scheduled task for this app' });
    expect(screen.getByText('All tasks')).toBeInTheDocument();
    api.toggleAllAppTaskTypes.mockResolvedValue({ success: true });

    fireEvent.click(toggle);

    expect(screen.getByText('Enable all 3 scheduled tasks for MyApp?')).toBeInTheDocument();
    expect(api.toggleAllAppTaskTypes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Enable all' }));

    await waitFor(() => expect(screen.queryByText('Enable all 3 scheduled tasks for MyApp?')).not.toBeInTheDocument());
    expect(api.toggleAllAppTaskTypes).toHaveBeenCalledWith('app-1', true, { silent: true });
    expect(mockToast.success).toHaveBeenCalledWith('Enabled all 3 scheduled tasks for MyApp');
  });

  it('acknowledges a slow run immediately, prevents duplicate clicks, and retains the queued receipt', async () => {
    await renderTab({ security: { enabled: true } });
    let resolveRun;
    api.triggerCosOnDemandTask.mockReturnValueOnce(new Promise(resolve => { resolveRun = resolve; }));
    mockToast.loading.mockReturnValueOnce('run-toast');
    const row = rowFor('security');
    fireEvent.click(within(row).getByRole('button', { name: 'Run Now' }));
    expect(mockToast.loading).toHaveBeenCalledWith('Sending security request for MyApp…');
    const sending = within(row).getByRole('button', { name: 'Sending…' });
    expect(sending).toBeDisabled();
    fireEvent.click(sending);
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledTimes(1);
    expect(mockToast.success).not.toHaveBeenCalled();
    await act(async () => resolveRun({ success: true, request: { id: 'request-1' } }));
    expect(mockToast.dismiss).toHaveBeenCalledWith('run-toast');
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('Queued security request for MyApp'));
    expect(within(row).getByText('Request queued')).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Run Now' })).toBeEnabled();
  });

  it('clears sending feedback on rejection without claiming the run was queued', async () => {
    await renderTab({ security: { enabled: true } });
    api.triggerCosOnDemandTask.mockRejectedValueOnce(new Error('CoS unavailable'));
    mockToast.loading.mockReturnValueOnce('failed-run-toast');
    const row = rowFor('security');
    fireEvent.click(within(row).getByRole('button', { name: 'Run Now' }));
    await waitFor(() => expect(mockToast.dismiss).toHaveBeenCalledWith('failed-run-toast'));
    expect(mockToast.error).toHaveBeenCalledWith('CoS unavailable');
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(within(row).queryByText('Request queued')).toBeNull();
    expect(within(row).getByRole('button', { name: 'Run Now' })).toBeEnabled();
  });

  it('lets the task cards use the full desktop width instead of a narrow column', async () => {
    api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: {} });
    api.getCosSchedule.mockResolvedValue(SCHEDULE);
    api.getCosStatus.mockResolvedValue({ paused: false });
    api.getProviders.mockResolvedValue(PROVIDERS);
    api.getCosJobs.mockResolvedValue({ jobs: [] });
    api.getSettings.mockResolvedValue({ timezone: 'UTC' });
    const { container } = mountTab();
    await screen.findByText('feature-ideas');
    await act(async () => {});

    // The tab used to cap itself well below the window, leaving the right of a
    // desktop screen empty. Only the cap is asserted — which breakpoints the
    // card grid uses is a retune anyone should be free to make.
    expect(container.querySelector('.max-w-5xl')).toBeNull();
  });

  it('puts custom automations before the shared schedule cards and shows app cadence', async () => {
    await renderTab({ security: { enabled: true, interval: 'on-demand' } });
    const custom = screen.getByText('Custom Tasks');
    const scheduled = screen.getByText('Scheduled Task Options');
    expect(custom.compareDocumentPosition(scheduled) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const row = rowFor('security');
    expect(within(row).getByRole('button', { name: 'Run Now' })).toBeEnabled();
    expect(within(row).queryByText('Never run')).toBeNull();
    expect(within(row).queryByText('App coverage')).toBeNull();
    expect(within(row).getByText('Manual trigger only')).toBeInTheDocument();
    expect(within(row).queryByText('Runs on schedule for this app')).toBeNull();
  });

  it('saves the selected app toggle before permitting a run and preserves state on failure', async () => {
    await renderTab();
    const row = rowFor('security');
    let rejectSave;
    api.updateAppTaskTypeOverride.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject; }));
    fireEvent.click(within(row).getByRole('switch', { name: 'Enable security for this app' }));
    expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith('app-1', 'security', { enabled: true }, { silent: true });
    // In-flight save gates Run Now.
    expect(within(row).getByRole('button', { name: 'Run Now' })).toBeDisabled();
    await act(async () => rejectSave(new Error('Save failed')));
    expect(within(row).getByRole('switch', { name: 'Enable security for this app' })).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(within(row).getByRole('switch', { name: 'Enable security for this app' }));
    api.updateAppTaskTypeOverride.mockResolvedValue({ success: true });
    await awaitEnabled(() => within(row).getByRole('button', { name: 'Run Now' }));
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true });
    fireEvent.click(within(row).getByRole('button', { name: 'Run Now' }));
    await waitFor(() => expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('security', 'app-1', { silent: true }));
  });

  it('Run Now sends the app id while the per-app switch stays off', async () => {
    await renderTab();
    const row = rowFor('security');
    expect(within(row).getByRole('switch', { name: 'Enable security for this app' })).toBeInTheDocument();
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true });
    const run = within(row).getByRole('button', { name: 'Run Now' });
    expect(run).toBeEnabled();
    fireEvent.click(run);
    await waitFor(() => expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('security', 'app-1', { silent: true }));
    expect(api.updateAppTaskTypeOverride).not.toHaveBeenCalled();
    expect(within(row).getByRole('switch', { name: 'Enable security for this app' })).toBeInTheDocument();
  });

  it('Configure toggle expands the provider override panel', async () => {
    await renderTab();
    const row = rowFor('feature-ideas');
    const configureBtn = within(row).getByRole('button', { name: /show provider and model options/i });
    expect(configureBtn).toHaveAttribute('aria-expanded', 'false');
    // Provider selector is not rendered until expanded.
    expect(within(row).queryByLabelText('Provider override')).toBeNull();

    fireEvent.click(configureBtn);

    expect(configureBtn).toHaveAttribute('aria-expanded', 'true');
    expect(within(row).getByLabelText('Provider override')).toBeInTheDocument();
  });

  it('flags a provider override that diverges from the schedule pin, collapsed', async () => {
    // Schedule pins feature-ideas to 'global-claude'; the app overrides
    // it to a DIFFERENT provider — the exact silent-shadowing scenario #4783
    // documents. Must be visible without expanding Configure.
    await renderTab({ 'feature-ideas': { providerId: 'claude-cli' } });
    const row = rowFor('feature-ideas');
    expect(within(row).getByText('Provider override')).toBeInTheDocument();
  });

  it('does not flag an override that matches the schedule pin', async () => {
    await renderTab({ 'feature-ideas': { providerId: 'global-claude' } });
    const row = rowFor('feature-ideas');
    expect(within(row).queryByText('Provider override')).toBeNull();
  });

  it('does not flag a task type with no app override', async () => {
    await renderTab();
    const row = rowFor('feature-ideas');
    expect(within(row).queryByText('Provider override')).toBeNull();
  });

  it('changing the provider PATCHes updateAppTaskTypeOverride with providerId + cleared model', async () => {
    await renderTab();
    const row = rowFor('feature-ideas');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));

    const providerSelect = within(row).getByLabelText('Provider override');
    fireEvent.change(providerSelect, { target: { value: 'claude-cli' } });

    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalled());
    expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1',
      'feature-ideas',
      { providerId: 'claude-cli', model: null },
      { silent: true }
    );
  });

  it('changing the model PATCHes updateAppTaskTypeOverride with the model', async () => {
    await renderTab({ 'feature-ideas': { providerId: 'claude-cli' } });
    const row = rowFor('feature-ideas');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));

    fireEvent.change(within(row).getByLabelText('Model'), { target: { value: 'sonnet' } });

    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1',
      'feature-ideas',
      { providerId: 'claude-cli', model: 'sonnet' },
      { silent: true }
    ));
  });

  it('excludes disabled providers from the picker', async () => {
    await renderTab();
    const row = rowFor('feature-ideas');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));
    const providerSelect = within(row).getByLabelText('Provider override');
    expect(within(providerSelect).queryByText('Disabled')).toBeNull();
    expect(within(providerSelect).getByText('Claude Code')).toBeInTheDocument();
  });

  // The pin reaches the spawn for EVERY task type now (#4783), so the picker is
  // offered on every row rather than only where a buildTaskInput hook read it.
  it('offers the same provider picker on a task type with no hook', async () => {
    await renderTab();
    const row = rowFor('app-improvement');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));
    expect(within(row).getByLabelText('Provider override')).toBeInTheDocument();
  });

  it('clearing the provider sends explicit nulls, matching the other pin surfaces', async () => {
    await renderTab({ 'app-improvement': { providerId: 'claude-cli', model: 'opus' } });
    const row = rowFor('app-improvement');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));

    fireEvent.change(within(row).getByLabelText('Provider override'), { target: { value: '' } });
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1',
      'app-improvement',
      { providerId: null, model: null },
      { silent: true }
    ));
  });

  it('shows the worktree an app default turns on, and one click turns it off for this task', async () => {
    await renderTab({}, undefined, { defaultUseWorktree: true, defaultOpenPR: true });
    const button = (name) => within(rowFor('app-improvement')).getByRole('button', { name });
    expect(button('Open PR: on (app default)')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button('Worktree: on (app default)'));
    expect(await within(rowFor('app-improvement')).findByRole('button', { name: 'Worktree: off (app override)' })).toHaveAttribute('aria-pressed', 'false');
    expect(api.updateAppTaskTypeOverride).toHaveBeenLastCalledWith('app-1', 'app-improvement', { taskMetadata: { useWorktree: false } }, { silent: true });
  });

  it('Iss on and off again leaves the app with the override it started with', async () => {
    await renderTab();
    const iss = () => within(rowFor('security')).getByRole('button', { name: /File issues only/i });
    fireEvent.click(iss());
    await waitFor(() => expect(iss()).toHaveAttribute('aria-pressed', 'true'));
    expect(api.updateAppTaskTypeOverride).toHaveBeenLastCalledWith(
      'app-1',
      'security',
      { taskMetadata: { fileIssues: true, useWorktree: false, openPR: false, simplify: false } },
      { silent: true }
    );
    fireEvent.click(iss());
    await waitFor(() => expect(iss()).toHaveAttribute('aria-pressed', 'false'));
    expect(api.updateAppTaskTypeOverride).toHaveBeenLastCalledWith('app-1', 'security', { taskMetadata: null }, { silent: true });
  });
});

describe('AutomationTab option buttons on a card', () => {
  const OPTION_NAMES = ['Issues only', 'Require approval', 'Worktree', 'Open PR', 'Run /simplify'];
  const ABBREVIATIONS = ['Iss', 'Apr', 'WT', 'PR', '/s'];

  it('names every option in full on the card, with no abbreviations', async () => {
    await renderTab();
    const texts = within(rowFor('security')).getAllByRole('button').map(button => button.textContent.trim());
    for (const name of OPTION_NAMES) expect(texts).toContain(name);
    for (const abbreviation of ABBREVIATIONS) expect(texts).not.toContain(abbreviation);
  });

  it('marks an option that is on with a check icon, not only its colour', async () => {
    await renderTab({}, undefined, { defaultUseWorktree: true, defaultOpenPR: true });
    const row = rowFor('app-improvement');
    const on = within(row).getByRole('button', { name: /^Worktree: on/ });
    const off = within(row).getByRole('button', { name: /^Run \/simplify: off/ });
    expect(on.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(off.querySelector('svg')).toBeNull();
  });

  it('puts a check on Issues only when it is on', async () => {
    await renderTab();
    const row = rowFor('security');
    expect(within(row).getByRole('button', { name: /^File issues only: off/ }).querySelector('svg')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: /^File issues only/ }));
    await waitFor(() => expect(within(row).getByRole('button', { name: /^File issues only/ }))
      .toHaveAttribute('aria-pressed', 'true'));
    expect(within(row).getByRole('button', { name: /^File issues only/ }).querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('describes each option the card shows when Configure opens, and leaves out Issues only where the card has none', async () => {
    await renderTab();
    fireEvent.click(within(rowFor('security')).getByRole('button', { name: /show provider and model options/i }));
    const row = rowFor('security');
    expect(within(row).getByText(FILE_ISSUES_DESCRIPTION)).toBeInTheDocument();
    for (const { description } of AGENT_OPTIONS) expect(within(row).getByText(description)).toBeInTheDocument();

    fireEvent.click(within(rowFor('feature-ideas')).getByRole('button', { name: /show provider and model options/i }));
    const plain = rowFor('feature-ideas');
    expect(within(plain).queryByText(FILE_ISSUES_DESCRIPTION)).toBeNull();
    for (const { description } of AGENT_OPTIONS) expect(within(plain).getByText(description)).toBeInTheDocument();
  });
});

describe('AutomationTab private security assessment', () => {
  const managedAgentOptions = Object.keys(PRIVATE_SECURITY_DELIVERY).filter((field) => field !== 'executionProfile');
  const schedule = {
    tasks: { [PRIVATE_SECURITY_TASK_TYPE]: { type: 'on-demand', taskMetadata: { ...PRIVATE_SECURITY_DELIVERY }, managedAgentOptions } },
  };

  it('fixes every delivery switch off over a stored override of true, and says why', async () => {
    await renderTab(
      { [PRIVATE_SECURITY_TASK_TYPE]: { enabled: true, taskMetadata: { useWorktree: true, openPR: true, simplify: true, fileIssues: true } } },
      '/?show=all',
      { defaultUseWorktree: true, defaultOpenPR: true },
      schedule,
    );
    const row = within(rowFor(PRIVATE_SECURITY_TASK_TYPE));
    for (const label of ['Worktree', 'Open PR', 'Run /simplify', 'File issues only']) {
      const button = row.getByRole('button', { name: new RegExp(`^${label}: managed by task$`) });
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(button).toHaveAccessibleDescription(expect.stringContaining('This task only reads the app'));
    }
    expect(row.getByText('This task only reads the app, so File issues only, Worktree, Open PR and Run /simplify are always off.')).toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: /^Worktree: managed by task$/ }));
    expect(api.updateAppTaskTypeOverride).not.toHaveBeenCalled();
  });
});

describe('AutomationTab task visibility filter', () => {
  const cardOrder = () => ['feature-ideas', 'app-improvement', 'security']
    .map(t => [t, screen.queryByText(t)])
    .filter(([, el]) => el)
    .sort(([, a], [, b]) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .map(([t]) => t);

  it('opens on the switched-on tasks when any are on, and keeps the full count on All', async () => {
    await renderTab({ security: { enabled: true } }, '/');
    expect(cardOrder()).toEqual(['security']);
    expect(screen.getByRole('button', { name: 'On for this app (1)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'All (3)' })).toBeInTheDocument();
  });

  it('opens on All when nothing is switched on', async () => {
    await renderTab({}, '/');
    expect(cardOrder()).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'All (3)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('lists switched-on tasks first on All, then alphabetical', async () => {
    await renderTab({ security: { enabled: true } }, '/?show=all');
    expect(cardOrder()).toEqual(['security', 'app-improvement', 'feature-ideas']);
  });

  it('keeps show and q in the URL, dropping each at its default', async () => {
    await renderTab({ security: { enabled: true } }, '/');
    fireEvent.click(screen.getByRole('button', { name: 'All (3)' }));
    expect(currentSearch).toBe('?show=all');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: 'app' } });
    expect(currentSearch).toBe('?show=all&q=app');
    expect(cardOrder()).toEqual(['app-improvement']);
    fireEvent.click(screen.getByRole('button', { name: 'On for this app (1)' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: '' } });
    expect(currentSearch).toBe('');
  });

  it('shows a zero-match empty state that resets to all tasks', async () => {
    await renderTab({ security: { enabled: true } }, '/?q=zzz');
    expect(screen.getByText(/No tasks match/)).toHaveTextContent('“On for this app” and “zzz”');
    fireEvent.click(screen.getByRole('button', { name: 'Show all tasks' }));
    expect(currentSearch).toBe('?show=all');
    expect(cardOrder()).toHaveLength(3);
  });
});

describe('AutomationTab with Chief of Staff stopped', () => {
  const runNow = () => fireEvent.click(within(rowFor('app-improvement')).getByRole('button', { name: 'Run Now' }));

  it('says that nothing runs, says it on Run Now too, and Start clears it', async () => {
    api.getCosStatus.mockResolvedValueOnce({ running: false, paused: true });
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true });
    api.startCos.mockResolvedValue({ success: true });
    await renderTab();
    expect(screen.getByText('No task will run until it is started.')).toBeInTheDocument();
    expect(screen.queryByText('Scheduled automation is globally paused')).toBeNull();

    runNow();
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(expect.stringContaining('it will not run until you start it')));
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('app-improvement', 'app-1', { silent: true });
    expect(mockToast.success).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(screen.queryByText('Chief of Staff is stopped')).toBeNull());
    expect(screen.getByText('Scheduled automation is globally paused')).toBeInTheDocument();
  });

  it('keeps the usual answer while it runs, and never calls an unread status stopped', async () => {
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true });
    api.getCosStatus.mockRejectedValueOnce(new Error('status down'));
    await renderTab();
    expect(screen.queryByText('Chief of Staff is stopped')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not load/)).toBeNull());
    expect(screen.queryByText('Chief of Staff is stopped')).toBeNull();
    runNow();
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('checks and available capacity')));
    expect(mockToast.error).not.toHaveBeenCalled();
  });
});

describe('AutomationTab read failures', () => {
  const primeOthers = () => {
    api.getCosStatus.mockResolvedValue({ paused: false });
    api.getProviders.mockResolvedValue(PROVIDERS);
    api.getCosJobs.mockResolvedValue({ jobs: [] });
    api.getSettings.mockResolvedValue({ timezone: 'UTC' });
  };

  it('does not render per-app or master switches over an unknown overrides state, and recovers on Retry', async () => {
    primeOthers();
    api.getCosSchedule.mockResolvedValue(SCHEDULE);
    api.getAppTaskTypes.mockRejectedValueOnce(new Error('overrides down'));
    mountTab();

    const alert = await screen.findByText(/Could not load this app's automation settings/);
    expect(alert).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Task visibility' })).toBeNull();
    expect(screen.queryByText('feature-ideas')).toBeNull();

    api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: { security: { enabled: true } } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('group', { name: 'Task visibility' });
    expect(screen.queryByText(/Could not load/)).toBeNull();
    expect(screen.getByText('On for this app (1)', { exact: false })).toBeInTheDocument();
  });

  it('shows a schedule error instead of "No task types configured", and recovers on Retry', async () => {
    primeOthers();
    api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: {} });
    api.getCosSchedule.mockRejectedValueOnce(new Error('schedule down'));
    mountTab();

    expect(await screen.findByText(/Could not load the task schedule/)).toBeInTheDocument();
    expect(screen.queryByText(/No task types configured/)).toBeNull();

    api.getCosSchedule.mockResolvedValue(SCHEDULE);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('group', { name: 'Task visibility' });
  });

  it('still renders the empty copy when the schedule loads with no task types', async () => {
    primeOthers();
    api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: {} });
    api.getCosSchedule.mockResolvedValue({ tasks: {} });
    mountTab();
    expect(await screen.findByText(/No task types configured/)).toBeInTheDocument();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });

  it('shows a provider list error row instead of an empty provider catalogue', async () => {
    primeOthers();
    api.getAppTaskTypes.mockResolvedValue({ taskTypeOverrides: {} });
    api.getCosSchedule.mockResolvedValue(SCHEDULE);
    api.getProviders.mockRejectedValueOnce(new Error('providers down'));
    mountTab();
    expect(await screen.findByText(/Could not load the provider list/)).toBeInTheDocument();
  });

  it('says the Chief of Staff status could not be read, and a failed refresh keeps the paused banner', async () => {
    api.getCosStatus.mockRejectedValueOnce(new Error('status down')).mockResolvedValueOnce({ paused: true }).mockRejectedValueOnce(new Error('status down'));
    await renderTab();
    const alert = screen.getByText(/Could not load the Chief of Staff status/).closest('[role="alert"]');
    expect(screen.queryByText('Scheduled automation is globally paused')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Scheduled automation is globally paused')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/Could not load the Chief of Staff status/)).toBeInTheDocument();
    expect(screen.getByText('Scheduled automation is globally paused')).toBeInTheDocument();
  });
});

describe('AutomationTab per-app claim exclude labels', () => {
  const schedule = { tasks: { 'claim-issue': { type: 'on-demand', taskMetadata: { issueExcludeLabels: ['blocked', 'help wanted'] } } } };
  const open = async (overrides) => {
    await renderTab(overrides, '/?show=all', {}, schedule);
    const row = rowFor('claim-issue');
    fireEvent.click(within(row).getByRole('button', { name: /show provider and model options/i }));
    return row;
  };

  it('shows inherit vs custom and saves a custom list', async () => {
    const row = await open({});
    expect(within(row).getByText('Inherit from default')).toBeInTheDocument();
    const input = within(row).getByLabelText(/Labels to skip when claiming/);
    fireEvent.change(input, { target: { value: 'blocked, hold' } });
    fireEvent.blur(input);
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'claim-issue', { taskMetadata: { issueExcludeLabels: ['blocked', 'hold'] } }, { silent: true }
    ));
  });

  it('returns to inheritance with taskMetadata null when the list was the only override', async () => {
    const row = await open({ 'claim-issue': { taskMetadata: { issueExcludeLabels: ['hold'] } } });
    expect(within(row).getByText('Custom')).toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Inherit from default' }));
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'claim-issue', { taskMetadata: null }, { silent: true }
    ));
  });

  it('saves an explicit empty custom list that skips only in-progress', async () => {
    const row = await open({});
    fireEvent.click(within(row).getByLabelText('Custom: skip only in-progress'));
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'claim-issue', { taskMetadata: { issueExcludeLabels: [] } }, { silent: true }
    ));
  });

  it('keeps a persisted explicit-empty override when the blank field is blurred untouched', async () => {
    const row = await open({ 'claim-issue': { taskMetadata: { issueExcludeLabels: [] } } });
    const input = within(row).getByLabelText(/Labels to skip when claiming/);
    expect(input).toHaveValue('');
    expect(within(row).getByLabelText('Custom: skip only in-progress')).toBeChecked();
    fireEvent.focus(input);
    fireEvent.blur(input);
    await act(async () => {});
    expect(api.updateAppTaskTypeOverride).not.toHaveBeenCalled();
  });

  it('returns to inheritance when a nonempty custom list is cleared', async () => {
    const row = await open({ 'claim-issue': { taskMetadata: { issueExcludeLabels: ['hold'] } } });
    const input = within(row).getByLabelText(/Labels to skip when claiming/);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'claim-issue', { taskMetadata: null }, { silent: true }
    ));
  });

  it('keeps other override metadata when returning to inheritance', async () => {
    const row = await open({ 'claim-issue': { taskMetadata: { issueExcludeLabels: ['hold'], simplify: true } } });
    fireEvent.click(within(row).getByRole('button', { name: 'Inherit from default' }));
    await waitFor(() => expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'claim-issue', { taskMetadata: { simplify: true } }, { silent: true }
    ));
  });
});
