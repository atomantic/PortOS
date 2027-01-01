import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const { getFeatureAgentOutput, mockSocketOn, mockSocketOff } = vi.hoisted(() => {
  return {
    getFeatureAgentOutput: vi.fn(),
    mockSocketOn: vi.fn(),
    mockSocketOff: vi.fn(),
  };
});

vi.mock('../../services/apiAgents.js', () => ({
  getFeatureAgentOutput: (...args) => getFeatureAgentOutput(...args),
}));

vi.mock('../../services/socket', () => ({
  default: {
    on: mockSocketOn,
    off: mockSocketOff,
  },
}));

// OutputTab only needs Link to render an href; the tests mount it without a router.
vi.mock('../../lib/router/index.js', () => ({ Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a> }));

import OutputTab from './OutputTab.jsx';

beforeEach(() => {
  getFeatureAgentOutput.mockReset();
  mockSocketOn.mockReset();
  mockSocketOff.mockReset();
});

describe('OutputTab staleness', () => {
  it('does not let a slow prior agent response overwrite the newer agent selection', async () => {
    // Agent A's fetch resolves late; agent B's fetch resolves fast.
    let resolveA;
    const aPromise = new Promise((res) => { resolveA = res; });
    getFeatureAgentOutput.mockImplementation((agentId) => {
      if (agentId === 'agent-a') return aPromise;
      if (agentId === 'agent-b') return Promise.resolve({ output: 'B output', agentId: 'run-b' });
      return Promise.resolve(null);
    });

    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);

    // Switch to agent B before A's fetch resolves — B's fetch supersedes A's
    // in the request sequence, so A's response is no longer allowed to write.
    rerender(<OutputTab agent={{ id: 'agent-b', currentAgentId: null }} />);
    await act(async () => {});

    expect(screen.getByText(/B output/)).toBeInTheDocument();
    expect(screen.getByText(/run-b/)).toBeInTheDocument();

    // Now the stale agent-A response finally arrives — it must be ignored.
    await act(async () => {
      resolveA({ output: 'A output', agentId: 'run-a' });
      await Promise.resolve();
    });

    expect(screen.getByText(/B output/)).toBeInTheDocument();
    expect(screen.getByText(/run-b/)).toBeInTheDocument();
    expect(screen.queryByText(/A output/)).not.toBeInTheDocument();
  });

  it('drops a refresh-button response that lands after the user switched agents', async () => {
    const aResolvers = [];
    getFeatureAgentOutput.mockImplementation((agentId) => {
      if (agentId === 'agent-a') return new Promise((res) => { aResolvers.push(res); });
      return Promise.resolve({ output: 'B output', agentId: 'run-b' });
    });

    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-a' }} />);
    // Settle the initial load so the refresh button is enabled before clicking.
    await act(async () => {
      aResolvers.shift()({ output: 'initial A', agentId: 'run-a' });
      await Promise.resolve();
    });
    expect(screen.getByText(/initial A/)).toBeInTheDocument();

    // Refresh fires outside the fetch effect, so it is not covered by the
    // effect cleanup — the guard has to key on the current selection.
    await act(async () => { fireEvent.click(screen.getByLabelText('Refresh output')); });

    rerender(<OutputTab agent={{ id: 'agent-b', currentAgentId: null }} />);
    await act(async () => {});
    expect(screen.getByText(/B output/)).toBeInTheDocument();

    await act(async () => {
      aResolvers.forEach((res) => res({ output: 'A output', agentId: 'run-a' }));
      await Promise.resolve();
    });

    expect(screen.queryByText(/A output/)).not.toBeInTheDocument();
    expect(screen.getByText(/B output/)).toBeInTheDocument();
  });

  it('drops an out-of-order response for the same agent when a new run starts', async () => {
    // Same feature agent, two runs — so an agent-id comparison alone would let
    // the slow first response repaint over the newer run's output.
    let resolveFirst;
    const responses = [
      new Promise((res) => { resolveFirst = res; }),
      Promise.resolve({ output: 'run-2 output', agentId: 'run-2' }),
    ];
    getFeatureAgentOutput.mockImplementation(() => responses.shift());

    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    rerender(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-2' }} />);
    await act(async () => {});
    expect(screen.getByText(/run-2 output/)).toBeInTheDocument();

    await act(async () => {
      resolveFirst({ output: 'run-1 output', agentId: 'run-1' });
      await Promise.resolve();
    });

    expect(screen.queryByText(/run-1 output/)).not.toBeInTheDocument();
    expect(screen.getByText(/run-2 output/)).toBeInTheDocument();
  });

  it('clears the prior agent output while the new agent fetch is still in flight', async () => {
    let resolveB;
    getFeatureAgentOutput.mockImplementation((agentId) => {
      if (agentId === 'agent-a') return Promise.resolve({ output: 'A output', agentId: 'run-a' });
      return new Promise((res) => { resolveB = res; });
    });

    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-a' }} />);
    await act(async () => {});
    expect(screen.getByText(/A output/)).toBeInTheDocument();

    rerender(<OutputTab agent={{ id: 'agent-b', currentAgentId: 'run-b' }} />);
    await act(async () => {});
    expect(screen.queryByText(/A output/)).not.toBeInTheDocument();

    await act(async () => { resolveB({ output: 'B output', agentId: 'run-b' }); });
    expect(screen.getByText(/B output/)).toBeInTheDocument();
  });
});

describe('OutputTab live socket output', () => {
  it('appends cos:agent:output frames with matching agentId', async () => {
    getFeatureAgentOutput.mockResolvedValue({ output: 'initial', agentId: 'run-1' });

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    expect(screen.getByRole('link', { name: 'run-1' })).toHaveAttribute('href', '/cos/agents/run-1');
    await act(async () => {});

    expect(screen.getByText(/initial/)).toBeInTheDocument();

    // Get the socket handler that was registered
    const handler = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output')?.[1];
    expect(handler).toBeDefined();

    // Emit a line from the agent
    await act(async () => {
      handler({ agentId: 'run-1', line: 'line 1' });
    });

    expect(screen.getByText(/line 1/).parentElement.textContent).toBe('initial\nline 1\n');

    // Emit another line
    await act(async () => {
      handler({ agentId: 'run-1', line: 'line 2' });
    });

    expect(screen.getByText(/line 1/)).toBeInTheDocument();
    expect(screen.getByText(/line 2/)).toBeInTheDocument();
  });

  it('ignores cos:agent:output frames for other agent ids', async () => {
    getFeatureAgentOutput.mockResolvedValue({ output: 'initial', agentId: 'run-1' });

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});

    const handler = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output')?.[1];

    // Emit a line from a different agent
    await act(async () => {
      handler({ agentId: 'run-2', line: 'other agent output' });
    });

    // Should still only show initial output
    expect(screen.getByText(/initial/)).toBeInTheDocument();
    expect(screen.queryByText(/other agent output/)).not.toBeInTheDocument();
  });

  it('caps output to 500 lines to prevent unbounded growth', async () => {
    getFeatureAgentOutput.mockResolvedValue({ output: '', agentId: 'run-1' });

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});

    const handler = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output')?.[1];

    // Emit 510 lines
    await act(async () => {
      for (let i = 0; i < 510; i++) {
        handler({ agentId: 'run-1', line: `line ${i}` });
      }
    });

    const text = screen.getByText(/line 509/).parentElement.textContent;
    expect(text.split('\n').filter(Boolean)).toHaveLength(500);
    expect(text).not.toMatch(/line 9\n/);
  });

  it('leaves a reader who scrolled back where they are, and follows again at the bottom (#26052)', async () => {
    getFeatureAgentOutput.mockResolvedValue({ output: 'line\n'.repeat(30), agentId: 'run-1' });
    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});
    const handler = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output')?.[1];
    const pane = screen.getAllByText('line')[0].parentElement;
    // The test DOM has no layout: every line is 20px high in a 200px pane.
    Object.defineProperty(pane, 'clientHeight', { value: 200 });
    Object.defineProperty(pane, 'scrollHeight', { get: () => pane.childElementCount * 20 });
    const write = () => act(async () => handler({ agentId: 'run-1', line: 'new' }));
    const scrollTo = (top) => { pane.scrollTop = top; fireEvent.scroll(pane); };

    await write();
    expect(pane.scrollTop).toBe(620);
    scrollTo(100);
    await write();
    expect(pane.scrollTop).toBe(100);
    scrollTo(440);
    await write();
    expect(pane.scrollTop).toBe(660);
  });

  it('unsubscribes from socket when component unmounts', async () => {
    getFeatureAgentOutput.mockResolvedValue({ output: 'test', agentId: 'run-1' });

    const { unmount } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});

    const registerCall = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output');
    expect(registerCall).toBeDefined();
    expect(mockSocketOff).not.toHaveBeenCalled();

    unmount();
    await act(async () => {});

    expect(mockSocketOff).toHaveBeenCalledWith('cos:agent:output', registerCall[1]);
  });
});

describe('OutputTab run transcript', () => {
  // The component only reads `promise` and `resolve`; each test settles its own request.
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };
  // Each render or rerender subscribes again, so the newest registration holds the current run.
  const emitLine = (agentId, line) => {
    const handler = mockSocketOn.mock.calls.filter(call => call[0] === 'cos:agent:output').at(-1)[1];
    act(() => { handler({ agentId, line }); });
  };

  it('clears the previous run transcript when a new run starts, before its snapshot arrives', async () => {
    getFeatureAgentOutput.mockResolvedValueOnce({ output: 'run-1 transcript', agentId: 'run-1' });
    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);
    await act(async () => {});
    expect(screen.getByText(/run-1 transcript/)).toBeInTheDocument();

    getFeatureAgentOutput.mockReturnValueOnce(deferred().promise);
    rerender(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-2' }} />);
    emitLine('run-2', 'run-2 first line');

    expect(screen.getByText(/run-2 first line/)).toBeInTheDocument();
    expect(screen.queryByText(/run-1 transcript/)).not.toBeInTheDocument();
  });

  it('keeps the finished run on screen while its completion snapshot is in flight', async () => {
    getFeatureAgentOutput.mockResolvedValueOnce({ output: 'initial', agentId: 'run-1' });
    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});
    emitLine('run-1', 'final line');

    const completion = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(completion.promise);
    rerender(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);
    expect(screen.getByText(/final line/)).toBeInTheDocument();
    expect(screen.getByText(/initial/)).toBeInTheDocument();

    await act(async () => { completion.resolve({ output: 'initial\nfinal line', agentId: 'run-1' }); });
    expect(screen.getByText(/final line/)).toBeInTheDocument();
  });

  it('does not let an empty first snapshot wipe live lines that already arrived', async () => {
    const first = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(first.promise);
    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    emitLine('run-1', 'live 1');
    emitLine('run-1', 'live 2');

    await act(async () => { first.resolve({ agentId: null, output: '' }); });

    expect(screen.getByText(/live 1/)).toBeInTheDocument();
    expect(screen.getByText(/live 2/)).toBeInTheDocument();
    expect(screen.queryByText(/No output yet/)).not.toBeInTheDocument();
  });

  it('keeps blank live lines so the transcript preserves their height', async () => {
    getFeatureAgentOutput.mockResolvedValueOnce({ output: 'initial', agentId: 'run-1' });
    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    await act(async () => {});

    emitLine('run-1', 'line 1');
    emitLine('run-1', '');
    emitLine('run-1', 'line 2');

    expect(screen.getByText(/line 2/).parentElement.textContent).toBe('initial\nline 1\n\nline 2\n');
  });

  it('appends only the live lines the snapshot does not already contain', async () => {
    const snapshot = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(snapshot.promise);
    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-1' }} />);
    // The snapshot is read on the server after 'a' and 'b' were written, but before 'c' was.
    // The blank live line sits inside the overlap, and the snapshot never carries blank lines.
    emitLine('run-1', 'a');
    emitLine('run-1', '');
    emitLine('run-1', 'b');
    emitLine('run-1', 'c');

    await act(async () => { snapshot.resolve({ agentId: 'run-1', output: 'x\na\nb' }); });

    expect(screen.getByText('c').parentElement.textContent).toBe('x\na\nb\nc\n');
  });

  it('does not let a snapshot for another run replace the current run lines', async () => {
    const snapshot = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(snapshot.promise);
    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-2' }} />);
    emitLine('run-2', 'run-2 line');

    await act(async () => { snapshot.resolve({ agentId: 'run-1', output: 'run-1 transcript' }); });

    expect(screen.getByText(/run-2 line/)).toBeInTheDocument();
    expect(screen.queryByText(/run-1 transcript/)).not.toBeInTheDocument();
  });
});

describe('OutputTab loading, error, and refresh states', () => {
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it('shows a loading spinner for an idle agent while fetching, then No Active Run when empty', async () => {
    const first = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(first.promise);

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);

    expect(screen.getByRole('status')).toHaveTextContent('Loading output');
    expect(screen.queryByText('No Active Run')).not.toBeInTheDocument();

    await act(async () => { first.resolve({ agentId: null, output: '' }); });

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('No Active Run')).toBeInTheDocument();
  });

  it('shows a retryable error for an idle fetch failure and recovers on retry', async () => {
    const first = deferred();
    const retry = deferred();
    getFeatureAgentOutput
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(retry.promise);

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);

    await act(async () => { first.reject(new Error('Network down')); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load output — Network down');
    expect(screen.queryByText('No Active Run')).not.toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByRole('status')).toHaveTextContent('Loading output');

    await act(async () => { retry.resolve({ agentId: 'run-9', output: 'recovered transcript' }); });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/recovered transcript/)).toBeInTheDocument();
  });

  it('disables the refresh button with spinner feedback while manual refresh is pending', async () => {
    const refresh = deferred();
    getFeatureAgentOutput
      .mockResolvedValueOnce({ agentId: 'run-1', output: 'initial line' })
      .mockReturnValueOnce(refresh.promise);

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);
    await act(async () => {});

    const refreshBtn = screen.getByRole('button', { name: 'Refresh output' });
    expect(refreshBtn).toHaveAttribute('type', 'button');
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveAttribute('aria-busy', 'false');
    expect(refreshBtn.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(refreshBtn.querySelector('svg')).not.toHaveClass('animate-spin');

    await act(async () => { fireEvent.click(refreshBtn); });

    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
    expect(refreshBtn.querySelector('svg')).toHaveClass('animate-spin');
    expect(screen.getByText(/initial line/)).toBeInTheDocument();

    await act(async () => { refresh.resolve({ agentId: 'run-1', output: 'initial line\nupdated line' }); });

    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveAttribute('aria-busy', 'false');
    expect(refreshBtn.querySelector('svg')).not.toHaveClass('animate-spin');
    expect(screen.getByText(/updated line/)).toBeInTheDocument();
  });

  it('shows an inline refresh error while preserving visible lines and recovers on retry', async () => {
    const failedRefresh = deferred();
    const retryRefresh = deferred();
    getFeatureAgentOutput
      .mockResolvedValueOnce({ agentId: 'run-1', output: 'existing line' })
      .mockReturnValueOnce(failedRefresh.promise)
      .mockReturnValueOnce(retryRefresh.promise);

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);
    await act(async () => {});
    expect(screen.getByText(/existing line/)).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh output' })); });
    await act(async () => { failedRefresh.reject(new Error('Gateway timeout')); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh output — Gateway timeout');
    expect(screen.getByText(/existing line/)).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await act(async () => { retryRefresh.resolve({ agentId: 'run-1', output: 'existing line\nfresh line' }); });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/fresh line/)).toBeInTheDocument();
  });

  it('keeps the transcript pane visible for live lines when a running agent snapshot fetch fails', async () => {
    const snapshot = deferred();
    getFeatureAgentOutput.mockReturnValueOnce(snapshot.promise);

    render(<OutputTab agent={{ id: 'agent-a', currentAgentId: 'run-live' }} />);
    await act(async () => { snapshot.reject(new Error('Snapshot unavailable')); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh output — Snapshot unavailable');

    const handler = mockSocketOn.mock.calls.find(call => call[0] === 'cos:agent:output')?.[1];
    await act(async () => { handler({ agentId: 'run-live', line: 'streamed live line' }); });

    expect(screen.getByText(/streamed live line/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('ignores stale rejections after switching agents so active loading and error states stay intact', async () => {
    const agentAFetch = deferred();
    const agentBFetch = deferred();
    getFeatureAgentOutput.mockImplementation((agentId) => (
      agentId === 'agent-a' ? agentAFetch.promise : agentBFetch.promise
    ));

    const { rerender } = render(<OutputTab agent={{ id: 'agent-a', currentAgentId: null }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading output');

    rerender(<OutputTab agent={{ id: 'agent-b', currentAgentId: null }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading output');

    // Stale rejection from agent-a must not clear agent-b's loading state or show an error.
    await act(async () => {
      agentAFetch.reject(new Error('Stale A failure'));
      await Promise.resolve();
    });

    expect(screen.getByRole('status')).toHaveTextContent('Loading output');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => {
      agentBFetch.resolve({ agentId: 'run-b', output: 'B output' });
      await Promise.resolve();
    });

    expect(screen.getByText(/B output/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
