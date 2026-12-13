import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getApps: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
  getAllowedCommands: vi.fn(),
  createRun: vi.fn(),
  stopRun: vi.fn(),
  executeCommand: vi.fn(),
  stopCommand: vi.fn(),
}));

vi.mock('../services/apiApps.js', () => ({ getApps: api.getApps }));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: api.getSettings }));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider: api.getActiveProvider }));
vi.mock('../services/apiCommands.js', () => ({
  getAllowedCommands: api.getAllowedCommands,
  executeCommand: api.executeCommand,
  stopCommand: api.stopCommand,
}));
vi.mock('../services/apiRuns.js', () => ({ createRun: api.createRun, stopRun: api.stopRun }));
vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));
vi.mock('../hooks/useSocketSubscription', () => ({
  useSocketSubscription: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import { RunnerPage } from './RunnerPage';

describe('RunnerPage list resources (#12171)', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    api.getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  });

  it('shows error row with Retry when workspaces fail to load, and recovers on retry', async () => {
    api.getApps.mockRejectedValueOnce(new Error('apps offline'));
    api.getAllowedCommands.mockResolvedValue(['git status']);

    render(
      <MemoryRouter>
        <RunnerPage />
      </MemoryRouter>
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load workspaces — apps offline');

    api.getApps.mockResolvedValueOnce([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const select = await screen.findByLabelText('Workspace');
    expect(select).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'My App' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows empty option when workspaces list is empty', async () => {
    api.getApps.mockResolvedValue([]);
    api.getAllowedCommands.mockResolvedValue(['git status']);

    render(
      <MemoryRouter>
        <RunnerPage />
      </MemoryRouter>
    );

    const select = await screen.findByLabelText('Workspace');
    expect(within(select).getByRole('option', { name: 'No workspaces found' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows error row with Retry when allowed commands fail to load, and recovers on retry', async () => {
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockRejectedValueOnce(new Error('commands offline'));

    render(
      <MemoryRouter>
        <RunnerPage />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Shell Command' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load allowed commands — commands offline');

    api.getAllowedCommands.mockResolvedValueOnce(['npm test', 'git status']);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Allowed: npm test, git status/)).toBeInTheDocument();
  });

  it('shows empty copy when allowed commands list is empty', async () => {
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <RunnerPage />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Shell Command' }));

    expect(await screen.findByText('No allowed commands configured')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('returns to Run with a notice when Stop is rejected with 404, and reports create failures inline only', async () => {
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
    api.createRun.mockRejectedValueOnce(new Error('create failed'));
    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    await screen.findByLabelText('Workspace');
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Error: create failed')).toBeInTheDocument();
    expect(api.createRun.mock.calls[0][1]).toEqual({ silent: true });

    api.createRun.mockResolvedValueOnce({ runId: 'run-1' });
    api.stopRun.mockRejectedValueOnce(Object.assign(new Error('Run not found'), { status: 404 }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    fireEvent.click(await screen.findByRole('button', { name: /Stop/ }));
    expect(await screen.findByText(/Run was no longer active/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Run' })).toBeInTheDocument();
    expect(api.stopRun).toHaveBeenCalledWith('run-1', { silent: true });
  });

  it('keeps Stop available when stopping fails for a reason other than 404', async () => {
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
    api.createRun.mockResolvedValueOnce({ runId: 'run-2' });
    api.stopRun.mockRejectedValueOnce(Object.assign(new Error('Stop failed'), { status: 500 }));
    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    await screen.findByLabelText('Workspace');
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    fireEvent.click(await screen.findByRole('button', { name: /Stop/ }));
    expect(await screen.findByText(/Stop failed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Stop/ })).toBeInTheDocument();
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
    api.createRun.mockResolvedValue({ runId: 'run-1' });
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: '' }));

    const { unmount } = render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Check status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(api.createRun).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'llm',
      model: 'model-a',
      prompt: 'Check status',
    }), { silent: true }));
    unmount();

    api.createRun.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Auto check' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(api.createRun).toHaveBeenCalledTimes(1));
    expect(api.createRun.mock.calls[0][0]).not.toHaveProperty('providerId');
    expect(api.createRun.mock.calls[0][0]).not.toHaveProperty('model');
  });
});
