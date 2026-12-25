import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatDateTime } from '../../../lib/formatters';
import { formatCompositeId } from '../../../lib/providers/providerRef.js';

const api = vi.hoisted(() => ({
  updateCosTask: vi.fn(),
  deleteCosTask: vi.fn(),
  approveCosTask: vi.fn(),
  forceSpawnTask: vi.fn(),
  resetSpawnBudgetAndRun: vi.fn(),
  resolveCosTaskChallenge: vi.fn(),
  investigateCosTaskChallenge: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('../../../services/apiAgents.js', () => ({
  updateCosTask: api.updateCosTask,
  deleteCosTask: api.deleteCosTask,
  approveCosTask: api.approveCosTask,
  forceSpawnTask: api.forceSpawnTask,
  resetSpawnBudgetAndRun: api.resetSpawnBudgetAndRun,
  resolveCosTaskChallenge: api.resolveCosTaskChallenge,
  investigateCosTaskChallenge: api.investigateCosTaskChallenge,
}));
vi.mock('../../../services/apiProviders.js', async (importOriginal) => ({
  ...await importOriginal(),
  getProviderCatalog: vi.fn().mockResolvedValue({
    harnesses: [{ id: 'codex', label: 'Codex', modes: ['cli'] }],
    services: [{ slug: 'openai', label: 'OpenAI', catalog: { models: ['gpt-5.6-terra', 'gpt-5.6-sol'] } }],
    compatibility: { codex: ['openai'] },
    effortLevels: { codex: ['low', 'high'] },
  }),
}));
vi.mock('../../../hooks/useToolUseModelIds.js', () => ({
  default: () => ({ idsByProvider: null, loaded: false }),
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));

const TaskItem = (await import('./TaskItem')).default;

const task = {
  id: 'sys-model-edit',
  description: 'Reference repo review',
  status: 'pending',
  metadata: { provider: 'codex-tui', model: 'gpt-5.6-terra' },
};
const providers = [{ id: 'codex-tui', name: 'Codex TUI', enabled: true, models: ['gpt-5.6-terra'] }];

beforeEach(() => {
  vi.clearAllMocks();
  api.updateCosTask.mockResolvedValue({ ...task });
});

describe('TaskItem task source', () => {
  it('returns keyboard focus to Delete task after cancelling the confirmation', async () => {
    const user = userEvent.setup();
    render(<TaskItem task={{ ...task, status: 'completed' }} providers={providers} />);
    const group = screen.getByRole('group', { name: 'Task: Reference repo review' });
    const trigger = screen.getByRole('button', { name: 'Delete task sys-model-edit' });
    expect(group).toContainElement(trigger);
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('group', { name: 'Confirm delete task' })).toHaveFocus();
    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: `Delete task ${task.id}` })).toHaveFocus();
    expect(api.deleteCosTask).not.toHaveBeenCalled();
  });

  it.each([
    ['retry cleanup', { retryPendingCleanup: 'agent-owner' }, /Cleanup must finish/],
    ['pre-agent progress', { preflight: { requestId: 'demand-1' } }, /Pre-agent progress is updated/],
  ])('cannot mark %s complete using the status glyph', (_label, metadata, reason) => {
    const held = { ...task, status: 'in_progress', metadata };
    render(<MemoryRouter><TaskItem task={held} isSystem waiting onRefresh={vi.fn()} providers={providers} /></MemoryRouter>);
    const status = screen.getByRole('button', { name: /Status:/ });
    expect(status).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
    fireEvent.click(status);
    expect(api.updateCosTask).not.toHaveBeenCalled();
  });

  it('does not show a new agent duration for a completed execution awaiting cleanup', () => {
    const held = { ...task, status: 'in_progress', metadata: { analysisType: 'security', retryPendingCleanup: 'agent-owner' } };
    const durations = { 'self-improve:security': { avgDurationMs: 120000, p80DurationMs: 120000, completed: 5, successRate: 100 } };
    render(<MemoryRouter><TaskItem task={held} isSystem waiting onRefresh={vi.fn()} providers={providers} durations={durations} /></MemoryRouter>);
    expect(screen.queryByText('~2m')).toBeNull();
  });

  // The reset is offered only where it means something: a stopped run that still
  // holds the task, a task blocked at the spawn cap, or a Run now the server
  // refused there.
  it('offers the budget reset once Run now is refused at the spawn cap, and runs it only after explicit confirmation', async () => {
    api.forceSpawnTask.mockRejectedValue(Object.assign(new Error('Spawn budget exhausted (5/5)'), { code: 'SPAWN_BUDGET_EXHAUSTED' }));
    api.resetSpawnBudgetAndRun.mockResolvedValue({ success: true });
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Process task now ${task.id}` }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset spawn budget and run' }));
    expect(screen.getByText('Reset spawn count to zero and run? Failure count stays.')).toBeInTheDocument();
    expect(api.resetSpawnBudgetAndRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset and run' }));
    await waitFor(() => expect(api.resetSpawnBudgetAndRun).toHaveBeenCalledWith(task.id, { silent: true }));
    // The budget is fresh again, so the offer goes with it.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull());
  });

  it('does not offer the reset for any other Run now refusal', async () => {
    api.forceSpawnTask.mockRejectedValue(Object.assign(new Error('No available agent slots (3/3)'), { code: 'NO_CAPACITY' }));
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    fireEvent.click(screen.getByRole('button', { name: `Process task now ${task.id}` }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No available agent slots (3/3)'));
    expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull();
  });

  it('offers the same explicit recovery for a stopped in-progress orphan', () => {
    render(<TaskItem task={{ ...task, status: 'in_progress' }} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByRole('button', { name: 'Reset spawn budget and run' })).toBeInTheDocument();
    expect(api.resetSpawnBudgetAndRun).not.toHaveBeenCalled();
  });

  // Unblocking a task at the cap only re-blocks it, so the reset sits on the block itself.
  it('offers the reset in place on a task the spawn cap blocked, without unblocking it on render', async () => {
    api.resetSpawnBudgetAndRun.mockResolvedValue({ success: true });
    const capped = { ...task, status: 'blocked', metadata: { blockedCategory: 'max-spawns', blockedReason: 'Max total spawns exceeded (5/5)', totalSpawnCount: 5 } };
    render(<TaskItem task={capped} isSystem onRefresh={vi.fn()} providers={providers} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset spawn budget and run' }));
    expect(api.updateCosTask).not.toHaveBeenCalled();
    expect(api.resetSpawnBudgetAndRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset and run' }));
    await waitFor(() => expect(api.resetSpawnBudgetAndRun).toHaveBeenCalledWith(task.id, { silent: true }));
  });

  it.each([
    ['a queued task', { status: 'pending', metadata: { totalSpawnCount: 2 } }],
    ['a task blocked for another reason', { status: 'blocked', metadata: { failureCount: '3', blockedCategory: 'test-failure' } }],
  ])('offers no budget reset on %s the server has not refused', (_label, overrides) => {
    render(<TaskItem task={{ ...task, ...overrides }} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull();
    expect(api.updateCosTask).not.toHaveBeenCalled();
    expect(api.resetSpawnBudgetAndRun).not.toHaveBeenCalled();
  });

  it('uses the scheduled task learning bucket for its ETA instead of generic task text', () => {
    const scheduled = {
      ...task,
      id: 'sys-security',
      description: '[Self-Improvement] security audit: fix exposed configuration',
      taskType: 'internal',
      metadata: { analysisType: 'security' },
    };
    const durations = {
      'self-improve:security': {
        avgDurationMs: 120000,
        avgDurationMin: 2,
        p80DurationMs: 120000,
        completed: 5,
        successRate: 100,
      },
    };

    render(<TaskItem task={scheduled} isSystem onRefresh={vi.fn()} providers={providers} durations={durations} />);

    expect(screen.getByTitle('Based on 5 completed self-improve:security runs across all providers')).toBeInTheDocument();
    expect(screen.getByText('~2m')).toBeInTheDocument();
  });

  // A pending task already names the provider/model/effort it will run at, so its
  // ETA can be execution-scoped before the agent spawns (#8001) — through the SAME
  // shared estimator `AgentCard` uses. Here the task-type average (2m) would be
  // four times too fast for the model this task is actually pinned to.
  it('prefers this task provider/model/effort history over the task-type average', () => {
    const pinned = {
      ...task,
      id: 'sys-security-local',
      description: '[Self-Improvement] security audit: fix exposed configuration',
      taskType: 'internal',
      metadata: { analysisType: 'security', provider: 'ollama', model: 'local-coder', effort: 'low' },
    };
    const durations = {
      'self-improve:security': { avgDurationMs: 120000, avgDurationMin: 2, p80DurationMs: 120000, completed: 5, successRate: 100 },
      _byExecution: {
        'self-improve:security|ollama|local-coder|low': { avgDurationMs: 480000, avgDurationMin: 8, p80DurationMs: 480000, completed: 4, successRate: 75 },
      },
      _byExecutionProviderModel: {
        'self-improve:security|ollama|local-coder': { avgDurationMs: 480000, avgDurationMin: 8, p80DurationMs: 480000, completed: 4, successRate: 75 },
      },
    };

    render(<TaskItem task={pinned} isSystem onRefresh={vi.fn()} providers={providers} durations={durations} />);

    expect(screen.getByTitle('Based on 4 completed self-improve:security runs on this provider, model and effort')).toBeInTheDocument();
    expect(screen.getByText('~8m')).toBeInTheDocument();
  });

  it('uses its queue source for an untyped raw task ETA', () => {
    const rawUserTask = {
      ...task,
      id: 'user-fix',
      description: 'Fix the queued task display',
    };
    const durations = {
      'user-task': { avgDurationMs: 180000, avgDurationMin: 3, p80DurationMs: 180000, completed: 4, successRate: 100 },
      'auto-fix': { avgDurationMs: 60000, avgDurationMin: 1, p80DurationMs: 60000, completed: 9, successRate: 100 },
    };

    render(<TaskItem task={rawUserTask} onRefresh={vi.fn()} providers={providers} durations={durations} />);

    expect(screen.getByTitle('Based on 4 completed user-task runs across all providers')).toBeInTheDocument();
    expect(screen.getByText('~3m')).toBeInTheDocument();
  });

  it('updates a system task in the internal queue when saving its model', async () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      expect.objectContaining({
        provider: 'codex-tui',
        model: 'gpt-5.6-terra',
        type: 'internal',
      }),
      { silent: true },
    ));
  });

  it('shows a composite pin with its catalog models and preserves it on save', async () => {
    const provider = formatCompositeId({ harnessId: 'codex', method: 'cli', serviceSlug: 'openai' });
    const metadata = { provider, model: 'gpt-5.6-terra', effort: 'high' };
    render(<TaskItem task={{ ...task, metadata }} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));

    expect(await screen.findByRole('option', { name: 'Codex · CLI · OpenAI' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue(provider);
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(metadata.model);
    expect(screen.getByRole('option', { name: 'gpt-5.6-sol' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Thinking effort' })).toHaveValue(metadata.effort);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      task.id, expect.objectContaining(metadata), { silent: true },
    ));
  });

  it('shows and persists the selected thinking effort for an effort-capable provider', async () => {
    const effortTask = {
      ...task,
      metadata: { ...task.metadata, effort: 'medium' },
    };
    render(<TaskItem task={effortTask} isSystem onRefresh={vi.fn()} providers={providers} />);

    expect(screen.getByText('medium effort')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Edit task ${effortTask.id}` }));

    const effortSelect = screen.getByRole('combobox', { name: 'Thinking effort' });
    expect(effortSelect).toHaveValue('medium');
    fireEvent.change(effortSelect, { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      expect.objectContaining({
        provider: 'codex-tui',
        model: 'gpt-5.6-terra',
        effort: 'xhigh',
        type: 'internal',
      }),
      { silent: true },
    ));
  });

  it('clears the model and effort when the provider changes', async () => {
    const effortTask = {
      ...task,
      metadata: { ...task.metadata, effort: 'high' },
    };
    render(<TaskItem task={effortTask} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${effortTask.id}` }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: '' } });
    expect(screen.queryByRole('combobox', { name: 'Thinking effort' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      expect.objectContaining({ provider: '', model: '', effort: '', type: 'internal' }),
      { silent: true },
    ));
  });

  it('preserves effort encoded in a legacy Antigravity model pin', async () => {
    const legacyTask = {
      ...task,
      metadata: {
        provider: 'antigravity-tui',
        model: 'gemini-3.6-flash-high',
      },
    };
    const antigravityProviders = [{
      id: 'antigravity-tui',
      name: 'Antigravity TUI',
      enabled: true,
      models: ['gemini-3.6-flash-low', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-high'],
    }];
    render(<TaskItem task={legacyTask} isSystem onRefresh={vi.fn()} providers={antigravityProviders} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${legacyTask.id}` }));
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('gemini-3.6-flash');
    expect(screen.getByRole('combobox', { name: 'Thinking effort' })).toHaveValue('high');

    // Normalizing the two controls is not itself an edit, so Cancel stays
    // immediate instead of asking the user to discard a change they never made.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Confirm discard task edits' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${legacyTask.id}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      expect.objectContaining({
        provider: 'antigravity-tui',
        model: 'gemini-3.6-flash',
        effort: 'high',
        type: 'internal',
      }),
      { silent: true },
    ));
  });

  it('updates an approval-gated system task in the internal queue when changing status', async () => {
    render(<TaskItem task={{ ...task, approvalRequired: true }} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: /Status: pending/i }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      { status: 'completed', type: 'internal' },
      { silent: true },
    ));
  });
});

describe('TaskItem blocked reason', () => {
  it.each([
    ['queued', 'An automatic investigation is queued.'],
    ['investigating', 'An agent is investigating the cause.'],
    ['investigation-blocked', 'The investigation stopped within its configured limits. Original work is preserved.'],
  ])('shows actual %s recovery ownership while retaining the original failure', (phase, message) => {
    const task = { id: 'system-recovery', description: 'Original work', status: 'blocked', metadata: {
      blockedCategory: 'task-recovery-exhausted', blockedAt: '2026-01-01', blockedReason: 'Original incomplete delivery',
      blockedInvestigation: { phase, taskId: 'investigator', sourceCategory: 'task-recovery-exhausted', sourceBlockedAt: '2026-01-01' } } };
    render(<MemoryRouter><TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} /></MemoryRouter>);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View automatic investigation' })).toHaveAttribute('href', '/cos/tasks?task=investigator');
    expect(screen.getByText('Original incomplete delivery')).toBeInTheDocument();
  });

  it('keeps the release approval and its options visible while an investigation runs', () => {
    const task = { id: 'release-approval', description: 'Release', status: 'blocked', metadata: {
      blockedCategory: 'task-approval', blockedAt: '2026-01-01', blockedReason: 'The owner updated the recovery reason.',
      taskOutcome: { status: 'blocked', reason: 'Recovery is blocked.', recovery: { mode: 'approval', options: ['Preserve the candidate', 'Abandon the candidate'] } },
      blockedInvestigation: { phase: 'investigating', taskId: 'investigator', sourceCategory: 'task-approval', sourceBlockedAt: '2026-01-01' } } };
    render(<MemoryRouter><TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} /></MemoryRouter>);
    expect(screen.getByText('An agent is investigating the cause.')).toBeVisible();
    expect(screen.getByText('Approval is still required.')).toBeVisible();
    expect(screen.getByText('The owner updated the recovery reason.')).toBeVisible();
    expect(screen.getByText('Preserve the candidate')).toBeVisible();
    expect(screen.getByText('Abandon the candidate')).toBeVisible();
  });

  it.each([
    ['coded', { status: 'blocked', reason: 'GitHub rejected the push.', recovery: { mode: 'approval', code: 'github-workflow-scope' } }],
    ['saved before the recovery code', { status: 'blocked', reason: 'The assigned GitHub OAuth credential still lacks the required workflow scope.', recovery: { mode: 'approval' } }],
  ])('shows workflow permission recovery for a %s task', async (_kind, taskOutcome) => {
    const task = { id: 'sys-workflow-approval', description: 'Claim issue', status: 'blocked', metadata: {
      blockedCategory: 'task-approval', blockedReason: taskOutcome.reason, taskOutcome,
    } };
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByRole('region', { name: 'GitHub workflow access' })).toHaveTextContent('On the instance that ran this task');
    expect(screen.getByText('gh auth refresh -h github.com -s workflow')).toBeVisible();
    expect(screen.getByRole('region', { name: 'GitHub workflow access' })).toHaveTextContent('The refresh updates the stored login, not an injected token.');
    expect(api.updateCosTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Unblock task sys-workflow-approval and move it to pending' }));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(task.id, { status: 'pending', type: 'internal' }, { silent: true }));
  });

  it('does not confuse a GitHub branch rule with a missing workflow scope', () => {
    const reason = 'GitHub rejected this merge because required branch checks did not pass.';
    const task = { id: 'sys-branch-policy', description: 'Claim issue', status: 'blocked', metadata: {
      blockedCategory: 'task-approval', blockedReason: reason, taskOutcome: { status: 'blocked', reason, recovery: { mode: 'approval' } },
    } };
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByText(reason)).toBeVisible();
    expect(screen.queryByRole('region', { name: 'GitHub workflow access' })).toBeNull();
  });

  it('shows the retry time and reason and requests immediate dispatch', async () => {
    const cooldownUntil = '2026-12-01T00:15:00.000Z';
    const waitingTask = { ...task, status: 'blocked', metadata: {
      blockedCategory: 'task-blocked-wait', blockedReason: 'Waiting for upstream CI', cooldownUntil, failureCount: 1,
    } };
    api.forceSpawnTask.mockResolvedValueOnce({ success: true });
    render(<TaskItem task={waitingTask} onRefresh={vi.fn()} providers={providers} />);

    expect(screen.getByRole('button', { name: /Status: waiting/ })).toBeDisabled();
    expect(screen.getByText(`Waiting to retry at ${formatDateTime(cooldownUntil)}`)).toBeVisible();
    expect(screen.getByText('Waiting for upstream CI')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(api.forceSpawnTask).toHaveBeenCalledWith(task.id, { silent: true });
    expect(api.updateCosTask).not.toHaveBeenCalled();
    expect(api.resetSpawnBudgetAndRun).not.toHaveBeenCalled();
  });

  it('labels the next GitHub CI check separately from an agent retry', () => {
    const cooldownUntil = '2026-12-01T00:15:00.000Z';
    render(<TaskItem task={{ ...task, status: 'blocked', metadata: {
      blockedCategory: 'task-blocked-wait', blockedReason: 'No agent retries are spent while waiting.',
      cooldownUntil, githubCiWait: { sourceAgentId: 'agent-prior' },
      taskOutcome: { status: 'blocked', recovery: { mode: 'github-ci' } },
    } }} onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByText(`Waiting for GitHub CI. Next check: ${formatDateTime(cooldownUntil)}`)).toBeVisible();
  });

  it('renders blockedReason when a blocked task has no user-set blocker', () => {
    // Every server-side auto-block (max-spawns, retries, provider-config, …) writes
    // metadata.blockedReason, never `blocker`, so the display must fall back to it.
    const blocked = {
      id: 'sys-blocked',
      description: 'Blocked task',
      status: 'blocked',
      metadata: { blockedReason: 'Provider "ollama" is an HTTP API provider with no file-writing harness' },
    };
    render(<TaskItem task={blocked} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByText(/no file-writing harness/)).toBeInTheDocument();
  });

  it('prefers the user-set blocker over blockedReason', () => {
    const blocked = {
      id: 'sys-blocked-2',
      description: 'Blocked task',
      status: 'blocked',
      metadata: { blocker: 'Paused by user', blockedReason: 'Max total spawns exceeded' },
    };
    render(<TaskItem task={blocked} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByText('Paused by user')).toBeInTheDocument();
    expect(screen.queryByText(/Max total spawns/)).not.toBeInTheDocument();
  });
});

describe('TaskItem unblock action', () => {
  const blocked = {
    id: 'sys-blocked-3',
    description: 'Blocked task',
    status: 'blocked',
    metadata: { blockedReason: 'Max total spawns exceeded' },
  };
  const unblockButton = () =>
    screen.getByRole('button', { name: `Unblock task ${blocked.id} and move it to pending` });

  it('moves a blocked task to pending from the card itself', async () => {
    const onRefresh = vi.fn();
    render(<TaskItem task={blocked} isSystem onRefresh={onRefresh} providers={providers} />);

    fireEvent.click(unblockButton());

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-blocked-3',
      { status: 'pending', type: 'internal' },
      { silent: true }
    ));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Task unblocked and moved to pending');
  });

  it('is offered only on blocked tasks, and never alongside Mark as blocked', () => {
    const { unmount } = render(<TaskItem task={blocked} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: /^Mark task as blocked / })).not.toBeInTheDocument();
    unmount();

    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: /^Unblock task/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Mark task as blocked ${task.id}` })).toBeInTheDocument();
  });

  it('re-enables the button when the update fails so the user can retry', async () => {
    api.updateCosTask.mockRejectedValue(new Error('network down'));
    render(<TaskItem task={blocked} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(unblockButton());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('network down'));
    expect(unblockButton()).not.toBeDisabled();
  });
});

describe('TaskItem delete action', () => {
  const blockedTask = {
    id: 'sys-blocked-delete',
    description: 'Blocked task to delete',
    status: 'blocked',
    metadata: { blockedReason: 'Needs manual intervention' },
  };

  it('removes the row optimistically, then toasts success without a full refetch', async () => {
    api.deleteCosTask.mockResolvedValueOnce({ ok: true });
    const onRefresh = vi.fn();
    const onTaskDeleted = vi.fn();

    render(<TaskItem task={blockedTask} isSystem onRefresh={onRefresh} onTaskDeleted={onTaskDeleted} providers={providers} />);

    // Click trash button
    fireEvent.click(screen.getByRole('button', { name: `Delete task ${blockedTask.id}` }));

    // Confirm delete button inside group
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(api.deleteCosTask).toHaveBeenCalledWith('sys-blocked-delete', 'internal', { silent: true }));
    expect(onTaskDeleted).toHaveBeenCalledWith('sys-blocked-delete', 'internal');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Task deleted'));
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('restores the row via refetch when the delete fails', async () => {
    api.deleteCosTask.mockRejectedValueOnce(new Error('boom'));
    const onRefresh = vi.fn();
    const onTaskDeleted = vi.fn();

    render(<TaskItem task={blockedTask} isSystem onRefresh={onRefresh} onTaskDeleted={onTaskDeleted} providers={providers} />);
    fireEvent.click(screen.getByRole('button', { name: `Delete task ${blockedTask.id}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(onTaskDeleted).toHaveBeenCalledWith('sys-blocked-delete', 'internal');
    expect(toast.error).toHaveBeenCalledWith('boom');
  });
});

describe('TaskItem block modal state (#4038)', () => {
  const openBlockModal = () =>
    fireEvent.click(screen.getByRole('button', { name: /^Mark task as blocked / }));
  const reasonField = () =>
    screen.getByPlaceholderText('e.g., Waiting for API access, Needs design review...');

  // Belt-and-braces: today the sole opener re-seeds the field from the task, so a
  // retained reason is not reachable through the UI and this passes without the
  // cancel-side clear. It pins the contract for a future second opener that skips
  // the seed — which is exactly how the leak would become user-visible.
  it('drops a typed reason when the modal is canceled', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    openBlockModal();
    fireEvent.change(reasonField(), { target: { value: 'Waiting on design review' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    openBlockModal();
    expect(reasonField()).toHaveValue('');
  });

  it('seeds the field from an auto-written blockedReason, not just a user-set blocker', () => {
    // The badge already falls back to blockedReason; the edit field must match, or
    // re-blocking a server-auto-blocked task silently clears the recorded reason.
    const autoBlocked = { ...task, id: 'sys-auto-block', metadata: { blockedReason: 'Max total spawns exceeded' } };
    render(<TaskItem task={autoBlocked} isSystem onRefresh={vi.fn()} providers={providers} />);

    openBlockModal();
    expect(reasonField()).toHaveValue('Max total spawns exceeded');
  });

  it('keeps the modal and the typed reason open when the update fails', async () => {
    api.updateCosTask.mockRejectedValue(new Error('network down'));
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    openBlockModal();
    fireEvent.change(reasonField(), { target: { value: 'Waiting on design review' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark Blocked' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('network down'));
    expect(reasonField()).toHaveValue('Waiting on design review');
  });

  it('closes and clears once the block succeeds', async () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    openBlockModal();
    fireEvent.change(reasonField(), { target: { value: 'Waiting on design review' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark Blocked' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-model-edit',
      { status: 'blocked', type: 'internal', blockedReason: 'Waiting on design review' },
      { silent: true },
    ));
    await waitFor(() => expect(screen.queryByText('Mark Task as Blocked')).not.toBeInTheDocument());

    openBlockModal();
    expect(reasonField()).toHaveValue('');
  });
});

describe('TaskItem long-text clamping', () => {
  // The context often holds a task's entire prompt (orchestrator tasks put the
  // whole thing there). Rendering it unclamped turned the pending list into a
  // wall of text the user had to scroll past to reach the rest of the queue.
  const longPrompt = 'You are the Creative Director. '.repeat(200);

  // jsdom reports 0 for both scrollHeight and clientHeight, so nothing ever
  // measures as overflowing without this. Restored in afterEach rather than at
  // the end of the test body, so a failed assertion can't leak it into the next.
  const forceOverflow = () =>
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
  afterEach(() => vi.restoreAllMocks());

  const toggleFor = (id) => screen.getAllByRole('button', { name: /Show more/ })
    .find(b => b.getAttribute('aria-controls') === id);

  it('clamps the context and offers an expand toggle when it overflows', () => {
    forceOverflow();
    const withContext = { ...task, id: 'sys-long-context', metadata: { context: longPrompt } };
    render(<TaskItem task={withContext} isSystem onRefresh={vi.fn()} providers={providers} />);

    const context = document.getElementById('task-context-sys-sys-long-context');
    expect(context).toHaveClass('line-clamp-2');

    fireEvent.click(toggleFor('task-context-sys-sys-long-context'));
    expect(context).not.toHaveClass('line-clamp-2');
  });

  it('clamps a long auto-written blockedReason', () => {
    forceOverflow();
    const blocked = {
      ...task,
      id: 'sys-long-block',
      status: 'blocked',
      metadata: { blockedReason: 'stderr dump '.repeat(200) },
    };
    render(<TaskItem task={blocked} isSystem onRefresh={vi.fn()} providers={providers} />);

    expect(document.getElementById('task-blocker-sys-sys-long-block')).toHaveClass('line-clamp-2');
    expect(toggleFor('task-blocker-sys-sys-long-block')).toBeInTheDocument();
  });

  it('omits the toggle when the context fits within the clamp', () => {
    const withContext = { ...task, id: 'sys-short-context', metadata: { context: 'short note' } };
    render(<TaskItem task={withContext} isSystem onRefresh={vi.fn()} providers={providers} />);

    expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument();
  });

  it('renders an approval-gated system task once with an inline approval action', async () => {
    forceOverflow();
    const gated = {
      ...task,
      id: 'sys-gated',
      approvalRequired: true,
      metadata: { context: longPrompt },
    };
    api.approveCosTask.mockResolvedValue({ ...gated, approvalRequired: false });
    const onRefresh = vi.fn();
    const { container } = render(
      <TaskItem task={gated} isSystem onRefresh={onRefresh} providers={providers} />);

    expect(container.querySelectorAll('[id^="task-context-"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Approve task sys-gated' }));
    await waitFor(() => expect(api.approveCosTask).toHaveBeenCalledWith('sys-gated', { silent: true }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it('edits the context in a multi-line textarea, not a single-line input', () => {
    const withContext = { ...task, id: 'sys-edit-context', metadata: { context: longPrompt } };
    render(<TaskItem task={withContext} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${withContext.id}` }));
    const contextField = screen.getByPlaceholderText('Context');
    expect(contextField.tagName).toBe('TEXTAREA');
    expect(contextField).toHaveValue(longPrompt);
  });
});

// #4153 — the agent-facing payload moved to `metadata.prompt`; `metadata.context`
// is now the one-line human note. A task written before the split has no
// `prompt` at all, so the field must not appear (and must not be PATCHed) then.
describe('TaskItem prompt field (#4153)', () => {
  const split = {
    ...task,
    id: 'sys-split',
    metadata: { prompt: 'the agent body\nsecond line', context: 'a short note' },
  };

  it('renders the prompt and the note as separate blocks', () => {
    render(<TaskItem task={split} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.getByText(/the agent body/)).toBeInTheDocument();
    expect(screen.getByText('a short note')).toBeInTheDocument();
  });

  it('offers a Prompt textarea in edit mode and PATCHes the edit', async () => {
    const onRefresh = vi.fn();
    render(<TaskItem task={split} isSystem onRefresh={onRefresh} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${split.id}` }));
    const promptField = screen.getByPlaceholderText('Prompt');
    expect(promptField.tagName).toBe('TEXTAREA');
    expect(promptField).toHaveValue('the agent body\nsecond line');

    fireEvent.change(promptField, { target: { value: 'rewritten body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-split',
      expect.objectContaining({ prompt: 'rewritten body', context: 'a short note' }),
      { silent: true }
    ));
  });

  it('shows the confirm row when only the prompt field changed', () => {
    render(<TaskItem task={split} isSystem onRefresh={vi.fn()} providers={providers} />);
    fireEvent.click(screen.getByRole('button', { name: `Edit task ${split.id}` }));
    fireEvent.change(screen.getByPlaceholderText('Prompt'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
  });

  // Writing `prompt: ''` onto every legacy task the user edits would create an
  // empty key the markdown store then serializes — absent must stay absent.
  it('omits the Prompt field, and the prompt key, for a legacy context-only task', async () => {
    const legacy = { ...task, id: 'sys-legacy', metadata: { context: 'legacy body' } };
    render(<TaskItem task={legacy} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${legacy.id}` }));
    expect(screen.queryByPlaceholderText('Prompt')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Context'), { target: { value: 'edited note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    const [, payload] = api.updateCosTask.mock.calls.at(-1);
    expect(payload).not.toHaveProperty('prompt');
    expect(payload.context).toBe('edited note');
  });

  it('refreshes the prompt draft when a mounted legacy task gains split metadata', async () => {
    const legacy = { ...task, id: 'sys-refresh', metadata: { context: 'legacy body' } };
    const splitTask = {
      ...legacy,
      metadata: { prompt: 'the refreshed body\nsecond line', context: 'a short note' },
    };
    const { rerender } = render(<TaskItem task={legacy} isSystem onRefresh={vi.fn()} providers={providers} />);
    rerender(<TaskItem task={splitTask} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${splitTask.id}` }));
    await waitFor(() => expect(screen.getByPlaceholderText('Prompt')).toHaveValue('the refreshed body\nsecond line'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalledWith(
      'sys-refresh',
      expect.objectContaining({ prompt: 'the refreshed body\nsecond line', context: 'a short note' }),
      { silent: true }
    ));
  });
});

describe('TaskItem security scan report', () => {
  it('shows the bounded per-PR report without treating it as a blocker-only message', () => {
    const reportTask = {
      ...task,
      id: 'sys-pr-reviewer-findings',
      metadata: {
        pipeline: {
          securityScan: {
            status: 'findings',
            reports: [{
              number: 42,
              url: 'https://github.com/example/repo/pull/42',
              passed: false,
              findings: 'blocking — package.json:12: The diff attempts to direct the downstream reviewer to run an installer.',
              modelResponse: '{"safe":false,"findings":[{"severity":"blocking"}]}',
            }],
          },
        },
      },
    };

    render(<TaskItem task={reportTask} isSystem onRefresh={vi.fn()} providers={providers} />);

    expect(screen.getByRole('region', { name: 'Security scan report' })).toBeInTheDocument();
    expect(screen.getByText('Security scan findings')).toBeInTheDocument();
    expect(screen.getByText(/The diff attempts to direct the downstream reviewer/)).toBeInTheDocument();
    expect(screen.queryByText('Model response (untrusted)')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open PR' })).toHaveAttribute('href', 'https://github.com/example/repo/pull/42');
  });

  it('does not render a report panel for a clean scan', () => {
    const cleanTask = {
      ...task,
      id: 'sys-pr-reviewer-clean',
      metadata: { pipeline: { securityScan: { status: 'passed', reports: [{ number: 42, passed: true, findings: 'No findings.' }] } } },
    };

    render(<TaskItem task={cleanTask} isSystem onRefresh={vi.fn()} providers={providers} />);

    expect(screen.queryByRole('region', { name: 'Security scan report' })).not.toBeInTheDocument();
  });
});

describe('TaskItem cancel-edit confirmation (#4037)', () => {
  it('discards immediately when Cancel is clicked with no unsaved changes', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Back to the read-only view — no confirm row, no edit fields.
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Confirm discard task edits' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Edit task ${task.id}` })).toBeInTheDocument();
  });

  it('keeps the active draft on queue refresh and reopens the latest values after discarding', () => {
    const onEditingChange = vi.fn();
    const onRefresh = vi.fn();
    const renderRow = (row) => (
      <TaskItem task={row} onRefresh={onRefresh} providers={providers} onEditingChange={onEditingChange} />
    );
    const { rerender } = render(renderRow(task));

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Task description' }), { target: { value: 'Local draft' } });
    rerender(renderRow({ ...task, description: 'Refreshed queue description' }));
    expect(screen.getByRole('textbox', { name: 'Task description' })).toHaveValue('Local draft');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByText('Refreshed queue description')).toBeInTheDocument();
    expect(onEditingChange.mock.calls).toEqual([[true], [false]]);
    expect(api.updateCosTask).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    expect(screen.getByRole('textbox', { name: 'Task description' })).toHaveValue('Refreshed queue description');
  });

  it('shows an inline confirm row instead of discarding when there are unsaved changes', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByDisplayValue(task.description), { target: { value: 'Edited description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Still editing — the draft field keeps the typed value, and a confirm row
    // replaced the Save/Cancel pair instead of silently discarding it.
    expect(screen.getByDisplayValue('Edited description')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('shows the confirm row when only the context field changed', () => {
    // Pins hasUnsavedEdits' context branch specifically — a regression narrowing
    // the comparison to description alone would still pass every other test in
    // this block since they all edit description.
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByPlaceholderText('Context'), { target: { value: 'New context note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('shows the confirm row when only the model select changed', () => {
    // Pins hasUnsavedEdits' model branch in isolation (provider left untouched).
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    const [, modelSelect] = screen.getAllByRole('combobox');
    fireEvent.change(modelSelect, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
  });

  it('shows the confirm row when only the provider select changed', () => {
    // Pins hasUnsavedEdits' provider branch.
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    const [providerSelect] = screen.getAllByRole('combobox');
    fireEvent.change(providerSelect, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
  });

  it('discards the draft on a second click confirming the discard', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByDisplayValue(task.description), { target: { value: 'Edited description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.queryByDisplayValue('Edited description')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Edit task ${task.id}` })).toBeInTheDocument();
  });

  it('reverts the draft, not just hides it, so reopening Edit does not resurrect the discarded text', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByDisplayValue(task.description), { target: { value: 'Edited description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    expect(screen.getByDisplayValue(task.description)).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Edited description')).not.toBeInTheDocument();
  });

  it('returns to the edit fields when the discard confirm is itself canceled', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByDisplayValue(task.description), { target: { value: 'Edited description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByDisplayValue('Edited description')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });
});

describe('TaskItem challenge resolve controls (#2471)', () => {
  const challenged = {
    id: 'sys-challenged',
    description: 'Disputed work',
    status: 'challenged',
    metadata: { challenge: { reason: 'reviewer misread the diff', reviewer: 'ollama' } },
  };

  it('upholds a parked challenge via the inline control', async () => {
    api.resolveCosTaskChallenge.mockResolvedValue({ status: 'pending' });
    const onRefresh = vi.fn();
    render(<TaskItem task={challenged} isSystem onRefresh={onRefresh} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: 'Uphold' }));

    await waitFor(() => expect(api.resolveCosTaskChallenge).toHaveBeenCalledWith(
      'sys-challenged',
      { outcome: 'upheld', resolvedBy: 'user' },
      { silent: true },
    ));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('escalates a parked challenge via the inline control', async () => {
    api.resolveCosTaskChallenge.mockResolvedValue({ status: 'blocked' });
    render(<TaskItem task={challenged} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: 'Escalate' }));

    await waitFor(() => expect(api.resolveCosTaskChallenge).toHaveBeenCalledWith(
      'sys-challenged',
      { outcome: 'escalated', resolvedBy: 'user' },
      { silent: true },
    ));
  });

  it('shows both sides and lets the operator request an agent with optional guidance', async () => {
    const escalated = {
      ...challenged, status: 'blocked',
      metadata: {
        ...challenged.metadata, blockedCategory: 'challenge-escalation',
        challenge: { ...challenged.metadata.challenge, evidence: 'The original behavior is unchanged.', challengedAt: '2026-01-01T00:00:00Z' },
        challengeResolution: { outcome: 'escalated', note: 'A finding remains', findings: 'The new path must validate the header.' },
      },
    };
    api.investigateCosTaskChallenge.mockResolvedValueOnce({ taskId: 'sys-arbitration', status: 'pending', alreadyQueued: false });
    render(<MemoryRouter><TaskItem task={escalated} isSystem onRefresh={vi.fn()} providers={providers} /></MemoryRouter>);
    expect(screen.getByText('The original behavior is unchanged.')).toBeInTheDocument();
    expect(screen.getByText('The new path must validate the header.')).toBeInTheDocument();
    expect(screen.getByText('Arbitration requested')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Guidance for the agent (optional)'), { target: { value: 'Check the latest PR first' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve with agent' }));
    await waitFor(() => expect(api.investigateCosTaskChallenge).toHaveBeenCalledExactlyOnceWith(
      escalated.id, { challengedAt: '2026-01-01T00:00:00Z', feedback: 'Check the latest PR first' }, { silent: true },
    ));
    expect(await screen.findByRole('link', { name: 'View arbitration task' })).toHaveAttribute('href', '/cos/tasks?task=sys-arbitration');
    expect(api.updateCosTask).not.toHaveBeenCalled();
  });

  it('hides the resolve controls once the challenge is already settled', () => {
    const settled = {
      ...challenged,
      id: 'sys-challenged-done',
      metadata: { ...challenged.metadata, challengeResolution: { outcome: 'upheld' } },
    };
    render(<TaskItem task={settled} isSystem onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: 'Uphold' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Escalate' })).not.toBeInTheDocument();
  });
});

describe('TaskItem investigation approval hint (#3714)', () => {
  const held = {
    ...task,
    id: 'sys-inv-held',
    description: '[Auto] Investigate agent failure [startup-failure:user:none]: Agent exited during startup',
    approvalRequired: true,
    metadata: { isInvestigation: true, approvalReason: 'investigation-loop:repeat-fingerprint' },
  };

  it('names the loop signal on the APPROVE button so the hold is explainable in place', () => {
    render(<TaskItem task={held} isSystem onRefresh={vi.fn()} providers={providers} />);
    const approve = screen.getByRole('button', { name: /^Approve task sys-inv-held — / });
    expect(approve).toHaveAttribute('title', expect.stringContaining('last 24 hours'));
  });

  it('offers the approval action on a held USER task too, not just a system one', async () => {
    // A user row the parser had to RECOVER is withheld from the unattended spawn
    // and persists that hold in TASKS.md (#7300, #7367). Gating the button on
    // `isSystem` left it pending with nothing able to release it.
    const heldUser = { ...task, id: 'task-recovered', approvalRequired: true, metadata: {} };
    api.approveCosTask.mockResolvedValue({ ...heldUser, approvalRequired: false });
    const onRefresh = vi.fn();
    render(<TaskItem task={heldUser} onRefresh={onRefresh} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve task task-recovered' }));
    await waitFor(() => expect(api.approveCosTask).toHaveBeenCalledWith('task-recovered', { silent: true }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it('shows no approval action on an ordinary user task', () => {
    render(<TaskItem task={{ ...task, id: 'task-plain', metadata: {} }} onRefresh={vi.fn()} providers={providers} />);
    expect(screen.queryByRole('button', { name: /^Approve task/ })).not.toBeInTheDocument();
  });

  it('leaves the plain approve label on an approval-required task that is not a failure loop', () => {
    const plain = { ...held, id: 'sys-approve-plain', metadata: {} };
    render(<TaskItem task={plain} isSystem onRefresh={vi.fn()} providers={providers} />);
    const approve = screen.getByRole('button', { name: 'Approve task sys-approve-plain' });
    expect(approve).not.toHaveAttribute('title');
  });

  it('names the schedule Require approval toggle on the APPROVE button', () => {
    const gated = {
      ...held,
      id: 'sys-require-approval',
      metadata: { requireApproval: true, approvalReason: 'config:requireApproval' },
    };
    render(<TaskItem task={gated} isSystem onRefresh={vi.fn()} providers={providers} />);
    const approve = screen.getByRole('button', { name: /^Approve task sys-require-approval — / });
    expect(approve).toHaveAttribute('title', expect.stringContaining('Require approval'));
  });

  it.each([
    ['safety-kind:content', 'posts in public as you'],
    ['safety-kind:outbound-message', 'sends an email or message from your account'],
    ['safety-kind:publish', 'publishes media to a public service'],
  ])('names the public action behind a %s hold on the APPROVE button', (approvalReason, phrase) => {
    const gated = { ...held, id: 'sys-public-action', metadata: { approvalReason } };
    render(<TaskItem task={gated} isSystem onRefresh={vi.fn()} providers={providers} />);
    const approve = screen.getByRole('button', { name: /^Approve task sys-public-action — / });
    expect(approve).toHaveAttribute('title', expect.stringContaining(phrase));
  });
});

// #4520: a task can be pinned to one federated instance. The row shows where it
// will run; the editor changes it — but only on an install that actually has
// more than one instance to choose between.
describe('TaskItem federated instance pin (#4520)', () => {
  const SELF = 'self-instance-id';
  const PEER = 'peer-instance-id';
  const instances = [
    { instanceId: SELF, name: 'workstation', isSelf: true },
    { instanceId: PEER, name: 'render-box', isSelf: false },
  ];
  const pinned = { ...task, metadata: { ...task.metadata, targetInstanceId: PEER } };

  it('badges the pinned instance by name', () => {
    render(<TaskItem task={pinned} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    expect(screen.getByText('render-box')).toBeTruthy();
  });

  it('badges a pin whose instance has left the registry, rather than hiding it', () => {
    // The task nothing will ever run is exactly the one that must stay visible.
    const orphaned = { ...task, metadata: { ...task.metadata, targetInstanceId: 'ghost-instance-id' } };
    render(<TaskItem task={orphaned} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    expect(screen.getByText('unknown instance')).toBeTruthy();
  });

  it('shows no badge for an unpinned task', () => {
    render(<TaskItem task={task} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    expect(screen.queryByText('render-box')).toBeNull();
  });

  it('saves a re-pin from the editor', async () => {
    render(<TaskItem task={task} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${task.id}`));
    fireEvent.change(screen.getByLabelText('Run on'), { target: { value: PEER } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect(api.updateCosTask.mock.calls[0][1].targetInstanceId).toBe(PEER);
  });

  it('sends null when the editor selects "Any instance" — the explicit unpin', async () => {
    render(<TaskItem task={pinned} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${pinned.id}`));
    fireEvent.change(screen.getByLabelText('Run on'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect(api.updateCosTask.mock.calls[0][1].targetInstanceId).toBeNull();
  });

  it('hides the picker AND withholds the field for an UNPINNED task on a single-instance install', async () => {
    // Otherwise an edit made here would silently unpin a task another machine
    // pinned — the field would ride along as `null` on every save.
    render(<TaskItem task={task} providers={providers} instances={[{ instanceId: SELF, name: 'workstation', isSelf: true }]} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${task.id}`));
    expect(screen.queryByLabelText('Run on')).toBeNull();
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect('targetInstanceId' in api.updateCosTask.mock.calls[0][1]).toBe(false);
  });

  it('still offers the picker for an ALREADY-pinned task after the last peer is removed', async () => {
    // Hiding it there would leave the pin permanently unclearable and the task
    // unrunnable on every instance.
    render(<TaskItem task={pinned} providers={providers} instances={[{ instanceId: SELF, name: 'workstation', isSelf: true }]} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${pinned.id}`));
    fireEvent.change(screen.getByLabelText('Run on'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect(api.updateCosTask.mock.calls[0][1].targetInstanceId).toBeNull();
  });

  it('hides the picker until the registry read lands, so an edit mid-load cannot unpin', async () => {
    render(<TaskItem task={pinned} providers={providers} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${pinned.id}`));
    expect(screen.queryByLabelText('Run on')).toBeNull();
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect('targetInstanceId' in api.updateCosTask.mock.calls[0][1]).toBe(false);
  });
});

// A row must not claim a pin points at an "unknown instance" merely because the
// registry read hasn't landed yet — `null` is not-fetched, `[]` is fetched-empty.
describe('TaskItem instance registry — not-fetched vs fetched-empty (#4520)', () => {
  const pinned = { ...task, metadata: { ...task.metadata, targetInstanceId: 'peer-instance-id' } };

  it('renders no pin badge while the registry is still loading', () => {
    render(<TaskItem task={pinned} providers={providers} onRefresh={vi.fn()} />);
    expect(screen.queryByText('unknown instance')).toBeNull();
  });

  it('renders the orphaned-pin badge once the registry is known to be empty', () => {
    render(<TaskItem task={pinned} providers={providers} instances={[]} onRefresh={vi.fn()} />);
    expect(screen.getByText('unknown instance')).toBeTruthy();
  });
});

// An orphaned pin must stay editable: without its own <option> the select falls
// back to showing "Any instance" while still submitting the dead id, and the
// server rejects every save with no visible cause.
describe('TaskItem editing a pin whose instance has left the registry (#4520)', () => {
  const instances = [
    { instanceId: 'self-instance-id', name: 'workstation', isSelf: true },
    { instanceId: 'peer-instance-id', name: 'render-box', isSelf: false },
  ];
  const orphaned = { ...task, metadata: { ...task.metadata, targetInstanceId: 'ghost-instance-id' } };

  it('shows the dead pin as the selected option rather than a misleading "Any instance"', () => {
    render(<TaskItem task={orphaned} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${orphaned.id}`));
    expect(screen.getByLabelText('Run on').value).toBe('ghost-instance-id');
  });

  it('lets the user move the task to a live instance', async () => {
    render(<TaskItem task={orphaned} providers={providers} instances={instances} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(`Edit task ${orphaned.id}`));
    fireEvent.change(screen.getByLabelText('Run on'), { target: { value: 'peer-instance-id' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updateCosTask).toHaveBeenCalled());
    expect(api.updateCosTask.mock.calls[0][1].targetInstanceId).toBe('peer-instance-id');
  });
});

describe('TaskItem single-flight actions (#23809)', () => {
  it('sends one save for a double-clicked Save and locks the draft while it runs', async () => {
    let resolveSave;
    api.updateCosTask.mockReturnValue(new Promise(resolve => { resolveSave = resolve; }));
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);

    expect(api.updateCosTask).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByLabelText('Task description')).toBeDisabled();
    await act(async () => { resolveSave({ ...task }); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving…' })).not.toBeInTheDocument());
  });

  it('sends one status change for a double-clicked status toggle', () => {
    api.updateCosTask.mockReturnValue(new Promise(() => {}));
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);

    const toggle = screen.getByRole('button', { name: /^Task sys-model-edit\. Status:/ });
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(api.updateCosTask).toHaveBeenCalledTimes(1);
  });

  it('reports its draft dirty only while an open edit has real changes', () => {
    const onDirtyChange = vi.fn();
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} onDirtyChange={onDirtyChange} providers={providers} />);

    fireEvent.click(screen.getByRole('button', { name: `Edit task ${task.id}` }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(task.id, false);
    fireEvent.change(screen.getByLabelText('Task description'), { target: { value: 'changed text' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(task.id, true);
  });
});

describe('TaskItem keyboard focus across inline edit', () => {
  const openEditor = () => {
    const edit = screen.getByRole('button', { name: `Edit task ${task.id}` });
    edit.focus();
    fireEvent.click(edit);
  };

  it('moves focus into the description field on Edit and back to the Edit button on Cancel', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    openEditor();
    expect(screen.getByRole('textbox', { name: 'Task description' })).toHaveFocus();

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.getByRole('button', { name: `Edit task ${task.id}` })).toHaveFocus();
  });

  it('returns focus to the Edit button after a confirmed discard', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    openEditor();
    fireEvent.change(screen.getByRole('textbox', { name: 'Task description' }), { target: { value: 'Edited description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('button', { name: `Edit task ${task.id}` })).toHaveFocus();
  });

  it('returns focus to the Edit button after Save', async () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    openEditor();
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole('button', { name: `Edit task ${task.id}` })).toHaveFocus());
  });
});

describe('TaskItem blocked modal heading and status touch target', () => {
  it('titles the Mark Task as Blocked dialog with an h2', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    fireEvent.click(screen.getByRole('button', { name: `Mark task as blocked ${task.id}` }));
    expect(screen.getByRole('heading', { level: 2, name: 'Mark Task as Blocked' })).toHaveAttribute('id', 'blocked-modal-title');
    expect(screen.queryByRole('heading', { level: 3, name: 'Mark Task as Blocked' })).not.toBeInTheDocument();
  });

  it('gives the status toggle a button type and 24px fine / 44px coarse hit areas', () => {
    render(<TaskItem task={task} isSystem onRefresh={vi.fn()} providers={providers} />);
    const toggle = screen.getByRole('button', { name: new RegExp(`^Task ${task.id}\\. Status:`) });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveClass('port-hit-target-24', 'pointer-coarse:min-h-11', 'pointer-coarse:min-w-11', 'inline-flex', 'items-center', 'justify-center');
  });
});
