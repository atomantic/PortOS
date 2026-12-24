import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

import AppOverrideRow from './AppOverrideRow';
import { PRIVATE_SECURITY_DELIVERY, PRIVATE_SECURITY_TASK_TYPE } from '../../../../../../server/lib/privateSecurityPolicy.js';

const APP = { id: 'app-1', name: 'Acme' };

function renderRow({
  app = APP,
  globalTaskMetadata = {},
  override = null,
  onUpdate = vi.fn().mockResolvedValue(undefined),
  taskType = 'feature-ideas',
  fileIssuesCapable,
  defaultFileIssues,
  doWorkRequiresWorktree,
  inheritedProviderText,
  providers,
  managedAgentOptions,
} = {}) {
  render(
    <AppOverrideRow
      app={app}
      taskType={taskType}
      config={{ type: 'daily', taskMetadata: globalTaskMetadata, fileIssuesCapable, defaultFileIssues, doWorkRequiresWorktree, managedAgentOptions }}
      inheritedProviderText={inheritedProviderText}
      providers={providers}
      override={override}
      onUpdate={onUpdate}
    />
  );
  return onUpdate;
}

const prSelect = () => screen.queryByLabelText('After opening PR for Acme');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AppOverrideRow — task-managed private assessment', () => {
  const managedAgentOptions = Object.keys(PRIVATE_SECURITY_DELIVERY).filter((field) => field !== 'executionProfile');
  const renderPrivate = (override) => renderRow({
    taskType: PRIVATE_SECURITY_TASK_TYPE,
    globalTaskMetadata: { ...PRIVATE_SECURITY_DELIVERY },
    managedAgentOptions,
    app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true },
    override,
  });
  const LOCKED = ['Worktree', 'Open PR', 'Run /simplify', 'File issues only'];

  it('fixes every delivery switch off over a stored override of true, with the reason in the accessible description', () => {
    renderPrivate({ taskMetadata: { useWorktree: true, openPR: true, simplify: true, fileIssues: true } });
    for (const label of LOCKED) {
      const name = `${label}: managed by task`;
      const button = screen.getByRole('button', { name: new RegExp(`^${label}: managed by task$`) });
      expect(button, name).toBeDisabled();
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(button).toHaveAccessibleDescription(expect.stringContaining('This task only reads the app'));
    }
    expect(screen.getByText('This task only reads the app, so File issues only, Worktree, Open PR and Run /simplify are always off.')).toBeInTheDocument();
  });

  it('does not write the stored override when a fixed switch is clicked', () => {
    const onUpdate = renderPrivate({ taskMetadata: { useWorktree: true } });
    fireEvent.click(screen.getByRole('button', { name: /^Worktree: managed by task$/ }));
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('shows no reason for a managed task that is not read-only', () => {
    renderRow({
      taskType: 'claim-work',
      globalTaskMetadata: { useWorktree: false, openPR: false },
      managedAgentOptions: ['useWorktree', 'openPR', 'claimFlow'],
      app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true },
    });
    const worktree = screen.getByRole('button', { name: /^Worktree: managed by task$/ });
    expect(worktree).toBeDisabled();
    expect(worktree).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(/only reads the app|always off|managed internally/)).not.toBeInTheDocument();
  });

  it('shows no reason for a task that is not managed at all', () => {
    renderRow({ app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true } });
    expect(screen.queryByText(/only reads the app/)).not.toBeInTheDocument();
  });
});

describe('AppOverrideRow — After opening PR override', () => {
  it('is absent when neither the app nor the global config opens a PR', () => {
    renderRow({ globalTaskMetadata: { useWorktree: true, openPR: false } });
    expect(prSelect()).not.toBeInTheDocument();
  });

  it('appears when the app override turns Open PR on for an otherwise-off task', () => {
    renderRow({ globalTaskMetadata: { openPR: false }, override: { taskMetadata: { openPR: true } } });
    expect(prSelect()).toBeInTheDocument();
  });

  it('appears when only the app default opens a PR, and the switches say so', () => {
    renderRow({ app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true } });
    expect(prSelect()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open PR: on (app default)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('names the inherited policy on the Inherit option', () => {
    renderRow({ globalTaskMetadata: { openPR: true, prCompletion: 'merge-on-green' } });
    expect(prSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Inherit (Merge without review)' })).toBeInTheDocument();
  });

  it('falls back to "app default" when the global config pins nothing', () => {
    renderRow({ globalTaskMetadata: { openPR: true } });
    expect(screen.getByRole('option', { name: 'Inherit (app default)' })).toBeInTheDocument();
  });

  it('writes the override without disturbing the app\'s other overrides', async () => {
    const onUpdate = renderRow({
      globalTaskMetadata: { openPR: true },
      override: { taskMetadata: { simplify: false } },
    });
    await act(async () => { fireEvent.change(prSelect(), { target: { value: 'leave-open' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'feature-ideas', {
      taskMetadata: { simplify: false, prCompletion: 'leave-open' },
    });
  });

  it('clears the override back to inherit', async () => {
    const onUpdate = renderRow({
      globalTaskMetadata: { openPR: true },
      override: { taskMetadata: { prCompletion: 'leave-open' } },
    });
    expect(prSelect()).toHaveValue('leave-open');
    await act(async () => { fireEvent.change(prSelect(), { target: { value: '' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'feature-ideas', { taskMetadata: null });
  });
});

describe('AppOverrideRow — issue exclude labels override', () => {
  const excludeLabelsInput = () => screen.queryByLabelText('Labels to leave for humans for Acme');

  it('is absent for a task type without the issue author filter', () => {
    renderRow({ taskType: 'feature-ideas' });
    expect(excludeLabelsInput()).not.toBeInTheDocument();
  });

  it('seeds from an existing override and commits a parsed list on blur', async () => {
    const onUpdate = renderRow({
      taskType: 'claim-issue',
      globalTaskMetadata: { issueExcludeLabels: [] },
      override: { taskMetadata: { issueExcludeLabels: ['good first issue'] } },
    });
    expect(excludeLabelsInput()).toHaveValue('good first issue');

    fireEvent.change(excludeLabelsInput(), { target: { value: 'good first issue, help wanted' } });
    await act(async () => { fireEvent.blur(excludeLabelsInput()); });

    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', {
      taskMetadata: { issueExcludeLabels: ['good first issue', 'help wanted'] },
    });
  });

  it('clears the override back to inherit when the input is emptied', async () => {
    const onUpdate = renderRow({
      taskType: 'claim-work',
      globalTaskMetadata: { issueExcludeLabels: ['good first issue'] },
      override: { taskMetadata: { issueExcludeLabels: ['help wanted'] } },
    });

    fireEvent.change(excludeLabelsInput(), { target: { value: '' } });
    await act(async () => { fireEvent.blur(excludeLabelsInput()); });

    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-work', { taskMetadata: null });
  });

  describe('explicit-empty override ("None" checkbox)', () => {
    const noneCheckbox = () => screen.getByLabelText('None');

    it('is unchecked when there is no override, and when the override is a non-empty list', () => {
      renderRow({ taskType: 'claim-issue', globalTaskMetadata: { issueExcludeLabels: ['good first issue'] } });
      expect(noneCheckbox()).not.toBeChecked();
    });

    it('reflects an existing explicit-empty override distinctly from inherit — both render a blank text box', () => {
      renderRow({
        taskType: 'claim-issue',
        globalTaskMetadata: { issueExcludeLabels: ['good first issue'] },
        override: { taskMetadata: { issueExcludeLabels: [] } },
      });
      expect(excludeLabelsInput()).toHaveValue('');
      expect(noneCheckbox()).toBeChecked();
    });

    it('checking it submits an explicit empty array override, letting this app opt out of every inherited exclusion', async () => {
      const onUpdate = renderRow({
        taskType: 'claim-issue',
        globalTaskMetadata: { issueExcludeLabels: ['good first issue'] },
      });
      expect(noneCheckbox()).not.toBeChecked();

      await act(async () => { fireEvent.click(noneCheckbox()); });

      expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', {
        taskMetadata: { issueExcludeLabels: [] },
      });
    });

    it('unchecking it clears the override back to inherit', async () => {
      const onUpdate = renderRow({
        taskType: 'claim-work',
        globalTaskMetadata: { issueExcludeLabels: ['good first issue'] },
        override: { taskMetadata: { issueExcludeLabels: [] } },
      });
      expect(noneCheckbox()).toBeChecked();

      await act(async () => { fireEvent.click(noneCheckbox()); });

      expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-work', { taskMetadata: null });
    });
  });
});

describe('AppOverrideRow — a press that leaves the labels field', () => {
  // Holds the first save open while the second control is pressed.
  const typeLabelThenSimplify = async () => {
    let finishFirst;
    const onUpdate = vi.fn().mockResolvedValue(true)
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    renderRow({ taskType: 'claim-issue', override: { enabled: true, taskMetadata: { issueAuthorFilter: 'any' } }, onUpdate });
    const labels = screen.getByLabelText('Labels to leave for humans for Acme');
    const simplify = screen.getByRole('button', { name: /^Run \/simplify/ });
    fireEvent.change(labels, { target: { value: 'help wanted' } });
    await act(async () => { fireEvent.blur(labels); });
    expect(simplify).toBeEnabled();
    await act(async () => { fireEvent.click(simplify); });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(labels).toHaveValue('help wanted');
    expect(simplify).toHaveAttribute('aria-pressed', 'true');
    return { labels, sent: () => onUpdate.mock.calls.map(([, , patch]) => patch.taskMetadata), finish: (saved) => act(async () => { finishFirst(saved); }) };
  };

  it('stores the label and the option that was pressed', async () => {
    const { labels, sent, finish } = await typeLabelThenSimplify();
    await finish(true);
    expect(sent()).toEqual([
      { issueAuthorFilter: 'any', issueExcludeLabels: ['help wanted'] },
      { issueAuthorFilter: 'any', issueExcludeLabels: ['help wanted'], simplify: true },
    ]);
    expect(labels).toHaveValue('help wanted');
  });

  it('stores the option without the label when the label could not be saved', async () => {
    const { labels, sent, finish } = await typeLabelThenSimplify();
    await finish(false);
    expect(sent()[1]).toEqual({ issueAuthorFilter: 'any', simplify: true });
    expect(labels).toHaveValue('');
  });
});

describe('AppOverrideRow — file issues only', () => {
  it('shows the Iss toggle for audit-capable tasks and hides it otherwise', () => {
    renderRow({ taskType: 'feature-ideas' });
    expect(screen.queryByRole('button', { name: /File issues only/i })).not.toBeInTheDocument();
  });

  it('toggles fileIssues as a per-app override', async () => {
    const onUpdate = renderRow({
      taskType: 'security',
      fileIssuesCapable: true,
      defaultFileIssues: false,
      globalTaskMetadata: { fileIssues: false },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /File issues only/i }));
    });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'security', {
      taskMetadata: { fileIssues: true, useWorktree: false, openPR: false, simplify: false },
    });
  });

  it('switches one app to fix mode with worktree and PR inherited when the schedule files issues', async () => {
    const onUpdate = renderRow({
      taskType: 'module-hygiene',
      fileIssuesCapable: true,
      defaultFileIssues: true,
      doWorkRequiresWorktree: true,
      globalTaskMetadata: { fileIssues: true, useWorktree: true, openPR: true },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /File issues only/i }));
    });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'module-hygiene', { taskMetadata: { fileIssues: false } });
  });
});

describe('AppOverrideRow — branch-reconcile batch size', () => {
  it('allows an app to inherit or override the global branch batch', async () => {
    const onUpdate = renderRow({
      taskType: 'branch-reconcile',
      globalTaskMetadata: { branchesPerAgent: 3 },
      override: { taskMetadata: { branchesPerAgent: 2 } }
    });
    const select = screen.getByLabelText('Branches per agent for Acme');
    expect(select).toHaveValue('2');
    await act(async () => { fireEvent.change(select, { target: { value: '' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'branch-reconcile', { taskMetadata: null });
  });
});

describe('AppOverrideRow — dependency-freedom removal bar', () => {
  it('allows an app to inherit or override the global removal bar', async () => {
    const onUpdate = renderRow({
      taskType: 'better-dependency-freedom',
      globalTaskMetadata: { depfreeMode: 'heavy' },
      override: { taskMetadata: { depfreeMode: 'extreme' } }
    });
    const select = screen.getByLabelText('Removal bar for Acme');
    expect(select).toHaveValue('extreme');
    expect(screen.getByRole('option', { name: /^Inherit \(Heavy/ })).toBeInTheDocument();
    await act(async () => { fireEvent.change(select, { target: { value: '' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'better-dependency-freedom', { taskMetadata: null });
  });
});

// The per-app provider/model pin beats the task's own pin at spawn for EVERY task
// type (#4783) — so the Schedule page, where that task pin is chosen, both shows
// what an app is running on and lets it be changed there.
describe('AppOverrideRow — per-app provider pin', () => {
  const PROVIDERS = [
    { id: 'opencode-llama-tui', name: 'OpenCode (llama)', models: ['qwen-a'] },
    { id: 'claude-ollama-tui', name: 'Claude (ollama)', models: ['qwen-b'] },
  ];
  const INHERITED = 'OpenCode (llama) / qwen-a';
  const pinSelect = () => screen.getByLabelText('Provider for Acme');

  it('renders the app pin, on a task type with no buildTaskInput hook', () => {
    renderRow({
      taskType: 'feature-ideas',
      inheritedProviderText: INHERITED,
      providers: PROVIDERS,
      override: { enabled: true, providerId: 'claude-ollama-tui', model: 'qwen-b' },
    });
    expect(pinSelect()).toHaveValue('claude-ollama-tui');
    expect(screen.getByLabelText('Model')).toHaveValue('qwen-b');
  });

  it('names the task pin on the Inherit option when the app pins nothing', () => {
    renderRow({
      taskType: 'feature-ideas',
      inheritedProviderText: INHERITED,
      providers: PROVIDERS,
      override: { enabled: true },
    });
    expect(pinSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: `Inherit (${INHERITED})` })).toBeInTheDocument();
  });

  it('clearing the provider sends explicit nulls so the app falls back to the task pin', async () => {
    const onUpdate = renderRow({
      taskType: 'feature-ideas',
      inheritedProviderText: INHERITED,
      providers: PROVIDERS,
      override: { enabled: true, providerId: 'claude-ollama-tui', model: 'qwen-b' },
    });
    await act(async () => { fireEvent.change(pinSelect(), { target: { value: '' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'feature-ideas', { providerId: null, model: null });
  });

  it('switching providers drops the model pinned for the previous one', async () => {
    const onUpdate = renderRow({
      taskType: 'ux',
      inheritedProviderText: INHERITED,
      providers: PROVIDERS,
      override: { enabled: true, providerId: 'claude-ollama-tui', model: 'qwen-b' },
    });
    await act(async () => { fireEvent.change(pinSelect(), { target: { value: 'opencode-llama-tui' } }); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'ux', { providerId: 'opencode-llama-tui', model: null });
  });
});

describe('AppOverrideRow — enabled toggle', () => {
  // The switch is what turns the scheduled task on for the app; it is NOT an
  // "apply my overrides" flag. It carries no visible on/off text, so the
  // accessible name has to say which task, which app, and the current state.
  // The row renders the switch twice (a mobile slot and a desktop one), so both
  // are asserted rather than indexing into the list.
  it('names the task, the app, and the current state on every slot', () => {
    renderRow({ taskType: 'feature-ideas' });
    const off = screen.getAllByRole('switch', { name: 'feature-ideas enabled for Acme: off' });
    expect(off).toHaveLength(2);
    off.forEach(sw => expect(sw).toHaveAttribute('aria-checked', 'false'));

    cleanup();
    renderRow({ taskType: 'feature-ideas', override: { enabled: true } });
    const on = screen.getAllByRole('switch', { name: 'feature-ideas enabled for Acme: on' });
    expect(on).toHaveLength(2);
    on.forEach(sw => expect(sw).toHaveAttribute('aria-checked', 'true'));
  });

  it('enables the task for the app while preserving its interval override', async () => {
    const onUpdate = renderRow({ override: { enabled: false, interval: 'on-demand' } });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('switch', { name: 'feature-ideas enabled for Acme: off' })[0]);
    });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'feature-ideas', { enabled: true, interval: 'on-demand' });
  });
});

it('offers the review after the merge to a claim only', () => {
  renderRow({ taskType: 'claim-issue', globalTaskMetadata: { claimFlow: true, openPR: false } });
  expect(screen.getByRole('option', { name: 'Merge, then review' })).toBeInTheDocument();
  cleanup();
  renderRow({ globalTaskMetadata: { openPR: true } });
  expect(screen.queryByRole('option', { name: 'Merge, then review' })).not.toBeInTheDocument();
});

it.each([
  [{ id: 'portos-default' }, 'Merge, then review'],
  [{}, 'Review, then merge'],
  [{ defaultPrCompletion: 'leave-open' }, 'Leave PR open'],
])('names the policy a claim on %o inherits', (app, label) => {
  renderRow({ taskType: 'claim-issue', app: { ...APP, ...app }, globalTaskMetadata: { claimFlow: true, openPR: false } });
  expect(screen.getByRole('option', { name: `Inherit (${label})` })).toBeInTheDocument();
});

it('allows an app to override the claim PR handoff policy', async () => {
   const onUpdate = renderRow({ taskType: 'claim-issue', globalTaskMetadata: { claimFlow: true, openPR: false, prCompletion: 'leave-open' } });
   expect(screen.getByRole('option', { name: 'Inherit (Leave PR open)' })).toBeInTheDocument();
   await act(async () => { fireEvent.change(prSelect(), { target: { value: 'review-then-merge' } }); });
   expect(onUpdate).toHaveBeenCalledWith(APP.id, 'claim-issue', expect.objectContaining({ taskMetadata: { prCompletion: 'review-then-merge' } }));
});

it('inherits a twelve-worker swarm and saves an explicit per-app count', async () => {
  const onUpdate = renderRow({ taskType: 'claim-issue', globalTaskMetadata: { swarmCount: 12 } });
  expect(screen.getByRole('option', { name: 'Inherit (12 in parallel)' })).toBeInTheDocument();
  await act(async () => fireEvent.change(screen.getByLabelText('Swarm mode for Acme'), { target: { value: '12' } }));
  expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', { taskMetadata: { swarmCount: 12 } });
});

describe('AppOverrideRow — cron schedule trigger', () => {
  it('renders cron expression button with touch target classes and opens CronInput on click', async () => {
    renderRow({ override: { interval: '0 7 * * *' } });
    const cronButton = screen.getByRole('button', { name: '0 7 * * *' });
    expect(cronButton).toBeInTheDocument();
    expect(cronButton).toHaveClass('min-h-[40px]', 'pointer-coarse:min-h-11', 'inline-flex', 'items-center');

    await act(async () => {
      fireEvent.click(cronButton);
    });

    expect(screen.queryByRole('button', { name: '0 7 * * *' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeInTheDocument();
  });
});
