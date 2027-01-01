import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiLocalLlm.js', () => ({
  getModelScans: vi.fn(async () => ({ scans: [] })),
  getModelScan: vi.fn(),
  runModelScan: vi.fn(),
  getLocalLlmStatus: vi.fn(),
  getLocalLlmCatalog: vi.fn(),
  checkConversationalGemmaAccess: vi.fn(),
  getLocalLlmHuggingFaceSearch: vi.fn(),
  installLocalLlmModel: vi.fn(),
  cancelLocalLlmInstall: vi.fn(),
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
  getSlotstreamServerStatus: vi.fn().mockResolvedValue({ installed: false, running: false, supported: true, cachedModels: [], memoryPlan: { targetGb: 22, expectedPeakGb: 22, expectedWarmDecodeToks: 8, auto: true } }),
  startSlotstreamServer: vi.fn(),
  stopSlotstreamServer: vi.fn(),
  installSlotstream: vi.fn(),
  searchMtplxModels: vi.fn().mockResolvedValue({ models: [], error: null }),
  pullMtplxModel: vi.fn(),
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
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSystemCapabilities: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../services/apiMusic.js', () => ({
  installAudioModel: vi.fn(),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../ui/Toast');

import {
  controlLmStudioService,
  deleteLocalLlmModel,
  getLocalLlmStatus,
  getLocalLlmCatalog,
  checkConversationalGemmaAccess,
  getLocalLlmHuggingFaceSearch,
  installLocalLlmBackend,
  installLocalLlmModel,
  cancelLocalLlmInstall,
  upgradeLocalLlmBackend,
} from '../../services/apiLocalLlm.js';
import { getSystemCapabilities, patchSettingsSlice } from '../../services/apiSystem.js';
import socket from '../../services/socket';
import toast from '../ui/Toast';
import { clickStartDownload } from '../../test/downloadPreflightConfirm.js';
import { recordStatuses } from '../../test/recordStatuses.js';
import LocalLlmLibraryView from './LocalLlmLibraryView.jsx';

// A realistically long HF model id — the shape that got ellipsised to
// "hf.co/sja…" on a phone before the row was allowed to wrap.
const LONG_ID = 'hf.co/example-org/Example-Long-Model-Name-34B-Instruct-GGUF:Q6_K';

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
};

const mountLibrary = (source) => {
  render(
    <MemoryRouter initialEntries={[`/models/llms${source ? `?source=${source}` : ''}`]}>
      <LocalLlmLibraryView />
      <LocationProbe />
    </MemoryRouter>,
  );
};

const renderLibrary = async (source) => {
  mountLibrary(source);
  await waitFor(() => expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'llm-management-panel-library'));
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'llm-library-heading');
  await waitFor(() => expect(getLocalLlmStatus).toHaveBeenCalled());
  await act(async () => {});
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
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

describe('LocalLlmLibraryView information architecture', () => {
  it('gives model installation its own panel without mounting runtime management', async () => {
    const { getLlamaServerStatus, getMtplxServerStatus, getSlotstreamServerStatus } = await import('../../services/apiLocalLlm.js');

    await renderLibrary('recommended');

    expect(screen.getByRole('heading', { name: 'Models' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Local Runtime Servers' })).not.toBeInTheDocument();
    expect(getLlamaServerStatus).not.toHaveBeenCalled();
    expect(getMtplxServerStatus).not.toHaveBeenCalled();
    expect(getSlotstreamServerStatus).not.toHaveBeenCalled();
    await waitFor(() => expect(getLocalLlmCatalog).toHaveBeenCalled());
  });

  it('lists externally served Conversational Gemma without offering an invalid backend install', async () => {
    await renderLibrary('recommended');
    fireEvent.click(screen.getByText('Externally served voice models'));
    const heading = screen.getByRole('heading', { name: 'Conversational Gemma 4 31B' });
    const entry = heading.closest('article');
    expect(within(entry).getByRole('link', { name: 'Model card and access' }))
      .toHaveAttribute('href', 'https://huggingface.co/Trelis/gemma-4-31B-it-conversational');
    expect(within(entry).queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
  });

  it('sends a model that another managed runtime serves to that runtime instead of installing it here', async () => {
    getLocalLlmCatalog.mockResolvedValue({ models: [{
      key: 'managed', name: 'Managed model', category: 'general', recommendedFor: ['general'], capabilities: [],
      repository: 'org/managed', managedRuntime: 'omlx', size: '8 GB', format: 'mlx',
    }] });
    await renderLibrary('recommended');
    const entry = (await screen.findByText('Managed model')).closest('article, li, div.rounded-lg, div');
    expect(screen.getByRole('link', { name: 'Set up Managed model in oMLX' })).toHaveAttribute('href', '/models/llms-runtimes/omlx');
    expect(within(entry).queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install managed/i })).not.toBeInTheDocument();
  });

  it('offers terms and retries the download access check without starting a download', async () => {
    checkConversationalGemmaAccess.mockResolvedValueOnce({ status: 'terms-required' })
      .mockResolvedValueOnce({ status: 'ready' });
    await renderLibrary('recommended');
    fireEvent.click(screen.getByText('Externally served voice models'));
    expect(checkConversationalGemmaAccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check download access' }));
    expect(await screen.findByLabelText('Hugging Face read token')).toBeInTheDocument();
    expect(screen.getByText(/Hugging Face denied access/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Recheck download access' }));
    expect(await screen.findByText('Hugging Face confirmed access to the checkpoint.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Hugging Face read token')).not.toBeInTheDocument();
    expect(installLocalLlmModel).not.toHaveBeenCalled();
  });

  it('keeps the model-abuse guard off the catalog panel', async () => {
    await renderLibrary();

    expect(screen.queryByRole('heading', { name: 'Model-abuse guard' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Models' })).toBeInTheDocument();
  });

  // The two views never mount together, so whichever one is on screen must be the
  // ONLY subscriber to the shared `localLlm:progress` channel — a second one would
  // double every status refetch and catalog re-query the channel triggers.
  it('leaves exactly one subscriber on the shared progress channel', async () => {
    await renderLibrary();

    expect(socket.on.mock.calls.filter(([event]) => event === 'localLlm:progress')).toHaveLength(1);
  });
});

describe('LocalLlmLibraryView source choice', () => {
  const setInstalled = (ollama) => getLocalLlmStatus.mockResolvedValue({
    backend: 'ollama',
    ollama: { installed: true, available: true, models: [], ...ollama },
    lmstudio: { installed: false, available: false, models: [] },
  });
  const pressed = () => within(screen.getByRole('group', { name: 'Model source' })).getByRole('button', { pressed: true });

  it('opens on the installed models without asking for the catalog', async () => {
    await renderLibrary();
    expect(pressed()).toHaveTextContent('Installed (1)');
    expect(screen.getByText(LONG_ID)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Search the/)).not.toBeInTheDocument();
    expect(getLocalLlmCatalog).not.toHaveBeenCalled();
  });

  it('opens on the recommendations when nothing is installed, and stays there after the first install', async () => {
    setInstalled({});
    await renderLibrary();
    expect(pressed()).toHaveTextContent('Recommended');

    setInstalled({ models: [{ id: 'example:7b', name: 'example:7b' }] });
    const progressHandler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')[1];
    await act(async () => progressHandler({ event: 'complete', message: 'example:7b installed' }));
    expect(screen.getByRole('button', { name: 'Installed (1)' })).toBeInTheDocument();
    expect(pressed()).toHaveTextContent('Recommended');
  });

  it('keeps the choice in the URL', async () => {
    await renderLibrary('huggingface');
    expect(pressed()).toHaveTextContent('Hugging Face');
    fireEvent.click(screen.getByRole('button', { name: /^Installed/ }));
    expect(screen.getByTestId('location')).toHaveTextContent('/models/llms?source=installed');
    expect(screen.getByText(LONG_ID)).toBeInTheDocument();
  });

  it('does not report a stopped backend as having no models', async () => {
    setInstalled({ available: false });
    await renderLibrary();
    expect(pressed()).toHaveTextContent(/^Installed$/);
    expect(screen.getByText(/PortOS can list these models once Ollama is running/)).toBeInTheDocument();
    expect(screen.queryByText(/No models installed yet/)).not.toBeInTheDocument();
  });
});

describe('LocalLlmLibraryView model-list diagnostics', () => {
  it('shows an Ollama list failure and clears it after a successful empty refresh', async () => {
    const emptyOllama = {
      installed: true,
      available: true,
      modelCount: 0,
      models: [],
    };
    getLocalLlmStatus.mockResolvedValueOnce({
      backend: 'ollama',
      ollama: { ...emptyOllama, modelsError: 'Ollama model list returned no data' },
      lmstudio: { installed: false, available: false, modelCount: 0, models: [] },
    });

    mountLibrary();

    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Ollama model list returned no data');
    expect(screen.queryByText(/No models installed yet/)).not.toBeInTheDocument();

    getLocalLlmStatus.mockResolvedValueOnce({
      backend: 'ollama',
      ollama: { ...emptyOllama, modelsError: null },
      lmstudio: { installed: false, available: false, modelCount: 0, models: [] },
    });
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No models installed yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

// The Ollama auto-upgrade banner lives beside the install that triggers it. Its
// only entry point is a model install, which is a Model Library action — before
// the view split the banner rendered inside the Runtimes panel, where the flow
// that sets it can never be running, so nobody ever saw it.
describe('LocalLlmLibraryView Ollama auto-upgrade', () => {
  it('surfaces the upgrade banner beside the install that triggered it', async () => {
    installLocalLlmModel.mockRejectedValue(Object.assign(new Error('needs a newer Ollama'), { code: 'OLLAMA_OUTDATED' }));
    // Never resolves — the banner has to be readable while the upgrade runs.
    upgradeLocalLlmBackend.mockReturnValue(new Promise(() => {}));

    await renderLibrary('recommended');
    fireEvent.change(screen.getByLabelText('Install a model by id from Ollama'), { target: { value: 'llama3.2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    await clickStartDownload();

    expect(await screen.findByText('Upgrading Ollama')).toBeInTheDocument();
    expect(screen.getByText(/llama3.2 needs a newer Ollama/)).toBeInTheDocument();
  });
  it('retries the original model pull only after the accepted Ollama job completes', async () => {
    const status = await getLocalLlmStatus.getMockImplementation()();
    const jobId = 'upgrade-job';
    installLocalLlmModel
      .mockRejectedValueOnce(Object.assign(new Error('needs a newer Ollama'), { code: 'OLLAMA_OUTDATED' }))
      .mockResolvedValueOnce({ success: true });
    upgradeLocalLlmBackend.mockResolvedValue({ started: true, jobId });

    await renderLibrary('recommended');
    fireEvent.change(screen.getByLabelText('Install a model by id from Ollama'), { target: { value: 'llama3.2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    await clickStartDownload();
    expect(await screen.findByText('Upgrading Ollama')).toBeInTheDocument();
    expect(installLocalLlmModel).toHaveBeenCalledTimes(1);

    const complete = { kind: 'ollama-upgrade', event: 'complete', jobId, message: 'Ollama upgraded' };
    getLocalLlmStatus.mockResolvedValue({ ...status, ollama: { ...status.ollama, lastJob: { id: jobId, lines: [complete] } } });
    const listener = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')[1];
    await act(async () => listener(complete));

    await waitFor(() => expect(installLocalLlmModel).toHaveBeenCalledTimes(2));
    expect(installLocalLlmModel).toHaveBeenLastCalledWith('ollama', 'llama3.2', { silent: true, force: false });
  });
});

describe('LocalLlmLibraryView backend blockers', () => {
  it('installs a missing catalog backend at the blocker without sending the user to a terminal', async () => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: {
        installed: false,
        available: false,
        canAutoInstall: true,
        modelCount: 0,
        models: [],
      },
      lmstudio: { installed: true, available: true, modelCount: 0, models: [] },
    });

    await renderLibrary();

    const blocker = screen.getByText("Ollama isn't installed yet.").closest('div');
    expect(within(blocker).queryByText(/npm run setup:llm/)).toBeNull();

    fireEvent.click(within(blocker).getByRole('button', { name: 'Install Ollama' }));

    await waitFor(() => expect(installLocalLlmBackend).toHaveBeenCalledWith('ollama'));
  });

  it('offers the vendor download when PortOS cannot auto-install the backend', async () => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'lmstudio',
      ollama: { installed: true, available: true, modelCount: 0, models: [] },
      lmstudio: {
        installed: false,
        available: false,
        canAutoInstall: false,
        downloadUrl: 'https://lmstudio.ai/download',
        modelCount: 0,
        models: [],
      },
    });

    await renderLibrary();

    const blocker = screen.getByText("LM Studio isn't installed yet.").closest('div');
    expect(within(blocker).queryByRole('button', { name: 'Install LM Studio' })).toBeNull();
    expect(within(blocker).getByRole('link', { name: 'Download LM Studio' }))
      .toHaveAttribute('href', 'https://lmstudio.ai/download');
  });
});

describe('LocalLlmLibraryView installed models', () => {
  it('lets a long model id wrap instead of truncating it', async () => {
    await renderLibrary();
    const name = screen.getByText(LONG_ID);
    expect(name.className).toMatch(/\bbreak-all\b/);
    expect(name.className).not.toMatch(/\btruncate\b/);
  });

  it('stacks the row on mobile and keeps it inline from sm up', async () => {
    await renderLibrary();
    // The row is the flex container holding the name; on mobile it stacks so the
    // id gets the full width, and the action row drops beneath it.
    const row = screen.getByText(LONG_ID).closest('.rounded-lg');
    expect(row.className).toMatch(/\bflex-col\b/);
    expect(row.className).toMatch(/\bsm:flex-row\b/);
  });

  it('folds the model size into the wrapping metadata line', async () => {
    await renderLibrary();
    // Size used to be its own fixed-width column competing with the name; it now
    // rides along with params/quant/family so nothing is squeezed out.
    expect(screen.getByText(/^34\.7B · Q6_K · qwen2 · [\d.]+ GB$/)).toBeTruthy();
  });

  it('redownloads an installed model instead of requiring delete-then-install', async () => {
    installLocalLlmModel.mockResolvedValue({ success: true });
    await renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: `Redownload ${LONG_ID}` }));
    await clickStartDownload();
    await waitFor(() => expect(installLocalLlmModel).toHaveBeenCalledWith(
      'ollama',
      LONG_ID,
      expect.objectContaining({ force: true, silent: true }),
    ));
  });

  it('shows a running download with live progress and cancels it', async () => {
    let finish;
    installLocalLlmModel.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    cancelLocalLlmInstall.mockImplementation(async () => {
      finish({ status: 'canceled', canceled: true, modelId: LONG_ID });
      return { success: true };
    });
    await renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: `Redownload ${LONG_ID}` }));
    await clickStartDownload();

    expect(await screen.findByText(`Downloading ${LONG_ID} on Ollama`)).toBeTruthy();
    const progressHandler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')[1];
    act(() => progressHandler({ event: 'start', message: `${LONG_ID}: downloading 42%` }));
    expect(screen.getByRole('progressbar', { name: `${LONG_ID} download progress` })).toHaveAttribute('aria-valuenow', '42');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelLocalLlmInstall).toHaveBeenCalledWith('ollama', LONG_ID);
    await waitFor(() => expect(screen.queryByText(`Downloading ${LONG_ID} on Ollama`)).toBeNull());
    expect(toast.info).toHaveBeenCalledWith(`${LONG_ID} download canceled`);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows a download the server reports after a reload, with its Cancel', async () => {
    const status = await getLocalLlmStatus();
    getLocalLlmStatus.mockResolvedValue({ ...status, installs: [{ backend: 'ollama', modelId: 'example-model:7b', startedAt: '2026-01-01T00:00:00.000Z' }] });
    cancelLocalLlmInstall.mockResolvedValue({ success: true });
    await renderLibrary();
    expect(screen.getByText('Downloading example-model:7b on Ollama')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelLocalLlmInstall).toHaveBeenCalledWith('ollama', 'example-model:7b');
    await act(async () => {});
    // The terminal frame reloads status for a tab that did not start the install.
    getLocalLlmStatus.mockResolvedValue(status);
    const progressHandler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')[1];
    act(() => progressHandler({ event: 'canceled', message: 'example-model:7b download canceled' }));
    await waitFor(() => expect(screen.queryByText('Downloading example-model:7b on Ollama')).toBeNull());
  });

  it('shows no Cancel for a server-reported install that cannot be canceled', async () => {
    const status = await getLocalLlmStatus();
    getLocalLlmStatus.mockResolvedValue({ ...status, installs: [{ backend: 'ollama', modelId: 'example-model:7b', cancelable: false, startedAt: '2026-01-01T00:00:00.000Z' }] });
    await renderLibrary();
    expect(screen.getByText('Downloading example-model:7b on Ollama')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('limits comparisons to six models and navigates with those targets', async () => {
    const models = Array.from({ length: 7 }, (_, index) => ({
      id: `example-model-${index + 1}`,
      name: `Example model ${index + 1}`,
    }));
    getLocalLlmStatus.mockResolvedValue({
      backend: 'ollama',
      ollama: { installed: true, available: true, modelCount: models.length, models },
      lmstudio: { installed: false, available: false, modelCount: 0, models: [] },
    });
    const toast = (await import('../ui/Toast')).default;

    await renderLibrary();
    for (const model of models.slice(0, 6)) {
      fireEvent.click(screen.getByRole('checkbox', { name: `Select ${model.name} for comparison` }));
    }
    fireEvent.click(screen.getByRole('checkbox', { name: `Select ${models[6].name} for comparison` }));
    expect(toast.error).toHaveBeenCalledWith('Compare up to 6 models at once');

    fireEvent.click(screen.getByRole('button', { name: /Compare selected/ }));
    const location = screen.getByTestId('location').textContent;
    expect(location).toMatch(/^\/local-llm\/playground\?/);
    const targets = JSON.parse(new URLSearchParams(location.split('?')[1]).get('targets'));
    expect(targets).toEqual(models.slice(0, 6).map((model) => ({ backend: 'ollama', modelId: model.id })));
  }, 10_000);

  it('requires inline confirmation before deleting an installed model', async () => {
    await renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: `Delete ${LONG_ID}` }));
    expect(screen.getByText('Delete?')).toBeInTheDocument();
    expect(deleteLocalLlmModel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteLocalLlmModel).toHaveBeenCalledWith('ollama', LONG_ID));
  });

  it('tags an LM Studio installed model with its quantization so redownload can evict that GGUF', async () => {
    installLocalLlmModel.mockResolvedValue({ success: true });
    getLocalLlmStatus.mockResolvedValue({
      backend: 'lmstudio',
      ollama: { installed: false, available: false, modelCount: 0, models: [] },
      lmstudio: {
        installed: true,
        available: true,
        modelCount: 1,
        models: [{
          id: 'unsloth/Qwen3.8-27B-GGUF',
          name: 'Qwen3.8 27B',
          quantization: 'UD-Q4_K_M',
        }],
      },
    });
    render(
      <MemoryRouter>
        <LocalLlmLibraryView />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/Installed on LM Studio/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Redownload Qwen3.8 27B' }));
    await clickStartDownload();
    await waitFor(() => expect(installLocalLlmModel).toHaveBeenCalledWith(
      'lmstudio',
      'unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M',
      expect.objectContaining({ force: true }),
    ));
  });

  it('hides redownload when LM Studio did not report a quantization', async () => {
    getLocalLlmStatus.mockResolvedValue({
      backend: 'lmstudio',
      ollama: { installed: false, available: false, modelCount: 0, models: [] },
      lmstudio: {
        installed: true,
        available: true,
        modelCount: 1,
        models: [{ id: 'unsloth/Qwen3.8-27B-GGUF', name: 'Qwen3.8 27B' }],
      },
    });
    render(
      <MemoryRouter>
        <LocalLlmLibraryView />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/Installed on LM Studio/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Redownload/ })).toBeNull();
  });
});

describe('LocalLlmLibraryView recommendations', () => {
  it('separates reduced-safeguard models and shows the sandbox warning with dated provenance', async () => {
    getLocalLlmCatalog.mockResolvedValue({ models: [{
      id: 'example/security', key: 'security', name: 'Security candidate', params: '27B',
      category: 'security-uncensored', recommendedFor: ['security-uncensored'],
      capabilities: ['chat', 'tools', 'code'], reducedSafeguards: true,
      publisherReview: 'reviewed-build', warning: 'Run carefully in a sandbox without secrets.',
      provenance: { checkedAt: '2026-09-06', likes: 100, downloads: 1000, followers: 200,
        repository: 'example/security', revision: 'abc123' },
    }, { id: 'example/specialist', key: 'specialist', name: 'Security specialist',
      category: 'security', recommendedFor: ['security'], reducedSafeguards: false,
      publisherReview: 'established-publisher', capabilities: ['chat', 'reasoning'],
    }] });
    await renderLibrary('recommended');
    expect(await screen.findByText('Security candidate')).toBeTruthy();
    expect(screen.getByRole('note')).toHaveTextContent('sandbox without secrets');
    expect(screen.getByRole('note')).toHaveClass('text-port-warning');
    expect(screen.getByRole('link', { name: 'Reviewed revision' })).toHaveAttribute('href', 'https://huggingface.co/example/security/tree/abc123');
    expect(screen.queryByText('Agents', { exact: true })).toBeNull();
    expect(screen.getAllByText('Security · Uncensored / abliterated').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Security specialists (1)' }));
    expect(screen.getByText('Security specialist')).toBeInTheDocument();
    expect(screen.queryByText('Security candidate')).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('searches Hugging Face with the selected category and keeps the query when switching sources', async () => {
    getLocalLlmHuggingFaceSearch.mockResolvedValue({ models: [] });
    await renderLibrary('recommended');

    const sources = within(screen.getByRole('group', { name: 'Model source' }));
    const recommended = sources.getByRole('button', { name: 'Recommended', pressed: true });
    const huggingFace = sources.getByRole('button', { name: 'Hugging Face', pressed: false });
    expect(recommended).toHaveAttribute('type', 'button');
    expect(huggingFace).toHaveAttribute('type', 'button');
    fireEvent.click(huggingFace);
    expect(sources.getByRole('button', { name: 'Hugging Face', pressed: true })).toBe(huggingFace);
    const query = screen.getByPlaceholderText('Search Hugging Face GGUF models…');
    fireEvent.change(query, { target: { value: 'example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Audio & Music' }));

    expect(screen.getByPlaceholderText('Search Hugging Face audio models…')).toHaveValue('example');
    await waitFor(() => expect(getLocalLlmHuggingFaceSearch)
      .toHaveBeenCalledWith('ollama', 'example', 'audio', 18, { silent: true }));

    fireEvent.click(sources.getByRole('button', { name: 'Recommended', pressed: false }));
    expect(sources.getByRole('button', { name: 'Recommended', pressed: true })).toBe(recommended);
    expect(screen.getByPlaceholderText('Search the Ollama catalog…')).toHaveValue('example');

    const backends = within(screen.getByRole('group', { name: 'Model backend' }));
    const ollama = backends.getByRole('button', { name: 'Ollama', pressed: true });
    const lmStudio = backends.getByRole('button', { name: 'LM Studio', pressed: false });
    expect(ollama).toHaveAttribute('type', 'button');
    expect(lmStudio).toHaveAttribute('type', 'button');
    fireEvent.click(lmStudio);
    expect(backends.getByRole('button', { name: 'LM Studio', pressed: true })).toBe(lmStudio);
    expect(backends.getByRole('button', { name: 'Ollama', pressed: false })).toBe(ollama);
  });

  it.each([
    ['recommended', () => getLocalLlmCatalog, 'Search the Ollama catalog…'],
    ['huggingface', () => getLocalLlmHuggingFaceSearch, 'Search Hugging Face GGUF models…'],
  ])('announces how many models a %s search matches', async (source, api, placeholder) => {
    const model = (id) => ({ id, key: id, name: id, category: 'general' });
    const found = { '': ['a', 'b', 'c'], exam: ['a', 'b'], example: ['a'], nothing: [] };
    api().mockImplementation(async (_backend, query = '') => ({ models: found[query].map(model) }));
    await renderLibrary(source);
    await waitFor(() => expect(screen.getByText('3 models')).toHaveAttribute('role', 'status'));

    const said = recordStatuses();
    const search = async (query, message) => {
      fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value: query } });
      await waitFor(() => expect(said).toContain(message));
    };
    await search('exam', '2 models match "exam"');
    await search('example', '1 model matches "example"');
    await search('nothing', 'No catalog matches for "nothing".');
    expect(said.filter((text) => text !== 'Loading...')).toHaveLength(3);
  });

  it('shows a Gated badge, prerequisite token note, and Accept terms before secondary Install for a gated installable model', async () => {
    getLocalLlmCatalog.mockResolvedValue({
      models: [{
        id: 'hf.co/orcarouter/Qwen3.8-27B-Uncensored-MLX:Q4_K_M',
        key: 'qwen3.8-27b-uncensored-mlx',
        name: 'Qwen3.8 27B Uncensored MLX',
        category: 'general',
        recommendedFor: ['general'],
        params: '27B',
        size: '15 GB',
        description: 'A gated local evaluation model.',
        repository: 'orcarouter/Qwen3.8-27B-Uncensored-MLX',
        gated: true,
        gatedMode: 'manual',
        capabilities: ['chat'],
      }],
    });

    await renderLibrary('recommended');

    expect(await screen.findByText('Gated')).toBeInTheDocument();
    expect(screen.getByText(/manual publisher approval.*Hugging Face token/i)).toBeInTheDocument();
    const termsLink = screen.getByRole('link', { name: /^Accept terms / });
    expect(termsLink).toHaveAttribute('href', 'https://huggingface.co/orcarouter/Qwen3.8-27B-Uncensored-MLX');
    expect(termsLink).toHaveAttribute('target', '_blank');
    const cardInstall = screen.getAllByRole('button', { name: /^Install( |$)/ }).find((button) => !button.disabled);
    expect(cardInstall).toBeTruthy();
    expect(cardInstall).toHaveClass('port-btn-secondary');
    expect(termsLink.compareDocumentPosition(cardInstall) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('reflects automatic review mode for auto-gated Hugging Face models', async () => {
    getLocalLlmHuggingFaceSearch.mockResolvedValue({
      models: [{
        id: 'hf.co/example-org/Auto-Gated-GGUF:Q4_K_M',
        key: 'example-org/Auto-Gated-GGUF',
        name: 'Auto Gated GGUF',
        source: 'huggingface',
        category: 'general',
        params: '7B',
        size: '4.5 GB',
        description: 'Gated HF search result.',
        repository: 'example-org/Auto-Gated-GGUF',
        gated: true,
        gatedMode: 'auto',
        installable: true,
        capabilities: ['chat'],
      }],
    });

    await renderLibrary('huggingface');

    expect(await screen.findByText('Gated')).toBeInTheDocument();
    expect(screen.getByText(/automatic approval.*Hugging Face token/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Accept terms / })).toHaveAttribute('href', 'https://huggingface.co/example-org/Auto-Gated-GGUF');
  });

  it('omits the Gated badge and Accept terms link for ungated Ollama registry models like gemma3:4b', async () => {
    getLocalLlmCatalog.mockResolvedValue({
      models: [{
        id: 'gemma3:4b',
        key: 'gemma3-4b-it',
        name: 'Gemma 3 4B IT',
        category: 'general',
        recommendedFor: ['general', 'vision', 'lightweight'],
        params: '4B',
        size: '3.3 GB',
        description: 'Google lightweight multimodal Gemma 3 4B.',
        repository: 'google/gemma-3-4b-it',
        gated: false,
        gatedMode: null,
        capabilities: ['chat', 'vision'],
      }],
    });

    await renderLibrary('recommended');

    expect(await screen.findByText('Gemma 3 4B IT')).toBeInTheDocument();
    expect(screen.queryByText('Gated')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Accept terms / })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Visit / })).toHaveAttribute('href', 'https://huggingface.co/google/gemma-3-4b-it');
  });

  it('toggles research references on to display reference-only entries with badge, View on Hugging Face, and collapsed provenance disclosure', async () => {
    const repo = 'orcarouter/Inkling-2-Mini-abliterated';
    const refModel = {
      id: repo, key: 'orcarouter-inkling-2-mini-abliterated',
      name: 'OrcaRouter Inkling 2 Mini (research reference)', category: 'security-uncensored',
      recommendedFor: ['security-uncensored'], params: '26.4B', size: '53.5 GB',
      description: 'Gated research reference.', repository: repo,
      gated: true, installable: false, reducedSafeguards: true,
      publisherReview: 'metadata-reviewed',
      note: 'Alternative research build, not the primary recommendation.',
      provenance: { checkedAt: '2026-09-06', likes: 12, downloads: 500, followers: 40, repository: repo, revision: 'deadbeef' },
      capabilities: ['chat', 'reasoning'],
    };
    getLocalLlmCatalog.mockImplementation(async (_backend, _q, opts) => ({
      models: opts?.includeReferences ? [refModel] : [],
    }));

    await renderLibrary('recommended');

    const toggle = screen.getByRole('button', { name: 'Show research references', pressed: false });
    expect(screen.queryByText('OrcaRouter Inkling 2 Mini (research reference)')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Show research references', pressed: true })).toBeInTheDocument();

    await waitFor(() => expect(getLocalLlmCatalog).toHaveBeenCalledWith(
      'ollama', '', expect.objectContaining({ variants: true, includeReferences: true, silent: true }),
    ));
    const refsSection = await screen.findByRole('region', { name: 'Research references' });
    expect(within(refsSection).getByText('Reference only')).toBeInTheDocument();
    expect(within(refsSection).queryByText('Gated')).not.toBeInTheDocument();
    expect(within(refsSection).getByRole('link', { name: /^View on Hugging Face / })).toHaveAttribute('href', `https://huggingface.co/${repo}`);
    expect(within(refsSection).queryByRole('link', { name: /^Accept terms / })).not.toBeInTheDocument();
    const summary = within(refsSection).getByText('Safety & provenance');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText(/weights not inspected/)).toBeInTheDocument();
    expect(within(details).getByRole('link', { name: 'Reviewed revision' })).toHaveAttribute('href', `https://huggingface.co/${repo}/tree/deadbeef`);
    // The independent custom-model form retains its disabled Install button.
    expect(screen.getAllByRole('button', { name: /^Install( |$)/ }).every((button) => button.disabled)).toBe(true);
  });

  it('names each catalog card control after its model, under a heading', async () => {
    getLocalLlmCatalog.mockResolvedValue({ models: ['7B', '14B'].map((size) => ({
      id: `example:${size}`, key: `example-${size}`, name: `Example ${size}`, category: 'general', params: size,
      repository: `example/Model-${size}`, capabilities: ['chat'],
    })) });
    await renderLibrary('recommended');
    for (const size of ['7B', '14B']) {
      expect(await screen.findByRole('button', { name: `Install Example ${size}` })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: `Visit Example ${size}` })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 4, name: `Example ${size}` })).toBeInTheDocument();
    }
  });

  it('shows exact custom GGUF file choices without fake quant install targets', async () => {
    const repo = 'example/Mixed-GGUF';
    getLocalLlmCatalog.mockResolvedValue({ models: [{
      id: `hf.co/${repo}`, key: 'mixed', name: 'Mixed GGUF', repository: repo,
      category: 'security-uncensored', recommendedFor: ['security-uncensored'],
      customGgufFiles: [
        { name: 'Model-Mix-12G.gguf', size: '10.8 GB' },
        { name: 'Model-Mix-16G.gguf', size: '14.6 GB' },
      ],
    }] });
    await renderLibrary('recommended');
    const disclosure = await screen.findByText('Custom GGUF files (2)');
    fireEvent.click(disclosure);
    expect(screen.getByRole('link', { name: 'Model-Mix-16G.gguf' })).toHaveAttribute('href', `https://huggingface.co/${repo}/blob/main/Model-Mix-16G.gguf`);
    expect(screen.queryByLabelText('Quant')).toBeNull();
  });

  it('highlights the flagship general model and surfaces it in its coding use-case filter', async () => {
    getLocalLlmCatalog.mockResolvedValue({
      models: [{
        id: 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M',
        key: 'qwen3.8-27b',
        name: 'Qwen3.8 27B',
        category: 'general',
        recommendedFor: ['general', 'coding', 'reasoning', 'vision', 'multilingual'],
        featured: {
          label: 'Best Qwen3.8 path',
          description: 'For Qwen3.8 CoS tasks, use MTPLX + OpenCode MTPLX TUI; use native MLX when isolated decoder throughput or vision is the priority.',
        },
        params: '27B',
        size: '16.5 GB',
        description: 'A broad local model.',
        note: 'Dynamic 3.0 is baked into the GGUF files — re-download if you already have an older Unsloth Qwen3.8 build.',
        repository: 'unsloth/Qwen3.8-27B-GGUF',
        capabilities: ['chat', 'code', 'reasoning', 'tools', 'vision'],
      }],
    });

    await renderLibrary('recommended');

    expect(await screen.findByText('Best Qwen3.8 path')).toBeTruthy();
    expect(screen.getAllByText('General purpose').length).toBeGreaterThan(0);

    const categories = within(screen.getByRole('group', { name: 'Model category' }));
    const all = categories.getByRole('button', { name: 'All (1)', pressed: true });
    const coding = categories.getByRole('button', { name: 'Coding & agents (1)', pressed: false });
    expect(all).toHaveAttribute('type', 'button');
    expect(coding).toHaveAttribute('type', 'button');
    fireEvent.click(coding);
    expect(categories.getByRole('button', { name: 'Coding & agents (1)', pressed: true })).toBe(coding);
    expect(categories.getByRole('button', { name: 'All (1)', pressed: false })).toBe(all);
    await waitFor(() => expect(screen.getByText('Qwen3.8 27B')).toBeTruthy());
  });

  it('offers redownload on an already-installed catalog card', async () => {
    installLocalLlmModel.mockResolvedValue({ success: true });
    getLocalLlmCatalog.mockResolvedValue({
      models: [{
        id: 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M',
        key: 'qwen3.8-27b',
        name: 'Qwen3.8 27B',
        installed: true,
        category: 'general',
        recommendedFor: ['general'],
        params: '27B',
        size: '16.5 GB',
        description: 'A broad local model.',
        capabilities: ['chat'],
      }],
    });
    await renderLibrary('recommended');
    expect(await screen.findByText('Qwen3.8 27B')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Redownload / }));
    await clickStartDownload();
    await waitFor(() => expect(installLocalLlmModel).toHaveBeenCalledWith(
      'ollama',
      'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M',
      expect.objectContaining({ force: true }),
    ));
  });
});

describe('LocalLlmLibraryView measured fit badge', () => {
  const catalogEntry = (overrides = {}) => ({
    key: 'example-14b',
    id: 'example-model:14b',
    name: 'Example 14B',
    params: '14B',
    description: 'An example instruct model.',
    category: 'general',
    size: '9 GB',
    sizeBytes: 9_000_000_000,
    source: 'catalog',
    ...overrides,
  });

  it('marks a measured verdict as measured and keeps the estimate it overruled in the tooltip', async () => {
    getLocalLlmCatalog.mockResolvedValue({
      models: [catalogEntry({
        fit: 'too-large',
        fitSource: 'measured',
        estimatedFit: 'comfortable',
        measuredFit: 'too-large',
        disagrees: true,
        assessedAt: '2026-01-02T00:00:00.000Z',
      })],
    });
    await renderLibrary('recommended');

    const badge = await screen.findByText(/exceeds RAM \(measured\)/);
    expect(badge).toBeInTheDocument();
    expect(badge.getAttribute('title')).toMatch(/Measured on this machine/);
    // The disagreement is the point — the reader must see what the estimate claimed.
    expect(badge.getAttribute('title')).toMatch(/fits comfortably/);
  });

  it('labels an unmeasured verdict as the estimate it is', async () => {
    getLocalLlmCatalog.mockResolvedValue({ models: [catalogEntry({ fit: 'comfortable', fitSource: 'estimated', estimatedFit: 'comfortable', measuredFit: null })] });
    await renderLibrary('recommended');

    const badge = await screen.findByText('fits comfortably');
    expect(badge.getAttribute('title')).toMatch(/Estimated fit/);
    expect(badge.textContent).not.toMatch(/measured/);
  });

  it('renders the measurement-only verdict the size estimate can never produce', async () => {
    // No amount of free RAM fixes a backend refusing a model, so `incompatible`
    // only ever comes from a real run.
    getLocalLlmCatalog.mockResolvedValue({ models: [catalogEntry({ fit: 'incompatible', fitSource: 'measured', estimatedFit: 'comfortable', measuredFit: 'incompatible', disagrees: true })] });
    await renderLibrary('recommended');

    expect(await screen.findByText(/backend refused it \(measured\)/)).toBeInTheDocument();
  });
});

describe('audio library installation terminal evidence', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    ['data: {"type":"progress","progress":0.5}\n\n', false],
    ['data: {"type":"error","message":"Download failed"}\n\n', false],
    ['data: {"type":"complete"}\n\n', true],
  ])('reports installation result only from terminal evidence %j', async (body, succeeds) => {
    const api = await import('../../services/apiMusic.js');
    const { installAudioModel } = await vi.importActual('../../services/apiMusic.js');
    const { default: toast } = await import('../ui/Toast');
    api.installAudioModel.mockImplementation(installAudioModel);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(body)); c.close();
    } }) }));
    getLocalLlmCatalog.mockResolvedValue({ models: [{ id: 'example/audio', key: 'example-audio', name: 'Example audio',
      repository: 'example/audio', engine: 'musicgen', category: 'audio', size: '1 GB', params: '1B' }] });
    await renderLibrary('recommended');
    const card = (await screen.findByText('Example audio')).closest('.flex-col');
    fireEvent.click(within(card).getByRole('button', { name: /^Install / }));
    await waitFor(() => expect(api.installAudioModel).toHaveBeenCalled());
    await waitFor(() => expect(succeeds ? toast.success : toast.error).toHaveBeenCalledTimes(1));
    expect(succeeds ? toast.error : toast.success).not.toHaveBeenCalled();
  });
});

it('shows loading before the first status read and retries a failed installed-model read', async () => {
  let rejectStatus;
  getLocalLlmStatus.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStatus = reject; }));
  mountLibrary();

  expect(screen.getByRole('status', { name: 'Loading installed models' })).toBeInTheDocument();
  expect(screen.queryByText(/Installed on Ollama/)).not.toBeInTheDocument();
  expect(screen.queryByText(/No models installed yet/)).not.toBeInTheDocument();

  await act(async () => rejectStatus(new Error('Offline')));
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('Could not load installed Ollama models');
  expect(screen.queryByText(/No models installed yet/)).not.toBeInTheDocument();
  fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(LONG_ID)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('retries a failed catalog read and shows the empty copy only when the retry succeeds', async () => {
  getLocalLlmCatalog.mockRejectedValueOnce(new Error('Offline'));
  mountLibrary('recommended');
  expect(screen.queryByText(/No catalog matches/)).not.toBeInTheDocument();

  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('Could not load model catalog');
  expect(screen.queryByText(/No catalog matches/)).not.toBeInTheDocument();
  fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/No catalog matches/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('offers a Start LM Studio button in the catalog banner when lms CLI is installed and the server is stopped', async () => {
  controlLmStudioService.mockResolvedValue({ success: true });
  getLocalLlmStatus.mockResolvedValue({
    backend: 'lmstudio',
    ollama: { installed: false, available: false, modelCount: 0, models: [] },
    lmstudio: { installed: true, available: false, hasCli: true, modelCount: 0, models: [] },
  });
  await renderLibrary();
  expect(screen.getByText(/local server isn't running/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Start LM Studio/i }));
  await waitFor(() => expect(controlLmStudioService).toHaveBeenCalledWith('start'));
});
