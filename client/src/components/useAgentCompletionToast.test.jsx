import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

// Capture the `cos:agent:completed` handler so tests can drive completions.
const handlers = new Map();
const emitted = [];
vi.mock('../services/socket', () => ({
  default: {
    connected: true,
    on: (event, fn) => { handlers.set(event, fn); },
    off: (event, fn) => { if (handlers.get(event) === fn) handlers.delete(event); },
    emit: (event, payload) => { emitted.push([event, payload]); },
  },
}));

const toastSpy = vi.fn();
vi.mock('./ui/Toast', () => ({ default: Object.assign((...a) => toastSpy(...a), { dismiss: vi.fn() }) }));

const getCosAgent = vi.fn();
vi.mock('../services/apiAppShell.js', () => ({ getCosAgent: (...a) => getCosAgent(...a) }));

const { useAgentCompletionToast } = await import('./useAgentCompletionToast.jsx');
const { default: toast } = await import('./ui/Toast');
const { default: AgentCompletionToast } = await import('./AgentCompletionToast.jsx');
const fire = (agent) => handlers.get('cos:agent:completed')?.(agent);
const completed = (overrides = {}) => ({
  id: 'agent-1',
  taskId: 'task-1',
  status: 'completed',
  metadata: { taskType: 'user', taskDescription: 'Do the thing' },
  result: { success: true },
  ...overrides,
});

describe('useAgentCompletionToast', () => {
  beforeEach(() => { handlers.clear(); emitted.length = 0; toastSpy.mockClear(); });
  afterEach(cleanup);

  // The server clears its per-socket subscriber Set on disconnect, so with no
  // sibling cos:* consumer mounted this hook must re-subscribe on its own
  // (#12033) or a completion after the first reconnect toasts nothing.
  it('re-subscribes to cos:* on reconnect with only this hook mounted, and still toasts', () => {
    renderHook(() => useAgentCompletionToast());
    expect(emitted.filter(([e]) => e === 'cos:subscribe')).toHaveLength(1);

    act(() => { handlers.get('connect')?.(); });
    expect(emitted.filter(([e]) => e === 'cos:subscribe')).toHaveLength(2);

    fire(completed());
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('toasts when a manual user task completes', () => {
    renderHook(() => useAgentCompletionToast());
    fire(completed());
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('stays silent for an autonomous scheduled run', () => {
    renderHook(() => useAgentCompletionToast());
    fire(completed({ id: 'agent-2', metadata: { taskType: 'internal', taskDescription: 'claim-issue' } }));
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

describe('AgentCompletionToast', () => {
  beforeEach(() => { toast.dismiss.mockClear(); getCosAgent.mockReset(); });
  afterEach(cleanup);

  it('says a run waiting for GitHub CI is waiting, not failed', () => {
    render(
      <MemoryRouter>
        <AgentCompletionToast t={{ id: 'toast-1' }} agentData={completed({ result: { success: false, awaitingGithubCi: true } })} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Waiting for GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Agent failed')).not.toBeInTheDocument();
  });

  it('shows the task, outcome, run link and output on demand, asks for no rating and closes in one click', async () => {
    getCosAgent.mockResolvedValue({ output: [] });
    render(
      <MemoryRouter>
        <AgentCompletionToast t={{ id: 'toast-1' }} agentData={completed({ result: { success: false } })} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Agent failed')).toBeInTheDocument();
    expect(screen.getByText('Do the thing')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/cos/agents/agent-1');
    expect(screen.queryByRole('button', { name: /helpful/i })).not.toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Show output' })));
    expect(screen.getByText('No output captured')).toBeInTheDocument();
    // An empty transcript is an answer: it must not be read again.
    expect(getCosAgent).toHaveBeenCalledExactlyOnceWith('agent-1', { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });
});
