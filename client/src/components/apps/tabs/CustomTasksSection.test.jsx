import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render as baseRender, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from '../../../lib/router/index.js';

const render = (ui) => baseRender(ui, { wrapper: MemoryRouter });
const OtherTab = () => {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate('/other')}>{useLocation().pathname}</button>;
};

const api = vi.hoisted(() => ({
  getCosJobs: vi.fn(),
  getProviders: vi.fn(),
  createCosJob: vi.fn(),
  updateCosJob: vi.fn(),
  triggerCosJob: vi.fn(),
  toggleCosJob: vi.fn(),
  getSettings: vi.fn()
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => 'toast-id'), dismiss: vi.fn() }));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));

vi.mock('../../../services/apiAgents.js', () => ({
  getCosJobs: api.getCosJobs,
  createCosJob: api.createCosJob,
  updateCosJob: api.updateCosJob,
  triggerCosJob: api.triggerCosJob,
  toggleCosJob: api.toggleCosJob,
  deleteCosJob: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));
vi.mock('../../../services/apiLocalLlm', async (importOriginal) => ({
  ...await importOriginal(),
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));

import CustomTasksSection from './CustomTasksSection';

const task = {
  id: 'job-1',
  appId: 'app-1',
  name: 'Example Task',
  description: 'A short card summary',
  enabled: true,
  type: 'agent',
  interval: 'daily',
  promptTemplate: 'Do the thing',
  providerId: 'claude-code',
  model: 'claude-sonnet',
  effort: 'high',
  dataInputs: ['project-goals'],
  runCount: 0
};

describe('CustomTasksSection trigger outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosJobs.mockResolvedValue({
      jobs: [task],
      dataInputCatalog: [
        { id: 'project-goals', label: 'Project goals', description: 'Include GOALS.md.' },
        { id: 'open-issues', label: 'Open issues', description: 'Include open issues.' },
      ]
    });
    api.getProviders.mockResolvedValue({
      activeProvider: 'claude-code',
      providers: [{
        id: 'claude-code',
        name: 'Claude',
        type: 'cli',
        enabled: true,
        defaultModel: 'claude-sonnet',
        models: ['claude-sonnet']
      }, {
        id: 'codex',
        name: 'Codex',
        type: 'cli',
        enabled: true,
        defaultModel: 'gpt-5',
        models: ['gpt-5']
      }]
    });
    api.getSettings.mockResolvedValue({ timezone: 'UTC' });
  });

  it('refreshes from job creation and only displays jobs for the current app', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [] });
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText(/No custom tasks yet/);
    const onChange = socket.on.mock.calls.find(([event]) => event === 'cos:jobs:changed')[1];
    api.getCosJobs.mockResolvedValue({ jobs: [
      task, { ...task, id: 'job-2', appId: 'app-2', name: 'Another app task' }
    ] });

    act(() => onChange({ jobId: 'job-1', reason: 'created' }));

    expect(await screen.findByText('Example Task')).toBeInTheDocument();
    expect(screen.queryByText('Another app task')).not.toBeInTheDocument();
  });

  it('creates an app-scoped task with provider, model, and effort selections', async () => {
    api.createCosJob.mockResolvedValue({ success: true, job: task });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: /New Custom Task/ }));
    fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'Pinned Task' } });
    fireEvent.change(screen.getByPlaceholderText('One-line summary (optional)'), { target: { value: 'A concise card summary' } });
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Do the thing' } });
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-5' } });
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open issues: off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createCosJob).toHaveBeenCalledWith(expect.objectContaining({
      appId: 'app-1',
      type: 'agent',
      description: 'A concise card summary',
      providerId: 'codex',
      model: 'gpt-5',
      effort: 'high',
      dataInputs: ['open-issues']
    }), { silent: true }));
  });

  it('creates one task when Create is clicked twice', async () => {
    api.createCosJob.mockReturnValue(new Promise(() => {}));
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: /New Custom Task/ }));
    fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'Once' } });
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Do the thing' } });
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    await act(async () => {});
    expect(api.createCosJob).toHaveBeenCalledTimes(1);
  });

  it('edits the saved task pins through the shared controls', async () => {
    api.updateCosJob.mockResolvedValue({ success: true, job: task });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByLabelText('App scope')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-5' } });
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
      appId: 'app-1',
      providerId: 'codex',
      model: 'gpt-5',
      effort: 'high'
    }), { silent: true }));
  });

  it('declares a configuration field, fills it in, and saves both halves', async () => {
    api.createCosJob.mockResolvedValue({ success: true, job: task });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: /New Custom Task/ }));
    fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'Parameterized Task' } });
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Do the thing' } });

    fireEvent.click(screen.getByRole('button', { name: /Add field/ }));
    fireEvent.change(screen.getByPlaceholderText('What the agent reads, e.g. Topic'), { target: { value: 'Subject' } });
    fireEvent.change(screen.getByPlaceholderText('topic'), { target: { value: 'subject' } });
    // The value input appears only once the definition exists, and is bound by key.
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'tides' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createCosJob).toHaveBeenCalledWith(expect.objectContaining({
      formFields: [expect.objectContaining({ key: 'subject', label: 'Subject', type: 'text' })],
      formValues: { subject: 'tides' }
    }), { silent: true }));
  });

  it('lets a multi-line choice list be typed without eating the newlines', async () => {
    // parse→serialize is lossy, so echoing the re-serialized value back into the
    // textarea erased each newline as it was typed and a second choice could
    // never be entered. The editor keeps the raw text; only the parse leaves it.
    api.createCosJob.mockResolvedValue({ success: true, job: task });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: /New Custom Task/ }));
    fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'Choice Task' } });
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Do the thing' } });

    fireEvent.click(screen.getByRole('button', { name: /Add field/ }));
    fireEvent.change(screen.getByPlaceholderText('What the agent reads, e.g. Topic'), { target: { value: 'Size' } });
    fireEvent.change(screen.getByPlaceholderText('topic'), { target: { value: 'size' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'select' } });

    const choices = screen.getByLabelText('Choices');
    fireEvent.change(choices, { target: { value: 'sq\n' } });
    expect(choices.value).toBe('sq\n'); // the newline survives the round trip
    fireEvent.change(choices, { target: { value: 'sq|Square\ntall' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createCosJob).toHaveBeenCalledWith(expect.objectContaining({
      formFields: [expect.objectContaining({
        type: 'select',
        options: [{ value: 'sq', label: 'Square' }, { value: 'tall' }]
      })]
    }), { silent: true }));
  });

  it('refuses to save while a required configuration field is blank', async () => {
    api.updateCosJob.mockResolvedValue({ success: true, job: task });
    api.getCosJobs.mockResolvedValue({
      jobs: [{ ...task, formFields: [{ key: 'subject', label: 'Subject', type: 'text', required: true }], formValues: {} }],
      dataInputCatalog: []
    });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Fill in Subject'));
    expect(api.updateCosJob).not.toHaveBeenCalled();
  });

  it('keeps required prompt validation when editing the shared card', async () => {
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Prompt template is required for AI jobs'));
    expect(api.updateCosJob).not.toHaveBeenCalled();
  });

  it.each([
    ['a new task', 'New Custom Task'],
    ['an edited task', 'Edit'],
  ])('asks before another tab drops %s, and leaves an untouched form alone', async (_label, open) => {
    render(<><OtherTab /><CustomTasksSection appId="app-1" appName="Example App" /></>);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: open }));
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Half-written prompt' } });
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Prompt template')).toHaveValue('Half-written prompt');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    expect(await screen.findByRole('button', { name: '/other' })).toBeInTheDocument();
  });

  it('still asks after a half-written new task was closed and opened again', async () => {
    render(<><OtherTab /><CustomTasksSection appId="app-1" appName="Example App" /></>);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: 'New Custom Task' }));
    fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Half-written prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'New Custom Task' }));
    expect(screen.getByLabelText('Prompt template')).toHaveValue('Half-written prompt');
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    expect(await screen.findByText('Discard your unsaved custom task?')).toBeInTheDocument();
  });

  it('reports a direct manual trigger as started', async () => {
    api.triggerCosJob.mockResolvedValue({ success: true, status: 'queued', started: true });
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Job started — agent launching', { id: 'toast-id' }));
  });

  it('surfaces a refused trigger once without claiming the task ran', async () => {
    api.triggerCosJob.mockRejectedValue(Object.assign(new Error('No available agent slots (1/1)'), {
      code: 'JOB_SPAWN_REFUSED',
      status: 409
    }));
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No available agent slots (1/1)'));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('treats an existing equivalent task as an informational skip', async () => {
    api.triggerCosJob.mockResolvedValue({
      success: true,
      status: 'skipped',
      reason: 'An equivalent task is already queued',
      duplicate: true
    });
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('An equivalent task is already queued', { id: 'toast-id' }));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('runs a task with values typed into the card, without saving them to the task', async () => {
    const user = userEvent.setup();
    api.getCosJobs.mockResolvedValue({
      jobs: [{
        ...task,
        formFields: [{ key: 'subject', label: 'Subject', type: 'text' }],
        formValues: { subject: 'Saved subject' }
      }],
      dataInputCatalog: []
    });
    api.triggerCosJob.mockResolvedValue({ success: true, status: 'queued', started: true });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    // The card exposes the field itself — no Edit round-trip to re-aim a run.
    const subject = screen.getByLabelText('Subject');
    await waitFor(() => expect(subject).toHaveValue('Saved subject'));
    await user.clear(subject);
    await user.type(subject, 'One-off subject');
    await waitFor(() => expect(subject).toHaveValue('One-off subject'));
    await user.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(api.triggerCosJob).toHaveBeenCalledWith('job-1', {
      formValues: { subject: 'One-off subject' },
      silent: true
    }));
    expect(api.updateCosJob).not.toHaveBeenCalled();
  });

  it('sends no configuration when the card fields were left untouched', async () => {
    api.getCosJobs.mockResolvedValue({
      jobs: [{
        ...task,
        formFields: [{ key: 'subject', label: 'Subject', type: 'text' }],
        formValues: { subject: 'Saved subject' }
      }],
      dataInputCatalog: []
    });
    api.triggerCosJob.mockResolvedValue({ success: true, status: 'queued', started: true });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    // "Run as saved" must send nothing rather than echo the card's own copy of
    // the values: the server merges what it receives over the job it just read,
    // so echoing them would revert a change made from another surface since
    // this card rendered.
    await waitFor(() => expect(api.triggerCosJob).toHaveBeenCalledWith('job-1', { silent: true }));
  });

  it('blocks an ad-hoc run that leaves a required card field blank', async () => {
    const user = userEvent.setup();
    api.getCosJobs.mockResolvedValue({
      jobs: [{
        ...task,
        formFields: [{ key: 'subject', label: 'Subject', type: 'text', required: true }],
        formValues: { subject: 'Saved subject' }
      }],
      dataInputCatalog: []
    });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    const subject = screen.getByLabelText('Subject *');
    await waitFor(() => expect(subject).toHaveValue('Saved subject'));
    await user.clear(subject);
    await user.type(subject, '   ');
    await waitFor(() => expect(subject).toHaveValue('   '));
    await user.click(screen.getByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Fill in Subject'));
    expect(subject).toHaveValue('   ');
    expect(api.triggerCosJob).not.toHaveBeenCalled();
  });

  it('keeps Run now available for a disabled recurring schedule', async () => {
    api.getCosJobs.mockResolvedValue({ jobs: [{ ...task, enabled: false }] });
    api.triggerCosJob.mockResolvedValue({ success: true, status: 'queued' });

    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');

    const runNow = screen.getByRole('button', { name: 'Run now' });
    expect(runNow).not.toBeDisabled();
    fireEvent.click(runNow);

    await waitFor(() => expect(api.triggerCosJob).toHaveBeenCalledWith('job-1', { silent: true }));
    expect(api.toggleCosJob).not.toHaveBeenCalled();
  });
  it('shows a failed task read as an error with Retry, not as an app with no custom tasks', async () => {
    api.getCosJobs.mockRejectedValueOnce(new Error('Server unavailable'));
    render(<CustomTasksSection appId="app-1" appName="Example App" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load custom tasks — Server unavailable');
    expect(screen.queryByText(/No custom tasks yet/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Task')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the listed tasks when the refresh after an action fails', async () => {
    api.triggerCosJob.mockResolvedValue({ success: true, status: 'queued', started: true });
    render(<CustomTasksSection appId="app-1" appName="Example App" />);
    await screen.findByText('Example Task');
    api.getCosJobs.mockRejectedValueOnce(new Error('Server unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load custom tasks');
    expect(screen.getByText('Example Task')).toBeInTheDocument();
  });
});
