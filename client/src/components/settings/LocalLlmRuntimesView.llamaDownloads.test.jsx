import { installTestHooks, renderRuntimes } from './LocalLlmRuntimesView.testFixtures.jsx';
import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { clickStartDownload } from '../../test/downloadPreflightConfirm.js';
import socket from '../../services/socket';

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
    // Mount + the catch's check; a transfer still running needs no second read.
    await waitFor(() => expect(getLlamaServerStatus).toHaveBeenCalledTimes(2));
  });

  // The download runs server-side and can finish while this page is not waiting
  // on its HTTP response (reload, second tab, proxy timeout). The socket
  // `complete` frame carries the resolved hub path, which must land in the form
  // so Start does not stay blocked on the stale `models/<file>` placeholder.
  const emitDownloadFrame = (frame) => {
    const handler = socket.on.mock.calls.findLast(([event]) => event === 'llamaServer:download')?.[1];
    expect(handler).toBeTypeOf('function');
    act(() => handler(frame));
  };
  const HUB_BASE = '/hub/models--unsloth--Qwen3.8-27B-GGUF/snapshots/abc/Qwen3.8-27B-Instruct-Q4_K_M.gguf';
  const HUB_DRAFTER = '/hub/models--magnitudedev--Qwen3.8-27B-DSpark-GGUF/snapshots/abc/Qwen3.8-27B-DSpark-bf16.gguf';
  const HUB_PROJECTOR = '/hub/models--example-org--Example-Vision-27B-GGUF/snapshots/abc/Example-Vision-27B-mmproj-Q8_0.gguf';

  it('adopts the hub path for a base model from a socket complete frame', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ baseExists: false }) }));

    await renderRuntimes();
    expect(await screen.findByText('Download the base model to enable Start')).toBeInTheDocument();

    emitDownloadFrame({ presetId: 'qwen3.8-27b-dspark', role: 'model', event: 'complete', path: HUB_BASE });

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Target Base Model (GGUF Path)' })).toHaveValue(HUB_BASE));
    expect(screen.getByRole('button', { name: /Start Speculative Server/ })).toBeEnabled();
  });

  it('adopts the hub path for a drafter model from a socket complete frame', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ draftExists: false }) }));

    await renderRuntimes();
    expect(await screen.findByText('Download the drafter, or clear the field to run without it')).toBeInTheDocument();

    emitDownloadFrame({ presetId: 'qwen3.8-27b-dspark', role: 'draftModel', event: 'complete', path: HUB_DRAFTER });

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Draft Model (Optional)' })).toHaveValue(HUB_DRAFTER));
    expect(screen.getByRole('button', { name: /Start Speculative Server/ })).toBeEnabled();
  });

  it('adopts the hub path for a vision projector from a socket complete frame', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets() }));

    await renderRuntimes();
    await screen.findByText(/Launch Speculative Decoding Server/);
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'vision-preset' } });
    fireEvent.click(await screen.findByRole('button', { name: /Advanced options/ }));
    expect(screen.getByLabelText(/Vision Projector/)).toHaveValue('');

    emitDownloadFrame({ presetId: 'vision-preset', role: 'projector', event: 'complete', path: HUB_PROJECTOR });

    await waitFor(() => expect(screen.getByLabelText(/Vision Projector/)).toHaveValue(HUB_PROJECTOR));
  });

  it('keeps a hand-entered custom path when a socket complete frame arrives', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    getLlamaServerStatus.mockResolvedValue(llamaReady({ presets: specPresets({ baseExists: false }) }));

    await renderRuntimes();
    const field = await screen.findByRole('textbox', { name: 'Target Base Model (GGUF Path)' });
    fireEvent.change(field, { target: { value: '/custom/my-base.gguf' } });

    emitDownloadFrame({ presetId: 'qwen3.8-27b-dspark', role: 'model', event: 'complete', path: HUB_BASE });

    await waitFor(() => expect(getLlamaServerStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('textbox', { name: 'Target Base Model (GGUF Path)' })).toHaveValue('/custom/my-base.gguf');
  });

  // A refresh that reports the weight on disk at its resolved path replaces a
  // stale placeholder for the active preset, even when no frame carried the path.
  it('reconciles a stale models/ placeholder from a status refresh once the weight exists', async () => {
    const { getLlamaServerStatus } = await import('../../services/apiLocalLlm.js');
    let baseOnDisk = false;
    getLlamaServerStatus.mockImplementation(async () => {
      const presets = specPresets({ baseExists: baseOnDisk });
      if (baseOnDisk) presets[0].model.path = HUB_BASE;
      return llamaReady({ presets });
    });

    await renderRuntimes();
    expect(await screen.findByRole('textbox', { name: 'Target Base Model (GGUF Path)' }))
      .toHaveValue('models/Qwen3.8-27B-Instruct-Q4_K_M.gguf');

    baseOnDisk = true;
    emitDownloadFrame({ presetId: 'qwen3.8-27b-dspark', role: 'model', event: 'complete' });

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Target Base Model (GGUF Path)' })).toHaveValue(HUB_BASE));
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
});
