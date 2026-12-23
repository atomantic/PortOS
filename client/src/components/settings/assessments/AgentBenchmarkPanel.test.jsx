import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AgentBenchmarkPanel from './AgentBenchmarkPanel';

const { cancelOpenCodeAgentBenchmark, getCodingTrials, getMtplxServerStatus, getOpenCodeAgentBenchmarkStatus, listeners, runOpenCodeAgentBenchmark } = vi.hoisted(() => ({
  listeners: new Map(),
  getOpenCodeAgentBenchmarkStatus: vi.fn(),
  cancelOpenCodeAgentBenchmark: vi.fn(),
  getCodingTrials: vi.fn(),
  getMtplxServerStatus: vi.fn(),
  runOpenCodeAgentBenchmark: vi.fn(),
}));

vi.mock('../../../services/apiLocalLlm.js', () => ({
  cancelOpenCodeAgentBenchmark, getCodingTrials, getMtplxServerStatus, getOpenCodeAgentBenchmarkStatus, runOpenCodeAgentBenchmark,
}));
vi.mock('../../../services/socket', () => ({
  default: { on: (event, handler) => listeners.set(event, handler), off: (event) => listeners.delete(event), emit: vi.fn() },
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const candidates = [
  { id: 'ollama', runtime: 'ollama', harness: 'opencode', model: 'example-coder:30b', effort: null, label: 'Example OpenCode' },
  { id: 'claude-ollama', runtime: 'ollama', harness: 'claude', model: 'example-coder:30b', effort: 'low', label: 'Example Claude' },
];
const renderPanel = () => render(<MemoryRouter><AgentBenchmarkPanel active /></MemoryRouter>);
const card = (name) => screen.findByRole('article', { name }).then(within);

describe('AgentBenchmarkPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    getCodingTrials.mockReset().mockResolvedValue({ candidates });
    getMtplxServerStatus.mockReset().mockResolvedValue({ supported: true, cachedModelRows: [], cacheError: null });
    getOpenCodeAgentBenchmarkStatus.mockReset().mockResolvedValue({ active: null, lastResult: null });
    runOpenCodeAgentBenchmark.mockReset();
    cancelOpenCodeAgentBenchmark.mockReset();
  });

  it('offers the coding-trial presets and the complete MTPLX checkpoints, and nothing else', async () => {
    getMtplxServerStatus.mockResolvedValue({
      cachedModelRows: [{ repo: 'example/Whole-MTP', valid: true }, { repo: 'example/partial', valid: false }], cacheError: null,
    });
    renderPanel();
    await screen.findByText('example/Whole-MTP');
    expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual([
      'example-coder:30b, Ollama · OpenCode · default effort',
      'example-coder:30b, Ollama · Claude Code · low effort',
      'example/Whole-MTP, MTPLX · OpenCode · loads this checkpoint first',
    ]);
  });

  it('points to Runtimes when no coding preset is ready', async () => {
    getCodingTrials.mockResolvedValue({ candidates: [] });
    renderPanel();
    expect(await screen.findByRole('link', { name: 'Runtimes' })).toHaveAttribute('href', '/models/llms-runtimes');
    expect(screen.queryByRole('button', { name: 'Run task check' })).not.toBeInTheDocument();
  });

  it('keeps each result, its date and the fastest check after the page is reopened', async () => {
    runOpenCodeAgentBenchmark
      .mockResolvedValueOnce({ completed: true, elapsedMs: 9000 })
      .mockResolvedValueOnce({ completed: true, elapsedMs: 4000 });
    renderPanel();
    fireEvent.click((await card(/OpenCode/)).getByRole('button', { name: 'Run task check' }));
    await screen.findByText('Completed in 9s');
    fireEvent.click((await card(/Claude Code/)).getByRole('button', { name: 'Run task check' }));
    await screen.findByText('Completed in 4s');

    cleanup();
    renderPanel();
    expect((await card(/OpenCode/)).getByText('Completed in 9s')).toBeInTheDocument();
    expect(screen.getByText(/Fastest completed check/)).toHaveTextContent('Claude Code · low effort) in 4s');
    expect(screen.getAllByText(new RegExp(String(new Date().getFullYear())))).toHaveLength(3);
  });

  it('keeps the result of a check that ends after the page is left', async () => {
    const { promise, resolve: finish } = Promise.withResolvers();
    runOpenCodeAgentBenchmark.mockReturnValue(promise);
    renderPanel();
    fireEvent.click((await card(/OpenCode/)).getByRole('button', { name: 'Run task check' }));
    await screen.findByRole('button', { name: 'Running…' });
    cleanup();
    finish({ completed: false, error: 'The model stopped early' });
    await waitFor(() => expect(localStorage.length).toBe(1));
    renderPanel();
    expect(await screen.findByText('The model stopped early')).toBeInTheDocument();
  });

  it('shows a check that an earlier visit started, lets the user cancel it and shows how it ends', async () => {
    const target = { backend: 'ollama', modelId: 'example-coder:30b' };
    getOpenCodeAgentBenchmarkStatus.mockResolvedValue({ active: { ...target, cancelling: false }, lastResult: null });
    cancelOpenCodeAgentBenchmark.mockResolvedValue({ cancelled: true });
    renderPanel();
    const first = await card(/OpenCode/);
    fireEvent.click(await first.findByRole('button', { name: 'Cancel task check' }));
    await waitFor(() => expect(cancelOpenCodeAgentBenchmark).toHaveBeenCalledOnce());
    expect(first.getByRole('button', { name: 'Running…' })).toBeDisabled();
    expect((await card(/Claude Code/)).getByRole('button', { name: 'Run task check' })).toBeDisabled();

    act(() => listeners.get('localLlm:agent-benchmark:changed')({
      active: null, lastResult: { ...target, completed: true, elapsedMs: 9000, toolCalls: null, error: null, measuredAt: Date.now() },
    }));
    expect(first.getByText('Completed in 9s')).toBeInTheDocument();
    expect(first.getByRole('button', { name: 'Run task check' })).toBeEnabled();
  });

  it('cancels the active check, blocks its siblings meanwhile and keeps the previous result', async () => {
    runOpenCodeAgentBenchmark.mockResolvedValueOnce({ completed: true, elapsedMs: 42000 });
    const { promise: run, resolve: finish } = Promise.withResolvers();
    runOpenCodeAgentBenchmark.mockReturnValueOnce(run);
    cancelOpenCodeAgentBenchmark.mockImplementationOnce(async () => {
      finish({ cancelled: true, completed: false });
      return { cancelled: true };
    });

    renderPanel();
    const first = await card(/OpenCode/);
    fireEvent.click(first.getByRole('button', { name: 'Run task check' }));
    await screen.findByText('Completed in 42s');
    fireEvent.click(first.getByRole('button', { name: 'Run task check' }));
    const cancel = await screen.findByRole('button', { name: 'Cancel task check' });
    expect((await card(/Claude Code/)).getByRole('button', { name: 'Run task check' })).toBeDisabled();
    fireEvent.click(cancel);

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel task check' })).not.toBeInTheDocument());
    expect(screen.getByText('Completed in 42s')).toBeInTheDocument();
    expect(first.getByRole('button', { name: 'Run task check' })).toBeEnabled();
  });
});
