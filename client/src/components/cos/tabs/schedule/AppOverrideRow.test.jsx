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
  displayName,
  fileIssuesCapable,
  defaultFileIssues,
  doWorkRequiresWorktree,
  inheritedProviderText,
  providers,
  managedAgentOptions,
  open = true,
} = {}) {
  render(
    <AppOverrideRow
      app={app}
      taskType={taskType}
      config={{ type: 'daily', displayName, taskMetadata: globalTaskMetadata, fileIssuesCapable, defaultFileIssues, doWorkRequiresWorktree, managedAgentOptions }}
      inheritedProviderText={inheritedProviderText}
      providers={providers}
      override={override}
      onUpdate={onUpdate}
    />
  );
  if (open) fireEvent.click(rowButton());
  return onUpdate;
}

const rowButton = () => screen.getByRole('button', { name: /^Acme/ });
const prSelect = () => screen.queryByLabelText('After opening a PR');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AppOverrideRow — custom app icon', () => {
  it('renders the custom app icon asset when appIconPath is present and omits it when absent', () => {
    const { rerender } = render(
      <AppOverrideRow
        app={{ ...APP, appIconPath: '/example/icon.png' }}
        taskType="feature-ideas"
        config={{ type: 'daily', taskMetadata: {} }}
        override={null}
        onUpdate={vi.fn()}
      />
    );
    expect(screen.getByRole('img', { name: 'Application icon' })).toHaveAttribute('src', expect.stringMatching(/\/api\/apps\/app-1\/icon$/));

    rerender(
      <AppOverrideRow
        app={APP}
        taskType="feature-ideas"
        config={{ type: 'daily', taskMetadata: {} }}
        override={null}
        onUpdate={vi.fn()}
      />
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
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

  it('offers no delivery switch over a stored override of true, and says why', () => {
    renderPrivate({ taskMetadata: { useWorktree: true, openPR: true, simplify: true, fileIssues: true } });
    for (const label of ['Worktree', 'Open PR', 'Run /simplify', 'File issues only']) {
      expect(screen.queryByRole('switch', { name: new RegExp(`^${label}:`) }), label).not.toBeInTheDocument();
    }
    expect(screen.getByText('This task only reads the app, so File issues only, Worktree, Open PR and Run /simplify are always off.')).toBeInTheDocument();
    expect(rowButton()).toHaveAccessibleName('Acme');
  });

  it('leaves out the switches a claim decides itself, without a reason', () => {
    renderRow({
      taskType: 'claim-work',
      globalTaskMetadata: { useWorktree: false, openPR: false },
      managedAgentOptions: ['useWorktree', 'openPR', 'claimFlow'],
      app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true },
    });
    expect(screen.queryByRole('switch', { name: /^(Worktree|Open PR):/ })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /^Run \/simplify:/ })).toBeInTheDocument();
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
    expect(screen.getByRole('switch', { name: 'Open PR: on (app default)' })).toBeChecked();
  });

  it('names the inherited policy on the Default option', () => {
    renderRow({ globalTaskMetadata: { openPR: true, prCompletion: 'merge-on-green' } });
    expect(prSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Default (Merge without review)' })).toBeInTheDocument();
  });

  it('falls back to "app default" when the global config pins nothing', () => {
    renderRow({ globalTaskMetadata: { openPR: true } });
    expect(screen.getByRole('option', { name: 'Default (app default)' })).toBeInTheDocument();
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
  const choice = () => screen.queryByLabelText('Labels to skip');
  const ownList = () => screen.queryByLabelText('Own list of labels to skip');
  const choose = (value) => act(async () => { fireEvent.change(choice(), { target: { value } }); });
  const claim = (issueExcludeLabels, taskType = 'claim-issue') => renderRow({
    taskType,
    globalTaskMetadata: { issueExcludeLabels: ['good first issue'] },
    override: issueExcludeLabels ? { taskMetadata: { issueExcludeLabels } } : null,
  });

  it('is absent for a task type without the issue author filter', () => {
    renderRow({ taskType: 'feature-ideas' });
    expect(choice()).not.toBeInTheDocument();
  });

  it('names the global list while the app follows it', () => {
    claim();
    expect(choice()).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Default (good first issue)' })).toBeInTheDocument();
    expect(ownList()).not.toBeInTheDocument();
  });

  it('seeds from an existing override and commits a parsed list on blur', async () => {
    const onUpdate = claim(['good first issue']);
    expect(choice()).toHaveValue('custom');
    expect(ownList()).toHaveValue('good first issue');
    fireEvent.change(ownList(), { target: { value: 'good first issue, help wanted' } });
    await act(async () => { fireEvent.blur(ownList()); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', {
      taskMetadata: { issueExcludeLabels: ['good first issue', 'help wanted'] },
    });
  });

  it('keeps Own list open with inline guidance instead of reverting to Default when cleared on blur', async () => {
    const onUpdate = claim(['help wanted'], 'claim-work');
    fireEvent.change(ownList(), { target: { value: '' } });
    await act(async () => { fireEvent.blur(ownList()); });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(choice()).toHaveValue('custom');
    expect(ownList()).toBeInTheDocument();
    expect(ownList()).toHaveValue('');
    expect(screen.getByText(/choose No labels or Default/i)).toBeInTheDocument();

    // Typing a new label clears the prompt and saves on blur.
    fireEvent.change(ownList(), { target: { value: 'bug' } });
    expect(screen.queryByText(/choose No labels or Default/i)).not.toBeInTheDocument();
    await act(async () => { fireEvent.blur(ownList()); });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-work', { taskMetadata: { issueExcludeLabels: ['bug'] } });
  });

  it('allows explicit reset to No labels or Default after clearing Own list', async () => {
    const onUpdate = claim(['help wanted'], 'claim-work');
    fireEvent.change(ownList(), { target: { value: '' } });
    await act(async () => { fireEvent.blur(ownList()); });
    expect(onUpdate).not.toHaveBeenCalled();
    await choose('none');
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-work', { taskMetadata: { issueExcludeLabels: [] } });
    expect(choice()).toHaveValue('none');
    expect(screen.queryByText(/choose No labels or Default/i)).not.toBeInTheDocument();
  });

  it('saves nothing until an own list is typed', async () => {
    const onUpdate = claim();
    await choose('custom');
    await act(async () => { fireEvent.blur(ownList()); });
    await choose('');
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('stores an explicit empty list for "No labels", apart from following the global list', async () => {
    const onUpdate = claim();
    await choose('none');
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', { taskMetadata: { issueExcludeLabels: [] } });
    expect(choice()).toHaveValue('none');
    await choose('');
    expect(onUpdate).toHaveBeenLastCalledWith('app-1', 'claim-issue', { taskMetadata: null });
  });
});

describe('AppOverrideRow — a press that leaves the labels field', () => {
  // Holds the first save open while the second control is pressed.
  const typeLabelThenSimplify = async () => {
    let finishFirst;
    const onUpdate = vi.fn().mockResolvedValue(true)
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    renderRow({ taskType: 'claim-issue', override: { enabled: true, taskMetadata: { issueAuthorFilter: 'any' } }, onUpdate });
    fireEvent.change(screen.getByLabelText('Labels to skip'), { target: { value: 'custom' } });
    const labels = screen.getByLabelText('Own list of labels to skip');
    const simplify = screen.getByRole('switch', { name: /^Run \/simplify/ });
    fireEvent.change(labels, { target: { value: 'help wanted' } });
    await act(async () => { fireEvent.blur(labels); });
    expect(simplify).toBeEnabled();
    await act(async () => { fireEvent.click(simplify); });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(labels).toHaveValue('help wanted');
    expect(simplify).toBeChecked();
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
    // The typed label stays in the field, and the next blur sends it again.
    expect(labels).toHaveValue('help wanted');
    await act(async () => { fireEvent.blur(labels); });
    expect(sent()[2]).toEqual({ issueAuthorFilter: 'any', issueExcludeLabels: ['help wanted'], simplify: true });
  });
});

describe('AppOverrideRow — file issues only', () => {
  it('shows the switch for audit-capable tasks and hides it otherwise', () => {
    renderRow({ taskType: 'feature-ideas' });
    expect(screen.queryByRole('switch', { name: /File issues only/i })).not.toBeInTheDocument();
  });

  it('toggles fileIssues as a per-app override', async () => {
    const onUpdate = renderRow({
      taskType: 'security',
      fileIssuesCapable: true,
      defaultFileIssues: false,
      globalTaskMetadata: { fileIssues: false },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: /File issues only/i }));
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
      fireEvent.click(screen.getByRole('switch', { name: /File issues only/i }));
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
    const select = screen.getByLabelText('Branches per agent');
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
    const select = screen.getByLabelText('Removal bar');
    expect(select).toHaveValue('extreme');
    expect(screen.getByRole('option', { name: /^Default \(Heavy/ })).toBeInTheDocument();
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

  it('names the task pin on the Default option when the app pins nothing', () => {
    renderRow({
      taskType: 'feature-ideas',
      inheritedProviderText: INHERITED,
      providers: PROVIDERS,
      override: { enabled: true },
    });
    expect(pinSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: `Default (${INHERITED})` })).toBeInTheDocument();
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
  // The switch turns the scheduled task on for the app; it is NOT an "apply my
  // changes" flag. It carries no visible on/off text, so the accessible name has
  // to say which task, which app, and the current state, also while the row is closed.
  it('names the task, the app, and the current state with a readable label', () => {
    renderRow({ open: false });
    expect(screen.getByRole('switch', { name: 'Feature ideas enabled for Acme: off' })).not.toBeChecked();
    cleanup();
    renderRow({ open: false, override: { enabled: true } });
    expect(screen.getByRole('switch', { name: 'Feature ideas enabled for Acme: on' })).toBeChecked();
  });

  it('prefers config.displayName for both the row switch and expanded settings group', () => {
    renderRow({ taskType: 'feature-ideas', displayName: 'Idea Generator', open: true });
    expect(screen.getByRole('switch', { name: 'Idea Generator enabled for Acme: off' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Idea Generator settings for Acme' })).toBeInTheDocument();
  });

  it('enables the task for the app while preserving its interval override', async () => {
    const onUpdate = renderRow({ override: { enabled: false, interval: 'on-demand' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Feature ideas enabled for Acme: off' }));
    });
    expect(onUpdate).toHaveBeenCalledWith('app-1', 'feature-ideas', { enabled: true, interval: 'on-demand' });
  });
});

describe('AppOverrideRow — toggle InfoTooltip help', () => {
  it('renders a focusable InfoTooltip for every agent toggle including File issues only and dismisses on Escape', () => {
    renderRow({
      taskType: 'security',
      fileIssuesCapable: true,
      defaultFileIssues: false,
      globalTaskMetadata: { fileIssues: false },
    });

    for (const [label, expectedText] of [
      ['File issues only', /files tracker issues/i],
      ['Require approval', /awaiting-approve/i],
      ['Worktree', /isolated git worktree/i],
      ['Open PR', /pull request/i],
      ['Run /simplify', /reuse and quality/i],
    ]) {
      const trigger = screen.getByRole('button', { name: `About ${label}` });
      expect(trigger).toHaveClass('min-h-[44px]', 'min-w-[44px]');
      fireEvent.focus(trigger);
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip).toHaveTextContent(expectedText);
      expect(trigger).toHaveAttribute('aria-describedby', tooltip.id);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    }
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
  expect(screen.getByRole('option', { name: `Default (${label})` })).toBeInTheDocument();
});

it('allows an app to override the claim PR handoff policy', async () => {
   const onUpdate = renderRow({ taskType: 'claim-issue', globalTaskMetadata: { claimFlow: true, openPR: false, prCompletion: 'leave-open' } });
   expect(screen.getByRole('option', { name: 'Default (Leave PR open)' })).toBeInTheDocument();
   await act(async () => { fireEvent.change(prSelect(), { target: { value: 'review-then-merge' } }); });
   expect(onUpdate).toHaveBeenCalledWith(APP.id, 'claim-issue', expect.objectContaining({ taskMetadata: { prCompletion: 'review-then-merge' } }));
});

it('inherits a twelve-worker swarm and saves an explicit per-app count', async () => {
  const onUpdate = renderRow({ taskType: 'claim-issue', globalTaskMetadata: { swarmCount: 12 } });
  expect(screen.getByRole('option', { name: 'Default (12 in parallel)' })).toBeInTheDocument();
  await act(async () => fireEvent.change(screen.getByLabelText('Issues at once'), { target: { value: '12' } }));
  expect(onUpdate).toHaveBeenCalledWith('app-1', 'claim-issue', { taskMetadata: { swarmCount: 12 } });
});

describe('AppOverrideRow — cron schedule trigger', () => {
  it('renders the schedule in words on a button with touch target classes and opens CronInput on click', async () => {
    renderRow({ override: { interval: '0 7 * * *' } });
    const cronButton = screen.getByRole('button', { name: 'at 07:00' });
    expect(cronButton).toBeInTheDocument();
    expect(cronButton).toHaveClass('min-h-10', 'pointer-coarse:min-h-11', 'inline-flex', 'items-center');

    await act(async () => {
      fireEvent.click(cronButton);
    });

    expect(screen.queryByRole('button', { name: 'at 07:00' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeInTheDocument();
  });
});

describe('AppOverrideRow — closed row', () => {
  it('shows only the name for an app that follows the defaults, and no settings', () => {
    renderRow({ taskType: 'claim-issue', open: false, override: { enabled: true, interval: null } });
    expect(rowButton()).toHaveAccessibleName('Acme');
    expect(rowButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('names every setting the app changes', () => {
    renderRow({
      taskType: 'claim-issue',
      open: false,
      providers: [{ id: 'example-cli', name: 'Example CLI', models: ['model-a'] }],
      globalTaskMetadata: { swarmCount: 6, simplify: true },
      override: {
        enabled: true, interval: '*/15 * * * *', providerId: 'example-cli', model: 'model-a',
        taskMetadata: { prCompletion: 'leave-open', issueAuthorFilter: 'any', swarmCount: 0, issueExcludeLabels: [], simplify: false },
      },
    });
    expect(rowButton()).toHaveTextContent(
      'every 15 min · Example CLI / model-a · Leave PR open · Any author · Off (one issue per run) · Skips no labels · Run /simplify off',
    );
  });
});

it('names the global schedule on the Default option', () => {
  render(<AppOverrideRow app={APP} taskType="claim-issue" config={{ type: 'cron', cronExpression: '*/15 * * * *' }} onUpdate={vi.fn()} />);
  fireEvent.click(rowButton());
  expect(screen.getByLabelText('Schedule')).toHaveDisplayValue('Default (every 15 min)');
});
