import { agent, installTestHooks, socket } from './AgentCard.testFixtures.jsx';
import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getCosAgent, getCosAgentStats, getCosAgentPrompt } from '../../../services/apiAgents.js';
import AgentCard from './AgentCard';

installTestHooks();

// End-to-end for #7676: the run record carries its tracker, so a bare `#N` the
// agent wrote in its own sentinel summary is followable from the card. The
// pattern lives in lib/issueRefs.test.js — this pins the WIRING, the half that
// silently regresses when a prop is dropped in a refactor.
it('links a task-summary issue reference at the tracker the run was stamped with', async () => {
  getCosAgent.mockResolvedValue({ ...agent, output: [] });
  render(
    <MemoryRouter>
      <AgentCard
        agent={{ ...agent, metadata: {
          ...agent.metadata,
          taskSummary: 'Closes #7640.',
          repoIssueUrl: 'https://github.com/atomantic/PortOS/issues',
        } }}
        completed
      />
    </MemoryRouter>
  );
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(screen.getByRole('link', { name: '#7640' }))
    .toHaveAttribute('href', 'https://github.com/atomantic/PortOS/issues/7640');
});

it('loads process stats only after opening an active agent with no output', async () => {
  getCosAgentStats.mockResolvedValue({ active: true, pid: 4242, state: 'running', cpu: 12.3, memoryMb: 64 });
  render(<MemoryRouter><AgentCard agent={{ ...agent, status: 'running', completedAt: null, result: null, output: [] }} /></MemoryRouter>);
  expect(getCosAgentStats).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText('12.3%')).toBeInTheDocument();
});

it('loads a clipped summary only when the reader asks for the detail', async () => {
  getCosAgent.mockResolvedValue({ ...agent, metadata: { ...agent.metadata, taskSummary: 'The full summary with its conclusion.' }, output: [] });
  render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, taskSummary: 'The preview', taskSummaryTruncated: true } }} completed /></MemoryRouter>);
  expect(screen.queryByText('The preview')).not.toBeInTheDocument();
  expect(getCosAgent).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText('The full summary with its conclusion.')).toBeInTheDocument();
  expect(screen.queryByText('Summary preview.')).not.toBeInTheDocument();
});

it('refreshes expanded local stats on matching events without polling and reconciles missed events', async () => {
  vi.useFakeTimers();
  const running = { ...agent, status: 'running', completedAt: null, result: null };
  getCosAgentStats.mockResolvedValue({ active: true, cpu: 12.3, memoryMb: 64 });
  const view = render(<MemoryRouter><AgentCard agent={running} initiallyExpanded /></MemoryRouter>);
  await act(async () => {});
  expect(screen.getByText('12.3%')).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(getCosAgentStats).toHaveBeenCalledTimes(1);
  await act(async () => socket.receive('cos:agent:output', { agentId: 'another-agent' }));
  expect(getCosAgentStats).toHaveBeenCalledTimes(1);
  getCosAgentStats.mockResolvedValue({ active: true, cpu: 24.6, memoryMb: 128 });
  await act(async () => socket.receive('cos:agent:output', { agentId: agent.id }));
  expect(screen.getByText('24.6%')).toBeInTheDocument();
  await act(async () => socket.receive('cos:agent:updated', { id: agent.id }));
  expect(getCosAgentStats).toHaveBeenCalledTimes(3);
  await act(async () => socket.receive('connect'));
  expect(getCosAgentStats).toHaveBeenCalledTimes(4);
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(getCosAgentStats).toHaveBeenCalledTimes(5);
  view.unmount();
  await act(async () => socket.receive('connect'));
  await act(async () => socket.receive('cos:agent:output', { agentId: agent.id }));
  expect(getCosAgentStats).toHaveBeenCalledTimes(5);
  getCosAgentStats.mockImplementation(() => new Promise(() => {}));
});

it.each([{ remote: true }, { completed: true }, { paused: true }])('does not read stats for an ineligible expanded card %j', async props => {
  render(<MemoryRouter><AgentCard agent={agent} initiallyExpanded {...props} /></MemoryRouter>);
  await act(async () => socket.receive('cos:agent:output', { agentId: agent.id }));
  await act(async () => socket.receive('connect'));
  expect(getCosAgentStats).not.toHaveBeenCalled();
});

it('drops an outstanding stats response when collapsed and reads afresh on reopening', async () => {
  let resolveStats;
  getCosAgentStats.mockReturnValueOnce(new Promise(resolve => { resolveStats = resolve; }));
  const running = { ...agent, status: 'running', completedAt: null, result: null };
  render(<MemoryRouter><AgentCard agent={running} initiallyExpanded /></MemoryRouter>);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Hide', exact: true }));
  await act(async () => resolveStats({ active: true, cpu: 99.9 }));
  await act(async () => socket.receive('cos:agent:output', { agentId: agent.id }));
  expect(getCosAgentStats).toHaveBeenCalledTimes(1);
  getCosAgentStats.mockResolvedValueOnce({ active: true, cpu: 11.1 });
  fireEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText('11.1%')).toBeInTheDocument();
  expect(screen.queryByText('99.9%')).not.toBeInTheDocument();
  getCosAgentStats.mockRejectedValueOnce(new Error('Temporary failure'));
  await act(async () => socket.receive('cos:agent:updated', { id: agent.id }));
  expect(screen.getByText('11.1%')).toBeInTheDocument();
});

it.each([false, true])('keeps a completed summary behind Show and its duplicate transcript behind a separate disclosure (remote=%s)', async (remote) => {
  const summary = 'Completed the example task.';
  const record = { ...agent, metadata: { ...agent.metadata, taskSummary: summary }, output: [{ type: 'stdout', line: summary }] };
  getCosAgent.mockResolvedValue(record);
  render(<MemoryRouter><AgentCard agent={record} completed remote={remote} /></MemoryRouter>);
  expect(screen.queryByText(summary)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText(summary)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  expect(screen.getAllByText(summary)).toHaveLength(2);
  await userEvent.click(screen.getByRole('button', { name: 'Hide full transcript' }));
  expect(screen.getAllByText(summary)).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'Hide', exact: true }));
  expect(screen.queryByText(summary)).not.toBeInTheDocument();
});

it('retries a clipped summary after the expanded detail request fails', async () => {
  getCosAgent.mockRejectedValueOnce(new Error('Temporary failure'))
    .mockResolvedValueOnce({ ...agent, metadata: { ...agent.metadata, taskSummary: 'Recovered full summary.' }, output: [] });
  render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, taskSummary: 'Clipped preview', taskSummaryTruncated: true } }} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  const retry = await screen.findByRole('button', { name: 'Load full summary' });
  await waitFor(() => expect(retry).toBeEnabled());
  await userEvent.click(retry);
  expect(await screen.findByText('Recovered full summary.')).toBeInTheDocument();
  expect(getCosAgent).toHaveBeenCalledTimes(2);
});

it('preserves the transcript disclosure and fetched output when the card is reopened', async () => {
  getCosAgent.mockResolvedValueOnce({
    ...agent,
    output: [{ type: 'stdout', line: 'Cached transcript line' }],
  });
  render(<MemoryRouter><AgentCard agent={agent} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  expect(await screen.findByText('Cached transcript line')).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Hide', exact: true }));
  expect(screen.queryByText('Cached transcript line')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(screen.getByRole('button', { name: 'Hide full transcript' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('Cached transcript line')).toBeInTheDocument();
  expect(getCosAgent).toHaveBeenCalledTimes(1);
});

it('lazily loads the prompt and keeps it available when the drawer reopens', async () => {
  getCosAgentPrompt.mockResolvedValueOnce({ prompt: 'Original spawn prompt' });
  render(<MemoryRouter><AgentCard agent={agent} completed /></MemoryRouter>);
  expect(getCosAgentPrompt).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole('button', { name: 'Prompt', exact: true }));
  expect(await screen.findByText('Original spawn prompt')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Close prompt viewer' }));
  expect(screen.queryByRole('dialog', { name: 'Agent prompt' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Prompt', exact: true }));
  expect(await screen.findByText('Original spawn prompt')).toBeInTheDocument();
  expect(getCosAgentPrompt).toHaveBeenCalledExactlyOnceWith(agent.id, { silent: true });
});

it('keeps a dangerous scan report visible while the summary is collapsed', () => {
  render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: {
    ...agent.metadata, taskSummary: 'Example scan summary',
    malwareScan: { verdict: 'DANGEROUS', reportUrl: '/example-report' },
  } }} completed /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'View scan report (DANGEROUS)' })).toHaveAttribute('href', '/example-report');
  expect(screen.queryByText('Example scan summary')).not.toBeInTheDocument();
});

it('loads prior pipeline stage output through the full transcript disclosure', async () => {
  const record = { ...agent, metadata: { ...agent.metadata, taskSummary: 'Pipeline complete', pipeline: {
    stages: [{ name: 'Plan' }, { name: 'Implement' }], currentStage: 1,
    stageResults: [{ stage: 0, agentId: 'prior-stage', success: true }],
  } }, output: [{ line: 'Implementation transcript' }] };
  getCosAgent.mockImplementation(async id => id === 'prior-stage'
    ? { output: [{ line: 'Prior planning transcript' }] } : record);
  render(<MemoryRouter><AgentCard agent={record} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  expect(await screen.findByText('Implementation transcript')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Plan/ }));
  expect(await screen.findByText('Prior planning transcript')).toBeInTheDocument();
});

// History rows carry no `output`, so a failed transcript read used to cache an
// empty transcript: the card claimed "No output captured" and never re-read.
it('shows a retryable error when the full transcript read fails', async () => {
  const completedAgent = { ...agent, metadata: { ...agent.metadata, taskSummary: 'Done' } };
  getCosAgent.mockRejectedValueOnce(new Error('Server unavailable'))
    .mockResolvedValueOnce({ ...completedAgent, output: [{ line: 'Recovered transcript' }] });
  render(<MemoryRouter><AgentCard agent={completedAgent} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  expect(await screen.findByText(/Could not load the transcript — Server unavailable/)).toBeInTheDocument();
  expect(screen.queryByText('No output captured')).not.toBeInTheDocument();
  expect(getCosAgent).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Recovered transcript')).toBeInTheDocument();
  expect(getCosAgent).toHaveBeenCalledTimes(2);
});

it('shows a retryable error when a prior pipeline stage read fails', async () => {
  const record = { ...agent, metadata: { ...agent.metadata, taskSummary: 'Pipeline complete', pipeline: {
    stages: [{ name: 'Plan' }, { name: 'Implement' }], currentStage: 1,
    stageResults: [{ stage: 0, agentId: 'prior-stage', success: true }],
  } }, output: [{ line: 'Implementation transcript' }] };
  let stageReads = 0;
  getCosAgent.mockImplementation(async id => {
    if (id !== 'prior-stage') return record;
    stageReads += 1;
    if (stageReads === 1) throw new Error('Stage read failed');
    return { output: [{ line: 'Prior planning transcript' }] };
  });
  render(<MemoryRouter><AgentCard agent={record} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  await userEvent.click(await screen.findByRole('button', { name: /Plan/ }));
  expect(await screen.findByText(/Could not load this stage's output — Stage read failed/)).toBeInTheDocument();
  expect(screen.queryByText('No output captured for this stage')).not.toBeInTheDocument();
  expect(stageReads).toBe(1);
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Prior planning transcript')).toBeInTheDocument();
  expect(stageReads).toBe(2);
});

it('retries a failed stage while another stage read is still in flight', async () => {
  const record = { ...agent, metadata: { ...agent.metadata, taskSummary: 'Pipeline complete', pipeline: {
    stages: [{ name: 'Plan' }, { name: 'Research' }, { name: 'Implement' }], currentStage: 2,
    stageResults: [{ stage: 0, agentId: 'plan-stage', success: true }, { stage: 1, agentId: 'research-stage', success: true }],
  } }, output: [{ line: 'Implementation transcript' }] };
  let planReads = 0;
  getCosAgent.mockImplementation(id => {
    if (id === 'research-stage') return new Promise(() => {});
    if (id !== 'plan-stage') return Promise.resolve(record);
    planReads += 1;
    return planReads === 1 ? Promise.reject(new Error('Stage read failed')) : Promise.resolve({ output: [{ line: 'Plan transcript' }] });
  });
  render(<MemoryRouter><AgentCard agent={record} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  await userEvent.click(await screen.findByRole('button', { name: /Plan/ }));
  expect(await screen.findByText(/Could not load this stage's output/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Research/ }));
  expect(await screen.findByRole('status', { name: 'Loading stage output' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Plan/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Plan transcript')).toBeInTheDocument();
  expect(planReads).toBe(2);
});

it('keeps the runner transcript separate when no completion summary was saved', async () => {
  const completedAgent = { ...agent, metadata: {}, output: [{ line: 'exec: example tool output' }] };
  getCosAgent.mockResolvedValue(completedAgent);
  render(<MemoryRouter><AgentCard agent={completedAgent} completed /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText('No completion summary was saved. The runner transcript is available separately.')).toBeInTheDocument();
  expect(screen.queryByText('exec: example tool output')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show full transcript' }));
  expect(screen.getByText('exec: example tool output')).toBeInTheDocument();
});
