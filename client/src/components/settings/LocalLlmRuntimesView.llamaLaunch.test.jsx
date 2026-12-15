import { installTestHooks, renderRuntimes } from './LocalLlmRuntimesView.testFixtures.jsx';
import { describe, it, expect, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';

installTestHooks();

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
});
