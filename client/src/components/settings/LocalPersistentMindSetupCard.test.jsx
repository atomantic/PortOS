import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiLocalLlm.js', () => ({
  getLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
  installLocalLlmBackend: vi.fn(),
  installLocalLlmModel: vi.fn(),
  controlOllamaService: vi.fn(),
}));
vi.mock('../ui/Toast');
const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, handler) => socketHandlers.set(event, handler),
    off: (event) => socketHandlers.delete(event),
    emit: vi.fn(),
  },
}));

import { getLocalPersistentMindSetup, applyLocalPersistentMindSetup, installLocalLlmModel, controlOllamaService } from '../../services/apiLocalLlm.js';
import toast from '../ui/Toast';
import LocalPersistentMindSetupCard from './LocalPersistentMindSetupCard.jsx';

const applicableSetup = {
  applicable: true,
  ready: false,
  recommendation: {
    machine: 'CPU-only host (~16 GB RAM)',
    modelLabel: 'Qwen2.5 7B Instruct (Q4)',
    runtime: 'Ollama',
    mindRole: 'Persistent Mind (free, local, tool-capable)',
    codingHarnesses: 'Cursor Agent / OpenCode Zen (cloud CLIs) for coding tasks',
    topology: 'Local Ollama Persistent Mind + cloud coding CLIs',
    note: 'Default for Grok Bot boxes and other CPU-only / no-GPU installs.',
    alternatives: 'Do not enable vLLM or Qwen3.8-27B presets on this host.',
    warnings: ['This host has no usable NVIDIA GPU — inference runs on CPU and will be slower than a GPU box.'],
  },
  steps: [
    { id: 'recommendation', status: 'ready', detail: 'recommended' },
    { id: 'ollama-installed', status: 'ready', detail: 'Ollama CLI is on PATH.' },
    { id: 'ollama-running', status: 'ready', detail: 'Ollama daemon is answering.' },
    {
      id: 'model-present',
      status: 'todo',
      detail: 'Pull qwen2.5:7b-instruct',
      action: { kind: 'pull-model', backend: 'ollama', modelId: 'qwen2.5:7b-instruct', label: 'Pull' },
    },
    { id: 'provider-enabled', status: 'todo', detail: 'Enable provider' },
    { id: 'mind-profile', status: 'todo', detail: 'Optionally pin mind' },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  getLocalPersistentMindSetup.mockResolvedValue(applicableSetup);
  applyLocalPersistentMindSetup.mockResolvedValue({
    success: true,
    profile: { enabled: true, providerId: 'ollama', model: 'qwen2.5:7b-instruct' },
  });
});

describe('LocalPersistentMindSetupCard', () => {
  it('renders the Grok-box topology and guardrails when applicable', async () => {
    render(
      <MemoryRouter>
        <LocalPersistentMindSetupCard />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: /free local persistent mind/i })).toBeTruthy();
    expect(screen.getAllByText(/Grok Bot boxes/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Cursor Agent \/ OpenCode Zen/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/no usable NVIDIA GPU/i)).toBeTruthy();
    expect(screen.getByText(/Do not enable vLLM or Qwen3.8-27B/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /pull qwen2\.5 7b instruct/i })).toBeTruthy();
  });

  it('renders nothing when the host is outside the free local-mind path', async () => {
    getLocalPersistentMindSetup.mockResolvedValue({ applicable: false, recommendation: null, steps: [] });
    const { container } = render(
      <MemoryRouter>
        <LocalPersistentMindSetupCard />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getLocalPersistentMindSetup).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="local-persistent-mind-setup"]')).toBeNull();
  });

  it('leaves the pull available when the download is canceled', async () => {
    const onApplied = vi.fn();
    installLocalLlmModel.mockResolvedValueOnce({ status: 'canceled', canceled: true, modelId: 'qwen2.5:7b-instruct' });
    render(
      <MemoryRouter>
        <LocalPersistentMindSetupCard onApplied={onApplied} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /pull qwen2\.5 7b instruct/i }));

    await waitFor(() => expect(screen.getByRole('button', { name: /pull qwen2\.5 7b instruct/i })).toBeEnabled());
    expect(toast.info).toHaveBeenCalledWith('Model download canceled');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('does not offer setup for an existing Mind route', async () => {
    getLocalPersistentMindSetup.mockResolvedValue({ ...applicableSetup, mindConfigured: true });
    render(<MemoryRouter><LocalPersistentMindSetupCard compact /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText(/checking whether/i)).not.toBeInTheDocument());
    expect(screen.queryByTestId('local-persistent-mind-setup')).not.toBeInTheDocument();
  });

  it('applies the mind profile pin when requested', async () => {
    const onApplied = vi.fn();
    getLocalPersistentMindSetup.mockResolvedValue({
      ...applicableSetup, canConfigureMind: true, providerEnabled: true,
      recommendation: { ...applicableSetup.recommendation, audience: 'apple-silicon', modelLabel: 'Inkling 2 Mini MLX', warnings: [] },
      steps: applicableSetup.steps.map(step => step.id === 'model-present' ? { ...step, status: 'ready', action: null } : step),
    });
    render(
      <MemoryRouter>
        <LocalPersistentMindSetupCard onApplied={onApplied} />
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: /recommended: ollama \+ inkling 2 mini/i });
    expect(screen.queryByRole('button', { name: /pull/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /use ollama for persistent mind/i }));
    await waitFor(() => expect(applyLocalPersistentMindSetup).toHaveBeenCalledWith(
      { setMindProfile: true },
      { silent: true },
    ));
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
  });

  it('offers Retry after a failed first load instead of vanishing', async () => {
    getLocalPersistentMindSetup.mockRejectedValueOnce(new Error('boom'));
    render(<MemoryRouter><LocalPersistentMindSetupCard /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('local-persistent-mind-setup')).toBeInTheDocument();
  });

  it('keeps the card and focus when a Refresh fails', async () => {
    render(<MemoryRouter><LocalPersistentMindSetupCard /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: /refresh local persistent mind setup/i });
    getLocalPersistentMindSetup.mockRejectedValueOnce(new Error('offline'));
    refresh.focus();
    fireEvent.click(refresh);
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getByTestId('local-persistent-mind-setup')).toBeInTheDocument();
    expect(refresh).toHaveFocus();
  });

  it('starts Ollama once, silences the API toast and reports one failure', async () => {
    getLocalPersistentMindSetup.mockResolvedValue({
      ...applicableSetup,
      steps: [{ id: 'ollama-running', status: 'todo', detail: 'Not running', action: { kind: 'start-ollama' } }],
    });
    controlOllamaService.mockRejectedValue(new Error('no daemon'));
    render(<MemoryRouter><LocalPersistentMindSetupCard /></MemoryRouter>);
    const start = await screen.findByRole('button', { name: /start ollama/i });
    act(() => { start.click(); start.click(); });
    await waitFor(() => expect(start).toBeEnabled());
    expect(controlOllamaService).toHaveBeenCalledTimes(1);
    expect(controlOllamaService).toHaveBeenCalledWith('start', { silent: true });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('re-reads the checklist when a runtime changes elsewhere, not on progress ticks', async () => {
    render(<MemoryRouter><LocalPersistentMindSetupCard /></MemoryRouter>);
    await screen.findByTestId('local-persistent-mind-setup');
    await act(async () => { socketHandlers.get('localLlm:progress')({ event: 'progress' }); });
    expect(getLocalPersistentMindSetup).toHaveBeenCalledTimes(1);
    await act(async () => { socketHandlers.get('localLlm:progress')({ event: 'complete' }); });
    await act(async () => { socketHandlers.get('software:changed')({ reason: 'ollama' }); });
    expect(getLocalPersistentMindSetup).toHaveBeenCalledTimes(3);
  });

  it('follows the host signal instead of subscribing to progress itself', async () => {
    const ui = (signal) => <MemoryRouter><LocalPersistentMindSetupCard progressSignal={signal} /></MemoryRouter>;
    const { rerender } = render(ui(0));
    await screen.findByTestId('local-persistent-mind-setup');
    expect(socketHandlers.has('localLlm:progress')).toBe(false);
    rerender(ui(1));
    await waitFor(() => expect(getLocalPersistentMindSetup).toHaveBeenCalledTimes(2));
  });
});
