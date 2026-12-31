import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getApps: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
  getProviders: vi.fn(),
  previewRunContinuation: vi.fn(),
  previewRunPrompt: vi.fn(),
  processScreenshotUploads: vi.fn(),
  getAllowedCommands: vi.fn(),
  createRun: vi.fn(),
  stopRun: vi.fn(),
  executeCommand: vi.fn(),
  stopCommand: vi.fn(),
}));

vi.mock('../services/apiApps.js', () => ({ getApps: api.getApps }));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: api.getSettings }));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({ ...(await importOriginal()), getProviders: api.getProviders }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider: api.getActiveProvider }));
vi.mock('../services/apiCommands.js', () => ({
  getAllowedCommands: api.getAllowedCommands,
  executeCommand: api.executeCommand,
  stopCommand: api.stopCommand,
}));
vi.mock('../services/apiRuns.js', () => ({ createRun: api.createRun, stopRun: api.stopRun, previewRunContinuation: api.previewRunContinuation, previewRunPrompt: api.previewRunPrompt }));
vi.mock('../services/apiMedia', () => ({ processScreenshotUploads: api.processScreenshotUploads }));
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
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));

    const { unmount } = render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Check status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(api.createRun).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'llm',
      model: 'model-a',
      effort: 'high',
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

describe('RunnerPage resume (#22995)', () => {
  const PROVIDERS = [
    { id: 'run-provider', name: 'Run Provider', type: 'cli', enabled: true, models: ['old-model', 'other-model'], defaultModel: 'old-model' },
    { id: 'llm', name: 'Example LLM', type: 'api', enabled: true, models: ['model-a'], defaultModel: 'model-a' },
  ];
  const preview = ({ overLimit = false, instructions = '' } = {}) => {
    const parts = [
      { id: 'previous-prompt', label: 'Previous prompt', text: 'Build the widget', chars: 16 },
      { id: 'previous-output', label: 'Previous output', text: 'full previous output', chars: 20 },
      { id: 'error', label: 'Error', text: 'Tool exited 1', chars: 13 },
      { id: 'instructions', label: 'New instructions', text: instructions, chars: instructions.length },
    ];
    const prompt = `RESUMING FAILED RUN:\n\n${parts.map(p => p.text).join('\n\n')}`;
    return { prompt, chars: prompt.length, parts, overLimit, limit: overLimit ? { maxChars: 40, model: 'old-model' } : null };
  };
  const renderResume = () => render(
    <MemoryRouter initialEntries={[{ pathname: '/devtools/runner', state: { continueFrom: {
      runId: 'run-failed', providerId: 'run-provider', providerName: 'Run Provider', model: 'old-model', success: false,
    } } }]}>
      <RunnerPage />
    </MemoryRouter>
  );

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    api.getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
    api.getProviders.mockResolvedValue({ providers: PROVIDERS, activeProvider: 'llm' });
    api.previewRunContinuation.mockImplementation(async (_id, body) => preview({ instructions: body.prompt }));
  });

  it('runs on the resumed run\'s provider and model, shows each addition with its count, and sends only the run reference', async () => {
    renderResume();
    const chip = await screen.findByTestId('continuation-runs-on');
    await waitFor(() => expect(chip).toHaveTextContent('Run Provider · old-model'));
    expect(screen.queryByRole('button', { name: /Default model:/ })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: '+ Previous output (20 characters)' }));
    expect(screen.getByText('full previous output')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByRole('button', { name: 'Copy full prompt' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Retry it' } });
    // Until the preview for the new instructions lands, the old one is gone and Run waits.
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Show full prompt' })).not.toBeInTheDocument();
    await waitFor(() => expect(api.previewRunContinuation).toHaveBeenLastCalledWith(
      'run-failed', { prompt: 'Retry it', providerId: 'run-provider', model: 'old-model' }, { silent: true },
    ));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled());
    api.createRun.mockResolvedValueOnce({ runId: 'run-new' });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(api.createRun).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'run-provider', model: 'old-model', prompt: 'Retry it', continueFromRunId: 'run-failed',
    }), { silent: true }));
  });

  it('updates the chip and the preview when the selection changes', async () => {
    renderResume();
    const chip = await screen.findByTestId('continuation-runs-on');
    await waitFor(() => expect(chip).toHaveTextContent('Run Provider · old-model'));
    await screen.findByRole('option', { name: /other-model/ });
    fireEvent.change(screen.getByLabelText('Resume model'), { target: { value: 'other-model' } });
    expect(chip).toHaveTextContent('Run Provider · other-model');
    await waitFor(() => expect(api.previewRunContinuation).toHaveBeenLastCalledWith(
      'run-failed', expect.objectContaining({ providerId: 'run-provider', model: 'other-model' }), { silent: true },
    ));
  });

  it('refuses to run an over-limit continuation and states the count and limit', async () => {
    api.previewRunContinuation.mockImplementation(async (_id, body) => preview({ overLimit: true, instructions: body.prompt }));
    renderResume();
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Retry it' } });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/is \d+ characters, over the limit of 40 characters for old-model/);
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
  });

  it('hides the resume banner in Shell Command mode and restores it in AI Assistant mode', async () => {
    renderResume();
    expect(await screen.findByTestId('continuation-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Shell Command' }));
    expect(screen.queryByTestId('continuation-banner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'AI Assistant' }));
    expect(screen.getByTestId('continuation-banner')).toBeInTheDocument();
  });
});

describe('RunnerPage run state, mode toggle, and allowed commands (#26998)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    api.getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
  });

  it('shows a disabled loading option in Workspace select while apps are loading', async () => {
    let resolveApps;
    api.getApps.mockReturnValueOnce(new Promise((resolve) => { resolveApps = resolve; }));

    render(<MemoryRouter><RunnerPage /></MemoryRouter>);

    const select = screen.getByLabelText('Workspace');
    const loadingOption = within(select).getByRole('option', { name: 'Loading workspaces…' });
    expect(loadingOption).toBeDisabled();
    expect(select).toHaveValue('');

    resolveApps([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    await waitFor(() => {
      expect(within(select).queryByRole('option', { name: 'Loading workspaces…' })).not.toBeInTheDocument();
    });
    expect(within(select).getByRole('option', { name: 'My App' })).toBeInTheDocument();
  });

  it('shows running status in Output and disables mode switching mid-run in AI and Shell Command modes', async () => {
    api.createRun.mockResolvedValueOnce({ runId: 'run-active' });
    api.executeCommand.mockResolvedValueOnce({ commandId: 'cmd-active' });

    const { unmount } = render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    await screen.findByLabelText('Workspace');

    const aiBtn = screen.getByRole('button', { name: 'AI Assistant' });
    const cmdBtn = screen.getByRole('button', { name: 'Shell Command' });
    expect(aiBtn).toHaveAttribute('aria-pressed', 'true');
    expect(cmdBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByLabelText('AI prompt')).toHaveClass('text-base', 'sm:text-sm');

    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Run diagnostics' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    const aiStatus = await screen.findByRole('status');
    expect(aiStatus).toHaveTextContent('Running AI task…');
    expect(screen.queryByText('Output will appear here...')).not.toBeInTheDocument();
    expect(aiBtn).toBeDisabled();
    expect(cmdBtn).toBeDisabled();

    fireEvent.click(cmdBtn);
    expect(aiBtn).toHaveAttribute('aria-pressed', 'true');
    expect(cmdBtn).toHaveAttribute('aria-pressed', 'false');
    unmount();

    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    await screen.findByLabelText('Workspace');

    const aiBtn2 = screen.getByRole('button', { name: 'AI Assistant' });
    const cmdBtn2 = screen.getByRole('button', { name: 'Shell Command' });
    fireEvent.click(cmdBtn2);
    expect(aiBtn2).toHaveAttribute('aria-pressed', 'false');
    expect(cmdBtn2).toHaveAttribute('aria-pressed', 'true');

    const cmdInput = screen.getByLabelText('Command to run');
    expect(cmdInput).toHaveClass('text-base', 'sm:text-sm');
    fireEvent.change(cmdInput, { target: { value: 'git status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    const cmdStatus = await screen.findByRole('status');
    expect(cmdStatus).toHaveTextContent('Running command…');
    expect(screen.queryByText('Output will appear here...')).not.toBeInTheDocument();
    expect(aiBtn2).toBeDisabled();
    expect(cmdBtn2).toBeDisabled();

    fireEvent.click(aiBtn2);
    expect(cmdBtn2).toHaveAttribute('aria-pressed', 'true');
  });

  it('expands and collapses allowed commands beyond the first 10 entries inline', async () => {
    const commands = Array.from({ length: 12 }, (_, i) => `cmd-${i + 1}`);
    api.getAllowedCommands.mockResolvedValue(commands);

    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Shell Command' }));

    const expandBtn = await screen.findByRole('button', { name: '+2 more' });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/Allowed: cmd-1,.*cmd-10/)).toBeInTheDocument();
    expect(screen.queryByText(/cmd-11/)).not.toBeInTheDocument();

    fireEvent.click(expandBtn);
    const collapseBtn = screen.getByRole('button', { name: 'Show fewer' });
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/cmd-11, cmd-12/)).toBeInTheDocument();

    fireEvent.click(collapseBtn);
    expect(screen.getByRole('button', { name: '+2 more' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/cmd-11/)).not.toBeInTheDocument();
  });
});

describe('RunnerPage screenshot prompt addition (#28076)', () => {
  const typed = (text) => ({ id: 'instructions', label: 'New instructions', text, chars: text.length });
  const block = 'Screenshots (image files that are part of this request):\n- `/srv/shots/grab.png`';
  const addScreenshot = async () => {
    render(<MemoryRouter><RunnerPage /></MemoryRouter>);
    await screen.findByLabelText('Workspace');
    fireEvent.change(screen.getByLabelText('AI prompt'), { target: { value: 'Describe it' } });
    fireEvent.change(screen.getByLabelText('Add screenshots'), { target: { files: [new File(['x'], 'grab.png', { type: 'image/png' })] } });
  };

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    api.getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    api.getApps.mockResolvedValue([{ id: 'app-1', name: 'My App', repoPath: '/test' }]);
    api.getAllowedCommands.mockResolvedValue([]);
    api.processScreenshotUploads.mockImplementation(async (_files, { onSuccess }) => onSuccess({ id: 's1', filename: 'grab.png', path: '/api/screenshots/grab.png', preview: 'data:,' }));
  });

  it('shows the server\'s addition before the run, and removes it with the screenshot', async () => {
    api.previewRunPrompt.mockImplementation(async ({ prompt }) => {
      const sent = `${prompt}\n\n${block}`;
      return { prompt: sent, chars: sent.length, limit: null, overLimit: false, parts: [typed(prompt), { id: 'screenshots', label: 'Screenshots', text: block, chars: block.length }] };
    });
    await addScreenshot();

    fireEvent.click(await screen.findByRole('button', { name: `+ Screenshots (${block.length} characters)` }));
    expect(screen.getByRole('button', { name: 'Show full prompt' })).toBeInTheDocument();
    expect(screen.getAllByText(/\/srv\/shots\/grab\.png/).length).toBeGreaterThan(0);
    expect(api.previewRunPrompt).toHaveBeenLastCalledWith({ prompt: 'Describe it', screenshots: ['/api/screenshots/grab.png'] }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Remove screenshot' }));
    expect(screen.queryByRole('button', { name: /\+ Screenshots/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show full prompt' })).not.toBeInTheDocument();
  });

  it('shows nothing when the server adds nothing (API provider)', async () => {
    api.previewRunPrompt.mockImplementation(async ({ prompt }) => ({ prompt, chars: prompt.length, limit: null, overLimit: false, parts: [typed(prompt)] }));
    await addScreenshot();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled());
    expect(api.previewRunPrompt).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Show full prompt' })).not.toBeInTheDocument();
  });

  it('reports a failed preview with a retry and leaves Run available', async () => {
    api.previewRunPrompt.mockRejectedValue(new Error('preview offline'));
    await addScreenshot();
    expect(await screen.findByRole('alert')).toHaveTextContent('preview offline');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled();
  });
});
