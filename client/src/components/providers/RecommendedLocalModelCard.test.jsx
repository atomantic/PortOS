import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const providerApi = vi.hoisted(() => ({
  getRecommendedLocalSetup: vi.fn(),
  applyRecommendedLocalSetup: vi.fn(),
}));

const getGettingStarted = vi.hoisted(() => vi.fn());

const localLlmApi = vi.hoisted(() => ({
  installLocalLlmModel: vi.fn(),
  downloadSpecDecodeModel: vi.fn(),
  startLlamaServer: vi.fn(),
}));

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => providerApi);
vi.mock('../../services/apiAppShell.js', () => ({
  getGettingStarted,
  decideSetupRecipe: vi.fn(),
  recordRecoveryCoverage: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => localLlmApi);
vi.mock('../ui/Toast', () => ({ default: toast }));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));
vi.mock('../install/RuntimeInstallModal', () => ({
  default: ({ open, runtime, installUrlBase, params }) => open
    ? <div data-testid="setup-modal" data-runtime={runtime} data-url={installUrlBase} data-params={JSON.stringify(params || {})} />
    : null,
}));

import RecommendedLocalModelCard from './RecommendedLocalModelCard';
import GettingStarted from '../onboarding/GettingStarted.jsx';
import socket from '../../services/socket';

const appleSplashStatus = {
  recommendation: {
    id: 'apple-splash-inkling-2-mini',
    machine: 'macOS · Apple Silicon · 128 GB RAM',
    contextTarget: 1_000_000,
    contextLabel: '1M context',
    reason: 'Claude Code + Splash + Inkling 2 Mini is the turnkey Apple Silicon setup.',
    model: { id: 'inkling-2-mini', label: 'Inkling 2 Mini', downloadSize: '~17 GB', servedId: 'inkling2-mini' },
    runtime: { kind: 'splash', label: 'Splash', manageUrl: '/models/llms-runtimes/splash', defaultEndpoint: 'http://127.0.0.1:8001/v1', bundlesModel: true, canHostFleet: false },
    recommendedHarness: 'claude',
    harnessOptions: [
      { id: 'claude', label: 'Claude Code', shortLabel: 'Claude Code', command: 'claude', providerId: 'claude-splash', recommended: true },
      { id: 'opencode', label: 'OpenCode TUI', shortLabel: 'OpenCode', command: 'opencode', providerId: 'opencode-splash-tui', recommended: false },
      { id: 'pi', label: 'Pi', shortLabel: 'Pi', command: 'pi', providerId: 'pi-splash-tui', recommended: false },
      { id: 'api', label: 'Direct API', shortLabel: 'API only', command: null, providerId: 'splash', recommended: false },
    ],
  },
  configured: {
    isConfigured: false,
    presetByHarness: {
      claude: { exists: true, enabled: false, configured: false, providerId: 'claude-splash', providerName: 'Claude Code · Splash (local)' },
      opencode: { exists: true, enabled: false, configured: false, providerId: 'opencode-splash-tui', providerName: 'OpenCode · Splash TUI (local)' },
      pi: { exists: false, enabled: false, configured: false, providerId: 'pi-splash-tui', providerName: 'Pi · Splash (local)' },
      api: { exists: true, enabled: false, configured: false, providerId: 'splash', providerName: 'Splash (local)' },
    },
  },
  runtime: {
    kind: 'splash',
    label: 'Splash',
    installed: false,
    running: false,
    modelPresent: false,
    setup: {
      runtime: 'splash',
      label: 'Splash',
      action: 'install-start',
      actionLabel: 'Install & start Splash with Inkling 2 Mini (~17 GB)',
      provisions: true,
      blockedReason: null,
    },
  },
  harnesses: {
    claude: { id: 'claude', label: 'Claude Code CLI', installed: false, installable: true, method: 'npm', version: null },
    opencode: { id: 'opencode', label: 'OpenCode CLI', installed: true, installable: true, method: 'npm', version: '1.2.0' },
    pi: { id: 'pi', label: 'Pi Coding Agent CLI', installed: true, installable: true, method: 'npm', version: '0.9.0' },
  },
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RecommendedLocalModelCard', () => {
  it.each([
    ['Qwen selected, only Qwen prepared', true, false, false, 'Select Inkling 2 Mini on the Splash card in Runtimes.'],
    ['Qwen selected, Inkling prepared', true, true, false, 'Select Inkling 2 Mini on the Splash card in Runtimes.'],
    ['Qwen selected, Splash missing', false, false, false, 'Select Inkling 2 Mini on the Splash card in Runtimes.'],
    ['Inkling selected, weights missing', true, false, false, 'Use Prepare Inkling 2 Mini on the Splash card in Runtimes.'],
    ['Qwen serving, Inkling prepared', true, true, true, 'Splash is running without serving Inkling 2 Mini. Use the Splash card in Runtimes to select and start it.'],
  ])('links to the Splash card when %s', async (_state, installed, modelPresent, running, guidance) => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus,
      runtime: {
        ...appleSplashStatus.runtime,
        installed, modelPresent, running, serving: false,
        setup: running ? null : { action: null, blockedReason: guidance },
      },
    });
    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    expect(await screen.findByText(guidance)).toBeVisible();
    expect(screen.getByRole('link', { name: /Manage Splash in Runtimes/ })).toHaveAttribute('href', '/models/llms-runtimes/splash');
    expect(screen.queryByRole('button', { name: /start Splash/i })).not.toBeInTheDocument();
  });

  it('offers a cached Start for prepared and selected Inkling', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus,
      runtime: {
        ...appleSplashStatus.runtime,
        installed: true, modelPresent: true,
        setup: { action: 'start', actionLabel: 'Start Splash', provisions: false },
      },
    });
    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    expect(await screen.findByRole('button', { name: 'Start Splash' })).toBeEnabled();
    expect(screen.getByText(/Splash and Inkling 2 Mini are installed/)).toBeVisible();
  });

  it('walks through Claude Code + Splash + Inkling 2 Mini at 1M context, harness install, Pi/OpenCode switching, and federated client link', async () => {
    const onInstallRuntime = vi.fn();
    const onApplied = vi.fn();
    providerApi.getRecommendedLocalSetup.mockResolvedValue(appleSplashStatus);
    providerApi.applyRecommendedLocalSetup.mockResolvedValue({ success: true, provider: { id: 'pi-splash-tui' } });

    render(
      <MemoryRouter>
        <RecommendedLocalModelCard onInstallRuntime={onInstallRuntime} onApplied={onApplied} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Set up recommended local model: Inkling 2 Mini/)).toBeInTheDocument();
    expect(screen.getByText('macOS · Apple Silicon · 128 GB RAM')).toBeInTheDocument();
    expect(screen.getByText('1M context')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Connect to another instance/ })).toHaveAttribute('href', '/ai/fleet?fleetStep=client');

    // Step 1: open runtime + model install modal
    fireEvent.click(screen.getByRole('button', { name: /Install & start Splash with Inkling 2 Mini/ }));
    const modal = screen.getByTestId('setup-modal');
    expect(modal).toHaveAttribute('data-url', '/api/providers/recommended-local/setup-runtime');
    expect(modal).toHaveAttribute('data-params', JSON.stringify({ runtime: 'splash', action: 'install-start' }));

    expect(screen.queryByRole('button', { name: /Install Claude Code CLI/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all setup steps' }));
    // Step 2: install missing Claude Code CLI (default recommended harness for Splash)
    fireEvent.click(screen.getByRole('button', { name: /Install Claude Code CLI/ }));
    expect(onInstallRuntime).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude' }));

    // Switching to Direct API hides the CLI harness step cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Direct API' }));
    expect(screen.queryByRole('button', { name: /Install Claude Code CLI/ })).not.toBeInTheDocument();

    // Switching to Pi shows "Add & configure preset" since pi-splash-tui does not exist yet
    fireEvent.click(screen.getByRole('button', { name: 'Pi' }));
    fireEvent.click(screen.getByLabelText('Also set as default provider'));
    fireEvent.click(screen.getByRole('button', { name: 'Add & configure preset' }));

    await waitFor(() => expect(providerApi.applyRecommendedLocalSetup).toHaveBeenCalledWith(
      { harnessId: 'pi', setDefault: true },
      { silent: true },
    ));
    expect(onApplied).toHaveBeenCalled();
  });

  it('refreshes recommended setup when the fleet host changes', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue(appleSplashStatus);
    const { unmount } = render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Install & start Splash/ })).toBeInTheDocument();
    expect(socket.emit).toHaveBeenCalledWith('fleet-host:subscribe');

    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus, configured: { isConfigured: true },
    });
    const [, changed] = socket.on.mock.calls.find(([event]) => event === 'fleet-host:changed');
    await act(async () => { changed({}); });
    expect(screen.queryByRole('button', { name: /Install & start Splash/ })).not.toBeInTheDocument();

    unmount();
    expect(socket.emit).toHaveBeenCalledWith('fleet-host:unsubscribe');
  });

  it('does not offer setup actions when the recommendation check could not verify this machine', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({ ...appleSplashStatus, checkUnavailable: true });
    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Install & start Splash/ })).not.toBeInTheDocument();
    expect(providerApi.applyRecommendedLocalSetup).not.toHaveBeenCalled();
  });

  it('does not unmount an active installer when a later readiness check is unavailable', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue(appleSplashStatus);
    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Install & start Splash/ }));
    const modal = screen.getByTestId('setup-modal');
    providerApi.getRecommendedLocalSetup.mockResolvedValue({ ...appleSplashStatus, checkUnavailable: true });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh recommended local model status' }));
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByTestId('setup-modal')).toBe(modal);
    expect(screen.queryByRole('button', { name: /Install & start Splash/ })).not.toBeInTheDocument();
  });

  it('hides completely once the recommended configuration or a federated client is configured', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus,
      configured: { ...appleSplashStatus.configured, isConfigured: true },
    });

    const { container } = render(
      <MemoryRouter>
        <RecommendedLocalModelCard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(providerApi.getRecommendedLocalSetup).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="recommended-local-model-card"]')).toBeNull();
  });

  it('offers model pull for Ollama when Ollama is running without the recommended model', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus,
      recommendation: {
        ...appleSplashStatus.recommendation,
        id: 'compact-ollama-qwen25-7b',
        machine: 'Linux · CPU-only · 16 GB RAM',
        model: { id: 'qwen2.5-7b-instruct', label: 'Qwen2.5 7B Instruct', downloadSize: '~4.7 GB', servedId: 'qwen2.5:7b-instruct', ollamaPullId: 'qwen2.5:7b-instruct' },
        runtime: { kind: 'ollama', label: 'Ollama', manageUrl: '/models/llms', defaultEndpoint: 'http://localhost:11434/v1', bundlesModel: false, canHostFleet: false },
        recommendedHarness: 'api',
        harnessOptions: [{ id: 'api', label: 'Direct API', shortLabel: 'API only', command: null, providerId: 'ollama', recommended: true }],
      },
      configured: {
        isConfigured: false,
        presetByHarness: { api: { exists: true, enabled: false, configured: false, providerId: 'ollama', providerName: 'Ollama' } },
      },
      runtime: { kind: 'ollama', label: 'Ollama', installed: true, running: true, modelPresent: false, setup: null },
      harnesses: {},
    });
    localLlmApi.installLocalLlmModel.mockResolvedValue({ success: true });

    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    const pullBtn = await screen.findByRole('button', { name: /Pull Qwen2\.5 7B Instruct/ });
    fireEvent.click(pullBtn);
    await waitFor(() => expect(localLlmApi.installLocalLlmModel).toHaveBeenCalledWith('ollama', 'qwen2.5:7b-instruct', { silent: true }));
  });

  it('offers GGUF download and llama-server start for llama.cpp recommendations', async () => {
    const llamaBase = {
      ...appleSplashStatus,
      recommendation: {
        ...appleSplashStatus.recommendation,
        id: 'desktop-llama-inkling-2-mini',
        machine: 'Linux · 64 GB RAM',
        contextTarget: 131_072,
        contextLabel: '128K context',
        model: { id: 'inkling-2-mini', label: 'Inkling 2 Mini', downloadSize: '~16.5 GB', servedId: 'inkling-2-mini', specPresetId: 'inkling-2-mini', modelPath: 'models/Inkling-2-Mini-Q4_K_M.gguf' },
        runtime: { kind: 'llama', label: 'llama.cpp', manageUrl: '/models/llms-runtimes/llama', defaultEndpoint: 'http://127.0.0.1:5568/v1', bundlesModel: false, canHostFleet: false },
        recommendedHarness: 'opencode',
        harnessOptions: [{ id: 'opencode', label: 'OpenCode TUI', shortLabel: 'OpenCode', command: 'opencode', providerId: 'opencode-llama-tui', recommended: true }],
      },
      configured: {
        isConfigured: false,
        presetByHarness: { opencode: { exists: true, enabled: false, configured: false, providerId: 'opencode-llama-tui', providerName: 'OpenCode llama TUI' } },
      },
      runtime: { kind: 'llama', label: 'llama.cpp', installed: true, running: false, modelPresent: false, setup: null },
      harnesses: { opencode: { id: 'opencode', label: 'OpenCode CLI', installed: true, version: '1.2.0' } },
    };
    providerApi.getRecommendedLocalSetup.mockResolvedValue(llamaBase);
    localLlmApi.downloadSpecDecodeModel.mockResolvedValue({ success: true });

    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: /Download Inkling 2 Mini/ }));
    await waitFor(() => expect(localLlmApi.downloadSpecDecodeModel).toHaveBeenCalledWith('inkling-2-mini', 'model', { silent: true }));
  });

  it.each([
    ['an HTTP error', () => localLlmApi.startLlamaServer.mockRejectedValue(new Error('Server could not start'))],
    ['an unsuccessful response', () => localLlmApi.startLlamaServer.mockResolvedValue({ success: false, error: 'Server could not start' })],
  ])('shows one error and no success toast when starting llama-server fails with %s', async (_failure, setFailure) => {
    const status = {
      ...appleSplashStatus,
      recommendation: {
        ...appleSplashStatus.recommendation,
        id: 'desktop-llama-inkling-2-mini',
        model: { id: 'inkling-2-mini', label: 'Inkling 2 Mini', downloadSize: '~16.5 GB', servedId: 'inkling-2-mini', specPresetId: 'inkling-2-mini', modelPath: 'models/Inkling-2-Mini-Q4_K_M.gguf' },
        runtime: { kind: 'llama', label: 'llama.cpp', manageUrl: '/models/llms-runtimes/llama', defaultEndpoint: 'http://127.0.0.1:5568/v1', bundlesModel: false, canHostFleet: false },
      },
      runtime: { kind: 'llama', label: 'llama.cpp', installed: true, running: false, modelPresent: true, setup: null },
    };
    providerApi.getRecommendedLocalSetup.mockResolvedValue(status);
    setFailure();

    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Start llama-server' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith('Server could not start');
    expect(toast.success).not.toHaveBeenCalled();
    expect(localLlmApi.startLlamaServer).toHaveBeenCalledWith(
      { model: 'models/Inkling-2-Mini-Q4_K_M.gguf', specType: 'none', alias: 'inkling-2-mini', ctxSize: 1_000_000 },
      { silent: true },
    );
  });

  it('ignores rapid repeated start clicks while the request is in flight', async () => {
    const status = {
      ...appleSplashStatus,
      recommendation: {
        ...appleSplashStatus.recommendation,
        id: 'desktop-llama-inkling-2-mini',
        model: { id: 'inkling-2-mini', label: 'Inkling 2 Mini', downloadSize: '~16.5 GB', servedId: 'inkling-2-mini', modelPath: 'models/Inkling-2-Mini-Q4_K_M.gguf' },
        runtime: { kind: 'llama', label: 'llama.cpp', manageUrl: '/models/llms-runtimes/llama', defaultEndpoint: 'http://127.0.0.1:5568/v1', bundlesModel: false, canHostFleet: false },
      },
      runtime: { kind: 'llama', label: 'llama.cpp', installed: true, running: false, modelPresent: true, setup: null },
    };
    providerApi.getRecommendedLocalSetup.mockResolvedValue(status);
    let resolveStart;
    localLlmApi.startLlamaServer.mockReturnValue(new Promise((resolve) => { resolveStart = resolve; }));
    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    const start = await screen.findByRole('button', { name: 'Start llama-server' });
    fireEvent.click(start);
    fireEvent.click(start);

    expect(localLlmApi.startLlamaServer).toHaveBeenCalledTimes(1);
    await act(async () => { resolveStart({ success: true }); });
  });

  it('guides RTX 3090 dedicated host setup, self-host Pi link, and automatic Direct API note', async () => {
    providerApi.getRecommendedLocalSetup.mockResolvedValue({
      ...appleSplashStatus,
      recommendation: {
        ...appleSplashStatus.recommendation,
        id: 'rtx-3090-vllm-host',
        machine: 'Windows · NVIDIA GeForce RTX 3090 (24 GB VRAM) · 32 GB RAM',
        contextTarget: 65_536,
        contextLabel: '64K context',
        model: { id: 'qwen3.8-27b', label: 'Qwen3.8-27B (vLLM + DFlash 2)', downloadSize: '~30 GB', servedId: 'qwen3.8-27b' },
        runtime: { kind: 'vllm', label: 'vLLM (Qwen3.8-27B)', manageUrl: '/ai/fleet?fleetStep=host', defaultEndpoint: 'http://127.0.0.1:18022/v1', bundlesModel: true, canHostFleet: true },
        recommendedHarness: 'pi',
        harnessOptions: [
          { id: 'pi', label: 'Pi (recommended)', shortLabel: 'Pi', command: 'pi', providerId: 'fleet-gpu-pi', fleetClientSelfHost: true, recommended: true },
          { id: 'opencode', label: 'OpenCode TUI', shortLabel: 'OpenCode', command: 'opencode', providerId: 'opencode-vllm-tui', fleetClientSelfHost: true, recommended: false },
          { id: 'api', label: 'Direct API', shortLabel: 'API only', command: null, providerId: 'dedicated-model-host-api', recommended: false },
        ],
      },
      configured: {
        isConfigured: false,
        presetByHarness: {
          pi: { exists: false, enabled: false, configured: false, providerId: 'fleet-gpu-pi', providerName: 'Pi' },
          opencode: { exists: false, enabled: false, configured: false, providerId: 'opencode-vllm-tui', providerName: 'OpenCode TUI' },
          api: { exists: false, enabled: false, configured: false, providerId: 'dedicated-model-host-api', providerName: 'Dedicated model host API' },
        },
      },
      runtime: {
        kind: 'vllm',
        label: 'vLLM (Qwen3.8-27B)',
        installed: true,
        running: false,
        serving: false,
        modelPresent: false,
        setup: { runtime: 'vllm', label: 'vLLM (Qwen3.8-27B)', action: 'fleet-host-setup', actionLabel: 'Set up dedicated host from existing runtime', provisions: false, blockedReason: null },
      },
      harnesses: { pi: { id: 'pi', label: 'Pi Coding Agent CLI', installed: true, version: '0.9.0' } },
    });

    render(<MemoryRouter><RecommendedLocalModelCard /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: /Qwen3\.8-27B \(vLLM \+ DFlash 2\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all setup steps' }));
    expect(screen.getByRole('link', { name: /Configure Pi preset/ })).toHaveAttribute('href', '/ai/fleet?fleetStep=client&selfHost=1&harness=pi');

    fireEvent.click(screen.getByRole('button', { name: /Set up dedicated host/ }));
    expect(screen.getByTestId('setup-modal')).toHaveAttribute('data-url', '/api/providers/fleet-host/setup');

    // Selecting Direct API before host setup waits on Step 1 instead of offering a broken Add button.
    fireEvent.click(screen.getByRole('button', { name: 'Direct API' }));
    expect(screen.getByText(/Dedicated host setup creates and wires this Direct API provider automatically/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add & configure preset/ })).not.toBeInTheDocument();
  });
});

it('confirms local setup actions in Getting Started and applies the observed preset revision', async () => {
  const harnessId = appleSplashStatus.recommendation.recommendedHarness;
  const { presetByHarness } = appleSplashStatus.configured;
  getGettingStarted.mockResolvedValue({
    recipes: [{
      id: 'local-coding', title: 'Run AI locally', group: 'Local coding', state: 'not_set_up', decision: 'interested', proactive: true,
    }],
    local: {
      ...appleSplashStatus,
      configured: {
        ...appleSplashStatus.configured,
        presetByHarness: { ...presetByHarness, [harnessId]: { ...presetByHarness[harnessId], revision: 'rev-1' } },
      },
    },
  });
  providerApi.applyRecommendedLocalSetup.mockResolvedValue({ success: true });
  render(<MemoryRouter><GettingStarted /></MemoryRouter>);

  const setup = await screen.findByTestId('recommended-local-model-card');
  expect(within(setup).queryByLabelText('Also set as default provider')).not.toBeInTheDocument();
  fireEvent.click(within(setup).getByRole('button', { name: 'Show all setup steps' }));
  fireEvent.click(within(setup).getByRole('button', { name: 'Enable & configure preset' }));
  const confirmation = screen.getByRole('dialog', { name: 'Enable & configure preset' });
  expect(within(confirmation).getByText(/Update Claude Code.*→ enabled/)).toBeInTheDocument();
  expect(providerApi.applyRecommendedLocalSetup).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Enable & configure preset' }));
  await waitFor(() => expect(providerApi.applyRecommendedLocalSetup).toHaveBeenCalledWith(
    { harnessId, setDefault: false, expectedRevision: 'rev-1' },
    { silent: true },
  ));
});
