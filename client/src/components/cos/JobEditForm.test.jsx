import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { __resetToolUseModelIdsCache } from '../../hooks/useToolUseModelIds.js';
import JobEditForm from './JobEditForm';

const apiLocalLlm = vi.hoisted(() => ({ getToolUseModels: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('../../services/apiLocalLlm', () => apiLocalLlm);
vi.mock('../ui/Toast', () => ({ default: toast }));

const PROVIDERS = [
  { id: 'example-cli', name: 'Example CLI', type: 'cli', enabled: true, defaultModel: 'example-model', models: ['example-model'] },
];

const AGENT_JOB = {
  id: 'job-example',
  name: 'Example job',
  description: 'Does a thing',
  type: 'agent',
  interval: 'daily',
  priority: 'MEDIUM',
  autonomyLevel: 'manager',
  promptTemplate: 'Do the thing',
  enabled: true,
};

const setup = async (props = {}) => {
  const onSubmit = props.onSubmit ?? vi.fn().mockResolvedValue({ id: 'saved' });
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const onDraftChange = vi.fn();
  render(
    <JobEditForm
      providers={PROVIDERS}
      activeProviderId="example-cli"
      onSaved={onSaved}
      onCancel={onCancel}
      onDraftChange={onDraftChange}
      {...props}
      onSubmit={onSubmit}
    />
  );
  await act(async () => {});
  return { onSubmit, onSaved, onCancel, onDraftChange };
};

const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
const toggleState = (label) => screen.getByRole('button', { name: new RegExp(`^${label}: (on|off)$`) }).getAttribute('aria-pressed');

describe('JobEditForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetToolUseModelIdsCache();
    apiLocalLlm.getToolUseModels.mockResolvedValue({ models: [] });
  });

  describe('create vs edit', () => {
    it('create mode starts blank, labels the button Create and refuses a nameless job with a toast', async () => {
      const { onSubmit, onSaved } = await setup({ mode: 'create' });
      expect(screen.getByText('Job name *')).toBeTruthy();
      expect(screen.getByLabelText('Job name *').value).toBe('');

      click('Create');

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Name is required'));
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
    });

    it('create mode reports the missing prompt as a validation toast, not a submit', async () => {
      const { onSubmit } = await setup({ mode: 'create' });
      fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'New job' } });
      click('Create');
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Prompt template is required for AI jobs'));
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('create mode submits the edited fields and reports the saved record', async () => {
      const { onSubmit, onSaved } = await setup({ mode: 'create' });
      fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: '  New job  ' } });
      fireEvent.change(screen.getByLabelText('Prompt template'), { target: { value: 'Run it' } });
      click('Create');

      await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'saved' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: 'New job', promptTemplate: 'Run it', type: 'agent' });
    });

    it('edit mode seeds the form from the job, uses the Save label and honors submitLabel', async () => {
      const { onSubmit } = await setup({ mode: 'edit', job: AGENT_JOB });
      expect(screen.getByLabelText('Job name').value).toBe('Example job');
      expect(screen.getByLabelText('Prompt template').value).toBe('Do the thing');

      fireEvent.change(screen.getByLabelText('Job name'), { target: { value: 'Renamed job' } });
      click('Save');

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: 'Renamed job', promptTemplate: 'Do the thing' });
    });

    it('renders a custom submit label', async () => {
      await setup({ mode: 'edit', job: AGENT_JOB, submitLabel: 'Apply' });
      expect(screen.getByRole('button', { name: 'Apply' })).toBeTruthy();
    });

    it('Cancel calls onCancel without submitting', async () => {
      const { onSubmit, onCancel } = await setup({ mode: 'edit', job: AGENT_JOB });
      click('Cancel');
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('shell jobs require a command', async () => {
      const { onSubmit } = await setup({ mode: 'create', initialValues: { type: 'shell', name: 'Shell job' } });
      click('Create');
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Command is required for shell jobs'));
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe('task metadata coupling', () => {
    it('turning on Open PR also turns on Worktree', async () => {
      await setup({ mode: 'edit', job: AGENT_JOB, showTaskMetadata: true });
      expect(toggleState('Worktree')).toBe('false');
      expect(toggleState('Open PR')).toBe('false');

      click(/^Open PR: off$/);

      expect(toggleState('Open PR')).toBe('true');
      expect(toggleState('Worktree')).toBe('true');
    });

    it('turning off Worktree also turns off Open PR, and the submitted metadata agrees', async () => {
      const { onSubmit } = await setup({
        mode: 'edit', job: { ...AGENT_JOB, taskMetadata: { useWorktree: true, openPR: true } }, showTaskMetadata: true,
      });
      click(/^Worktree: on$/);

      expect(toggleState('Worktree')).toBe('false');
      expect(toggleState('Open PR')).toBe('false');

      click('Save');
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0].taskMetadata).toMatchObject({ useWorktree: false, openPR: false });
    });

    it('leaves Open PR on when an unrelated option changes', async () => {
      await setup({ mode: 'edit', job: { ...AGENT_JOB, taskMetadata: { useWorktree: true, openPR: true } }, showTaskMetadata: true });
      click(/^Run \/simplify: off$/);
      expect(toggleState('Run \\/simplify')).toBe('true');
      expect(toggleState('Open PR')).toBe('true');
      expect(toggleState('Worktree')).toBe('true');
    });

    it('hides the options row unless the surface asks for task metadata', async () => {
      await setup({ mode: 'edit', job: AGENT_JOB });
      expect(screen.queryByText('Options:')).toBeNull();
    });
  });

  describe('option labels', () => {
    it('names each option in full, with no abbreviations, and puts a check on the on state', async () => {
      await setup({ mode: 'edit', job: { ...AGENT_JOB, taskMetadata: { useWorktree: true } }, showTaskMetadata: true });
      const row = screen.getByText('Options:').parentElement;
      const buttons = [...row.querySelectorAll('button')];
      expect(buttons.map(button => button.textContent.trim())).toEqual(['Worktree', 'Open PR', 'Run /simplify']);
      expect(screen.getByRole('button', { name: /^Worktree: on$/ }).querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(screen.getByRole('button', { name: /^Open PR: off$/ }).querySelector('svg')).toBeNull();
    });
  });

  describe('lockedFields', () => {
    it('hides the locked type and app controls and submits the locked values from initialValues', async () => {
      const { onSubmit } = await setup({
        mode: 'create',
        initialValues: { type: 'agent', appId: 'app-locked', name: 'Locked job', promptTemplate: 'Go' },
        lockedFields: ['type', 'appId'],
        apps: [{ id: 'app-locked', name: 'Locked app' }, { id: 'app-other', name: 'Other app' }],
      });
      expect(screen.queryByLabelText('Job type')).toBeNull();
      expect(screen.queryByLabelText('App scope')).toBeNull();
      expect(screen.getByText('AI Agent')).toBeTruthy();

      click('Create');
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ type: 'agent', appId: 'app-locked' });
    });

    it('offers the type and app pickers when nothing is locked, and submits the picked app', async () => {
      const { onSubmit } = await setup({
        mode: 'create',
        initialValues: { name: 'Free job', promptTemplate: 'Go' },
        apps: [{ id: 'app-one', name: 'App one' }],
      });
      fireEvent.change(screen.getByLabelText('App scope'), { target: { value: 'app-one' } });
      expect(screen.getByLabelText('Job type')).toBeTruthy();

      click('Create');
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ appId: 'app-one' });
    });
  });

  describe('submission', () => {
    it('drops a second click while the first save is in flight and disables the fields meanwhile', async () => {
      let resolveSave;
      const onSubmit = vi.fn(() => new Promise((resolve) => { resolveSave = resolve; }));
      const { onSaved } = await setup({ mode: 'edit', job: AGENT_JOB, onSubmit });

      const save = screen.getByRole('button', { name: 'Save' });
      fireEvent.click(save);
      fireEvent.click(save);

      await waitFor(() => expect(screen.getByLabelText('Job name').closest('fieldset').disabled).toBe(true));
      expect(onSubmit).toHaveBeenCalledTimes(1);

      await act(async () => { resolveSave({ id: 'done' }); });
      await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'done' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('Job name').closest('fieldset').disabled).toBe(false);
    });

    it('toasts a rejected save, re-enables the form and does not report success', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new Error('Server said no'));
      const { onSaved } = await setup({ mode: 'edit', job: AGENT_JOB, onSubmit });
      click('Save');

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Server said no'));
      expect(onSaved).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByLabelText('Job name').closest('fieldset').disabled).toBe(false));
    });

    it('does not report success when the surface resolves a falsy result', async () => {
      const onSubmit = vi.fn().mockResolvedValue(null);
      const { onSaved } = await setup({ mode: 'edit', job: AGENT_JOB, onSubmit });
      click('Save');
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByLabelText('Job name').closest('fieldset').disabled).toBe(false));
      expect(onSaved).not.toHaveBeenCalled();
    });
  });

  describe('onDraftChange', () => {
    it('reports the initial values and every edit', async () => {
      const { onDraftChange } = await setup({ mode: 'create', initialValues: { appId: 'app-seed' } });
      expect(onDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ name: '', appId: 'app-seed' }));

      fireEvent.change(screen.getByLabelText('Job name *'), { target: { value: 'Draft name' } });
      expect(onDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Draft name', appId: 'app-seed' }));
    });
  });
});
