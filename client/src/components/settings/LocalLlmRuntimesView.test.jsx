import { installTestHooks, renderRuntimes, RoutedRuntimes, specPresets, llamaReady } from './LocalLlmRuntimesView.testFixtures.jsx';
import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getSplashSlots, getLocalLlmStatus, getLocalLlmCatalog, migrateLocalLlmBackend, getManagedInklingRuntimeStatus, saveSplashContextWindow, saveSplashCacheDisk, saveSplashModel, controlManagedInklingRuntime, switchLocalLlmBackend, getMtplxServerStatus } from '../../services/apiLocalLlm.js';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';
import { patchSettingsSlice } from '../../services/apiSystem.js';
import socket from '../../services/socket';
import toast from '../ui/Toast';
import { clickStartDownload } from '../../test/downloadPreflightConfirm.js';
import { appleGpuBudgetGib, CODING_AGENT_MODELS, GPU_HEADROOM_GIB, hardwareLlmRecommendation, launchContextTokens, residentGib } from './HardwareLlmRecommendation.jsx';

installTestHooks();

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
    await renderRuntimes(null);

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

    const server = within(screen.getByRole('group', { name: id === 'splash' ? 'Splash' : 'mkserve' }));
    fireEvent.click(await server.findByRole('button', { name: /view server logs/i }));
    expect(server.getByText('Fixture startup log')).toBeVisible();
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

  it('saves the Splash SSD cache quota while stopped and disables it while running', async () => {
    const status = { supported: true, state: 'stopped', installed: true, requestedCacheDiskGib: 'auto' };
    getManagedInklingRuntimeStatus.mockResolvedValue(status);
    let finishSave;
    saveSplashCacheDisk.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    await renderRuntimes('splash');
    const quota = screen.getByRole('combobox', { name: 'Splash SSD cache quota' });
    expect(quota).toHaveValue('auto');
    fireEvent.change(quota, { target: { value: '64' } });
    expect(saveSplashCacheDisk).toHaveBeenCalledWith(64);
    expect(quota).toBeDisabled();
    expect(screen.getByTitle('Start the local Splash server')).toBeDisabled();
    getManagedInklingRuntimeStatus.mockResolvedValue({ ...status, requestedCacheDiskGib: 64 });
    await act(async () => finishSave({ requestedCacheDiskGib: 64 }));
    expect(quota).toHaveValue('64');
    getManagedInklingRuntimeStatus.mockResolvedValueOnce({ ...status, state: 'running', managed: true, requestedCacheDiskGib: 64 });
    fireEvent.click(screen.getByRole('button', { name: 'Check Splash status' }));
    await waitFor(() => expect(quota).toBeDisabled());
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
    expect(within(picker).getByRole('option', { name: 'Muse Glimmer 1.5 30B' })).toBeInTheDocument();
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

  it('offers one-click Update while managed Splash is running and explains automatic stop and restart', async () => {
    getManagedInklingRuntimeStatus.mockImplementation(async (id) => id === 'splash'
      ? {
        supported: true,
        installed: true,
        managed: true,
        state: 'running',
        version: '1.7.8',
        targetVersion: '1.9.0',
        updateAvailable: true,
        model: 'inkling2-mini',
        selectedModel: 'inkling2-mini',
        preparedModels: ['inkling2-mini'],
        selectedModelPrepared: true,
      }
      : { supported: false, state: 'unsupported' });
    controlManagedInklingRuntime.mockResolvedValue({ operation: { action: 'upgrade', message: 'Splash: Stopping Splash before updating.' } });
    await renderRuntimes('splash');
    const detail = within(screen.getByRole('button', { name: 'Check Splash status' }).closest('[role="group"]'));
    expect(detail.getByText('Updating stops Splash and restarts it when ready.')).toBeVisible();
    fireEvent.click(detail.getByRole('button', { name: 'Update to v1.9.0' }));
    const dialog = screen.getByRole('dialog', { name: 'Update Splash' });
    expect(within(dialog).getByText(/Stops the running Splash server.*restarts Splash automatically when ready/i)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith('splash', 'upgrade'));
  });

  it('does not offer Update when an external Splash server occupies the port', async () => {
    getManagedInklingRuntimeStatus.mockImplementation(async (id) => id === 'splash'
      ? {
        supported: true,
        installed: true,
        managed: false,
        state: 'external',
        version: '1.7.8',
        targetVersion: '1.9.0',
        updateAvailable: true,
      }
      : { supported: false, state: 'unsupported' });
    await renderRuntimes('splash');
    const detail = within(screen.getByRole('button', { name: 'Check Splash status' }).closest('[role="group"]'));
    expect(detail.queryByRole('button', { name: /Update/i })).not.toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: 'View server logs (1 line)' }));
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

it('offers companion preparation without suggesting a primary Splash restart', async () => {
  getManagedInklingRuntimeStatus.mockImplementation(async (id) => id === 'splash-companion' ? {
    supported: true, installed: true, state: 'stopped', prepared: false, canStart: false, canInstall: true,
  } : { supported: false, state: 'unsupported' });
  controlManagedInklingRuntime.mockResolvedValue({ operation: { action: 'install', message: 'Preparing Glimmer' } });
  await renderRuntimes('splash-companion?from=providers');
  expect(screen.getByLabelText('Current route').textContent).toBe('/models/llms-runtimes/splash?from=providers');
  expect(screen.getByRole('combobox', { name: 'Switch runtime' })).toHaveValue('splash');
  fireEvent.click(await screen.findByRole('button', { name: 'Prepare Muse Glimmer' }));
  await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith('splash-companion', 'install'));
  expect(controlManagedInklingRuntime).not.toHaveBeenCalledWith('splash', expect.anything());
});

it('groups Glimmer and custom instances under one Splash destination with independent controls', async () => {
  const primary = { supported: true, installed: true, state: 'stopped', model: 'inkling2-mini' };
  const companion = { ...primary, prepared: true, canStart: true, endpoint: 'http://127.0.0.1:8004/v1' };
  getManagedInklingRuntimeStatus.mockImplementation(async id => id === 'splash-companion' ? companion : primary);
  getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [{
    name: 'Worker', port: 8010, state: 'running', managed: true, active: true,
    endpoint: 'http://127.0.0.1:8010/v1', model: 'qwen4-35b-a3b', maxMemoryGib: 40, contextWindow: 131072, cacheDiskGib: 32,
  }, {
    name: 'Local vision', port: 8011, state: 'stopped', managed: false, active: false,
    endpoint: 'http://127.0.0.1:8011/v1', model: 'local-gguf-' + 'a'.repeat(64),
    modelLabel: 'Local vision GGUF:Q8', maxMemoryGib: 40, contextWindow: 131072, cacheDiskGib: 32,
  }] });
  controlManagedInklingRuntime.mockResolvedValue({});
  await renderRuntimes(null);
  const roster = within(screen.getByRole('group', { name: 'Splash' }));
  expect(roster.getByText('Glimmer')).toHaveTextContent('Stopped');
  const worker = within(roster.getByRole('group', { name: 'Worker' }));
  expect(worker.getByText('Running')).toBeVisible();
  expect(worker.getByText('http://127.0.0.1:8010/v1')).toBeVisible();
  expect(worker.getByText(/Model: Qwen4-35B-A3B/)).toBeVisible();
  const vision = within(roster.getByRole('group', { name: 'Local vision' }));
  expect(vision.getByText('Stopped')).toBeVisible();
  expect(vision.getByText('http://127.0.0.1:8011/v1')).toBeVisible();
  expect(vision.getByText('Model: Local vision GGUF:Q8')).toBeVisible();
  expect(screen.queryByRole('group', { name: 'Splash Glimmer companion' })).toBeNull();
  await act(async () => fireEvent.click(roster.getByRole('button', { name: 'Configure' })));
  expect(screen.getByLabelText('Current route').textContent).toBe('/models/llms-runtimes/splash');
  const picker = screen.getByRole('combobox', { name: 'Switch runtime' });
  expect(within(picker).queryByRole('option', { name: /Glimmer/ })).toBeNull();
  expect(screen.getByRole('group', { name: 'Worker' })).toBeVisible();
  const glimmer = within(screen.getByRole('group', { name: 'Splash Glimmer companion' }));
  expect(glimmer.getByText(companion.endpoint)).toBeVisible();
  expect(glimmer.getByText(/128K context · 44 GiB/)).toBeVisible();
  expect(glimmer.queryByRole('button', { name: 'Remove configuration' })).toBeNull();
  Object.assign(companion, { state: 'running', managed: true, canStart: false });
  await act(async () => fireEvent.click(glimmer.getByRole('button', { name: 'Start' })));
  expect(controlManagedInklingRuntime).toHaveBeenCalledExactlyOnceWith('splash-companion', 'start');
  expect(screen.getByTitle('Start the local Splash server')).toBeEnabled();
  await act(async () => fireEvent.click(glimmer.getByRole('button', { name: 'Stop' })));
  expect(controlManagedInklingRuntime).toHaveBeenLastCalledWith('splash-companion', 'stop');
  fireEvent.click(screen.getByRole('button', { name: 'Add instance' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft' } });
  fireEvent.change(picker, { target: { value: 'mkserve' } });
  expect(screen.getByRole('button', { name: 'Check mkserve status' })).toBeVisible();
  await act(async () => fireEvent.change(picker, { target: { value: 'splash' } }));
  expect(screen.getByLabelText('Name')).toHaveValue('Draft');
});

it('routes companion progress and cancellation through Splash even when the primary probe fails', async () => {
  const operation = { id: 'companion-prep', action: 'install', message: 'Preparing Glimmer' };
  getManagedInklingRuntimeStatus.mockImplementation(async id => {
    if (id === 'splash') throw new Error('Unavailable');
    return id === 'splash-companion' ? { supported: true, installed: true, operation } : null;
  });
  controlManagedInklingRuntime.mockResolvedValue({ cancelled: true });
  await renderRuntimes(null);
  const link = screen.getByRole('link', { name: 'Splash Glimmer companion progress' });
  expect(link).toHaveAttribute('href', '/models/llms-runtimes/splash');
  fireEvent.click(link);
  const glimmer = within(screen.getByRole('group', { name: 'Splash Glimmer companion' }));
  expect(glimmer.getByText(operation.message)).toBeVisible();
  await act(async () => fireEvent.click(glimmer.getByRole('button', { name: 'Cancel' })));
  expect(controlManagedInklingRuntime).toHaveBeenCalledExactlyOnceWith('splash-companion', 'cancel', { body: JSON.stringify({ operationId: operation.id }) });
});

it('offers the installed GGUF on the primary, reuses preparation and keeps failed slot logs with their instance', async () => {
  const local = { id: `local-gguf-${'b'.repeat(64)}`, label: 'hf.co/example/alternate:BF16', vision: true, size: 50e9, prepared: true };
  const primary = { supported: true, state: 'stopped', installed: true, selectedModel: 'inkling2-mini', selectedModelPrepared: true };
  getManagedInklingRuntimeStatus.mockImplementation(async id => id === 'splash' ? primary : null);
  getSplashSlots.mockResolvedValue({
    supported: true, installed: true, localModels: [local], lastError: 'Could not start', lastErrorPort: 8010,
    slots: [{ name: 'Example', port: 8010, model: local.id, modelLabel: local.label, state: 'stopped',
      prepared: true, contextWindow: 1000000, maxMemoryGib: 40, cacheDiskGib: 32, recentLogs: ['Example failure'] }],
  });
  saveSplashModel.mockImplementation(async id => {
    Object.assign(primary, { selectedModel: id, selectedModelPrepared: true });
    return { ...primary };
  });
  await renderRuntimes('splash');
  const picker = screen.getByRole('combobox', { name: 'Splash model' });
  expect(within(picker).getByRole('option', { name: `${local.label} · prepared` })).toHaveValue(local.id);
  await act(async () => fireEvent.change(picker, { target: { value: local.id } }));
  expect(saveSplashModel).toHaveBeenCalledExactlyOnceWith(local.id);
  expect(picker).toHaveValue(local.id);
  const main = within(screen.getByRole('group', { name: 'Splash' }));
  expect(main.getByText(/Vision projector included/)).toBeVisible();
  expect(main.getByText('Prepared for this Splash release')).toBeVisible();
  expect(main.getByRole('button', { name: 'Start' })).toBeEnabled();
  expect(main.queryByRole('button', { name: /Prepare/ })).toBeNull();
  expect(controlManagedInklingRuntime).not.toHaveBeenCalled();
  const extra = within(screen.getByRole('group', { name: 'Example' }));
  expect(extra.getByRole('alert')).toHaveTextContent('Could not start');
  fireEvent.click(extra.getByRole('button', { name: /View server logs/ }));
  expect(extra.getByText('Example failure')).toBeVisible();

  getSplashSlots.mockResolvedValue({ supported: true, installed: true, localModels: [], slots: [] });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
  expect(picker).toHaveValue(local.id);
  expect(main.getByText(/could not be verified/)).toBeVisible();
  expect(main.queryByRole('button', { name: 'Start' })).toBeNull();
  expect(picker).toBeEnabled();
});

it('prepares a local model on the primary without a model download or startup', async () => {
  const local = { id: `local-gguf-${'c'.repeat(64)}`, label: 'example:BF16', size: 20e9, prepared: false };
  getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [], localModels: [local] });
  getManagedInklingRuntimeStatus.mockImplementation(async id => id === 'splash'
    ? { supported: true, state: 'stopped', installed: true, selectedModel: local.id, selectedModelPrepared: false } : null);
  controlManagedInklingRuntime.mockResolvedValue({});
  await renderRuntimes('splash');
  fireEvent.click(screen.getByRole('button', { name: 'Prepare local GGUF' }));
  expect(controlManagedInklingRuntime).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Verify and prepare' }));
  await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledExactlyOnceWith('splash', 'install'));
});
