import { installTestHooks, renderRuntimes, specPresets, llamaReady } from './LocalLlmRuntimesView.testFixtures.jsx';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getLocalLlmStatus, getLocalLlmCatalog, getManagedInklingRuntimeStatus, } from '../../services/apiLocalLlm.js';
import { getFleetLlmHost, stopFleetLlmHost } from '../../services/apiProviders';
import socket from '../../services/socket';
import toast from '../ui/Toast';
import { clickStartDownload } from '../../test/downloadPreflightConfirm.js';

installTestHooks();

describe('LocalLlmRuntimesView runtime servers', () => {
  it('mounts one control surface covering every local runtime, not just the catalog backends', async () => {
    await renderRuntimes(null);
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

    await renderRuntimes(null);
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    const mtplxRow = within(card).getByText('MTPLX').closest('div.flex.flex-col');

    fireEvent.click(within(mtplxRow).getByRole('button', { name: /^Start/ }));
    await waitFor(() => expect(startMtplxServer).toHaveBeenCalledWith({}));
  });

  it('saves an idle window through the settings slice for that runtime', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    const { patchSettingsSlice } = await import('../../services/apiSystem.js');
    getLlamaServerStatus.mockResolvedValue({ installed: true, running: true, idleMinutes: 0, config: {} });

    await renderRuntimes(null);
    const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
    const llamaRow = within(card).getByText('llama.cpp').closest('div.flex.flex-col');
    const field = within(llamaRow).getByLabelText('Idle release');
    fireEvent.change(field, { target: { value: '30' } });
    fireEvent.blur(field);

    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('localLlm.llama', { idleMinutes: 30 }));
  });

  describe('a tap that leaves the idle window and presses another control', () => {
    const mount = async () => {
      const { getMtplxServerStatus, startMtplxServer } = await import('../../services/apiLocalLlm.js');
      const { patchSettingsSlice } = await import('../../services/apiSystem.js');
      const stored = { installed: true, running: false, supported: true, cachedModels: ['Example/Qwen-MTP'], idleMinutes: 0, keepLoaded: false };
      const held = [];
      getMtplxServerStatus.mockImplementation(async () => ({ ...stored }));
      startMtplxServer.mockResolvedValue({ online: true });
      patchSettingsSlice.mockImplementation((_slice, patch) => new Promise((resolve, reject) => {
        held.push((ok) => act(async () => {
          if (!ok) { reject(new Error('Not saved')); return; }
          Object.assign(stored, patch);
          resolve({});
        }));
      }));
      await renderRuntimes(null);
      const card = screen.getByRole('heading', { name: 'Local Runtime Servers' }).closest('div.bg-port-card');
      const row = within(within(card).getByText('MTPLX').closest('div.flex.flex-col'));
      fireEvent.click(row.getByText('Startup & residency'));
      const field = row.getByLabelText('Idle release');
      await userEvent.click(field);
      fireEvent.change(field, { target: { value: '30' } });
      return { row, field, held, start: startMtplxServer, readStatus: getMtplxServerStatus, sent: () => patchSettingsSlice.mock.calls.map(([, patch]) => patch) };
    };

    it('saves the window and then Keep loaded', async () => {
      const { row, field, held, sent } = await mount();
      await userEvent.click(row.getByLabelText('Keep MTPLX loaded'));
      expect(sent()).toEqual([{ idleMinutes: 30 }]);
      await held[0](true);
      expect(sent()[1]).toEqual({ keepLoaded: true });
      await held[1](true);
      expect(field).toHaveValue(30);
      expect(row.getByLabelText('Keep MTPLX loaded')).toBeChecked();
    });

    it('goes back to the stored window when it fails, and still saves Keep loaded', async () => {
      const { row, field, held, sent } = await mount();
      await userEvent.click(row.getByLabelText('Keep MTPLX loaded'));
      await held[0](false);
      expect(field).toHaveValue(0);
      await held[1](true);
      expect(sent()).toEqual([{ idleMinutes: 30 }, { keepLoaded: true }]);
      expect(row.getByLabelText('Keep MTPLX loaded')).toBeChecked();
    });

    it('starts the server once, after the window is saved, and shows that window before the next status read', async () => {
      const { row, field, held, start, readStatus } = await mount();
      readStatus.mockImplementation(() => new Promise(() => {}));
      const button = row.getByRole('button', { name: /^Start/ });
      await userEvent.click(button);
      await userEvent.click(button);
      expect(start).not.toHaveBeenCalled();
      await held[0](true);
      expect(start).toHaveBeenCalledOnce();
      expect(field).toHaveValue(30);
    });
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

  it('downloads, cancels and removes a reviewed oMLX model from its runtime page', async () => {
    const { getManagedInklingRuntimeStatus, downloadOmlxModel, cancelOmlxModelDownload, removeOmlxModel } = await import('../../services/apiLocalLlm.js');
    const small = { id: 'small', label: 'Small', repo: 'org/small', downloadBytes: 8e9, contextWindow: 262144, license: 'Apache-2.0', installed: false, resumable: false };
    const ready = { ...small, id: 'ready', label: 'Ready', repo: 'org/ready', installed: true, warning: 'Reduced safeguards.' };
    let status = { supported: true, installed: true, state: 'stopped', managed: false, models: [small, ready] };
    getManagedInklingRuntimeStatus.mockImplementation(async () => status);
    const transfer = Promise.withResolvers();
    downloadOmlxModel.mockReturnValueOnce(transfer.promise);
    cancelOmlxModelDownload.mockResolvedValue({ success: true, cancelled: true });
    removeOmlxModel.mockResolvedValue({ success: true });
    await renderRuntimes('omlx');
    expect(screen.getByText('Reduced safeguards.')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Download Small' }));
    expect(downloadOmlxModel).not.toHaveBeenCalled();
    await clickStartDownload();
    expect(downloadOmlxModel).toHaveBeenCalledWith('small', { silent: true });
    const progress = socket.on.mock.calls.filter(([name]) => name === 'omlx:download').at(-1)[1];
    act(() => progress({ event: 'progress', model: 'small', received: 5, total: 10, message: 'Downloading Small' }));
    expect(screen.getByRole('progressbar')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Remove Ready' })).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
    expect(cancelOmlxModelDownload).toHaveBeenCalledWith('small', { silent: true });
    status = { ...status, models: [{ ...small, resumable: true }, ready] };
    await act(async () => transfer.resolve({ canceled: true }));
    expect(await screen.findByRole('button', { name: 'Resume download of Small' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Ready' }));
    expect(removeOmlxModel).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove model' })));
    expect(removeOmlxModel).toHaveBeenCalledWith('ready', { silent: true });
  });

  it('keeps oMLX models from being removed while the server runs', async () => {
    const { getManagedInklingRuntimeStatus } = await import('../../services/apiLocalLlm.js');
    getManagedInklingRuntimeStatus.mockResolvedValue({
      supported: true, installed: true, state: 'running', managed: true,
      models: [{ id: 'ready', label: 'Ready', repo: 'org/ready', downloadBytes: 1, contextWindow: 262144, license: 'MIT', installed: true },
        { id: 'mine', label: 'Mine', repo: 'org/mine', downloadBytes: 1, contextWindow: 262144, license: 'MIT', installed: false, conflict: true }],
    });
    await renderRuntimes('omlx');
    expect(screen.getByRole('button', { name: 'Remove Ready' })).toBeDisabled();
    expect(screen.getByText(/Stop and start it to serve a model/)).toBeVisible();
    expect(screen.getByText(/PortOS did not download/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Download Mine' })).not.toBeInTheDocument();
  });

  it('confirms Slotstream uninstall and refreshes the runtime row without touching checkpoints', async () => {
    const { getSlotstreamServerStatus, uninstallSlotstream } = await import('../../services/apiLocalLlm.js');
    const idle = { supported: true, installed: true, running: false, cachedModels: ['checkpoint'], canUninstall: true };
    getSlotstreamServerStatus.mockResolvedValue(idle);
    uninstallSlotstream.mockImplementationOnce(async () => {
      getSlotstreamServerStatus.mockResolvedValue({ ...idle, installed: false, canUninstall: false });
      return { success: true, message: 'Slotstream uninstalled' };
    });
    await renderRuntimes(null);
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

  describe('download bar recovery', () => {
    const model = 'example-org/example-model';
    const api = () => import('../../services/apiLocalLlm.js');
    const listener = (event) => socket.on.mock.calls.filter(([name]) => name === event).at(-1)[1];
    const startSlotstream = async () => {
      const { getSlotstreamServerStatus } = await api();
      getSlotstreamServerStatus.mockResolvedValue({
        installed: true, running: false, supported: true, cachedModels: [],
        catalog: [{ id: model, label: 'Example', params: '30B', approxBytes: 1000 }],
      });
      await renderRuntimes('slotstream');
      fireEvent.change(screen.getByLabelText('Add a checkpoint'), { target: { value: model } });
      fireEvent.click(screen.getByRole('button', { name: 'Download checkpoint' }));
      await clickStartDownload();
    };

    it('clears an MTPLX bar when the pull fails without a typed error code', async () => {
      const { getMtplxServerStatus, pullMtplxModel } = await api();
      getMtplxServerStatus.mockResolvedValue({ installed: true, running: false, supported: true, cachedModels: [] });
      const transfer = Promise.withResolvers();
      pullMtplxModel.mockReturnValueOnce(transfer.promise);
      await renderRuntimes('mtplx');
      fireEvent.click(screen.getByRole('button', { name: 'Download default checkpoint' }));
      await clickStartDownload();
      await act(async () => listener('mtplx:download')({ event: 'start', model: null, message: 'Resolving…' }));
      await act(async () => transfer.resolve({ success: false, error: 'boom' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('MTPLX download failed: boom'));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull());
      expect(screen.getByRole('button', { name: 'Download default checkpoint' })).toBeEnabled();
    });

    it('clears a stale MTPLX bar when Cancel finds nothing running', async () => {
      const { getMtplxServerStatus, pullMtplxModel, cancelMtplxModelPull } = await api();
      getMtplxServerStatus.mockResolvedValue({ installed: true, running: false, supported: true, cachedModels: [] });
      pullMtplxModel.mockReturnValueOnce(new Promise(() => {}));
      cancelMtplxModelPull.mockResolvedValueOnce({ success: true, cancelled: false });
      await renderRuntimes('mtplx');
      fireEvent.click(screen.getByRole('button', { name: 'Download default checkpoint' }));
      await clickStartDownload();
      await act(async () => listener('mtplx:download')({ event: 'start', model: null, message: 'Resolving…' }));
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
      expect(toast.info).toHaveBeenCalledWith('No checkpoint download is running');
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    });

    it('keeps the active Slotstream bar when a second request is refused with 409', async () => {
      const { downloadSlotstreamModel } = await api();
      const refused = Promise.withResolvers();
      downloadSlotstreamModel.mockReturnValueOnce(refused.promise);
      await startSlotstream();
      act(() => listener('slotstream:download')({ event: 'progress', model, received: 5, total: 10 }));
      await act(async () => refused.reject(Object.assign(new Error('busy'), { code: 'SLOTSTREAM_DOWNLOAD_IN_FLIGHT' })));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Slotstream download failed: busy'));
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();
    });

    it('clears a stale Slotstream bar when Cancel finds nothing running', async () => {
      const { downloadSlotstreamModel, cancelSlotstreamModelDownload } = await api();
      downloadSlotstreamModel.mockReturnValueOnce(new Promise(() => {}));
      cancelSlotstreamModelDownload.mockResolvedValueOnce({ success: true, cancelled: false });
      await startSlotstream();
      act(() => listener('slotstream:download')({ event: 'progress', model, received: 5, total: 10 }));
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    });

    it('refreshes the runtime status after a socket reconnect while a bar is active', async () => {
      const { getSlotstreamServerStatus, downloadSlotstreamModel } = await api();
      downloadSlotstreamModel.mockReturnValueOnce(new Promise(() => {}));
      await startSlotstream();
      act(() => listener('slotstream:download')({ event: 'progress', model, received: 5, total: 10 }));
      const before = getSlotstreamServerStatus.mock.calls.length;
      // A reconnect reaches all subscribers, including the Splash instance list.
      await act(async () => {
        for (const [event, handler] of socket.on.mock.calls) if (event === 'connect') handler();
      });
      expect(getSlotstreamServerStatus.mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('saves the PM2 process list so the managed daemons survive a reboot', async () => {
    const { saveRuntimeStartupList } = await import('../../services/apiLocalLlm.js');
    saveRuntimeStartupList.mockResolvedValue({ success: true });

    await renderRuntimes(null);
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
      await renderRuntimes(null);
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
      await renderRuntimes(null);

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
      await renderRuntimes(null);
      const row = screen.getByText('Dedicated Qwen host').closest('div').parentElement;
      expect(within(row).queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument();
      expect(within(row).getByRole('link', { name: 'Set up host' })).toHaveAttribute('href', '/ai/fleet?fleetStep=host');
    });
  });
});
