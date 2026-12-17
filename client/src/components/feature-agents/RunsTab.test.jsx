import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFeatureAgentRuns } from '../../services/apiAgents.js';
import socket from '../../services/socket';
import RunsTab from './RunsTab.jsx';

vi.mock('../../services/apiAgents.js', () => ({ getFeatureAgentRuns: vi.fn() }));
const socketStub = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(handler); },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.forEach(handler => handler(payload)),
  };
});
vi.mock('../../services/socket', () => ({ default: socketStub }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a> }));

beforeEach(() => {
  getFeatureAgentRuns.mockReset();
});

describe('feature agent RunsTab', () => {
  it('offers a silent retry after a failure and shows empty only after success', async () => {
    getFeatureAgentRuns.mockRejectedValueOnce(new Error('Read failed')).mockResolvedValueOnce([]);
    render(<RunsTab agent={{ id: 'first' }} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load runs');
    expect(screen.queryByText('No Runs Yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('No Runs Yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getFeatureAgentRuns.mock.calls).toEqual([
      ['first', 50, { silent: true }],
      ['first', 50, { silent: true }],
    ]);
  });

  it('clears expanded rows on agent switches and ignores a superseded read', async () => {
    const pending = Promise.withResolvers();
    getFeatureAgentRuns
      .mockResolvedValueOnce([{ id: 'r1', summary: 'First run', branchName: 'First details' }])
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([{ id: 'r3', summary: 'Third run', branchName: 'Third details' }]);
    const { rerender } = render(<RunsTab agent={{ id: 'first' }} />);
    fireEvent.click(await screen.findByRole('button', { name: /First run/ }));
    expect(screen.getByText('First details')).toBeInTheDocument();

    rerender(<RunsTab agent={{ id: 'second' }} />);
    expect(screen.queryByText('First run')).not.toBeInTheDocument();
    expect(screen.queryByText('First details')).not.toBeInTheDocument();
    await waitFor(() => expect(getFeatureAgentRuns).toHaveBeenCalledWith('second', 50, { silent: true }));

    rerender(<RunsTab agent={{ id: 'third' }} />);
    const thirdRun = await screen.findByRole('button', { name: /Third run/ });
    expect(screen.queryByText('Third details')).not.toBeInTheDocument();
    await act(async () => pending.resolve([{ id: 'r2', summary: 'Second run' }]));
    expect(screen.queryByText('Second run')).not.toBeInTheDocument();
    fireEvent.click(thirdRun);
    expect(screen.getByText('Third details')).toBeInTheDocument();
  });

  it('re-reads on this agent\'s run-complete event only and keeps the list when the re-read fails', async () => {
    getFeatureAgentRuns.mockResolvedValueOnce([{ id: 'r1', summary: 'First run', branchName: 'First details' }]);
    render(<RunsTab agent={{ id: 'first' }} />);
    expect(await screen.findByRole('button', { name: /First run/ })).toBeInTheDocument();

    await act(async () => socket.receive('cos:feature-agent:run-complete', { id: 'other', runId: 'x' }));
    expect(getFeatureAgentRuns).toHaveBeenCalledTimes(1);

    getFeatureAgentRuns.mockResolvedValueOnce([{ id: 'r2', summary: 'Second run', branchName: 'Second details' }, { id: 'r1', summary: 'First run', branchName: 'First details' }]);
    await act(async () => socket.receive('cos:feature-agent:run-complete', { id: 'first', runId: 'r2' }));
    expect(await screen.findByRole('button', { name: /Second run/ })).toBeInTheDocument();
    expect(getFeatureAgentRuns).toHaveBeenCalledTimes(2);

    // An expanded row stays on its own run when a newer run lands above it.
    fireEvent.click(screen.getByRole('button', { name: /First run/ }));
    getFeatureAgentRuns.mockResolvedValueOnce([
      { id: 'r3', summary: 'Third run', branchName: 'Third details' },
      { id: 'r2', summary: 'Second run', branchName: 'Second details' },
      { id: 'r1', summary: 'First run', branchName: 'First details' },
    ]);
    await act(async () => socket.receive('cos:feature-agent:run-complete', { id: 'first', runId: 'r3' }));
    expect(await screen.findByRole('button', { name: /Third run/ })).toBeInTheDocument();
    expect(screen.getByText('First details')).toBeInTheDocument();
    expect(screen.queryByText('Third details')).not.toBeInTheDocument();

    getFeatureAgentRuns.mockRejectedValueOnce(new Error('Read failed'));
    await act(async () => socket.receive('cos:feature-agent:run-complete', { id: 'first', runId: 'r4' }));
    expect(getFeatureAgentRuns).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('button', { name: /Second run/ })).toBeInTheDocument();
    expect(screen.queryByText('No Runs Yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('links a run to its agent transcript and leaves older runs without a link', async () => {
    getFeatureAgentRuns.mockResolvedValueOnce([
      { id: 'r2', summary: 'Opened PR #1 for X', outcome: 'completed', agentId: 'agent-r2' },
      { id: 'r1', summary: 'Feature agent run completed' },
    ]);
    render(<RunsTab agent={{ id: 'first' }} />);
    fireEvent.click(await screen.findByRole('button', { name: /Opened PR #1 for X/ }));
    expect(screen.getByText('Outcome: completed')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View agent transcript' }).getAttribute('href')).toContain('agent-r2');

    fireEvent.click(screen.getByRole('button', { name: /Feature agent run completed/ }));
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });
});
