import { expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useParams, useNavigate, useLocation } from '../../lib/router/index.js';
import { deleteLocalLlmModel, getLocalLlmStatus, getLocalLlmCatalog, getManagedInklingRuntimeStatus, installLocalLlmBackend, getMtplxServerStatus } from '../../services/apiLocalLlm.js';
import { getSystemCapabilities, patchSettingsSlice } from '../../services/apiSystem.js';
import { __resetProviderCatalogCache } from '../../hooks/useProviderCatalog.js';
import LocalLlmRuntimesView from './LocalLlmRuntimesView.jsx';

vi.mock('../../services/apiLocalLlm.js', () => ({
  getSplashSlots: vi.fn(async () => ({ supported: false, slots: [] })),
  getLocalLlmStatus: vi.fn(),
  getLocalPersistentMindSetup: vi.fn().mockResolvedValue({ applicable: false }),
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
  saveSplashCacheDisk: vi.fn(),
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
  downloadOmlxModel: vi.fn(),
  cancelOmlxModelDownload: vi.fn(),
  removeOmlxModel: vi.fn(),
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
  getProviderCatalog: vi.fn().mockResolvedValue({
    harnesses: [], services: [], bootstraps: [], compatibility: {}, effortLevels: {}, effortLevelsByModel: {}, presets: [],
  }),
}));

vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../ui/Toast');

// A realistically long HF model id — the shape that got ellipsised to
// "hf.co/sja…" on a phone before the row was allowed to wrap.
const LONG_ID = 'hf.co/example-org/Example-Long-Model-Name-34B-Instruct-GGUF:Q6_K';

export function RoutedRuntimes() {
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

function installTestHooks() {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetProviderCatalogCache();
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
}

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

export {
  installTestHooks,
  renderRuntimes,
  specPresets,
  llamaReady,
};
