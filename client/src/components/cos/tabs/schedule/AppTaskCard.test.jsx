import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// The card's pins render a `highlightToolUse` ProviderModelSelector, which
// fetches the backends' authoritative tool-use capabilities. Park that scan
// unresolved: this suite is about the provider/model/effort pins, not the
// tool-use annotation (covered in ProviderModelSelector.test.jsx), and a scan
// that settles mid-test would land a state update outside act() in the
// synchronous cases below.
vi.mock('../../../../services/apiLocalLlm', () => ({
  getToolUseModels: vi.fn(() => new Promise(() => {})),
}));

import AppTaskCard from './AppTaskCard';

// `claude-code-*` ids carry the claude effort ladder (see effortLevelsForProvider).
const providers = [
  { id: 'claude-code', name: 'Claude Code', models: ['opus', 'sonnet'] },
  { id: 'gemini', name: 'Gemini', models: ['gemini-3-pro'] },
];

const baseConfig = {
  enabled: true,
  type: 'daily',
  enabledAppCount: 3,
  totalAppCount: 5,
  globalRunCount: 12,
  globalLastRun: '2026-06-20T10:00:00Z',
  status: { nextRunAt: '2999-01-01T00:00:00Z' },
};

function renderCard(overrides = {}, props = {}, taskType = 'code-review') {
  const onTrigger = vi.fn();
  const onConfigure = vi.fn();
  render(
    <AppTaskCard
      taskType={taskType}
      config={{ ...baseConfig, ...overrides }}
      onTrigger={onTrigger}
      onConfigure={onConfigure}
      {...props}
    />
  );
  return { onTrigger, onConfigure };
}

// Card with the inline provider/model/effort pins wired up. The selects are
// deferred behind a summary button, so open them unless `{ open: false }`.
function renderCardWithPins(overrides = {}, props = {}) {
  const { open = true, ...cardProps } = props;
  const onUpdate = cardProps.onUpdate || vi.fn().mockResolvedValue(true);
  const rendered = renderCard(overrides, { providers, ...cardProps, onUpdate });
  if (open) fireEvent.click(screen.getByRole('button', { name: /^Change model:/ }));
  return { onUpdate, ...rendered };
}

describe('AppTaskCard', () => {
  it('asks for both quality batch choices beside a set schedule until they are made', async () => {
    const hint = 'Scheduled runs do not start until you choose a provider and a model.';
    // Applies each saved patch to `config`, as the schedule page does.
    function Scheduled() {
      const [config, setConfig] = useState({ ...baseConfig, type: 'cron', cronExpression: '0 7 * * *', programmatic: true });
      return (
        <AppTaskCard
          taskType="quality-audit-batch"
          config={config}
          providers={providers}
          activeProviderId="claude-code"
          onUpdate={async (_type, patch) => { setConfig((current) => ({ ...current, ...patch })); return true; }}
          onTrigger={() => {}}
          onConfigure={() => {}}
        />
      );
    }
    render(<Scheduled />);
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /run/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Change model: Choose a provider · Choose a model' }));
    expect(screen.queryByText(/Default/)).not.toBeInTheDocument();

    const [providerSelect] = screen.getAllByRole('combobox');
    await act(async () => fireEvent.change(providerSelect, { target: { value: 'gemini' } }));
    expect(screen.getByText(hint)).toBeInTheDocument();
    await act(async () => fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'gemini-3-pro' } }));

    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /run/i })).toBeEnabled();
  });

  it('counts down to the next cron run without a new schedule response', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-11T05:14:46Z'));
      const cron = { ...baseConfig, type: 'cron', cronExpression: '*/15 * * * *' };
      const at = (nextRunAt) => (
        <AppTaskCard taskType="claim-issue" config={{ ...cron, status: { nextRunAt } }} />
      );
      const { rerender, unmount } = render(at('2026-12-11T05:15:00Z'));
      expect(screen.getByText('in 14s · every 15 min')).toBeVisible();
      act(() => vi.advanceTimersByTime(2000));
      expect(screen.getByText('in 12s · every 15 min')).toBeVisible();
      act(() => vi.advanceTimersByTime(12000));
      expect(screen.getByText('soon · every 15 min')).toBeVisible();
      rerender(at('2026-12-11T05:30:00Z'));
      expect(screen.getByText('in 15m · every 15 min')).toBeVisible();
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.getByText('in 14m · every 15 min')).toBeVisible();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a single app without opening the inventory or picker and acknowledges the queued request', async () => {
    const onTrigger = vi.fn(async () => ({ id: 'queued' }));
    const { onConfigure } = renderCard({ reconcileOutcomes: {
      example: { status: 'incomplete', remainingCount: 8, observedAt: '2026-10-01T00:00:00Z', updatedAt: '1' },
      busy: { status: 'running', remainingCount: 2 },
    } }, { apps: [{ id: 'example', name: 'Example App' }, { id: 'busy', name: 'Running' }], onTrigger }, 'branch-reconcile');
    expect(screen.queryByText('App coverage')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconcile Running' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile Example App' }));
    expect(onTrigger).toHaveBeenCalledWith('branch-reconcile', 'example');
    expect(onConfigure).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Queued Example App' })).toBeDisabled();
    expect(screen.getByText('Example App · 8 remaining').closest('details').open).toBe(false);
  });

  it('exposes held checkout evidence and recovery prerequisites independently of coordinator success', () => {
    renderCard({ perpetual: false, reconcileOutcomes: {
      example: { status: 'incomplete', reason: 'merged-branches-held-back', observedAt: '2026-10-01T00:00:00Z', nextAction: 'Resolve the listed holds and run again.', remaining: [
        { path: '/example/held', branch: 'fix/example', head: 'abc123', locked: true, lockReason: '<script>owner handoff</script>', managed: false, reason: 'worktree-locked' },
      ] },
    } }, { apps: [{ id: 'example', name: 'Example App' }] }, 'branch-reconcile');
    fireEvent.click(screen.getByText(/Example App · 1 remaining/));
    expect(screen.getByText('/example/held')).toBeVisible();
    expect(screen.getByText('HEAD: abc123')).toBeVisible();
    expect(screen.getByText('Lock: <script>owner handoff</script>')).toBeVisible();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByText('Outside managed worktree roots')).toBeVisible();
    expect(screen.getByText(/Retiring a checkout removes only the selected checkout/)).toBeVisible();
    expect(screen.getByText('Resolve the listed holds and run again.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retire checkout…' })).toBeVisible();
  });

  it('hides an app with nothing to reconcile but keeps unreadable and running inventories', () => {
    renderCard({ reconcileOutcomes: {
      example: { status: 'incomplete', remaining: null, observedAt: null },
      empty: { status: 'drained', remaining: [], observedAt: '2026-10-01T00:00:00Z' },
      unobserved: { status: 'incomplete', remaining: [], observedAt: null },
      running: { status: 'running', remaining: [], observedAt: '2026-10-01T00:00:00Z' },
    } }, {}, 'branch-reconcile');
    expect(screen.getByText(/example · Incomplete/)).toBeTruthy();
    expect(screen.getByText('Remaining work is unknown.')).toBeTruthy();
    expect(screen.getAllByText('No readable inventory yet.')).toHaveLength(2);
    expect(screen.queryByText(/^empty ·/)).toBeNull();
    expect(screen.getByText(/unobserved · Incomplete · 0 remaining/)).toBeTruthy();
    expect(screen.getByText(/running · Sweep running · 0 remaining/)).toBeTruthy();
  });

  it('shows app coverage prominently', () => {
    renderCard();
    expect(screen.getByText('3/5 apps')).toBeTruthy();
    expect(screen.getByText('App coverage')).toBeTruthy();
  });

  it('shows the shipped task summary beneath the task name', () => {
    const summary = 'Review contributor changes before they merge';
    renderCard({ description: summary });
    expect(screen.getByText(summary)).toBeInTheDocument();
  });

  it('shows a future next-run countdown for active scheduled tasks', () => {
    renderCard();
    // timeUntil for a year-2999 date returns an "in …" string.
    expect(screen.getByText(/^in /)).toBeTruthy();
  });

  it('renders a clean Scheduled badge and next-run schedule description for cron tasks', () => {
    renderCard({ type: 'cron', cronExpression: '0 6 * * 1-5' }, {}, 'feature-ideas');
    expect(screen.getByText('Scheduled')).toBeTruthy();
    // Perpetual is an ORTHOGONAL badge, so a plain cron task never shows one.
    expect(screen.queryByText('Perpetual')).toBeNull();
    expect(screen.getAllByTitle('Weekdays at 06:00 (0 6 * * 1-5)').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/^in .* · Weekdays at 06:00/)).toBeTruthy();
    expect(screen.getByText('feature-ideas')).toBeTruthy();
  });

  it('words the app switch for a manual-only task as an opt-in, and keeps the schedule label otherwise', () => {
    const appContext = { enabled: true, onToggle: vi.fn(), saving: false, cadence: 'Manual trigger only', manualOnly: true };
    const { unmount } = render(<AppTaskCard taskType="security" config={{ ...baseConfig, type: 'on-demand' }} onTrigger={vi.fn()} onConfigure={vi.fn()} appContext={appContext} />);
    expect(screen.getByText('Allow automatic runs for this app')).toBeVisible();
    expect(screen.getByText('This task has no schedule. Choose Scheduled below to give it one.')).toBeVisible();
    expect(screen.queryByText('Runs on schedule for this app')).toBeNull();
    expect(screen.getByText('Manual trigger only')).toBeVisible();
    unmount();

    render(<AppTaskCard taskType="security" config={{ ...baseConfig, type: 'cron', cronExpression: '0 7 * * *' }} onTrigger={vi.fn()} onConfigure={vi.fn()}
      appContext={{ ...appContext, cadence: 'at 07:00 (global schedule)', manualOnly: false }} />);
    expect(screen.getByText('Runs on schedule for this app')).toBeVisible();
    expect(screen.queryByText(/Choose Scheduled below/)).toBeNull();
    expect(screen.getByText('at 07:00 (global schedule)')).toBeVisible();
  });

  it('shows "Manual trigger only" for on-demand tasks', () => {
    renderCard({ type: 'on-demand' });
    expect(screen.getByText('Manual trigger only')).toBeTruthy();
  });

  it('labels on-demand perpetual tasks as automatic drains', () => {
    renderCard({ type: 'on-demand', perpetual: true });
    expect(screen.getByText('Automatic drain')).toHaveAttribute('title', expect.stringContaining('Turn automatic starts off'));
    expect(screen.queryByText('On Demand')).toBeNull();
    expect(screen.queryByText('Manual trigger only')).toBeNull();
  });

  it('says when a task that starts when agents are done last did so, and what it waits for', () => {
    renderCard({ type: 'on-demand', perpetual: true, autoStart: false, quietStartMinutes: 15,
      quietStart: { minutes: 15, lastRunAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), nextRunAt: null, waitsFor: '2 CoS agents running' } });
    expect(screen.getByText('When agents are done')).toBeTruthy();
    expect(screen.getByText('waiting: 2 CoS agents running')).toBeTruthy();
    expect(screen.getByText('Last started by itself 2h ago')).toBeTruthy();
  });

  it('labels manual perpetual tasks as on demand with no automatic next run', () => {
    renderCard({ type: 'on-demand', perpetual: true, autoStart: false });
    expect(screen.queryByText('Automatic drain')).toBeNull();
    expect(screen.getByText('On Demand')).toBeTruthy();
    expect(screen.getByText('Manual trigger only')).toBeTruthy();
  });

  it('renders BOTH badges for a scheduled task that also drains perpetually', () => {
    renderCard({ type: 'cron', cronExpression: '0 6 * * 1-5', perpetual: true });
    expect(screen.getByText('Scheduled')).toBeTruthy();
    expect(screen.getByText('Perpetual')).toBeTruthy();
  });

  it('shows "Paused" for disabled tasks', () => {
    renderCard({ enabled: false });
    expect(screen.getByText('Paused')).toBeTruthy();
  });

  it('shows the global pause state on the card', () => {
    renderCard({ enabled: false });
    const indicator = screen.getByText('Global pause active').closest('[role="status"]');
    expect(indicator).toHaveTextContent('Scheduled runs are paused for this task.');
  });

  it('does not show a global pause indicator for an enabled task', () => {
    renderCard();
    expect(screen.queryByText('Global pause active')).toBeNull();
  });

  it('marks an automation-only task and removes direct actions', () => {
    const { onTrigger, onConfigure } = renderCard({
      invocation: {
        kind: 'subsidiary',
        visibility: 'visible',
        userInvokable: false,
        label: 'Automation-only',
        description: 'Runs from a parent automation.'
      }
    });
    expect(screen.getAllByText('Automation-only').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Run Now|Run on App/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Configure/i })).not.toBeInTheDocument();
    expect(onTrigger).not.toHaveBeenCalled();
    expect(onConfigure).not.toHaveBeenCalled();
  });

  it('shows the dependency wait state', () => {
    renderCard({ status: { reason: 'waiting-on-dependencies', pendingDeps: ['build'] } });
    expect(screen.getByText(/waiting on build/)).toBeTruthy();
  });

  it('fires a programmatic run when the task has no managed apps', () => {
    const { onTrigger, onConfigure } = renderCard({ programmatic: true });
    fireEvent.click(screen.getByRole('button', { name: /Run Now/i }));
    expect(onTrigger).toHaveBeenCalledWith('code-review');
    expect(onConfigure).not.toHaveBeenCalled();
  });

  it('opens the drawer from the card body, which is the only configure control', () => {
    const { onConfigure } = renderCard();
    expect(screen.queryByRole('button', { name: /Configure/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('App coverage'));
    expect(onConfigure).toHaveBeenCalledWith('code-review');
  });

  it('lets the card shrink inside its grid track so long task names cannot overflow the column', () => {
    renderCard({}, {}, 'better-infrastructure-environment');
    expect(screen.getByRole('group')).toHaveClass('min-w-0');
  });

  it('exposes the title as the keyboard trigger with no block or meter content inside any button', () => {
    const { onConfigure } = renderCard({ description: 'Reviews code', recommendedAudits: { items: ['a', 'b'] } });
    const title = screen.getByRole('button', { name: 'code-review' });
    fireEvent.click(title);
    expect(onConfigure).toHaveBeenCalledTimes(1);
    for (const b of screen.getAllByRole('button')) {
      expect(b.querySelector('p, ol, ul, li, div, [role="meter"]')).toBeNull();
    }
  });

  it('ignores body clicks that land on nested controls or follow a text selection', () => {
    const { onConfigure } = renderCard({ programmatic: true });
    fireEvent.click(screen.getByRole('button', { name: /Run Now/i }));
    expect(onConfigure).not.toHaveBeenCalled();
    const spy = vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false });
    fireEvent.click(screen.getByText('App coverage'));
    spy.mockRestore();
    expect(onConfigure).not.toHaveBeenCalled();
  });

  it('runs with app context via the app picker when the task targets apps', () => {
    const apps = [{ id: 'app-1', name: 'Widget App' }, { id: 'app-2', name: 'Archived', archived: true }];
    const { onTrigger } = renderCard({}, { apps });
    // With apps present the quick action becomes a "Run on App" picker, not a contextless run.
    fireEvent.click(screen.getByRole('button', { name: /Run on App/i }));
    fireEvent.click(screen.getByRole('button', { name: /Widget App/ }));
    expect(onTrigger).toHaveBeenCalledWith('code-review', 'app-1');
    // Archived apps are excluded from the picker.
    expect(screen.queryByText('Archived')).toBeNull();
  });

  it('does not trigger when improvement is disabled', () => {
    const { onTrigger } = renderCard({ programmatic: true }, { improvementDisabled: true });
    fireEvent.click(screen.getByRole('button', { name: /Run Now/i }));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('shows never-run state when no prior run', () => {
    renderCard({ globalLastRun: null });
    expect(screen.getByText('Never run')).toBeTruthy();
  });

  it("lists the last run's recommended next audits when the triage lane recorded them (#12085)", () => {
    renderCard({ recommendedAudits: { at: '2026-06-20T10:00:00Z', appId: 'app-1', items: [
      'better-structural-drift — drifted registries: server/lib/navManifest.js',
      'ux — buried primary action: client/src/pages/Apps.jsx',
    ] } }, {}, 'code-quality');
    expect(screen.getByText('Recommended next audits')).toBeTruthy();
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual([
      'better-structural-drift — drifted registries: server/lib/navManifest.js',
      'ux — buried primary action: client/src/pages/Apps.jsx',
    ]);
  });

  it('omits the recommendation block when the last run recorded none', () => {
    renderCard({ recommendedAudits: null }, {}, 'code-quality');
    expect(screen.queryByText('Recommended next audits')).toBeNull();
  });

  it('shows a swarm badge when swarmCount ≥ 2 and hides it otherwise', () => {
    renderCard({ taskMetadata: { swarmCount: 3 } });
    expect(screen.getByText('×3')).toBeTruthy();
    expect(screen.getByTitle(/Swarm mode/)).toBeTruthy();
  });

  it('hides the swarm badge when swarm is off (absent / 0)', () => {
    renderCard({ taskMetadata: { swarmCount: 0 } });
    expect(screen.queryByText(/^×\d/)).toBeNull();
    renderCard({});
    expect(screen.queryByText(/^×\d/)).toBeNull();
  });

  it('shows the configured branch batch badge on branch-reconcile', () => {
    renderCard({ taskMetadata: { branchesPerAgent: 4 } }, {}, 'branch-reconcile');
    expect(screen.getByText('×4')).toBeTruthy();
    expect(screen.getByTitle(/up to 4 branch/)).toBeTruthy();
  });

  it('omits the quick model pins when no onUpdate handler is supplied', () => {
    renderCard({}, { providers });
    expect(screen.queryByLabelText('Provider')).toBeNull();
  });

  describe('quick model pins', () => {
    it('defers the selects behind a summary of the effective pins until activated', () => {
      renderCardWithPins({ providerId: 'claude-code', model: 'opus', effort: 'high' }, { open: false });
      expect(screen.queryByLabelText('Provider')).toBeNull();
      expect(screen.queryAllByRole('option')).toHaveLength(0);
      const summary = screen.getByRole('button', { name: 'Change model: Claude Code · opus · high' });
      fireEvent.click(summary);
      expect(screen.getByLabelText('Provider')).toHaveFocus();
      expect(screen.getByLabelText('Model').value).toBe('opus');
    });

    it('collapses back to the summary on Escape and returns focus to it', () => {
      renderCardWithPins({ providerId: 'claude-code' }, { open: false });
      fireEvent.click(screen.getByRole('button', { name: /^Change model:/ }));
      fireEvent.keyDown(screen.getByLabelText('Provider'), { key: 'Escape' });
      expect(screen.queryByLabelText('Provider')).toBeNull();
      expect(screen.getByRole('button', { name: /^Change model:/ })).toHaveFocus();
    });

    it('persists a provider pick and clears the model + effort pins with it', async () => {
      const { onUpdate } = renderCardWithPins({ providerId: 'gemini', model: 'gemini-3-pro' });
      fireEvent.change(within(screen.getByRole('group', { name: 'code-review' })).getByLabelText('Provider'), { target: { value: 'claude-code' } });
      await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('code-review', {
        providerId: 'claude-code', model: null, effort: null,
      }));
      // Model options follow the newly picked provider.
      expect(screen.getByRole('option', { name: 'opus' })).toBeTruthy();
    });

    it('persists a model pick on its own', async () => {
      const { onUpdate } = renderCardWithPins({ providerId: 'claude-code' });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
      await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('code-review', { model: 'sonnet' }));
    });

    it('clears a pin back to the provider default', async () => {
      const { onUpdate } = renderCardWithPins({ providerId: 'claude-code', model: 'opus' });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: '' } });
      await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('code-review', { model: null }));
    });

    it('offers effort only for effort-capable providers', () => {
      renderCardWithPins({ providerId: 'claude-code' });
      expect(screen.getByLabelText('Thinking effort')).toBeTruthy();
      expect(screen.getByRole('option', { name: 'xhigh' })).toBeTruthy();
    });

    it('hides effort for a provider with no ladder', () => {
      renderCardWithPins({ providerId: 'gemini' });
      expect(screen.queryByLabelText('Thinking effort')).toBeNull();
    });

    it('resolves model + effort options against the active provider when nothing is pinned', () => {
      renderCardWithPins({}, { activeProviderId: 'claude-code' });
      // Naming what "Default" resolves to is what makes the options below it readable.
      expect(screen.getByRole('option', { name: 'Default (active: Claude Code)' })).toBeTruthy();
      expect(screen.getByRole('option', { name: 'sonnet' })).toBeTruthy();
      expect(screen.getByLabelText('Thinking effort')).toBeTruthy();
    });

    it('falls back to a bare Default when the active provider is unknown', () => {
      renderCardWithPins();
      expect(within(screen.getByLabelText('Provider')).getByRole('option', { name: 'Default (active provider)' })).toBeTruthy();
      expect(screen.queryByLabelText('Thinking effort')).toBeNull();
    });

    it('says the provider list is still loading instead of offering a lone bare Default', () => {
      // Proves the card actually threads the flag; the label/disable rule itself
      // is ProviderModelSelector's (see its own suite).
      renderCardWithPins({}, { providers: [], providersLoaded: false });
      const provider = screen.getByLabelText('Provider');
      expect(within(provider).getByRole('option', { name: 'Loading providers…' })).toBeTruthy();
      expect(provider.disabled).toBe(true);
    });

    it('hides a disabled provider from the picker unless the task is pinned to it', () => {
      const withDisabled = [...providers, { id: 'retired', name: 'Retired CLI', enabled: false }];
      renderCardWithPins({}, { providers: withDisabled });
      expect(screen.queryByRole('option', { name: /Retired CLI/ })).toBeNull();
      renderCardWithPins({ providerId: 'retired' }, { providers: withDisabled });
      expect(screen.getByRole('option', { name: 'Retired CLI (disabled)' })).toBeDisabled();
    });

    it('keeps a pinned model the provider no longer lists selectable', () => {
      renderCardWithPins({ providerId: 'claude-code', model: 'retired-model' });
      expect(screen.getByLabelText('Model').value).toBe('retired-model');
    });

    it('blocks Run while a pin write is still in flight, then re-enables it', async () => {
      let resolveUpdate;
      const onUpdate = vi.fn(() => new Promise(resolve => { resolveUpdate = resolve; }));
      const { onTrigger } = renderCardWithPins({ providerId: 'claude-code', programmatic: true }, { onUpdate });

      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
      const run = screen.getByRole('button', { name: /Run Now/i });
      await waitFor(() => expect(run.disabled).toBe(true));
      fireEvent.click(run);
      expect(onTrigger).not.toHaveBeenCalled();

      resolveUpdate(true);
      await waitFor(() => expect(run.disabled).toBe(false));
      fireEvent.click(run);
      expect(onTrigger).toHaveBeenCalledWith('code-review');
    });

    it('rolls the selection back when the write fails', async () => {
      const onUpdate = vi.fn().mockResolvedValue(false);
      renderCardWithPins({ providerId: 'claude-code', model: 'opus' }, { onUpdate });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
      await waitFor(() => expect(screen.getByLabelText('Model').value).toBe('opus'));
    });

    it('shows pipeline stage count as text and leaves configuring to the card body', () => {
      const { onConfigure } = renderCardWithPins({
        taskMetadata: { pipeline: { stages: [{ name: 'plan' }, { name: 'build' }] } },
      }, { open: false });
      expect(screen.queryByLabelText('Provider')).toBeNull();
      expect(screen.getByText('Provider/model is set per stage (2)')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /per stage/ })).toBeNull();
      fireEvent.click(screen.getByText('App coverage'));
      expect(onConfigure).toHaveBeenCalledWith('code-review');
    });
  });
});

it.each([true, false])('names the per-app switch the same whether it is on or off (on: %s)', (enabled) => {
  renderCard({}, { appContext: { enabled, onToggle: vi.fn(), saving: false } });
  expect(screen.getByRole('switch', { name: 'Enable code-review for this app' }))
    .toHaveAttribute('aria-checked', String(enabled));
});
