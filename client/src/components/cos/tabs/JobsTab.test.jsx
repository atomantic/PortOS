import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render as baseRender, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import JobsTab from './JobsTab';
import { findEnabledByRole } from '../../../test/enabledBarrier.js';

const render = (ui) => baseRender(ui, { wrapper: MemoryRouter });

const api = vi.hoisted(() => ({
  getCosJobs: vi.fn(),
  triggerCosJob: vi.fn(),
  updateCosJob: vi.fn(),
  toggleCosJob: vi.fn(),
  deleteCosJob: vi.fn(),
  getJobHistory: vi.fn(),
  getApps: vi.fn(),
  getProviders: vi.fn(),
  getSettings: vi.fn(),
}));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => 'job-toast'), dismiss: vi.fn() }));

vi.mock('../../../services/apiAgents.js', () => ({
  getCosJobs: api.getCosJobs,
  triggerCosJob: api.triggerCosJob,
  updateCosJob: api.updateCosJob,
  toggleCosJob: api.toggleCosJob,
  deleteCosJob: api.deleteCosJob,
}));
vi.mock('../../../services/apiApps.js', () => ({ getApps: api.getApps }));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));
vi.mock('../../ui/Toast', () => ({ default: toast }));

const mockJob = {
  id: 'job-1',
  name: 'Test Job',
  description: 'Test job description',
  type: 'agent',
  interval: 'daily',
  intervalMs: 86400000,
  priority: 'MEDIUM',
  autonomyLevel: 'medium',
  enabled: true,
  promptTemplate: 'Do test things',
  category: 'General',
  lastRun: null,
  runCount: 0
};

beforeEach(() => {
  vi.clearAllMocks();
  socket.id = undefined;
  api.getCosJobs.mockResolvedValue({ jobs: [mockJob] });
  api.getJobHistory.mockResolvedValue({ runs: [] });
  api.triggerCosJob.mockResolvedValue({ success: true });
  api.updateCosJob.mockResolvedValue({ job: mockJob });
  api.getApps.mockResolvedValue([]);
  api.getProviders.mockResolvedValue({ providers: [] });
  api.getSettings.mockResolvedValue({ timezone: 'UTC' });
});

it('refetches jobs when a job incident changes and detaches on unmount', async () => {
  const { unmount } = render(<JobsTab />);
  await waitFor(() => expect(api.getCosJobs).toHaveBeenCalledTimes(1));
  const handler = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:incidents-changed')?.[1];
  expect(handler).toBeTypeOf('function');
  await act(async () => { handler({ jobId: 'job-1' }); });
  await waitFor(() => expect(api.getCosJobs).toHaveBeenCalledTimes(2));
  unmount();
  expect(socket.off).toHaveBeenCalledWith('cos:jobs:incidents-changed', handler);
});

it('refreshes a burst of remote changes and renders a newly recorded run', async () => {
  render(<JobsTab />);
  await screen.findByText('Last: Never');
  const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];
  api.getCosJobs.mockResolvedValue({ jobs: [
    { ...mockJob, runCount: 1, lastRun: new Date().toISOString(), nextRunAt: new Date(Date.now() + 60_000).toISOString() },
    { ...mockJob, id: 'job-new', name: 'Created via API' }
  ] });

  act(() => {
    onChange({ jobId: 'job-1', reason: 'ran' });
    onChange({ jobId: 'job-new', reason: 'created' });
  });

  expect(await screen.findByText('Created via API')).toBeInTheDocument();
  expect(screen.getByText('Runs: 1')).toBeInTheDocument();
  expect(screen.getByText('Last: just now')).toBeInTheDocument();
  expect(screen.queryByText('Next: Now')).not.toBeInTheDocument();
  expect(api.getCosJobs).toHaveBeenCalledTimes(2);
});

it('shows a retryable error when the provider read fails instead of hiding the provider pickers', async () => {
  api.getProviders.mockRejectedValueOnce(new Error('Server unavailable'))
    .mockResolvedValueOnce({ providers: [] });
  render(<JobsTab apps={[]} providers={[]} />);
  expect(await screen.findByText(/Could not load AI providers for the job provider pickers — Server unavailable/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByText(/Could not load AI providers/)).not.toBeInTheDocument());
  expect(api.getProviders).toHaveBeenCalledTimes(2);
});

it('keeps the provider pickers when an older provider retry fails after a newer one succeeded', async () => {
  let rejectSlow;
  api.getProviders.mockRejectedValueOnce(new Error('Server unavailable'))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSlow = reject; }))
    .mockResolvedValueOnce({ providers: [] });
  render(<JobsTab apps={[]} providers={[]} />);
  const retry = await screen.findByRole('button', { name: 'Retry' });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByText(/Could not load AI providers/)).not.toBeInTheDocument());
  await act(async () => rejectSlow(new Error('Late failure')));
  expect(screen.queryByText(/Could not load AI providers/)).not.toBeInTheDocument();
});

describe('script job provider settings', () => {
  const httpProvider = {
    id: 'example-api', name: 'Example API', type: 'api', enabled: true,
    models: ['example-default', 'example-model'], defaultModel: 'example-default',
  };
  const goalJob = { ...mockJob, id: 'job-goal-check-in', name: 'Goal Check-in', type: 'script', usesProvider: true };
  const pins = { providerId: httpProvider.id, model: 'example-model' };

  it.each([
    ['selects an HTTP provider and model', {}, true],
    ['preserves saved pins during another edit', pins, false],
  ])('%s', async (_label, savedPins, selectProvider) => {
    api.getCosJobs.mockResolvedValue({ jobs: [{ ...goalJob, ...savedPins, effort: 'high' }] });
    api.getProviders.mockResolvedValue({ providers: [httpProvider] });
    render(<JobsTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));

    const provider = screen.getByRole('combobox', { name: 'Provider' });
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(screen.queryByRole('combobox', { name: 'Thinking effort' })).not.toBeInTheDocument();
    if (selectProvider) {
      fireEvent.change(provider, { target: { value: pins.providerId } });
      fireEvent.change(model, { target: { value: pins.model } });
    } else {
      expect(provider).toHaveValue(pins.providerId);
      expect(model).toHaveValue(pins.model);
      fireEvent.change(screen.getByRole('textbox', { name: 'Job name' }), { target: { value: 'Weekly goal check-in' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateCosJob).toHaveBeenCalledWith(
      goalJob.id, expect.objectContaining({ ...pins, effort: null }), expect.any(Object),
    ));
  });

  it.each(['script', 'shell'])('clears stale pins when saving an ordinary %s job', async type => {
    const job = { ...mockJob, ...pins, type, command: 'echo example', effort: 'high' };
    api.getCosJobs.mockResolvedValue({ jobs: [job] });
    api.getProviders.mockResolvedValue({ providers: [httpProvider] });
    render(<JobsTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('combobox', { name: 'Provider' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateCosJob).toHaveBeenCalledWith(
      job.id, expect.objectContaining({ providerId: null, model: null, effort: null }), expect.any(Object),
    ));
  });
});

describe('JobsTab / JobCard Run Now disable behavior (#4036)', () => {
  it('surfaces a failed execution once and refreshes the recorded run', async () => {
    api.triggerCosJob.mockRejectedValue(Object.assign(new Error('Command exited with code 7'), {
      code: 'JOB_EXECUTION_FAILED',
      status: 502
    }));
    render(<JobsTab apps={[]} providers={[]} />);
    await waitFor(() => expect(screen.getByText('Test Job')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Command exited with code 7'));
    expect(api.triggerCosJob).toHaveBeenCalledWith('job-1', { silent: true });
    expect(toast.dismiss).toHaveBeenCalledWith('job-toast');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(api.getCosJobs).toHaveBeenCalledTimes(2);
  });

  it('enables the Run now button when not editing and disables it while editing (save flow)', async () => {
    render(<JobsTab apps={[]} providers={[]} />);

    // Wait for jobs to load
    await waitFor(() => expect(screen.getByText('Test Job')).toBeInTheDocument());

    const runNowButton = screen.getByRole('button', { name: 'Run now' });
    expect(runNowButton).not.toBeDisabled();
    expect(runNowButton).toHaveAttribute('title', 'Run now');

    // Click edit button
    const editButton = screen.getByRole('button', { name: 'Edit' });
    fireEvent.click(editButton);

    // The name stays the visible "Run now" (an aria-label would hide it from a
    // speech-input user); the reason it is disabled lives in the title.
    const disabledRunNowButton = screen.getByRole('button', { name: 'Run now' });
    expect(disabledRunNowButton).toBeDisabled();
    expect(disabledRunNowButton).toHaveAttribute('title', 'Save changes before running job');

    // Attempting to click Run now while editing should not trigger job
    fireEvent.click(disabledRunNowButton);
    expect(api.triggerCosJob).not.toHaveBeenCalled();

    // Saving edits should re-enable the button
    const saveButton = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(saveButton);

    await findEnabledByRole('button', { name: 'Run now' });
  });

  it('re-enables the Run now button when exiting edit mode via Cancel', async () => {
    render(<JobsTab apps={[]} providers={[]} />);

    await waitFor(() => expect(screen.getByText('Test Job')).toBeInTheDocument());

    const editButton = screen.getByRole('button', { name: 'Edit' });
    fireEvent.click(editButton);

    const editingRunNow = screen.getByRole('button', { name: 'Run now' });
    expect(editingRunNow).toBeDisabled();
    expect(editingRunNow).toHaveAttribute('title', 'Save changes before running job');

    // Click Cancel button
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelButton);

    const reEnabledRunNow = screen.getByRole('button', { name: 'Run now' });
    expect(reEnabledRunNow).not.toBeDisabled();
  });

  it('uses the server-projected recurrence run for the Due badge', async () => {
    const recurrenceJob = {
      ...mockJob,
      lastRun: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      cronSchedule: { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' },
      cronExpression: '0 2 * * 1',
      nextRunAt: new Date(Date.now() + 7 * 86_400_000).toISOString()
    };
    api.getCosJobs.mockResolvedValue({ jobs: [recurrenceJob] });
    render(<JobsTab apps={[]} providers={[]} />);

    await waitFor(() => expect(screen.getByText('Test Job')).toBeInTheDocument());
    expect(screen.queryByText('Due')).not.toBeInTheDocument();
  });

  it('shows an error row with Retry when the apps read fails, and recovers on retry', async () => {
    api.getApps.mockRejectedValueOnce(new Error('apps 500'));
    render(<JobsTab apps={[]} providers={[]} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load apps for the job scope pickers — apps 500');

    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'Example App' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(api.getApps).toHaveBeenCalledTimes(2);
  });

  it('applies a toggle response in place without re-reading the job list', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [mockJob], stats: { enabled: 1, total: 1, totalRuns: 0 } });
    socket.id = 'this-tab';
    api.toggleCosJob.mockImplementationOnce(async () => {
      const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];
      onChange({ jobId: 'job-1', reason: 'toggled', origin: socket.id });
      return { success: true, job: { ...mockJob, enabled: false } };
    });
    render(<JobsTab apps={[]} providers={[]} />);
    await screen.findByText('Test Job');

    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Enable job Test Job', pressed: true })));
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(api.getCosJobs).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByRole('button', { name: 'Enable job Test Job', pressed: false })).toBeInTheDocument();
    expect(screen.getByText('0 enabled / 1 total')).toBeInTheDocument();
    expect(api.toggleCosJob).toHaveBeenCalledWith('job-1', { silent: true, headers: { 'X-PortOS-Origin': 'this-tab' } });
    const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];
    api.getCosJobs.mockResolvedValue({ jobs: [{ ...mockJob, name: 'Renamed in another tab', enabled: false }] });
    act(() => onChange({ jobId: 'job-1', reason: 'updated', origin: 'other-tab' }));
    expect(await screen.findByText('Renamed in another tab')).toBeInTheDocument();
    expect(api.getCosJobs).toHaveBeenCalledTimes(2);
  });

  it('reconciles a remote job change when a local toggle supersedes an in-flight read', async () => {
    render(<JobsTab />);
    await screen.findByText('Test Job');
    const read = Promise.withResolvers();
    const remote = { ...mockJob, id: 'job-2', name: 'Remote job' };
    api.getCosJobs.mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce({ jobs: [{ ...mockJob, enabled: false }, remote] });
    const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];

    act(() => onChange({ jobId: remote.id, reason: 'created' }));
    await waitFor(() => expect(api.getCosJobs).toHaveBeenCalledTimes(2));
    api.toggleCosJob.mockResolvedValueOnce({ job: { ...mockJob, enabled: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Enable job Test Job', pressed: true }));
    await screen.findByRole('button', { name: 'Enable job Test Job', pressed: false });

    await act(async () => read.resolve({ jobs: [mockJob, remote] }));

    // The remote job is enabled, so the disabled section is collapsed; open it to reach the toggled job.
    fireEvent.click(screen.getByRole('button', { name: 'Disabled (1)' }));
    expect(screen.getByText('Remote job')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enable job Test Job', pressed: false })).toBeInTheDocument();
    expect(api.getCosJobs).toHaveBeenCalledTimes(3);
  });

  it('keeps current counts when a refresh sees the local toggle before its response', async () => {
    const other = { ...mockJob, id: 'job-2', name: 'Other job' };
    api.getCosJobs.mockResolvedValue({ jobs: [mockJob, other], stats: { enabled: 2, total: 2 } });
    const toggle = Promise.withResolvers();
    api.toggleCosJob.mockReturnValueOnce(toggle.promise);
    render(<JobsTab />);
    await screen.findByText('2 enabled / 2 total');
    fireEvent.click(screen.getByRole('button', { name: 'Enable job Test Job', pressed: true }));

    api.getCosJobs.mockResolvedValue({ jobs: [{ ...mockJob, enabled: false }, other], stats: { enabled: 1, total: 2 } });
    const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];
    act(() => onChange({ jobId: other.id, reason: 'updated' }));
    await screen.findByText('1 enabled / 2 total');
    await act(async () => toggle.resolve({ job: { ...mockJob, enabled: false } }));

    expect(screen.getByText('1 enabled / 2 total')).toBeInTheDocument();
  });

  it('offers no Trigger action control for shell jobs in the create or edit form (#17575)', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [{ ...mockJob, type: 'shell', command: 'echo hi' }] });
    render(<JobsTab apps={[]} providers={[]} />);
    await waitFor(() => expect(screen.getByText('Test Job')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /New Job/ }));
    const typeSelect = screen.getAllByRole('combobox').find(el => [...el.options].some(o => o.value === 'shell'));
    fireEvent.change(typeSelect, { target: { value: 'shell' } });
    expect(screen.getByLabelText('Shell command')).toBeInTheDocument();
    expect(screen.queryByLabelText('Trigger action')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getAllByLabelText('Shell command').length).toBeGreaterThan(1);
    expect(screen.queryByLabelText('Trigger action')).toBeNull();
  });
});

it.each([false, true])('retries a failed system tasks read (has jobs: %s)', async (hasJobs) => {
  api.getCosJobs.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ jobs: hasJobs ? [mockJob] : [] });
  render(<JobsTab />);

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load system tasks');
  expect(screen.queryByText('No system tasks configured.')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(hasJobs ? mockJob.name : 'No system tasks configured.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

describe('maintenance job disabled notice', () => {
  it('renders whenDisabled and last-run age for a disabled maintenance job and nothing extra when enabled', async () => {
    const lastRun = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    api.getCosJobs.mockResolvedValue({
      jobs: [
        {
          ...mockJob,
          id: 'job-agent-data-cleanup',
          name: 'Agent Data Cleanup',
          enabled: false,
          maintenance: true,
          whenDisabled: 'Completed agent data older than 7 days and merged or orphaned agent worktrees are not automatically removed.',
          lastRun,
        },
        {
          ...mockJob,
          id: 'job-system-health-check',
          name: 'System Health Check',
          enabled: true,
          maintenance: true,
          whenDisabled: 'PM2 process status is not periodically checked and logged.',
          lastRun,
        },
      ],
    });
    render(<JobsTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disabled (1)' }));

    const notice = await screen.findByTestId('maintenance-disabled-notice');
    expect(notice).toHaveTextContent('Completed agent data older than 7 days and merged or orphaned agent worktrees are not automatically removed.');
    expect(notice).toHaveTextContent(/Last ran 3d ago\./);
    expect(screen.queryByText(/PM2 process status is not periodically checked/)).not.toBeInTheDocument();
  });
});

describe('built-in structural field locks', () => {
  async function openEditor(job) {
    api.getCosJobs.mockResolvedValue({ jobs: [job] });
    render(<JobsTab />);
    fireEvent.click(await screen.findByText(job.name));
    fireEvent.click(await screen.findByRole('button', { name: /^Edit/ }));
  }

  it('locks the Type control for a built-in job that owns its type', async () => {
    await openEditor({ ...mockJob, id: 'job-system-health-check', type: 'shell', command: 'pm2 jlist', builtIn: true, lockedFields: ['type', 'maintenance'] });
    expect(await screen.findByTestId('locked-job-type')).toHaveTextContent('Shell Command');
    expect(screen.queryByLabelText('Job type')).not.toBeInTheDocument();
  });

  it('leaves Type editable for a custom job', async () => {
    await openEditor({ ...mockJob, builtIn: false, lockedFields: [] });
    expect(await screen.findByLabelText('Job type')).not.toBeDisabled();
    expect(screen.queryByTestId('locked-job-type')).not.toBeInTheDocument();
  });
});

describe('enabled and disabled grouping (#25217)', () => {
  const enabledA = { ...mockJob, id: 'job-a', name: 'Enabled A' };
  const enabledC = { ...mockJob, id: 'job-c', name: 'Enabled C' };
  const disabledB = { ...mockJob, id: 'job-b', name: 'Disabled B', enabled: false };
  const disabledD = { ...mockJob, id: 'job-d', name: 'Disabled D', enabled: false };

  it('lists enabled jobs first and collapses disabled ones under a count label', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [disabledB, enabledA, disabledD, enabledC] });
    render(<JobsTab apps={[]} providers={[]} />);
    await screen.findByText('Enabled A');

    const header = screen.getByRole('button', { name: 'Disabled (2)' });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Disabled B')).not.toBeInTheDocument();

    const names = [...document.querySelectorAll('[data-job-id]')].map(el => el.dataset.jobId);
    expect(names).toEqual(['job-a', 'job-c']);

    fireEvent.click(header);
    expect(screen.getByText('Disabled B')).toBeInTheDocument();
    const allNames = [...document.querySelectorAll('[data-job-id]')].map(el => el.dataset.jobId);
    expect(allNames).toEqual(['job-a', 'job-c', 'job-b', 'job-d']);
  });

  it('opens the disabled section when no job is enabled', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [{ ...disabledB, enabled: false }] });
    render(<JobsTab apps={[]} providers={[]} />);
    expect(await screen.findByRole('button', { name: 'Disabled (1)' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Disabled B')).toBeInTheDocument();
  });

  it('moves a card to the other group on toggle and keeps focus on the toggle', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [enabledA, enabledC, disabledB] });
    api.toggleCosJob.mockResolvedValueOnce({ job: { ...enabledA, enabled: false } });
    render(<JobsTab apps={[]} providers={[]} />);
    await screen.findByText('Enabled A');

    const toggle = screen.getByRole('button', { name: 'Enable job Enabled A', pressed: true });
    toggle.focus();
    fireEvent.click(toggle);

    // The card leaves the enabled list, so the closed disabled section takes focus.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disabled (2)' })).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Disabled (2)' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Enabled A')).not.toBeInTheDocument();
  });

  it('keeps focus on a card that moves into an open section', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [enabledA, disabledB] });
    api.toggleCosJob.mockResolvedValueOnce({ job: { ...disabledB, enabled: true } });
    render(<JobsTab apps={[]} providers={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disabled (1)' }));

    const toggle = screen.getByRole('button', { name: 'Enable job Disabled B', pressed: false });
    toggle.focus();
    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable job Disabled B', pressed: true })).toHaveFocus());
  });
});
