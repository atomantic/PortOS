import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useParams, useNavigate, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiLocalLlm.js', () => ({
  getLocalLlmStatus: vi.fn(),
  getLocalLlmCatalog: vi.fn(),
  getLocalLlmHuggingFaceSearch: vi.fn(),
  installLocalLlmModel: vi.fn(),
  deleteLocalLlmModel: vi.fn(),
  switchLocalLlmBackend: vi.fn(),
  migrateLocalLlmBackend: vi.fn(),
  installLocalLlmBackend: vi.fn(),
  upgradeLocalLlmBackend: vi.fn(),
  controlOllamaService: vi.fn(),
  controlLmStudioService: vi.fn(),
  getMtplxServerStatus: vi.fn().mockResolvedValue({ installed: false, running: false, supported: true, cachedModels: [] }),
  startMtplxServer: vi.fn(),
  stopMtplxServer: vi.fn(),
  installMtplx: vi.fn(),
  uninstallMtplx: vi.fn(),
  getManagedInklingRuntimeStatus: vi.fn(),
  saveSplashContextWindow: vi.fn(),
  saveSplashModel: vi.fn(),
  controlManagedInklingRuntime: vi.fn(),
  getSlotstreamServerStatus: vi.fn().mockResolvedValue({ installed: false, running: false, supported: true, cachedModels: [], memoryPlan: { targetGb: 22, expectedPeakGb: 22, expectedWarmDecodeToks: 8, auto: true } }),
  startSlotstreamServer: vi.fn(),
  stopSlotstreamServer: vi.fn(),
  installSlotstream: vi.fn(),
  uninstallSlotstream: vi.fn(),
  downloadSlotstreamModel: vi.fn(),
  cancelSlotstreamModelDownload: vi.fn(),
  removeSlotstreamModel: vi.fn(),
  searchMtplxModels: vi.fn().mockResolvedValue({ models: [], error: null }),
  pullMtplxModel: vi.fn(),
  cancelMtplxModelPull: vi.fn(),
  removeMtplxModel: vi.fn(),
  saveRuntimeStartupList: vi.fn(),
  getLlamaServerStatus: vi.fn().mockResolvedValue({ installed: false, running: false }),
  getLlamaServerUpdateStatus: vi.fn().mockResolvedValue(null),
  startLlamaServer: vi.fn(),
  stopLlamaServer: vi.fn(),
  installLlamaServer: vi.fn().mockResolvedValue({ success: true }),
  upgradeLlamaServer: vi.fn().mockResolvedValue({ success: true, note: 'updated' }),
  downloadSpecDecodeModel: vi.fn(),
  previewLocalLlmDownload: vi.fn(async () => ({
    kind: 'spec-decode',
    destPath: 'models/example.gguf',
    expectedBytes: 6,
    freeBytes: 1e12,
    requiredBytes: 6,
    headroomBytes: 0,
    verdict: 'ok',
  })),
  cancelSpecDecodeModelDownload: vi.fn(),
  removeSpecDecodeModel: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSystemCapabilities: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../services/apiMusic.js', () => ({
  installAudioModel: vi.fn(),
}));
// The dedicated Qwen host is a docker container, so its status comes from the
// providers API rather than the local-LLM status payload above.
vi.mock('../../services/apiProviders', () => ({
  getFleetLlmHost: vi.fn().mockResolvedValue({ enabled: false, listening: false, runtimeReachable: false, stoppable: false, recommendation: { supported: true } }),
  stopFleetLlmHost: vi.fn().mockResolvedValue({ success: true, containerStopped: true }),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));
vi.mock('../ui/Toast');

import {
  deleteLocalLlmModel,
  getLocalLlmStatus,
  getLocalLlmCatalog,
  migrateLocalLlmBackend,
  getManagedInklingRuntimeStatus,
  saveSplashContextWindow,
  saveSplashModel,
  controlManagedInklingRuntime,
  switchLocalLlmBackend,
  installLocalLlmBackend,
  getMtplxServerStatus,
} from '../../services/apiLocalLlm.js';
import { getSystemCapabilities, patchSettingsSlice } from '../../services/apiSystem.js';
import { getFleetLlmHost, stopFleetLlmHost } from '../../services/apiProviders';
import socket from '../../services/socket';
import toast from '../ui/Toast';
import { clickStartDownload } from '../../test/downloadPreflightConfirm.js';
import LocalLlmRuntimesView from './LocalLlmRuntimesView.jsx';
import {
  appleGpuBudgetGib,
  CODING_AGENT_MODELS,
  GPU_HEADROOM_GIB,
  hardwareLlmRecommendation,
  launchContextTokens,
  residentGib,
} from './HardwareLlmRecommendation.jsx';

// A realistically long HF model id — the shape that got ellipsised to
// "hf.co/sja…" on a phone before the row was allowed to wrap.
const LONG_ID = 'hf.co/example-org/Example-Long-Model-Name-34B-Instruct-GGUF:Q6_K';

function RoutedRuntimes() {
  const { runtimeId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  return <><button onClick={() => navigate(-1)}>History back</button><output aria-label="Current route">{location.pathname}{location.search}</output><LocalLlmRuntimesView view={runtimeId} /></>;
}

const renderRuntimes = async (runtimeId = 'llama') => {
  render(
    <MemoryRouter initialEntries={[`/models/llms-runtimes${runtimeId ? '/' + runtimeId : ''}`]}>
      <Routes><Route path="/models/llms-runtimes/:runtimeId?" element={<RoutedRuntimes />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('region', { name: 'Runtimes' });
  await waitFor(() => expect(screen.getByTitle(/PortOS routes local-LLM runs here by default/)).toBeInTheDocument());
  // The MTPLX checkpoint panel only mounts once the MTPLX status resolves, and
  // it then fetches its default listing — two chained awaits, so flush twice so
  // both state updates land inside act().
  await act(async () => {});
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  getLocalLlmStatus.mockResolvedValue({
    backend: 'ollama',
    ollama: {
      installed: true,
      available: true,
      modelCount: 1,
      models: [{
        id: LONG_ID,
        name: LONG_ID,
        params: '34.7B',
        quantization: 'Q6_K',
        family: 'qwen2',
        size: 30_500_000_000,
        capabilities: ['tools', 'reasoning'],
      }],
    },
    lmstudio: { installed: false, available: false, modelCount: 0, models: [] },
  });
  getLocalLlmCatalog.mockResolvedValue({ models: [] });
  getMtplxServerStatus.mockResolvedValue({ installed: false, running: false, supported: true, cachedModels: [] });
  getManagedInklingRuntimeStatus.mockResolvedValue({ supported: true, state: 'missing', installed: false });
  getSystemCapabilities.mockResolvedValue({
    platform: 'darwin',
    appleSilicon: true,
    totalMemoryGb: 64,
    cuda: { status: 'absent', gpus: [], maxVramGb: null },
  });
  installLocalLlmBackend.mockResolvedValue({ success: true });
  patchSettingsSlice.mockResolvedValue({});
  deleteLocalLlmModel.mockResolvedValue({ success: true });
});

describe('LocalLlmRuntimesView information architecture', () => {
  // The region used to borrow `tab-runtimes` from the LLMs pill bar. Once
  // Runtimes became a section tab (#7414) that id stopped being rendered at all
  // — `RouteTabsHeader` passes no `controlsIdPrefix` — so the labelledby
  // pointed at nothing and screen readers announced an unnamed region. Assert
  // the id RESOLVES rather than that it equals a literal: a dangling reference
  // is exactly the failure a string comparison cannot see.
  it('names the route content as a region', async () => {
    await renderRuntimes();

    const region = screen.getByRole('region', { name: 'Runtimes' });
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
    const label = document.getElementById(region.getAttribute('aria-labelledby'));
    expect(label).not.toBeNull();
    expect(label.tagName).toBe('H2');
    expect(label).toHaveTextContent('Runtimes');
  });

  it('offers one Ollama update and one status refresh after a failed read is retried', async () => {
    getLocalLlmStatus.mockRejectedValueOnce(new Error('Status unavailable'));
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: { installed: true, available: true, version: '1.0', latestVersion: '1.1', updateAvailable: true, canUpgrade: true },
    });

    render(
      <MemoryRouter initialEntries={['/models/llms-runtimes/ollama']}>
        <Routes><Route path="/models/llms-runtimes/:runtimeId?" element={<RoutedRuntimes />} /></Routes>
      </MemoryRouter>,
    );

    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Could not load local LLM status');
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Update to v1.1' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /refresh .*status/i })).toBeEnabled();
    expect(error).not.toBeInTheDocument();
  });

  it('focuses the import choices and returns focus to the opener on Escape', async () => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: { installed: true, available: true, modelCount: 1, models: [] },
      lmstudio: { installed: true, available: true, modelCount: 1, models: [] },
    });
    await renderRuntimes('ollama');

    const opener = screen.getByRole('button', { name: 'Import from LM Studio' });
    fireEvent.click(opener);
    const row = screen.getByRole('group', { name: /Bring LM Studio's models onto Ollama/ });
    expect(row).toHaveFocus();
    expect(row).toHaveAccessibleDescription(/Link shares each GGUF on disk/);
    expect(within(row).getByRole('button', { name: 'Link (share disk)' })).toBeEnabled();
    const copy = within(row).getByRole('button', { name: 'Copy (independent)' });
    copy.focus();
    fireEvent.keyDown(copy, { key: 'Escape' });

    expect(row).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
    expect(migrateLocalLlmBackend).not.toHaveBeenCalled();
  });

  it('shows runtime controls without loading the model catalog', async () => {
    await renderRuntimes();

    expect(screen.getByRole('heading', { name: 'Local Runtime Servers' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Models' })).not.toBeInTheDocument();
    expect(getLocalLlmCatalog).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Setup guidance and recommendations'));
    const recommendationHeading = await screen.findByRole('heading', { name: 'Recommended coding-agent setup' });
    const runtimeHeading = screen.getByRole('heading', { name: 'Local Runtime Servers' });
    expect(runtimeHeading.compareDocumentPosition(recommendationHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const recommendation = recommendationHeading.closest('details');
    expect(recommendation).not.toHaveAttribute('open');
    expect(within(recommendation).getByText('OpenCode MTPLX TUI')).toBeInTheDocument();
    fireEvent.click(recommendationHeading.closest('summary'));
    expect(recommendation).toHaveAttribute('open');
  });

  it('keeps the recommendation expanded on desktop', async () => {
    window.matchMedia = vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    await renderRuntimes();

    fireEvent.click(screen.getByText('Setup guidance and recommendations'));
    expect((await screen.findByRole('heading', { name: 'Recommended coding-agent setup' })).closest('details')).toHaveAttribute('open');
  });

  // The two views never mount together, so whichever one is on screen must be the
  // ONLY subscriber to the shared `localLlm:progress` channel — a second one would
  // double every status refetch and catalog re-query the channel triggers.
  it('leaves exactly one subscriber on the shared progress channel', async () => {
    await renderRuntimes();

    expect(socket.on.mock.calls.filter(([event]) => event === 'localLlm:progress')).toHaveLength(1);
  });

  it('links to the shared local generation controls', async () => {
    await renderRuntimes('ollama');
    expect(screen.getByRole('link', { name: /temperature, top-p and thinking defaults/i }).getAttribute('href')).toBe('/ai');
  });
});

describe('runtime selection workflow', () => {
  it('detects external Splash without offering to start, stop, or swap it', async () => {
    getManagedInklingRuntimeStatus.mockImplementation(async (id) => id === 'splash'
      ? { supported: true, state: 'not-ready' } : { supported: false, state: 'unsupported' });
    await renderRuntimes('splash');
    const check = screen.getByRole('button', { name: 'Check Splash status' });
    const detail = within(check.closest('[role="group"]'));
    expect(detail.getByText('Not ready')).toBeVisible();
    getManagedInklingRuntimeStatus.mockResolvedValueOnce({ supported: true, state: 'external', model: 'inkling2-mini' });
    fireEvent.click(check);
    expect(await detail.findByText('Running (external)')).toBeVisible();
    for (const name of ['Stop', 'Start', 'Install']) {
      expect(detail.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    expect(controlManagedInklingRuntime).not.toHaveBeenCalled();
    expect(switchLocalLlmBackend).not.toHaveBeenCalled();
  });

  it.each(['splash', 'mkserve'])('shows the recent managed server logs for %s', async (id) => {
    getManagedInklingRuntimeStatus.mockResolvedValue({
      supported: true, installed: true, state: 'running', managed: true, recentLogs: ['Fixture startup log'],
    });
    await renderRuntimes(id);

    fireEvent.click(await screen.findByRole('button', { name: /view server logs/i }));
    expect(screen.getByText('Fixture startup log')).toBeVisible();
  });

  it('saves the requested Splash window when stopped and separately displays the live served window', async () => {
    getManagedInklingRuntimeStatus.mockResolvedValue({ supported: true, state: 'stopped', installed: true, requestedContextWindow: 65536 });
    let finishSave;
    saveSplashContextWindow.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    await renderRuntimes('splash');

    const context = screen.getByRole('combobox', { name: 'Splash context window' });
    expect(context).toHaveValue('65536');
    expect(within(context).getByRole('option', { name: '1M' })).toBeInTheDocument();
    fireEvent.change(context, { target: { value: '1000000' } });
    expect(saveSplashContextWindow).toHaveBeenCalledWith(1000000);
    expect(context).toBeDisabled();
    expect(screen.getByTitle('Start the local Splash server')).toBeDisabled();
    getManagedInklingRuntimeStatus.mockResolvedValue({ supported: true, state: 'stopped', installed: true, requestedContextWindow: 1000000 });
    await act(async () => finishSave({ requestedContextWindow: 1000000 }));
    expect(context).toHaveValue('1000000');

    getManagedInklingRuntimeStatus.mockResolvedValueOnce({
      supported: true, state: 'running', managed: true, installed: true,
      requestedContextWindow: 1000000, servedContextWindow: 524288,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check Splash status' }));
    expect(await screen.findByText('Currently serving: 512K tokens')).toBeVisible();
    expect(context).toBeDisabled();
    expect(context).toHaveValue('1000000');
    expect(controlManagedInklingRuntime).not.toHaveBeenCalled();
  });

  it('names download size and license for each Splash model, then prepares the chosen one before Start', async () => {
    const base = {
      supported: true, state: 'stopped', installed: true, requestedContextWindow: 65536,
      selectedModel: 'inkling2-mini', preparedModels: ['inkling2-mini'], selectedModelPrepared: true,
    };
    getManagedInklingRuntimeStatus.mockResolvedValue(base);
    const chosen = { selectedModel: 'qwen4-35b-a3b', preparedModels: ['inkling2-mini'], selectedModelPrepared: false };
    saveSplashModel.mockResolvedValue(chosen);
    controlManagedInklingRuntime.mockResolvedValue({ operation: { action: 'install', message: 'Preparing…' } });
    await renderRuntimes('splash');

    const picker = screen.getByRole('combobox', { name: 'Splash model' });
    expect(within(picker).getByRole('option', { name: 'Inkling 2 Mini (default) · prepared' })).toBeInTheDocument();
    expect(within(picker).getByRole('option', { name: 'Qwen4-35B-A3B' })).toBeInTheDocument();
    expect(screen.getByText(/about 17 GB download with its DFlash drafter · Apache-2.0/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Prepare/ })).not.toBeInTheDocument();

    getManagedInklingRuntimeStatus.mockResolvedValue({ ...base, ...chosen });
    fireEvent.change(picker, { target: { value: 'qwen4-35b-a3b' } });
    expect(saveSplashModel).toHaveBeenCalledWith('qwen4-35b-a3b');
    expect(await screen.findByText(/about 36 GB download with its DFlash drafter · Apache-2.0/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Splash · Qwen4-35B-A3B' })).toBeVisible();
    expect(screen.queryByTitle('Start the local Splash server')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Prepare Qwen4-35B-A3B' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Install Splash' })).getByRole('button', { name: 'Install and download' }));
    await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith('splash', 'install'));
  });

  it('tells the operator how to enable vision when running Splash reports vision: false', async () => {
    getManagedInklingRuntimeStatus.mockResolvedValue({
      supported: true, state: 'running', installed: true, managed: true,
      model: 'inkling2-mini', selectedModel: 'inkling2-mini', preparedModels: [], selectedModelPrepared: false,
      requestedContextWindow: 1000000, vision: false,
    });
    await renderRuntimes('splash');
    const detail = screen.getByRole('button', { name: 'Check Splash status' }).closest('[role="group"]');
    expect(within(detail).getByText(/Running without vision\. Stop Splash, choose Prepare, then Start again to enable image analysis\./)).toBeVisible();
  });

  it.each([['splash', 'Splash'], ['mkserve', 'mkserve'], ['omlx', 'oMLX']])('installs, updates and controls %s from the Runtimes page', async (id, label) => {
    const missing = { supported: true, state: 'missing', installed: false };
    let runtimeStatus = missing;
    getManagedInklingRuntimeStatus.mockImplementation(async () => runtimeStatus);
    controlManagedInklingRuntime.mockImplementation(async (_id, action) => {
      runtimeStatus = { ...runtimeStatus, operation: { action, message: 'Working…' }, lastError: null };
      return { operation: runtimeStatus.operation };
    });
    await renderRuntimes(id);
    const check = screen.getByRole('button', { name: `Check ${label} status` });
    const detail = within(check.closest('[role="group"]'));
    const complete = async (status, event = 'complete') => {
      runtimeStatus = status;
      const listener = socket.on.mock.calls.findLast(([name]) => name === 'localLlm:progress')[1];
      await act(async () => { listener({ event, message: 'Finished', runtime: id }); });
    };

    fireEvent.click(detail.getByRole('button', { name: 'Install' }));
    const dialog = screen.getByRole('dialog', { name: `Install ${label}` });
    expect(within(dialog).getByText(/downloads/i)).toBeInTheDocument();
    expect(controlManagedInklingRuntime).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install and download' }));
    expect(await detail.findByText('Installing')).toBeVisible();
    expect(detail.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'install');

    const installed = { supported: true, state: 'stopped', installed: true, version: '1', availableVersion: '2', updateAvailable: true };
    await complete(installed);
    fireEvent.click(detail.getByRole('button', { name: 'Update to v2' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: `Update ${label}` })).getByRole('button', { name: 'Update' }));
    expect(await detail.findByText('Updating')).toBeVisible();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'upgrade');

    const updated = { ...installed, version: '2', updateAvailable: false };
    await complete(updated);
    fireEvent.click(detail.getByRole('button', { name: 'Start' }));
    expect(await detail.findByText('Starting')).toBeVisible();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'start');

    await complete({ ...updated, lastError: 'Port is occupied' }, 'error');
    expect(detail.getByText('Port is occupied')).toBeVisible();
    expect(detail.getByRole('button', { name: 'Start' })).toBeEnabled();
    await complete({ ...updated, state: 'running', managed: true });
    fireEvent.click(detail.getByRole('button', { name: 'Stop' }));
    expect(await detail.findByText('Stopping')).toBeVisible();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'stop');

    await complete({ ...updated, canUninstall: true });
    fireEvent.click(detail.getByRole('button', { name: 'Uninstall' }));
    const uninstall = screen.getByRole('dialog', { name: `Uninstall ${label}` });
    expect(within(uninstall).getByText(/kept for reinstall/)).toBeVisible();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'stop');
    fireEvent.click(within(uninstall).getByRole('button', { name: 'Uninstall' }));
    expect(await detail.findByText('Uninstalling')).toBeVisible();
    expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith(id, 'uninstall');
    await complete(missing);
    expect(detail.getByRole('button', { name: 'Install' })).toBeEnabled();
    expect(switchLocalLlmBackend).not.toHaveBeenCalled();
  });

  it('offers to repair a stopped Splash cache after startup fails', async () => {
    getManagedInklingRuntimeStatus.mockResolvedValue({
      supported: true, state: 'stopped', installed: true, repairRecommended: true,
    });
    controlManagedInklingRuntime.mockResolvedValue({ operation: { action: 'install', message: 'Checking cache…' } });
    await renderRuntimes('splash');
    const check = screen.getByRole('button', { name: 'Check Splash status' });
    const detail = within(check.closest('[role="group"]'));
    fireEvent.click(detail.getByRole('button', { name: 'Repair' }));
    const dialog = screen.getByRole('dialog', { name: 'Repair Splash' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Repair' }));
    await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith('splash', 'install'));
  });

  it.each([['splash', 'Splash'], ['mkserve', 'mkserve']])('shows %s logs, live install progress and cancellation', async (id, label) => {
    const installed = { supported: true, state: 'stopped', installed: true, recentLogs: ['engine startup failed'] };
    getManagedInklingRuntimeStatus.mockImplementation(async (runtime) => runtime === id ? installed : null);
    await renderRuntimes(id);
    fireEvent.click(screen.getByRole('button', { name: 'View server logs (1 lines)' }));
    expect(screen.getByText('engine startup failed')).toBeVisible();

    const group = within(screen.getByRole('button', { name: `Check ${label} status` }).closest('[role="group"]'));
    const operation = { id: 'active-operation', action: 'upgrade', message: 'Downloading checkpoint: 42%' };
    const progress = (frame) => {
      const listener = socket.on.mock.calls.findLast(([name]) => name === 'localLlm:progress')[1];
      return act(async () => { listener({ runtime: id, ...frame }); });
    };
    await progress({ event: 'progress', message: operation.message, operation });
    expect(group.getByText(operation.message)).toBeVisible();
    expect(screen.getByRole('link', { name: `${label} progress` })).toHaveAttribute('href', `/models/llms-runtimes/${id}`);

    const cancelling = { ...operation, message: 'Cancelling installation…', cancelling: true };
    let resolveCancel;
    controlManagedInklingRuntime.mockImplementationOnce(() => new Promise((resolve) => { resolveCancel = resolve; }));
    fireEvent.click(group.getByRole('button', { name: 'Cancel' }));
    expect(controlManagedInklingRuntime).toHaveBeenCalledWith(id, 'cancel', { body: JSON.stringify({ operationId: operation.id }) });
    await progress({ event: 'progress', message: cancelling.message, operation: cancelling });
    expect(group.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    await progress({ event: 'cancelled', message: 'Installation cancelled.', operation: null, lastError: null });
    await act(async () => { resolveCancel({ cancelled: true, operation: cancelling }); });
    expect(group.queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: `${label} progress` })).not.toBeInTheDocument();
  });

  it('sends an explicit mkserve repair request after confirmation', async () => {
    getManagedInklingRuntimeStatus.mockResolvedValue({
      supported: true, state: 'error', installed: true, repairRecommended: true,
    });
    controlManagedInklingRuntime.mockResolvedValue({ operation: { action: 'repair', message: 'Rebuilding engine…' } });
    await renderRuntimes('mkserve');
    const check = screen.getByRole('button', { name: 'Check mkserve status' });
    fireEvent.click(within(check.closest('[role="group"]')).getByRole('button', { name: 'Repair' }));
    const dialog = screen.getByRole('dialog', { name: 'Repair mkserve' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Repair' }));
    await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith('mkserve', 'install', { body: '{"repair":true}' }));
  });

  it('opens configuration from the roster and recovers an invalid deep link', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue({ installed: false, running: false });
    await renderRuntimes('unknown-runtime');
    expect(screen.getByText(/Runtime not found/)).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: 'All runtimes' }));
    expect(screen.queryByRole('heading', { name: 'Runtime configuration' })).not.toBeInTheDocument();
    const roster = screen.getByRole('group', { name: 'llama.cpp' });
    fireEvent.click(within(roster).getByRole('button', { name: 'Configure' }));
    expect(screen.getByLabelText('Current route')).toHaveTextContent('/models/llms-runtimes/llama');
    expect(screen.getByRole('heading', { name: 'Runtime configuration' })).toHaveFocus();
    expect(screen.getByRole('button', { name: /Install llama.cpp/ })).toBeVisible();
  });

  it('discovers MTPLX checkpoints only on first selection and cancels a pull while busy', async () => {
    const { searchMtplxModels, pullMtplxModel, cancelMtplxModelPull } = await import('../../services/apiLocalLlm.js');
    const transfer = Promise.withResolvers();
    getMtplxServerStatus.mockResolvedValue({ installed: true, running: false, supported: true, cachedModels: [] });
    pullMtplxModel.mockReturnValueOnce(transfer.promise);
    cancelMtplxModelPull.mockResolvedValueOnce({ success: true, cancelled: true });
    await renderRuntimes(null);

    const selectMtplx = () => fireEvent.click(within(screen.getByRole('group', { name: 'MTPLX' })).getByRole('button', { name: 'Configure' }));
    expect(searchMtplxModels).not.toHaveBeenCalled();
    await act(async () => selectMtplx());
    expect(searchMtplxModels).toHaveBeenCalledExactlyOnceWith({ query: '' }, { silent: true });
    fireEvent.click(screen.getByRole('link', { name: 'All runtimes' }));
    await act(async () => selectMtplx());
    expect(searchMtplxModels).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Download default checkpoint' }));
    await clickStartDownload();
    expect(pullMtplxModel).toHaveBeenCalledExactlyOnceWith(null, { silent: true });
    const receiveProgress = socket.on.mock.calls.find(([event]) => event === 'mtplx:download')[1];
    act(() => receiveProgress({ event: 'start', model: null, message: 'Resolving…' }));
    expect(screen.getByRole('button', { name: /Download default checkpoint/ })).toBeDisabled();

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeEnabled();
    await act(async () => fireEvent.click(cancel));
    expect(cancelMtplxModelPull).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(screen.getByRole('progressbar', { name: /Downloading MTPLX default checkpoint/ })).toBeVisible();

    await act(async () => {
      receiveProgress({ event: 'cancelled', model: null });
      transfer.resolve({ success: false, cancelled: true, model: null });
    });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download default checkpoint' })).toBeEnabled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps an explicit checkpoint search when the initial catalog finishes later', async () => {
    const { searchMtplxModels } = await import('../../services/apiLocalLlm.js');
    const initialSearch = Promise.withResolvers();
    getMtplxServerStatus.mockResolvedValue({ installed: true, running: false, supported: true, cachedModels: [] });
    searchMtplxModels
      .mockReturnValueOnce(initialSearch.promise)
      .mockResolvedValueOnce({ models: [{ repo: 'models/match', name: 'Matching checkpoint' }] });
    await renderRuntimes('mtplx');
    expect(searchMtplxModels).toHaveBeenCalledExactlyOnceWith({ query: '' }, { silent: true });

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search MTPLX checkpoints' }), { target: { value: 'match' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(searchMtplxModels).toHaveBeenLastCalledWith({ query: 'match' }, { silent: true });
    expect(await screen.findByText('Matching checkpoint')).toBeVisible();

    await act(async () => initialSearch.resolve({ models: [{ repo: 'models/initial', name: 'Initial checkpoint' }] }));
    expect(screen.getByText('Matching checkpoint')).toBeVisible();
    expect(screen.queryByText('Initial checkpoint')).not.toBeInTheDocument();
  });

  it('retains a launch draft and download cancellation across selection and history', async () => {
    const { getLlamaServerStatus, startLlamaServer, cancelSpecDecodeModelDownload } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ baseExists: false }) }));
    cancelSpecDecodeModelDownload.mockResolvedValue({ cancelled: true });
    await renderRuntimes('llama');
    const field = screen.getByRole('textbox', { name: 'Target Base Model (GGUF Path)' });
    fireEvent.change(field, { target: { value: 'models/example-draft.gguf' } });
    // Return to the preset so its in-flight weight is available to cancel.
    fireEvent.change(screen.getByRole('combobox', { name: 'Preset' }), { target: { value: 'qwen3.8-27b-dspark' } });
    const advanced = screen.getByRole('button', { name: /Advanced options/ });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(advanced);
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Context Size' }), { target: { value: '16384' } });
    const handler = socket.on.mock.calls.find(([event]) => event === 'llamaServer:download')?.[1];
    expect(handler).toBeTypeOf('function');
    act(() => handler({ presetId: 'qwen3.8-27b-dspark', role: 'model', received: 1024, total: 4096 }));
    const subscriptions = socket.on.mock.calls.length;
    fireEvent.click(screen.getByRole('link', { name: 'All runtimes' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'MTPLX' })).getByRole('button', { name: 'Configure' }));
    expect(screen.queryByRole('button', { name: /^Cancel$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'llama.cpp progress' }));
    expect(screen.getByRole('spinbutton', { name: 'Context Size' })).toHaveValue(16384);
    expect(screen.getByRole('button', { name: /^Cancel$/ })).toBeVisible();
    expect(socket.on.mock.calls).toHaveLength(subscriptions);
    expect(startLlamaServer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'History back' }));
    expect(screen.getByLabelText('Current route')).toHaveTextContent('/models/llms-runtimes/mtplx');
    fireEvent.click(screen.getByRole('link', { name: 'llama.cpp progress' }));
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
    await waitFor(() => expect(cancelSpecDecodeModelDownload).toHaveBeenCalled());
  });
});

describe('hardware coding-agent profiles', () => {
  it('selects the benchmarked Apple profile by unified-memory tier', () => {
    expect(hardwareLlmRecommendation({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 48 })).toMatchObject({
      id: 'apple-48', runtime: 'MTPLX', harness: 'OpenCode MTPLX TUI', modelLabel: 'Inkling 2 Mini',
    });
    expect(hardwareLlmRecommendation({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 128 })).toMatchObject({
      id: 'apple-128', model: 'Inkling 2 Mini MTPLX Optimized-Speed',
    });
  });

  // The launch context is a memory reservation MTPLX makes up front, so each
  // tier's weights + KV cache have to fit the GPU's default share of unified
  // memory with room left for PortOS, the harness and macOS. Pinning the
  // arithmetic rather than the strings is what stops the next edit from
  // promising a window the machine cannot load.
  it.each([
    [48, 262_144, '256K'],
    [64, 524_288, '512K'],
    [128, 1_048_576, '1M'],
  ])('offers %i GB a launch context its GPU budget can actually reserve', (totalMemoryGb, expected, window) => {
    const profile = hardwareLlmRecommendation({ platform: 'darwin', appleSilicon: true, totalMemoryGb });
    const model = Object.values(CODING_AGENT_MODELS).find((entry) => entry.label === profile.modelLabel);

    expect(profile.contextTokens).toBe(expected);
    expect(profile.contextTokens).toBeLessThanOrEqual(model.maxContextTokens);
    expect(appleGpuBudgetGib(totalMemoryGb) - residentGib(model, profile.contextTokens)).toBeGreaterThanOrEqual(GPU_HEADROOM_GIB);
    expect(profile.note).toContain(`${window} KV cache`);
  });

  it('halves the window until the headroom holds, and refuses a model that cannot fit', () => {
    const model = { weightsGib: 15, kvKbPerToken: 65.5, maxContextTokens: 262_144 };
    // 256K leaves 4.6 GiB of a 48 GB machine's 36 GiB budget, under the 8 GiB reserve.
    expect(launchContextTokens(model, appleGpuBudgetGib(48))).toBe(131_072);
    expect(launchContextTokens({ ...model, weightsGib: 40 }, appleGpuBudgetGib(48))).toBeNull();
  });

  it('selects the llama.cpp path only for the configured RTX 3090 machine', () => {
    expect(hardwareLlmRecommendation({
      platform: 'win32',
      cuda: { maxVramGb: 24, gpus: [{ name: 'NVIDIA GeForce RTX 3090' }] },
    })).toMatchObject({ id: 'rtx-3090', runtime: 'llama.cpp', harness: 'OpenCode llama TUI' });
    expect(hardwareLlmRecommendation({ platform: 'win32', cuda: { maxVramGb: 16, gpus: [{ name: 'NVIDIA GeForce RTX 3090' }] } })).toBeNull();
  });
});

describe('LocalLlmTab backend disable state', () => {
  it('suppresses the offline warning and persists the intentional disabled state', async () => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'lmstudio',
      ollama: { installed: true, available: true, modelCount: 0, models: [] },
      lmstudio: { installed: true, available: false, disabled: false, modelCount: 0, models: [] },
    });
    getLocalLlmStatus.mockResolvedValueOnce({
      backend: 'lmstudio',
      ollama: { installed: true, available: true, modelCount: 0, models: [] },
      lmstudio: { installed: true, available: false, disabled: false, modelCount: 0, models: [] },
    }).mockResolvedValue({
      backend: 'lmstudio',
      ollama: { installed: true, available: true, modelCount: 0, models: [] },
      lmstudio: { installed: true, available: false, disabled: true, modelCount: 0, models: [] },
    });
    await renderRuntimes('lmstudio');
    fireEvent.click(screen.getByTitle('Mark LM Studio as intentionally disabled'));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('localLlm.lmstudio', { disabled: true }));
    await waitFor(() => expect(screen.getByText('Disabled')).toBeInTheDocument());
  });
});

describe('LocalLlmRuntimesView runtime servers', () => {
  it('mounts one control surface covering every local runtime, not just the catalog backends', async () => {
    await renderRuntimes();
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    for (const label of ['Ollama', 'LM Studio', 'llama.cpp', 'MTPLX']) {
      expect(within(card).getByText(label)).toBeInTheDocument();
    }
  });

  // MTPLX starts on demand — the first request routed to it brings it up — and
  // also offers an explicit start when its checkpoint is already cached.
  it('offers MTPLX Start on the unified runtime surface', async () => {
    const { getMtplxServerStatus, startMtplxServer } = await import('../../services/apiLocalLlm.js');
    getMtplxServerStatus.mockResolvedValue({
      installed: true, running: false, supported: true, cachedModels: ['Example/Qwen-MTP'], endpoint: 'http://127.0.0.1:8000/v1',
    });
    startMtplxServer.mockResolvedValue({ online: true });

    await renderRuntimes();
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    const mtplxRow = within(card).getByText('MTPLX').closest('div.flex.flex-col');

    fireEvent.click(within(mtplxRow).getByRole('button', { name: /^Start/ }));
    await waitFor(() => expect(startMtplxServer).toHaveBeenCalledWith({}));
  });

  it('saves an idle window through the settings slice for that runtime', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    const { patchSettingsSlice } = await import('../../services/apiSystem.js');
    getLlamaServerStatus.mockResolvedValue({ installed: true, running: true, idleMinutes: 0, config: {} });

    await renderRuntimes();
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    const llamaRow = within(card).getByText('llama.cpp').closest('div.flex.flex-col');
    const field = within(llamaRow).getByLabelText('Idle release');
    fireEvent.change(field, { target: { value: '30' } });
    fireEvent.blur(field);

    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('localLlm.llama', { idleMinutes: 30 }));
  });

  it('shows an exported backend conflict without a success toast', async () => {
    const { getLocalLlmStatus, switchLocalLlmBackend } = await import('../../services/apiLocalLlm.js');
    const toast = (await import('../ui/Toast')).default;
    const error = 'LLM_BACKEND is exported as ollama. Change or unset that environment override and restart PortOS before setting lmstudio as the default.';
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: { installed: true, available: true, modelCount: 0, models: [] },
      lmstudio: { installed: true, available: true, modelCount: 0, models: [] },
    });
    const realApi = await vi.importActual('../../services/apiLocalLlm');
    switchLocalLlmBackend.mockImplementationOnce(realApi.switchLocalLlmBackend);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 409, json: async () => ({ error, code: 'CONFLICT' }),
    });

    await renderRuntimes('lmstudio');
    fireEvent.click(screen.getByRole('button', { name: 'Set as Default' }));

    try {
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(error));
      expect(switchLocalLlmBackend).toHaveBeenCalledWith('lmstudio');
      expect(toast.success).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports a failed checkpoint download as one error, not an empty success', async () => {
    const { getMtplxServerStatus, pullMtplxModel } = await import('../../services/apiLocalLlm.js');
    const toast = (await import('../ui/Toast')).default;
    getMtplxServerStatus.mockResolvedValue({
      installed: true, running: false, supported: true, cachedModels: [], cacheError: null,
    });
    pullMtplxModel.mockRejectedValue(new Error('no space left on device'));

    await renderRuntimes('mtplx');
    fireEvent.click(screen.getByRole('button', { name: /Download default checkpoint/ }));
    await clickStartDownload();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/no space left on device/)));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('downloads MTPLX\'s own default checkpoint when the cache is empty', async () => {
    const { getMtplxServerStatus, pullMtplxModel } = await import('../../services/apiLocalLlm.js');
    getMtplxServerStatus.mockResolvedValue({
      installed: true, running: false, supported: true, cachedModels: [], cacheError: null,
    });
    pullMtplxModel.mockResolvedValue({ success: true, model: null, cachedModels: ['Example/Qwen-MTP'] });

    await renderRuntimes('mtplx');
    fireEvent.click(screen.getByRole('button', { name: /Download default checkpoint/ }));
    await clickStartDownload();

    // `null` (not a repo id the card invented) = MTPLX's own verified default.
    await waitFor(() => expect(pullMtplxModel).toHaveBeenCalledWith(null, { silent: true }));
  });

  it('confirms Slotstream uninstall and refreshes the runtime row without touching checkpoints', async () => {
    const { getSlotstreamServerStatus, uninstallSlotstream } = await import('../../services/apiLocalLlm.js');
    const idle = { supported: true, installed: true, running: false, cachedModels: ['checkpoint'], canUninstall: true };
    getSlotstreamServerStatus.mockResolvedValue(idle);
    uninstallSlotstream.mockImplementationOnce(async () => {
      getSlotstreamServerStatus.mockResolvedValue({ ...idle, installed: false, canUninstall: false });
      return { success: true, message: 'Slotstream uninstalled' };
    });
    await renderRuntimes();
    const button = await screen.findByRole('button', { name: 'Uninstall' });
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Uninstall Slotstream' });
    expect(within(dialog).getByText(/Downloaded checkpoints, provider presets, and launch settings are kept/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(uninstallSlotstream).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Uninstall Slotstream' })).getByRole('button', { name: 'Uninstall' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uninstall' })).not.toBeInTheDocument());
    expect(uninstallSlotstream).toHaveBeenCalledTimes(1);
  });

  it('removes an unused Slotstream link only after confirmation and a successful response', async () => {
    const { getSlotstreamServerStatus, removeSlotstreamModel } = await import('../../services/apiLocalLlm.js');
    const model = 'unused-checkpoint';
    const active = 'active-checkpoint';
    const activeRow = { id: active, sizeBytes: 2048, linked: false };
    const current = {
      installed: true, supported: true, running: true, managed: true, config: { model: active },
      cachedModels: [active, model],
      cachedModelRows: [activeRow, { id: model, sizeBytes: 1024, linked: true }],
    };
    getSlotstreamServerStatus.mockResolvedValue(current);
    removeSlotstreamModel.mockRejectedValueOnce(new Error('Checkpoint is in use')).mockImplementationOnce(async () => {
      getSlotstreamServerStatus.mockResolvedValue({ ...current, cachedModels: [active], cachedModelRows: [activeRow] });
      return { success: true, model };
    });

    await renderRuntimes('slotstream');
    expect(screen.getByRole('button', { name: `Remove ${active}` })).toBeDisabled();
    expect(screen.getByText(/1 KB.*Linked checkpoint/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: `Remove ${model}` }));
    expect(screen.getByText('Remove this link and keep the original files?')).toBeVisible();
    expect(removeSlotstreamModel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove checkpoint' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Checkpoint is in use'));
    expect(screen.getByRole('button', { name: `Remove ${model}` })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove checkpoint' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: `Remove ${model}` })).toBeNull());
    expect(removeSlotstreamModel).toHaveBeenLastCalledWith(model, { silent: true });
    expect(screen.getByRole('button', { name: `Remove ${active}` })).toBeDisabled();
  });

  it.each([
    ['canceled', { status: 'canceled', canceled: true }],
    ['cancelled', { success: false, cancelled: true }],
  ])('clears a Slotstream download on %s without a failure or completion toast', async (event, outcome) => {
    const { getSlotstreamServerStatus, downloadSlotstreamModel, cancelSlotstreamModelDownload } = await import('../../services/apiLocalLlm.js');
    const toast = (await import('../ui/Toast')).default;
    const model = 'example-org/example-model';
    getSlotstreamServerStatus.mockResolvedValue({
      installed: true, running: false, supported: true, cachedModels: [],
      catalog: [{ id: model, label: 'Example', params: '30B', approxBytes: 1000 }],
    });
    const transfer = Promise.withResolvers();
    downloadSlotstreamModel.mockReturnValueOnce(transfer.promise);
    const cancellation = Promise.withResolvers();
    cancelSlotstreamModelDownload.mockReturnValueOnce(cancellation.promise);

    await renderRuntimes('slotstream');
    fireEvent.change(screen.getByLabelText('Add a checkpoint'), { target: { value: model } });
    const download = screen.getByRole('button', { name: 'Download checkpoint' });
    fireEvent.click(download);
    await clickStartDownload();

    expect(downloadSlotstreamModel).toHaveBeenCalledWith(model, { silent: true });
    const receiveProgress = socket.on.mock.calls.find(([event]) => event === 'slotstream:download')?.[1];
    act(() => receiveProgress({ event: 'start', model, message: 'Starting transfer' }));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    fireEvent.click(cancel);
    expect(cancel).toBeDisabled();
    await act(async () => cancellation.resolve({ success: true, cancelled: true }));
    expect(toast.info).toHaveBeenCalledWith('Cancelling checkpoint download…');
    act(() => receiveProgress({ event, model }));
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(download).toBeDisabled();
    expect(cancelSlotstreamModelDownload).toHaveBeenCalledWith(model, { silent: true });

    await act(async () => transfer.resolve({ ...outcome, model }));

    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(download).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('saves the PM2 process list so the managed daemons survive a reboot', async () => {
    const { saveRuntimeStartupList } = await import('../../services/apiLocalLlm.js');
    saveRuntimeStartupList.mockResolvedValue({ success: true });

    await renderRuntimes();
    fireEvent.click(screen.getByRole('button', { name: /Save PM2 list for reboot/ }));

    await waitFor(() => expect(saveRuntimeStartupList).toHaveBeenCalled());
  });
});

describe('LocalLlmTab runtime context window', () => {
  // Ollama picks the runtime window from VRAM; a harness that overruns it dies
  // mid-task, so the card has to make the loaded window visible.
  const withContext = (contextLength) => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: { installed: true, available: true, modelCount: 0, models: [], contextLength },
      lmstudio: { installed: false, available: false, modelCount: 0, models: [] },
    });
  };

  it('flags a runtime window below the agent floor', async () => {
    withContext({ runtime: 32768, applied: null, agentMinimum: 65536 });
    await renderRuntimes('ollama');
    const badge = screen.getByTitle(/below what an agent harness/);
    expect(badge.textContent).toContain('32K ctx');
    expect(badge.className).toMatch(/text-port-warning/);
  });

  it('shows a generous window without the warning styling', async () => {
    withContext({ runtime: 131072, applied: 131072, agentMinimum: 65536 });
    await renderRuntimes('ollama');
    const badge = screen.getByTitle('Loaded models are running at 128K ctx');
    expect(badge.className || '').not.toMatch(/text-port-warning/);
  });

  it('shows nothing while no model is resident — Ollama has not picked a window yet', async () => {
    withContext({ runtime: null, applied: null, agentMinimum: 65536 });
    await renderRuntimes('ollama');
    expect(screen.queryByTitle(/Loaded models are running at/)).toBeNull();
  });
});

// The launcher presets (and their weights' on-disk state) come from the server
// on the llama-server status response — the component holds no copy.
const specPresets = ({ baseExists = true, draftExists = true, projectorExists = false } = {}) => ([
  {
    id: 'qwen3.8-27b-dspark',
    label: 'Qwen 3.8 27B + DSpark Drafter (Recommended — stock llama.cpp)',
    specType: 'draft-dspark',
    model: {
      role: 'model',
      path: 'models/Qwen3.8-27B-Instruct-Q4_K_M.gguf',
      exists: baseExists,
      sizeBytes: baseExists ? 17_000_000_000 : null,
      repo: 'unsloth/Qwen3.8-27B-GGUF',
      repoUrl: 'https://huggingface.co/unsloth/Qwen3.8-27B-GGUF',
      downloadable: true,
      downloading: false,
    },
    draftModel: {
      role: 'draftModel',
      path: 'models/Qwen3.8-27B-DSpark-bf16.gguf',
      exists: draftExists,
      sizeBytes: draftExists ? 1_200_000_000 : null,
      repo: 'magnitudedev/Qwen3.8-27B-DSpark-GGUF',
      repoUrl: 'https://huggingface.co/magnitudedev/Qwen3.8-27B-DSpark-GGUF',
      downloadable: true,
      downloading: false,
    },
  },
  {
    id: 'qwen3-8b-dspark',
    label: 'Qwen 3 8B + DSpark Drafter (small target)',
    specType: 'draft-dspark',
    model: {
      role: 'model',
      path: 'models/Qwen3-8B-Instruct-Q4_K_M.gguf',
      exists: true,
      sizeBytes: 5_000_000_000,
      repo: 'Qwen/Qwen3-8B-Instruct-GGUF',
      repoUrl: 'https://huggingface.co/Qwen/Qwen3-8B-Instruct-GGUF',
      downloadable: true,
      downloading: false,
    },
    // The 8B DSpark block ships as a tokenizer-less checkpoint that has to be
    // converted against its target — no single-file GGUF to fetch, so this row
    // has to link out instead of offering a button.
    draftModel: {
      role: 'draftModel',
      path: 'models/dspark_qwen3_8b_block7-bf16.gguf',
      exists: false,
      sizeBytes: null,
      repo: null,
      repoUrl: 'https://huggingface.co/models?search=dspark_qwen3_8b_block7-bf16',
      downloadable: false,
      downloading: false,
    },
  },
  // A multimodal preset: one language pack plus a `--mmproj` vision sidecar and
  // no drafter at all. The mixed shape the other two fixtures cannot stand in
  // for, and what the projector rows below are rendered from (#7611).
  {
    id: 'vision-preset',
    label: 'Example Vision 27B — no drafter',
    specType: 'none',
    model: {
      role: 'model',
      path: 'models/Example-Vision-27B-Q4_K_M.gguf',
      exists: true,
      sizeBytes: 6_700_000_000,
      repo: 'example-org/Example-Vision-27B-GGUF',
      repoUrl: 'https://huggingface.co/example-org/Example-Vision-27B-GGUF',
      downloadable: true,
      downloading: false,
    },
    draftModel: null,
    projector: {
      role: 'projector',
      path: 'models/Example-Vision-27B-mmproj-Q8_0.gguf',
      exists: projectorExists,
      sizeBytes: projectorExists ? 629_000_000 : null,
      repo: 'example-org/Example-Vision-27B-GGUF',
      repoUrl: 'https://huggingface.co/example-org/Example-Vision-27B-GGUF',
      downloadable: true,
      downloading: false,
    },
  },
  { id: 'custom', label: 'Custom GGUF / Manual Paths', specType: 'draft-dspark', model: null, draftModel: null, projector: null },
]);

const llamaReady = (overrides = {}) => ({
  installed: true,
  running: false,
  managed: false,
  presets: specPresets(),
  ...overrides,
});

describe('LocalLlmRuntimesView llama-server management', () => {
  // `vi.clearAllMocks()` clears calls but NOT queued `mockResolvedValueOnce`
  // values or implementations, so a test that queues one more than the
  // component consumes leaks it into the next test's first status read. Reset
  // the mock outright here and give it a sane standing default.
  beforeEach(async () => {
    const { getLlamaServerStatus, getLlamaServerUpdateStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockReset();
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    getLlamaServerUpdateStatus.mockReset();
    getLlamaServerUpdateStatus.mockResolvedValue(null);
  });

  it('renders start form and launches server when llama-server is installed', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 12345 });

    await renderRuntimes();

    expect(await screen.findByText(/Launch Speculative Decoding Server/)).toBeInTheDocument();
    const modelInput = screen.getByPlaceholderText(/models\/Qwen3\.8-27B-Instruct/);
    fireEvent.change(modelInput, { target: { value: 'models/my-model.gguf' } });

    const startBtn = screen.getByRole('button', { name: /Start Speculative Server/ });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({
        model: 'models/my-model.gguf',
      }), { silent: true });
    });
  });

  it('starts the locally converted Conversational Gemma with its Voice alias and no drafter', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    const model = '~/.portos/models/Conversational-Gemma-4-31B-Q8_0.gguf';
    const alias = 'Trelis/gemma-4-31B-it-conversational';
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: [...specPresets(), {
      id: 'conversational-gemma-local', label: 'Conversational Gemma 4 31B (locally converted Q8_0)',
      specType: 'none', localBuild: true, alias, ctxSize: 4096,
      model: { role: 'model', path: model, exists: true, downloadable: false },
    }] }));
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 99 });
    await renderRuntimes();
    const preset = await screen.findByRole('combobox', { name: 'Preset' });
    fireEvent.change(preset, { target: { value: 'conversational-gemma-local' } });
    expect(screen.getByRole('textbox', { name: 'Target Base Model (GGUF Path)' })).toHaveValue(model);
    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));
    await waitFor(() => expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({
      model, alias, ctxSize: 4096, specType: 'none', draftModel: '', projector: '', parallel: 1,
    }), { silent: true }));
  });

  it('sends --parallel 1 by default and honours an edited slot count', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 99 });

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    await waitFor(() => expect(screen.queryByText(/Enter a Target Base Model path to enable Start/)).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText('Parallel slots'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));

    await waitFor(() => expect(startLlamaServer).toHaveBeenCalled());
    expect(startLlamaServer.mock.calls[0][0].parallel).toBe(2);
  });

  // An untouched tuning field means "llama.cpp's default", which is not a value
  // PortOS can name. Sending `''` (which the server coerces to 0) or a made-up
  // number would pin a setting the user never chose and make two "default"
  // launches incomparable.
  it('omits an untouched tuning flag from the launch payload entirely', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 99 });

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    await waitFor(() => expect(screen.queryByText(/Enter a Target Base Model path to enable Start/)).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText('Micro-batch (-ub)'), { target: { value: '512' } });
    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));

    await waitFor(() => expect(startLlamaServer).toHaveBeenCalled());
    const payload = startLlamaServer.mock.calls[0][0];
    expect(payload.ubatchSize).toBe(512);
    for (const untouched of ['batchSize', 'threads', 'cacheTypeK', 'cacheTypeV']) {
      expect(payload, untouched).not.toHaveProperty(untouched);
    }
    // A boolean has no "unset" spelling, so it does travel — as `false`, which
    // is what leaves `--flash-attn` off the line.
    expect(payload.flashAttn).toBe(false);
  });

  // The preset select mounts pre-selected, so the form must mount pre-filled too —
  // otherwise Start is disabled while the UI reads as fully configured.
  it('seeds the form from the mounted preset so Start is immediately usable', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 4242 });

    await renderRuntimes();

    await screen.findByText(/Launch Speculative Decoding Server/);
    // Same effect-ordering caveat as above, from the other side: wait for the
    // seeded form rather than asserting the warning is already gone.
    await waitFor(() => expect(screen.queryByText(/Enter a Target Base Model path to enable Start/)).toBeNull());

    const startBtn = screen.getByRole('button', { name: /Start Speculative Server/ });
    expect(startBtn).not.toBeDisabled();
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({
        model: 'models/Qwen3.8-27B-Instruct-Q4_K_M.gguf',
        draftModel: 'models/Qwen3.8-27B-DSpark-bf16.gguf',
        specType: 'draft-dspark',
        parallel: 1,
      }), { silent: true });
    });
  });

  it('explains why Start is disabled once the model path is cleared', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());

    await renderRuntimes();

    const modelInput = await screen.findByLabelText(/Target Base Model \(GGUF Path\)/);
    fireEvent.change(modelInput, { target: { value: '  ' } });

    const startBtn = screen.getByRole('button', { name: /Start Speculative Server/ });
    expect(startBtn).toBeDisabled();
    expect(startBtn).toHaveAttribute('title', expect.stringContaining('required'));
    expect(screen.getByText(/Enter a Target Base Model path to enable Start/)).toBeInTheDocument();
  });

  it('swaps the preset and repoints both model paths', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 7 });

    await renderRuntimes();

    const presetSelect = await screen.findByLabelText('Preset');
    fireEvent.change(presetSelect, { target: { value: 'qwen3-8b-dspark' } });

    expect(screen.getByLabelText(/Target Base Model \(GGUF Path\)/))
      .toHaveValue('models/Qwen3-8B-Instruct-Q4_K_M.gguf');
    expect(screen.getByLabelText(/Draft Model \(Optional\)/))
      .toHaveValue('models/dspark_qwen3_8b_block7-bf16.gguf');

    // This preset's drafter isn't on disk, so Start stays blocked until the
    // user downloads it (or clears the field) — that is the launcher contract,
    // not an incidental fixture detail.
    expect(screen.getByRole('button', { name: /Start Speculative Server/ })).toBeDisabled();
    expect(startLlamaServer).not.toHaveBeenCalled();
  });

  // Coercing a number input on every keystroke snaps it back to its default the
  // moment you clear it to retype, so the default is applied at launch instead.
  it('lets an advanced number field sit empty while retyping and defaults it at launch', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 21 });

    await renderRuntimes();

    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    const gpuLayers = screen.getByLabelText(/GPU Layers/);
    fireEvent.change(gpuLayers, { target: { value: '' } });
    expect(gpuLayers).toHaveValue(null);

    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));

    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ nGpuLayers: 99 }), { silent: true });
    });
  });

  it('keeps an explicit -ngl 0 rather than treating it as unset', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 22 });

    await renderRuntimes();

    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText(/GPU Layers/), { target: { value: '0' } });

    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));

    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ nGpuLayers: 0 }), { silent: true });
    });
  });

  it('lets the user set the model id llama.cpp will answer as', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 23 });

    await renderRuntimes();

    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText(/Model id \(alias\)/), { target: { value: 'dspark' } });
    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));

    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ alias: 'dspark' }), { silent: true });
    });
  });

  it('drops the preset label to Custom once a preset-supplied path is hand-edited', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());

    await renderRuntimes();

    const presetSelect = await screen.findByLabelText('Preset');
    expect(presetSelect).toHaveValue('qwen3.8-27b-dspark');

    fireEvent.change(screen.getByLabelText(/Target Base Model \(GGUF Path\)/), {
      target: { value: 'models/hand-picked.gguf' },
    });

    expect(presetSelect).toHaveValue('custom');
  });

  // The whole point of the weights rows: a missing GGUF used to surface only as
  // a 400 from Start ("The base model was not found at `models/…`") with no
  // stated way to fix it.
  it('offers a download button for a preset GGUF that is not on disk', async () => {
    const { getLlamaServerStatus, downloadSpecDecodeModel } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ baseExists: false }) }));
    downloadSpecDecodeModel.mockResolvedValueOnce({ success: true, path: 'models/Qwen3.8-27B-Instruct-Q4_K_M.gguf' });

    await renderRuntimes();

    await screen.findByText(/Launch Speculative Decoding Server/);
    // The drafter IS on disk, so exactly one row offers a download.
    expect(screen.getByText(/Downloaded \(1\.1 GB\)/)).toBeInTheDocument();
    const downloadBtn = screen.getByRole('button', { name: /^Download$/ });
    fireEvent.click(downloadBtn);
    await clickStartDownload();

    await waitFor(() => {
      expect(downloadSpecDecodeModel).toHaveBeenCalledWith('qwen3.8-27b-dspark', 'model', { silent: true });
    });
  });

  // #7611: a multimodal preset launched text-only and silently, because the
  // launcher had no projector role at all. The user-visible contract is the
  // whole round trip — a row with its own Download button, and the fetched
  // sidecar landing on the launch payload as `projector` — so it is asserted
  // end to end rather than as three separate wiring checks.
  it('downloads a preset projector and sends it on the next start', async () => {
    const { getLlamaServerStatus, downloadSpecDecodeModel, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    // The transfer really does put the file on disk, so the status the card
    // re-reads afterwards has to say so — otherwise this asserts against a
    // state the server can never report.
    let projectorOnDisk = false;
    getLlamaServerStatus.mockImplementation(async () => (
      llamaReady({ presets: specPresets({ projectorExists: projectorOnDisk }) })
    ));
    downloadSpecDecodeModel.mockImplementationOnce(async () => {
      projectorOnDisk = true;
      return { success: true, path: 'models/Example-Vision-27B-mmproj-Q8_0.gguf' };
    });
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 4242 });

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'vision-preset' } });

    // Two rows for a drafter-free multimodal preset: the base model (on disk)
    // and the projector (not yet), so exactly one Download button is offered.
    expect(await screen.findByText('Vision projector')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Download$/ }));
    await clickStartDownload();
    await waitFor(() => {
      expect(downloadSpecDecodeModel).toHaveBeenCalledWith('vision-preset', 'projector', { silent: true });
    });

    fireEvent.click(screen.getByRole('button', { name: /Start Speculative Server/ }));
    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({
        model: 'models/Example-Vision-27B-Q4_K_M.gguf',
        projector: 'models/Example-Vision-27B-mmproj-Q8_0.gguf',
      }), { silent: true });
    });
  });

  // The other half of the same contract: the projector is OPTIONAL, so a preset
  // whose sidecar was never fetched must still start — text-only, with an empty
  // `projector` the server leaves off the launch line entirely.
  it('starts a multimodal preset text-only when its projector is not on disk', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets() }));
    startLlamaServer.mockResolvedValueOnce({ success: true, pid: 4243 });

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'vision-preset' } });
    await screen.findByText('Vision projector');

    const startBtn = screen.getByRole('button', { name: /Start Speculative Server/ });
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);
    await waitFor(() => {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ projector: '' }), { silent: true });
    });
  });

  // A projector already on disk is armed from the moment the preset is picked —
  // there is no second action to discover, and the field under Advanced is where
  // a user clears it back to a text-only launch.
  it('pre-fills the projector field from a preset whose sidecar is already downloaded', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ projectorExists: true }) }));

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'vision-preset' } });

    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    expect(screen.getByLabelText(/Vision Projector/)).toHaveValue('models/Example-Vision-27B-mmproj-Q8_0.gguf');
  });

  // Deleting the sidecar to reclaim disk must not leave its path behind arming a
  // launch line that can no longer load it — that would block Start on a file the
  // user deliberately removed, with the only way to clear it under Advanced.
  it('releases the projector field when its sidecar is deleted', async () => {
    const { getLlamaServerStatus, removeSpecDecodeModel } = await import('../../services/apiLocalLlm.js');
    let projectorOnDisk = true;
    getLlamaServerStatus.mockImplementation(async () => (
      llamaReady({ presets: specPresets({ projectorExists: projectorOnDisk }) })
    ));
    removeSpecDecodeModel.mockImplementationOnce(async () => {
      projectorOnDisk = false;
      return { success: true, deleted: true, path: 'models/Example-Vision-27B-mmproj-Q8_0.gguf' };
    });

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'vision-preset' } });

    const projectorRow = (await screen.findByText('Vision projector')).closest('div').parentElement;
    fireEvent.click(within(projectorRow).getByRole('button', { name: /Delete/ }));
    fireEvent.click(within(projectorRow).getByRole('button', { name: /Delete weights/ }));

    await waitFor(() => {
      expect(removeSpecDecodeModel).toHaveBeenCalledWith('vision-preset', 'projector', { silent: true });
    });
    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    await waitFor(() => expect(screen.getByLabelText(/Vision Projector/)).toHaveValue(''));
    expect(screen.getByRole('button', { name: /Start Speculative Server/ })).toBeEnabled();
  });

  // A dropped request (reload, proxy idle timeout) does not stop the transfer —
  // reporting it as a failure sends the user hunting a problem that isn't there.
  it('reports a lost request as still-running when the server is still downloading', async () => {
    const { getLlamaServerStatus, downloadSpecDecodeModel } = await import('../../services/apiLocalLlm.js');
    const toast = (await import('../ui/Toast')).default;
    const downloading = specPresets({ baseExists: false });
    downloading[0].model.downloading = true;
    // No queued `…Once` values anywhere in this block: a refresh from a
    // finished test can land during the next one and eat a queued entry, which
    // is how this suite went order-dependent. Flip on call count instead.
    let statusCalls = 0;
    getLlamaServerStatus.mockImplementation(async () => {
      statusCalls += 1;
      return llamaReady({ presets: statusCalls === 1 ? specPresets({ baseExists: false }) : downloading });
    });
    downloadSpecDecodeModel.mockRejectedValueOnce(new Error('Failed to fetch'));

    await renderRuntimes();

    fireEvent.click(await screen.findByRole('button', { name: /^Download$/ }));
    await clickStartDownload();

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/still running in the background/));
    });
    expect(toast.error).not.toHaveBeenCalled();
    // Mount + the catch's check + the finally's refresh.
    await waitFor(() => expect(getLlamaServerStatus).toHaveBeenCalledTimes(3));
  });

  it('offers Cancel for a running preset download and calls the cancel endpoint', async () => {
    const { getLlamaServerStatus, cancelSpecDecodeModelDownload } = await import('../../services/apiLocalLlm.js');
    const downloading = specPresets({ baseExists: false });
    downloading[0].model.downloading = true;
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: downloading }));
    cancelSpecDecodeModelDownload.mockResolvedValue({ success: true, cancelled: true });

    await renderRuntimes();
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel$/ }));

    await waitFor(() => {
      expect(cancelSpecDecodeModelDownload).toHaveBeenCalledWith('qwen3.8-27b-dspark', 'model', { silent: true });
    });
  });

  // The "unload this method" cleanup path: a downloaded weight offers Delete,
  // gated behind an inline confirm rather than firing on the first click.
  it('deletes a downloaded preset GGUF after an inline confirm', async () => {
    const { getLlamaServerStatus, removeSpecDecodeModel } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    removeSpecDecodeModel.mockResolvedValue({ success: true, deleted: true, path: 'models/Qwen3.8-27B-Instruct-Q4_K_M.gguf' });

    await renderRuntimes();

    expect(await screen.findByText(/Downloaded \(1\.1 GB\)/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /^Delete$/ })[0]);
    expect(removeSpecDecodeModel).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /Delete weights/ }));

    await waitFor(() => {
      expect(removeSpecDecodeModel).toHaveBeenCalledWith('qwen3.8-27b-dspark', 'model', { silent: true });
    });
  });

  it('backs out of the delete confirm without calling the delete endpoint', async () => {
    const { getLlamaServerStatus, removeSpecDecodeModel } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());

    await renderRuntimes();

    fireEvent.click((await screen.findAllByRole('button', { name: /^Delete$/ }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel$/ }));

    expect(screen.queryByRole('button', { name: /Delete weights/ })).not.toBeInTheDocument();
    expect(removeSpecDecodeModel).not.toHaveBeenCalled();
  });

  it('keeps the missing GGUF guard and Download action while tuning both KV caches', async () => {
    const { getLlamaServerStatus, startLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ baseExists: false }) }));

    await renderRuntimes();

    // `findBy…` on the warning itself: the form is seeded from the presets in
    // an effect, so the Start button can render a tick before the gate that
    // disables it — asserting the button first makes this order-dependent.
    expect(await screen.findByText('Download the base model to enable Start')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText('KV cache K'), { target: { value: 'q8_0' } });
    fireEvent.change(screen.getByLabelText('KV cache V'), { target: { value: 'q4_0' } });

    expect(screen.getByLabelText('Preset')).toHaveValue('qwen3.8-27b-dspark');
    expect(screen.getByRole('button', { name: /^Download$/ })).toBeEnabled();
    expect(screen.getByText('Download the base model to enable Start')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Start Speculative Server/ })).toBeDisabled();
    expect(startLlamaServer).not.toHaveBeenCalled();
  });

  // A drafter with no published single-file GGUF has no Download button — the
  // row must send the user somewhere rather than offering an action that 400s.
  it('links out when a drafter has no automatic Hugging Face source', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());

    await renderRuntimes();

    const presetSelect = await screen.findByLabelText('Preset');
    fireEvent.change(presetSelect, { target: { value: 'qwen3-8b-dspark' } });

    const link = screen.getByRole('link', { name: /Find on Hugging Face/ });
    expect(link).toHaveAttribute('href', 'https://huggingface.co/models?search=dspark_qwen3_8b_block7-bf16');
  });

  it.each(['detail', 'roster'])('locks both install controls during a failing %s install', async (source) => {
    const { getLlamaServerStatus, installLlamaServer } = await import('../../services/apiLocalLlm.js');
    const toast = (await import('../ui/Toast')).default;
    getLlamaServerStatus.mockResolvedValue({ installed: false, running: false, managed: false, presets: specPresets() });
    const pending = Promise.withResolvers();
    installLlamaServer.mockReturnValueOnce(pending.promise);

    await renderRuntimes();

    const detail = await screen.findByRole('button', { name: 'Install llama.cpp' });
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    const row = within(card).getByText('llama.cpp').closest('div.flex.flex-col');
    const roster = within(row).getByRole('button', { name: /^Install/ });
    act(() => {
      fireEvent.click(source === 'detail' ? detail : roster);
      fireEvent.click(source === 'detail' ? roster : detail);
    });

    expect(installLlamaServer).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(detail).toBeDisabled();
    expect(roster).toBeDisabled();

    await act(async () => {
      if (source === 'detail') pending.reject(new Error('Package manager failed'));
      else pending.resolve({ success: false, message: 'Package manager failed' });
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Package manager failed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(detail).toBeEnabled();
    expect(roster).toBeEnabled();
  });

  it('names the install command the SERVER reports, not a hardcoded Homebrew one', async () => {
    // The browser cannot know what OS the install runs on, so this copy has to
    // come off the status payload — a Windows user was previously told to run
    // `brew install llama.cpp`, which does not exist there.
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue({
      installed: false,
      running: false,
      managed: false,
      packageManager: 'winget',
      packageManagerLabel: 'winget',
      installCommand: 'winget install ggml.llamacpp',
      presets: specPresets(),
    });

    await renderRuntimes();

    await screen.findByRole('button', { name: /Install llama\.cpp/ });
    expect(screen.getAllByText('winget install ggml.llamacpp').length).toBeGreaterThan(0);
    expect(screen.queryByText('brew install llama.cpp')).not.toBeInTheDocument();
  });

  it('updates llama.cpp from the unified runtime row', async () => {
    const { getLlamaServerStatus, getLlamaServerUpdateStatus, upgradeLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady());
    getLlamaServerUpdateStatus.mockResolvedValueOnce({
      version: '0.1.1-dev',
      latestVersion: '0.3.0',
      updateAvailable: true,
      canUpgrade: true,
      downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases',
    });
    upgradeLlamaServer.mockResolvedValueOnce({ success: true, note: 'updated and restarted' });

    await renderRuntimes();

    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.3.0' }));

    await waitFor(() => {
      expect(upgradeLlamaServer).toHaveBeenCalledWith();
    });
  });

  it('renders running badge and stops server when llama-server is managed', async () => {
    const { getLlamaServerStatus, stopLlamaServer } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      managed: true,
      presets: specPresets(),
      pid: 9999,
      endpoint: 'http://127.0.0.1:5568/v1',
      config: { model: 'models/base.gguf', draftModel: 'models/draft.gguf', specType: 'draft-dflash', alias: 'dflash' },
    });
    stopLlamaServer.mockResolvedValueOnce({ success: true });

    await renderRuntimes();

    expect(await screen.findByText(/Running \(PID 9999\)/)).toBeInTheDocument();
    expect(screen.getByText(/Providers must send/)).toBeInTheDocument();
    expect(screen.getByText('dflash')).toBeInTheDocument();
    const stopBtn = screen.getByRole('button', { name: /Stop Server/ });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(stopLlamaServer).toHaveBeenCalledWith({ silent: true });
    });
  });

  // `managed` has three states: `true` ours, `false` somebody else's, `null`
  // PM2 could not be read. A truthiness test told a user whose own daemon
  // PortOS had merely failed to read that they had started it in a terminal.
  it('does not call a server external when PM2 could not be read', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      managed: null,
      presets: specPresets(),
      pid: null,
      endpoint: 'http://127.0.0.1:5568/v1',
      config: { model: 'models/base.gguf', specType: 'draft-dflash', alias: 'dflash' },
    });

    await renderRuntimes();

    expect(await screen.findByText(/PM2 status could not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/Running as external process/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stop Server/ })).not.toBeInTheDocument();
  });

  // `localLlm:progress` is shared with the measurement paths, and an overnight
  // sweep emits a `complete` frame PER MODEL. Answering those here would reload
  // the status and re-query the Hugging Face catalog once per measured model,
  // all night, and paint sweep text into the install banner.
  describe('shared progress channel', () => {
    const fireFrame = async (frame) => {
      const handler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')?.[1];
      await act(async () => handler(frame));
    };

    it('ignores assessment and sweep frames on the shared progress event', async () => {
      await renderRuntimes();
      const catalogCalls = getLocalLlmCatalog.mock.calls.length;

      await fireFrame({ scope: 'assessment', event: 'complete', message: 'example-model: fits' });
      await fireFrame({ scope: 'assessment-sweep', event: 'complete', message: 'Sweep complete: 30/30 measured' });

      expect(getLocalLlmCatalog.mock.calls.length).toBe(catalogCalls);
      expect(screen.queryByText(/Sweep complete/)).not.toBeInTheDocument();
    });

    it('still answers the install frames this tab owns', async () => {
      await renderRuntimes();
      await fireFrame({ event: 'progress', message: 'pulling manifest' });
      expect(await screen.findByText(/pulling manifest/)).toBeInTheDocument();
    });
  });

  // The reported dead end: the dedicated Qwen host is enabled from AI Providers
  // and runs as a docker container, so it appeared on no runtime list at all —
  // an operator who came here to stop a local model server found every one they
  // were NOT running and no sign of the one they were.
  describe('dedicated Qwen host row', () => {
    it('refreshes only the dedicated host row when fleet-host:changed arrives', async () => {
      getFleetLlmHost.mockResolvedValue({ enabled: false, listening: false, stoppable: false, recommendation: { supported: true } });
      await renderRuntimes();
      const row = within(screen.getByText('Dedicated Qwen host').closest('div').parentElement);
      expect(row.getByRole('link', { name: 'Set up host' })).toBeVisible();
      expect(socket.emit).toHaveBeenCalledWith('fleet-host:subscribe');
      const backendReads = getLocalLlmStatus.mock.calls.length;
      const runtimeReads = getManagedInklingRuntimeStatus.mock.calls.length;

      getFleetLlmHost.mockResolvedValue({
        enabled: true, listening: true, serving: true, runtimeReachable: true, stoppable: true,
        recommendation: { supported: true },
      });
      const listener = socket.on.mock.calls.findLast(([event]) => event === 'fleet-host:changed')[1];
      await act(async () => { listener({}); });

      expect(row.getByText('Running')).toBeVisible();
      expect(row.getByRole('button', { name: 'Stop' })).toBeEnabled();
      expect(getLocalLlmStatus).toHaveBeenCalledTimes(backendReads);
      expect(getManagedInklingRuntimeStatus).toHaveBeenCalledTimes(runtimeReads);
    });

    it.each([undefined, 'The container could not be stopped'])('reports the stop result (error: %s)', async (error) => {
      const toast = (await import('../ui/Toast')).default;
      stopFleetLlmHost.mockResolvedValueOnce({ success: true, containerStopped: !error, error });
      getFleetLlmHost.mockResolvedValue({
        enabled: true,
        listening: true,
        runtimeReachable: true,
        serving: true,
        stoppable: true,
        endpoint: 'http://host-XXXX.example.ts.net:18022/v1',
        queue: { active: 1, queued: 0 },
        recommendation: { supported: true },
      });
      await renderRuntimes();

      const row = screen.getByText('Dedicated Qwen host').closest('div').parentElement;
      expect(within(row).getByText('Running')).toBeInTheDocument();
      expect(within(row).getByText('1 generating · 0 queued')).toBeInTheDocument();

      fireEvent.click(within(row).getByRole('button', { name: /Stop/ }));
      await waitFor(() => {
        if (error) {
          expect(toast.error).toHaveBeenCalledWith(error);
          expect(toast.success).not.toHaveBeenCalled();
        } else expect(toast.success).toHaveBeenCalledWith('Dedicated Qwen host stopped and its container removed');
      });
    });

    it('offers no Stop on a machine that is not hosting, and still links to the setup page', async () => {
      getFleetLlmHost.mockResolvedValue({ enabled: false, listening: false, runtimeReachable: false, stoppable: false, recommendation: { supported: true } });
      await renderRuntimes();
      const row = screen.getByText('Dedicated Qwen host').closest('div').parentElement;
      expect(within(row).queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument();
      expect(within(row).getByRole('link', { name: 'Set up host' })).toHaveAttribute('href', '/ai/fleet?fleetStep=host');
    });
  });
});
