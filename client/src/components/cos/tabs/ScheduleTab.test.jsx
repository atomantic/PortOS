import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import { __resetToolUseModelIdsCache } from '../../../hooks/useToolUseModelIds.js';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const api = vi.hoisted(() => ({
  getCodeReviewDefaults: vi.fn(),
  getCosSchedule: vi.fn(),
  getCosTaskPrompt: vi.fn().mockResolvedValue({ prompt: null, stagePrompts: null, hasCustomPrompt: false }),
  triggerCosOnDemandTask: vi.fn(),
  unparkCosScheduledTask: vi.fn(),
  updateCosTaskInterval: vi.fn(),
  getLocalLlmStatus: vi.fn().mockResolvedValue(null),
  getProviders: vi.fn().mockResolvedValue({ providers: [] }),
}));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));
const apiLocalLlm = vi.hoisted(() => ({ getToolUseModels: vi.fn() }));
vi.mock('../../../services/apiLocalLlm', () => ({ ...apiLocalLlm, getLocalLlmStatus: api.getLocalLlmStatus }));

vi.mock('../../ui/Toast', () => ({ default: toast }));
vi.mock('../../../services/apiReview.js', () => ({ getCodeReviewDefaults: api.getCodeReviewDefaults }));
vi.mock('../../../services/apiAgents.js', () => ({
  getCosSchedule: api.getCosSchedule,
  getCosTaskPrompt: api.getCosTaskPrompt,
  triggerCosOnDemandTask: api.triggerCosOnDemandTask,
  unparkCosScheduledTask: api.unparkCosScheduledTask,
  updateCosTaskInterval: api.updateCosTaskInterval,
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));

const renderTaskHeader = vi.hoisted(() => vi.fn());
vi.mock('./schedule/TaskHeader', async importOriginal => {
  const { default: TaskHeader } = await importOriginal();
  return { default: props => {
    renderTaskHeader(props.taskType);
    return <TaskHeader {...props} />;
  } };
});

const { default: ScheduleTab, mergeUpdatedTaskInterval } = await import('./ScheduleTab');

beforeEach(() => {
  __resetToolUseModelIdsCache();
  apiLocalLlm.getToolUseModels.mockResolvedValue({ models: [] });
});

it('does not rerender surviving task cards over three filter keystrokes', async () => {
  api.getCodeReviewDefaults.mockResolvedValue({});
  api.getCosSchedule.mockResolvedValue({ tasks: {
    publish: { displayName: 'Publish', enabled: true },
    promote: { displayName: 'Promote', enabled: true },
    audit: { displayName: 'Audit', enabled: true },
    plan: { displayName: 'Plan', enabled: true },
  } });
  render(<MemoryRouter><ScheduleTab apps={[]} providers={[]} /></MemoryRouter>);
  const card = await screen.findByRole('group', { name: 'Publish' });
  const taskCards = () => screen.getAllByRole('group', { name: /^(Publish|Promote|Audit|Plan)$/ });
  expect(taskCards()).toHaveLength(4);
  renderTaskHeader.mockClear();

  await userEvent.type(screen.getByRole('textbox', { name: 'Filter tasks by name' }), 'pub');
  expect(taskCards()).toEqual([card]);
  expect(renderTaskHeader).not.toHaveBeenCalled();
});

describe('mergeUpdatedTaskInterval', () => {
  it('applies the persisted interval while retaining derived schedule status', () => {
    const schedule = {
      lastUpdated: 'earlier',
      tasks: {
        'plan-feature': {
          dataInputs: ['project-goals'],
          enabledAppCount: 2,
          status: { shouldRun: false },
        },
      },
    };

    expect(mergeUpdatedTaskInterval(schedule, 'plan-feature', {
      dataInputs: ['project-goals', 'open-issues'],
    })).toEqual({
      ...schedule,
      tasks: {
        'plan-feature': {
          dataInputs: ['project-goals', 'open-issues'],
          enabledAppCount: 2,
          status: { shouldRun: false },
        },
      },
    });
    expect(schedule.tasks['plan-feature'].dataInputs).toEqual(['project-goals']);
  });

  it('replaces stale derived status when a mutation returns its post-write status', () => {
    const status = {
      shouldRun: false,
      reason: 'cron-cooldown',
      cronExpression: '0 3 * * 0,1,3,4,5,6',
      nextRunAt: '2026-09-23T10:00:00.000Z',
    };
    const schedule = {
      tasks: {
        'do-release': {
          type: 'cron',
          cronExpression: '0 3 * * 0-6',
          status: { shouldRun: false, nextRunAt: '2026-09-22T10:00:00.000Z' },
        },
      },
    };

    expect(mergeUpdatedTaskInterval(schedule, 'do-release', {
      type: 'cron',
      cronExpression: status.cronExpression,
    }, status).tasks['do-release'].status).toEqual(status);
  });
});

describe('ScheduleTab on-demand feedback', () => {
  it('opens CoS Config through the router when improvement is disabled', async () => {
    const user = userEvent.setup();
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule.mockResolvedValueOnce({ improvementEnabled: false, tasks: {} });
    render(
      <MemoryRouter initialEntries={['/cos/schedule']}>
        <Routes>
          <Route path="/cos/schedule" element={<ScheduleTab apps={[]} providers={[]} />} />
          <Route path="/cos/config" element={<h1>CoS configuration</h1>} />
        </Routes>
      </MemoryRouter>
    );
    await user.click(await screen.findByRole('link', { name: 'Chief of Staff → Config' }));
    expect(screen.getByRole('heading', { name: 'CoS configuration' })).toBeVisible();
  });

  it('renders consolidated audit domains as ordinary scheduled tasks', async () => {
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule.mockResolvedValueOnce({ tasks: {
      'code-simplification': { type: 'on-demand', enabled: true, displayName: 'Code simplification' },
    } });
    render(<MemoryRouter><ScheduleTab apps={[]} providers={[]} /></MemoryRouter>);
    expect(screen.getByRole('status', { name: 'Loading task schedule' })).toHaveAttribute('aria-busy', 'true');
    expect(await screen.findByText('Code simplification')).toBeVisible();
    expect(screen.queryByRole('status', { name: 'Loading task schedule' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Show all legacy audit profiles' })).not.toBeInTheDocument();
  });

  it('retains the last schedule on a failed refresh, shows the failure, and recovers', async () => {
    const user = userEvent.setup();
    api.getCodeReviewDefaults.mockResolvedValue({});
    const schedule = { tasks: { review: { type: 'on-demand', enabled: true, displayName: 'Example Review' } } };
    api.getCosSchedule
      .mockResolvedValueOnce(schedule)
      .mockRejectedValueOnce(new Error('app cadence unavailable'))
      .mockResolvedValueOnce({ ...schedule, tasks: { review: { ...schedule.tasks.review, displayName: 'Recovered Review' } } });
    render(<MemoryRouter><ScheduleTab apps={[]} providers={[]} /></MemoryRouter>);
    expect(await screen.findByText('Example Review')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Schedule unavailable — showing the last loaded schedule');
    expect(screen.getByRole('alert')).toHaveTextContent('app cadence unavailable');
    expect(screen.getByText('Example Review')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Recovered Review')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.getCosSchedule).toHaveBeenLastCalledWith({ silent: true });
  });

  it('allows an initial unavailable schedule to be retried successfully with an empty schedule', async () => {
    const user = userEvent.setup();
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule.mockRejectedValueOnce(new Error('app registry unavailable')).mockResolvedValueOnce({ tasks: {} });
    render(<MemoryRouter><ScheduleTab apps={[]} providers={[]} /></MemoryRouter>);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load task schedule — app registry unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Task Schedule')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('names the selected app and paints the returned request before the refresh settles', async () => {
    const user = userEvent.setup();
    const request = {
      id: 'request-1',
      taskType: 'review',
      appId: 'app-1',
      requestedAt: '2026-09-01T12:00:00.000Z',
    };
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule
      .mockResolvedValueOnce({
        improvementEnabled: true,
        tasks: {
          review: {
            type: 'on-demand',
            enabled: true,
            enabledAppCount: 1,
            totalAppCount: 1,
            invocation: { userInvokable: true },
          },
        },
        onDemandRequests: [],
      })
      // Hold the background refresh so this assertion uniquely proves the
      // mutation response updates the visible schedule immediately.
      .mockReturnValueOnce(new Promise(() => {}));
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true, request });

    render(
      <MemoryRouter>
        <ScheduleTab
          apps={[{ id: 'app-1', name: 'Example App' }]}
          providers={[]}
          activeProviderId={null}
        />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole('button', { name: /Run on App/i }));
    await user.click(screen.getByRole('button', { name: 'Example App' }));

    await waitFor(() => expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith(
      'review',
      'app-1',
      { silent: true },
    ));
    expect(toast.success).toHaveBeenCalledWith(
      'Queued review request for Example App — it will appear in Tasks when evaluation begins',
    );
    expect(await screen.findByText('Request queued for Example App')).toBeVisible();
    expect(screen.getByText('Pending On-Demand Tasks')).toBeVisible();
    expect(screen.getByText(/review \(Example App\) - requested/)).toBeVisible();
  });

  it('retries the parked app and leaves the Parked filter as soon as the request succeeds', async () => {
    const user = userEvent.setup();
    const parkedAt = '2026-09-01T12:00:00.000Z';
    const app = { id: 'app-1', name: 'Example App' };
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule
      .mockResolvedValueOnce({ tasks: { 'reference-watch': {
        type: 'on-demand', enabled: true,
        failureParks: [{ appId: app.id, appName: app.name, parkedAt, reason: 'task-blocked', consecutiveFailures: 5 }],
      } } })
      .mockReturnValueOnce(new Promise(() => {}));
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true, request: {
      id: 'request-retry', taskType: 'reference-watch', appId: app.id, clearedFailureParkAt: parkedAt,
    } });
    render(
      <MemoryRouter initialEntries={['/cos/schedule?filter=parked']}>
        <ScheduleTab apps={[app]} appsStatus="ready" providers={[]} />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Parked after 5 failures/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry (Example App)' }));
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('reference-watch', app.id, { silent: true });
    expect(await screen.findByText('No parked tasks.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Retry \(Example App\)/ })).not.toBeInTheDocument();
  });

  it('unparks the parked app without queueing a run', async () => {
    const user = userEvent.setup();
    const app = { id: 'app-1', name: 'Example App' };
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule.mockResolvedValueOnce({ tasks: { 'reference-watch': {
      type: 'on-demand', enabled: true,
      failureParks: [{ appId: app.id, appName: app.name, parkedAt: '2026-09-01T12:00:00.000Z', reason: 'task-blocked', consecutiveFailures: 5 }],
    } } });
    api.unparkCosScheduledTask.mockResolvedValue({ success: true, taskType: 'reference-watch', appId: app.id, unparked: true });
    render(
      <MemoryRouter initialEntries={['/cos/schedule?filter=parked']}>
        <ScheduleTab apps={[app]} appsStatus="ready" providers={[]} />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Unpark (Example App)' }));
    expect(api.unparkCosScheduledTask).toHaveBeenCalledWith('reference-watch', app.id, { silent: true });
    expect(api.triggerCosOnDemandTask).not.toHaveBeenCalled();
    expect(await screen.findByText('No parked tasks.')).toBeVisible();
    expect(toast.success).toHaveBeenCalledWith('Unparked reference-watch');
  });

  it('warns instead of celebrating a queued request when the CoS daemon is stopped', async () => {
    const user = userEvent.setup();
    const request = {
      id: 'request-2',
      taskType: 'review',
      appId: 'app-1',
      requestedAt: '2026-09-01T12:00:00.000Z',
    };
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule
      .mockResolvedValueOnce({
        improvementEnabled: true,
        tasks: {
          review: {
            type: 'on-demand',
            enabled: true,
            enabledAppCount: 1,
            totalAppCount: 1,
            invocation: { userInvokable: true },
          },
        },
        onDemandRequests: [],
      })
      // Hold the background refresh so this assertion proves the
      // optimistically-painted request (and its daemon-stopped warning)
      // stays visible without waiting on a second round trip.
      .mockReturnValueOnce(new Promise(() => {}));
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true, request });

    render(
      <MemoryRouter>
        <ScheduleTab
          apps={[{ id: 'app-1', name: 'Example App' }]}
          providers={[]}
          activeProviderId={null}
          daemonRunning={false}
        />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole('button', { name: /Run on App/i }));
    await user.click(screen.getByRole('button', { name: 'Example App' }));

    await waitFor(() => expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith(
      'review',
      'app-1',
      { silent: true },
    ));
    expect(toast.error).toHaveBeenCalledWith(
      'Queued review request for Example App — but Chief of Staff is stopped, so it will not run until you start it',
    );
    expect(await screen.findByText(/Chief of Staff is stopped/)).toBeVisible();
  });
});


it('writes the drawer model and effort clear in one request and gates Run until it settles', async () => {
  const user = userEvent.setup();
  const provider = {
    id: 'antigravity-cli', name: 'Antigravity CLI', type: 'cli', command: 'agy', enabled: true,
    models: ['gemini-3.6-flash-low', 'gemini-3.6-flash-high', 'claude-sonnet-4-6'],
  };
  const taskType = 'code-review';
  api.getCodeReviewDefaults.mockResolvedValue({});
  api.getCosSchedule.mockResolvedValueOnce({ improvementEnabled: true, tasks: {
    [taskType]: {
      type: 'on-demand', enabled: true, programmatic: true, displayName: 'Code review',
      providerId: provider.id, model: 'gemini-3.6-flash', effort: 'high',
    },
  } });
  let finish;
  const saved = new Promise(resolve => { finish = resolve; });
  api.updateCosTaskInterval.mockClear().mockImplementationOnce(() => saved);
  render(<MemoryRouter initialEntries={[`/cos/schedule?task=${taskType}`]}>
    <ScheduleTab apps={[]} providers={[provider]} providersLoaded />
  </MemoryRouter>);

  const drawer = within(await screen.findByRole('dialog'));
  await user.click(drawer.getByRole('button', { name: 'Open schedule controls' }));
  const model = drawer.getByRole('combobox', { name: 'Model' });
  const run = drawer.getByRole('button', { name: 'Run Now' });
  expect(run).toBeEnabled();

  await user.selectOptions(model, 'claude-sonnet-4-6');
  expect(api.updateCosTaskInterval).toHaveBeenCalledTimes(1);
  expect(api.updateCosTaskInterval).toHaveBeenCalledWith(
    taskType, { model: 'claude-sonnet-4-6', effort: null }, { silent: true },
  );
  expect(run).toBeDisabled();
  expect(model).toBeDisabled();

  await act(async () => { finish({ success: true, interval: { model: 'claude-sonnet-4-6', effort: null } }); });
  expect(run).toBeEnabled();
  expect(model).toBeEnabled();
  expect(model).toHaveValue('claude-sonnet-4-6');
});

describe('Schedule labels', () => {
  it('filters by a linked label, searches legacy names, and saves custom labels through the drawer', async () => {
    const user = userEvent.setup();
    api.getCodeReviewDefaults.mockResolvedValue({});
    api.getCosSchedule.mockResolvedValue({ tasks: {
      security: { type: 'on-demand', enabled: false, displayName: 'better-security', defaultLabels: ['slashdo'], labels: [], description: 'Security audit' },
      'claim-issue': { type: 'on-demand', enabled: false, description: 'Claim work' },
    } });
    api.updateCosTaskInterval.mockResolvedValue({ success: true, interval: { labels: ['backend'] } });
    render(<MemoryRouter initialEntries={['/cos/schedule?label=slashdo']}><ScheduleTab apps={[]} providers={[]} providersLoaded /></MemoryRouter>);
    expect(await screen.findByText('better-security')).toBeTruthy();
    expect(screen.queryByText('claim-issue')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Clear label' }));
    expect(screen.getByText('claim-issue')).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: 'Filter tasks by name' }), 'security');
    expect(screen.queryByText('claim-issue')).toBeNull();
    await user.click(screen.getByText('better-security'));
    await user.click(screen.getByRole('button', { name: 'Open schedule controls' }));
    await user.click(await screen.findByRole('button', { name: /^Prompt & dependencies/ }));
    const labels = await screen.findByRole('textbox', { name: 'Custom labels' });
    await user.type(labels, 'backend');
    await user.tab();
    await waitFor(() => expect(api.updateCosTaskInterval).toHaveBeenCalledWith('security', { labels: ['backend'] }, { silent: true }));
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('option', { name: 'backend (1)' })).toBeTruthy();
  });
});

it('keeps the last saved schedule after a refresh failure', async () => {
  const user = userEvent.setup();
  api.getCodeReviewDefaults.mockResolvedValue({});
  api.getCosSchedule.mockReset().mockResolvedValueOnce({
    tasks: {
      security: { type: 'on-demand', enabled: true, displayName: 'Security' },
    },
  }).mockRejectedValueOnce(new Error('offline'));
  render(<MemoryRouter><ScheduleTab apps={[{ id: 'example', name: 'Example App' }]} providers={[]} providersLoaded /></MemoryRouter>);
  expect(await screen.findByText('Security')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(api.getCosSchedule).toHaveBeenCalledTimes(2));
  expect(screen.getByText('Security')).toBeVisible();
  expect(screen.queryByText('Failed to load task schedule')).not.toBeInTheDocument();
});

it.each(['cos:schedule:changed', 'apps:changed'])('refreshes the reconciliation inventory on %s without polling', async event => {
  const config = { type: 'on-demand', enabled: true, displayName: 'Branch Reconciler' };
  api.getCodeReviewDefaults.mockResolvedValue({});
  api.getCosSchedule.mockReset().mockResolvedValueOnce({ tasks: { 'branch-reconcile': config } })
    .mockResolvedValueOnce({ tasks: { 'branch-reconcile': { ...config, reconcileOutcomes: {
      example: { status: 'incomplete', reason: 'worktree-locked', observedAt: '2026-10-01T00:00:00Z', remaining: [
        { path: '/example/held', reason: 'worktree-locked', locked: true, lockReason: 'owner handoff' },
      ] },
    } } } });
  render(<MemoryRouter><ScheduleTab apps={[{ id: 'example', name: 'Example App' }]} providers={[]} providersLoaded /></MemoryRouter>);
  await screen.findByText('Branch Reconciler');
  const handler = socket.on.mock.calls.findLast(([name]) => name === event)[1];
  await act(async () => handler());
  expect(await screen.findByRole('button', { name: 'Reconcile Example App' })).toBeVisible();
  expect(screen.getByText(/Example App · 1 remaining/)).toBeVisible();
  expect(screen.getByText('Lock: owner handoff')).toBeTruthy();
  expect(api.getCosSchedule).toHaveBeenCalledTimes(2);
});

it('clears a stale task link without removing the schedule filters', async () => {
  const user = userEvent.setup();
  const read = Promise.withResolvers();
  api.getCodeReviewDefaults.mockResolvedValue({});
  api.getCosSchedule.mockReturnValueOnce(read.promise);
  const Query = () => <output aria-label="Schedule query">{useLocation().search}</output>;
  render(<MemoryRouter initialEntries={['/cos/schedule?task=constructor&label=example']}>
    <ScheduleTab apps={[]} providers={[]} providersLoaded />
    <Query />
  </MemoryRouter>);
  expect(screen.queryByText('Scheduled task unavailable')).not.toBeInTheDocument();

  await act(async () => read.resolve({ tasks: {} }));
  expect(screen.getByText('Scheduled task unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Clear task link' }));
  expect(screen.getByLabelText('Schedule query')).toHaveTextContent('?label=example');
  expect(screen.queryByText('Scheduled task unavailable')).not.toBeInTheDocument();
});
