import { agent, installTestHooks } from './AgentCard.testFixtures.jsx';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getCosAgent, getCosAgentStats } from '../../../services/apiAgents.js';
import AgentCard from './AgentCard';
import { draftSkillFromRun, enableRunSkill, previewRunSkill } from '../../../services/apiSkills.js';

installTestHooks();

it('teaches a local completed run with selected excerpts and requires a fresh preview before enabling', async () => {
  const appId = 'app-example';
  const record = { ...agent, metadata: { ...agent.metadata, taskApp: appId } };
  const reference = 'Use the health endpoint.';
  getCosAgent.mockResolvedValueOnce({ ...record, output: [{ line: reference }, { line: '↳ noisy stdout' }] });
  const draft = {
    appId, content: '## Procedure\nCheck health.', positiveExample: 'Rollout check', negativeExample: 'Review invoices',
    referenceExcerpts: [reference], warnings: [], findings: [],
  };
  const matches = { matches: true, reason: 'Trigger matched', matchedTerms: ['rollout check'] };
  const noMatch = { matches: false, reason: 'Outside scope', matchedTerms: [] };
  draftSkillFromRun.mockResolvedValueOnce(draft);
  previewRunSkill.mockResolvedValue({ canEnable: true, positive: matches, negative: noMatch, unrelatedApp: noMatch, warnings: [], findings: [] });
  enableRunSkill.mockResolvedValueOnce({ skill: { name: 'rollout' } });

  render(<MemoryRouter><AgentCard agent={record} completed initiallyExpanded /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Teach skill' }));
  const transcript = await screen.findByLabelText('Select a passage to reference while writing the skill');
  transcript.setSelectionRange(0, reference.length);
  fireEvent.click(screen.getByRole('button', { name: 'Add selected excerpt' }));
  fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: 'rollout' } });
  fireEvent.change(screen.getByLabelText('Task trigger phrase'), { target: { value: 'rollout check' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create draft' }));

  const content = await screen.findByLabelText('SKILL.md');
  expect(draftSkillFromRun).toHaveBeenCalledWith({ runId: record.id, name: 'rollout', trigger: 'rollout check', excerpts: [reference], correction: '' }, { silent: true });
  const enable = screen.getByRole('button', { name: 'Save & enable' });
  const preview = screen.getByRole('button', { name: 'Preview applicability' });
  expect(enable).toBeDisabled();
  const example = screen.getByLabelText('Task that should match');
  const longExample = 'x'.repeat(2500);
  fireEvent.change(example, { target: { value: longExample } });
  expect(example).toHaveValue(longExample);
  expect(example).toHaveAccessibleDescription(/500 characters over the limit/);
  expect(preview).toBeDisabled();
  fireEvent.change(example, { target: { value: draft.positiveExample } });
  fireEvent.click(preview);
  await waitFor(() => expect(enable).toBeEnabled());
  const edited = `${draft.content}\nRecord the result.`;
  fireEvent.change(content, { target: { value: edited } });
  expect(enable).toBeDisabled();
  fireEvent.click(preview);
  await waitFor(() => expect(enable).toBeEnabled());
  fireEvent.click(enable);
  expect(await screen.findByRole('link', { name: 'Agent Skills' })).toHaveAttribute('href', '/prompts/agent-skills');
  expect(enableRunSkill).toHaveBeenCalledWith({ runId: record.id, content: edited, positiveExample: draft.positiveExample, negativeExample: draft.negativeExample }, { silent: true });
});

it('shows maintenance and quota-burn origins without confusing the two', () => {
  const withMetadata = (metadata) => ({ ...agent, metadata: { ...agent.metadata, ...metadata } });
  const view = render(<MemoryRouter><AgentCard agent={withMetadata({
    taskQuotaBurnMaintenanceRunId: 'maint-example', taskQuotaBurnFamily: 'agy', taskOnDemandOrigin: 'quota-burn',
  })} completed /></MemoryRouter>);

  expect(screen.getByText('Maintenance run')).toHaveAttribute('title', 'Maintenance run maint-example');
  expect(screen.queryByText('Quota burn')).not.toBeInTheDocument();

  view.rerender(<MemoryRouter><AgentCard agent={withMetadata({ taskQuotaBurnFamily: 'grok' })} completed /></MemoryRouter>);
  expect(screen.getByText('Quota burn')).toHaveAttribute('title', 'Quota burn: grok');
  expect(screen.queryByText('Maintenance run')).not.toBeInTheDocument();

  view.rerender(<MemoryRouter><AgentCard agent={agent} completed /></MemoryRouter>);
  expect(screen.queryByText('Maintenance run')).not.toBeInTheDocument();
  expect(screen.queryByText('Quota burn')).not.toBeInTheDocument();
});

describe('AgentCard runtime presentation', () => {
  const now = new Date('2026-07-13T10:00:00.000Z');
  const runningAt = (elapsedMs, metadata = {}) => ({
    ...agent,
    status: 'running',
    startedAt: new Date(now.getTime() - elapsedMs).toISOString(),
    completedAt: null,
    metadata: { ...agent.metadata, ...metadata },
    result: null,
  });
  const durationHistory = {
    'user-task': { avgDurationMs: 45_000, p80DurationMs: 60_000, completed: 8 },
    _overall: { avgDurationMs: 90_000, p80DurationMs: 120_000, completed: 20 },
  };

  it.each([
    ['before the estimate', 30_000, '50% complete', '~30s left', 'ETA: ~30s'],
    ['exactly at the estimate', 60_000, '99% complete', '+0s', '+0s over estimate'],
    ['after the estimate', 75_000, '99% complete', '+15s', '+15s over estimate'],
  ])('renders distinct inline and footer ETA text %s', (_label, elapsedMs, progress, inlineEta, footerEta) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);

    render(
      <MemoryRouter>
        <AgentCard agent={runningAt(elapsedMs)} durations={durationHistory} />
      </MemoryRouter>
    );

    expect(screen.getByText(progress)).toBeInTheDocument();
    expect(screen.getByText(inlineEta)).toHaveClass('font-mono');
    expect(screen.getByText(footerEta)).toHaveClass('font-medium');
  });

  it('renders elapsed time without ETA or progress when duration history is absent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);

    render(<MemoryRouter><AgentCard agent={runningAt(30_000)} /></MemoryRouter>);

    expect(screen.getByText('30s')).toBeInTheDocument();
    expect(screen.queryByText(/complete$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/left$/)).not.toBeInTheDocument();
  });

  // Running cards share the app-wide one-second ticker (#12031): N cards cost
  // one timer, and a finished card costs none.
  it('advances the elapsed time of running cards from one shared ticker and none for finished ones', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const intervalSpy = vi.spyOn(window, 'setInterval');

    render(
      <MemoryRouter>
        <AgentCard agent={runningAt(30_000)} />
        <AgentCard agent={{ ...runningAt(45_000), id: 'agent-two' }} />
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );
    expect(screen.getByText('30s')).toBeInTheDocument();
    expect(screen.getByText('45s')).toBeInTheDocument();
    expect(intervalSpy.mock.calls.filter(([, ms]) => ms === 1000)).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('31s')).toBeInTheDocument();
    expect(screen.getByText('46s')).toBeInTheDocument();
    expect(screen.getByText('1h 0m')).toBeInTheDocument();

    intervalSpy.mockRestore();
  });

  // A running agent's panel is fed a sliding buffer, so it must show the newest
  // lines and page backwards; a finished transcript keeps head-first paging
  // (#12028).
  it('windows live output from the tail and finished transcripts from the head', async () => {
    const toolLines = (count) => Array.from({ length: count }, (_, i) => ({ line: `🔧 step ${i}` }));
    const { unmount } = render(
      <MemoryRouter>
        <AgentCard agent={runningAt(30_000)} liveOutput={toolLines(200)} initiallyExpanded />
      </MemoryRouter>
    );
    // The newest line also appears in the card's one-line "last output"
    // preview, hence getAll.
    expect(screen.getAllByText('🔧 step 199').length).toBeGreaterThan(0);
    expect(screen.queryByText('🔧 step 0')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show earlier (120)' })).toBeInTheDocument();
    unmount();

    getCosAgent.mockResolvedValue({ ...agent, output: toolLines(200) });
    render(<MemoryRouter><AgentCard agent={agent} completed initiallyExpanded /></MemoryRouter>);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show full transcript' }));
    expect(await screen.findByText('🔧 step 0')).toBeInTheDocument();
    expect(screen.queryByText('🔧 step 199')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show more (120 remaining)' })).toBeInTheDocument();
  });

  // The run this card is for, and the execution-scoped history that describes it
  // (#8001). Same task type as `durationHistory` above, but four times slower —
  // so a card that fell back to the task-type average would show the wrong ETA.
  const SLOW_RUN = { providerId: 'ollama', model: 'local-coder', effort: 'low' };
  const executionHistory = {
    ...durationHistory,
    _byExecution: { 'user-task|ollama|local-coder|low': { avgDurationMs: 180_000, p80DurationMs: 240_000, completed: 6 } },
    _byExecutionProviderModel: { 'user-task|ollama|local-coder': { avgDurationMs: 180_000, p80DurationMs: 240_000, completed: 6 } },
  };

  it.each([
    ['this provider/model/effort', 120_000, executionHistory, SLOW_RUN, '50% complete', /Based on 6 completed user-task runs on this provider, model and effort \(avg: 3m 0s, est: 4m 0s\)/],
    ['type P80', 30_000, durationHistory, {}, '50% complete', /Based on 8 completed user-task runs across all providers \(avg: 45s, est: 1m 0s\)/],
    ['type average', 60_000, { 'user-task': { avgDurationMs: 60_000, completed: 3 } }, {}, '99% complete', /Based on 3 completed user-task runs across all providers \(avg: 1m 0s, est: 1m 0s\)/],
    // A run whose provider/model IS named still falls back to the task type when
    // the execution history is another model's.
    ['type average for an unlearned model', 30_000, executionHistory, { providerId: 'claude', model: 'opus', effort: 'low' }, '50% complete', /Based on 8 completed user-task runs across all providers \(avg: 45s, est: 1m 0s\)/],
    ['overall P80', 60_000, { _overall: durationHistory._overall }, {}, '50% complete', /Based on 20 completed runs across all tasks \(avg: 1m 30s, est: 2m 0s\)/],
  ])('uses the %s duration bucket', (_label, elapsedMs, durations, metadata, progress, title) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);

    render(
      <MemoryRouter>
        <AgentCard agent={runningAt(elapsedMs, metadata)} durations={durations} />
      </MemoryRouter>
    );

    expect(screen.getByText(progress)).toBeInTheDocument();
    expect(screen.getByTitle(title)).toBeInTheDocument();
  });

  it('preserves duration and completion visibility across running, paused, and completed states', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const runningAgent = runningAt(30_000);
    const { rerender } = render(
      <MemoryRouter><AgentCard agent={runningAgent} durations={durationHistory} /></MemoryRouter>
    );
    expect(screen.getByText('50% complete')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();

    rerender(
      <MemoryRouter><AgentCard agent={{ ...runningAgent, status: 'paused' }} paused durations={durationHistory} /></MemoryRouter>
    );
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: `Agent ${runningAgent.id}` }).className).not.toMatch(/\bopacity-/);
    expect(screen.queryByText(/complete$/)).not.toBeInTheDocument();
    expect(screen.getByText('30s')).toBeInTheDocument();

    rerender(
      <MemoryRouter><AgentCard agent={agent} completed durations={durationHistory} /></MemoryRouter>
    );
    expect(screen.getByText('1h 0m')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: `Agent ${agent.id}` }).className).not.toMatch(/\bopacity-/);
    expect(screen.queryByText(/complete$/)).not.toBeInTheDocument();
    expect(screen.getByTitle((value) => value.includes('2026'))).toBeInTheDocument();
  });

  it('links a local card to its run, run events and task, and a remote or run-less card to none', () => {
    const withRun = { ...agent, metadata: { ...agent.metadata, runId: 'run-9' } };
    const view = render(<MemoryRouter><AgentCard agent={withRun} completed /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Run' })).toHaveAttribute('href', '/cos/runs?run=run-9');
    expect(screen.getByRole('link', { name: 'Events' })).toHaveAttribute('href', '/cos/runs/events?run=run-9');
    expect(screen.getByRole('link', { name: 'Task' })).toHaveAttribute('href', '/cos/tasks?task=task-example');

    view.rerender(<MemoryRouter><AgentCard agent={withRun} completed remote /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Events' })).not.toBeInTheDocument();

    view.rerender(<MemoryRouter><AgentCard agent={agent} completed /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Run' })).not.toBeInTheDocument();
  });

  it('suppresses prompt access for remote cards while preserving the live shell destination', () => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={runningAt(30_000, { executionMode: 'tui', tuiSessionId: 'sess-abcdef123' })}
          remote
        />
      </MemoryRouter>
    );

    expect(screen.queryByRole('button', { name: 'Prompt' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Shell/ })).toHaveAttribute('href', '/shell?session=sess-abcdef123');
  });

  it('keeps effort beside the worktree and PR configuration badges', () => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={{
            ...agent,
            metadata: {
              ...agent.metadata,
              effort: 'medium',
              configUseWorktree: true,
              configOpenPR: true,
            },
          }}
          completed
        />
      </MemoryRouter>
    );

    const effort = screen.getByText('Effort: medium');
    expect(effort).toHaveClass('text-[11px]');
    expect(effort.closest('div')).toHaveTextContent('Worktree');
    expect(effort.closest('div')).toHaveTextContent('PR');
  });

  it('distinguishes a live process, a zombie, and missing process stats', async () => {
    const runningAgent = { ...runningAt(30_000), pid: 4242 };
    getCosAgentStats.mockResolvedValueOnce({ active: true, pid: 4242, state: 'running', cpu: 12.3, memoryMb: 64 });
    const { unmount } = render(<MemoryRouter><AgentCard agent={runningAgent} initiallyExpanded /></MemoryRouter>);
    expect(await screen.findByText('12.3%')).toBeInTheDocument();
    expect(screen.getByText('64MB')).toBeInTheDocument();
    expect(screen.queryByText('ZOMBIE')).not.toBeInTheDocument();
    unmount();

    getCosAgentStats.mockResolvedValueOnce({ active: false, pid: 4242 });
    const zombie = render(<MemoryRouter><AgentCard agent={runningAgent} initiallyExpanded /></MemoryRouter>);
    expect(await screen.findByText('ZOMBIE')).toBeInTheDocument();
    zombie.unmount();

    getCosAgentStats.mockResolvedValueOnce(null);
    render(<MemoryRouter><AgentCard agent={runningAgent} initiallyExpanded /></MemoryRouter>);
    await waitFor(() => expect(getCosAgentStats).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('ZOMBIE')).not.toBeInTheDocument();
    expect(screen.queryByText(/PID 4242/)).not.toBeInTheDocument();
  });
});
