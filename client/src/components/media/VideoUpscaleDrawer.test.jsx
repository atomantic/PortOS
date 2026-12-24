import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as renderPlain, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import VideoUpscaleDrawer from './VideoUpscaleDrawer';
import toast from '../ui/Toast';
import { upscaleVideo, getUpscalePlan, upscaleAdapterDownloadUrl, quoteTopazUpscale, startTopazUpscale } from '../../services/apiImageVideo';

vi.mock('../../services/apiImageVideo', () => ({
  upscaleVideo: vi.fn(),
  getUpscalePlan: vi.fn(),
  upscaleAdapterDownloadUrl: vi.fn(() => null),
  quoteTopazUpscale: vi.fn(),
  startTopazUpscale: vi.fn(),
  realesrganInstallUrl: vi.fn(() => '/api/video-gen/upscale/realesrgan/install'),
}));

vi.mock('../ui/Toast');

const ITEM = { id: 'video-1' };
const render = (ui) => renderPlain(ui, { wrapper: MemoryRouter });

const TOPAZ_QUOTE = {
  token: 'quote-1',
  source: { resolution: { width: 640, height: 480 } },
  normalized: { width: 640, height: 480 },
  padding: { width: 864, height: 486 },
  target: { width: 1920, height: 1080 },
  credits: [8, 9],
};

const READY_PLAN = {
  id: 'video-1',
  method: 'ltx',
  scale: 2,
  alreadyUpscaled: false,
  source: { width: 848, height: 480, fps: 24, frameCount: 121, durationSeconds: 5, hasAudio: false },
  target: { width: 1728, height: 960, frameCount: 129 },
  alignment: {
    spatialMultiple: 64,
    padWidth: 32,
    padHeight: 16,
    padFrames: 8,
    trimFrames: 0,
    paddedSource: { width: 864, height: 480, frameCount: 129 },
    conforming: false,
  },
  runtime: { id: 'ltx25', label: 'LTX-2.5 MLX', supported: true, installed: true, reason: null },
  adapter: {
    key: 'pixel-upscale', label: 'Pixel Spatial Upscaler', repo: 'Lightricks/example', filename: 'weight.safetensors',
    sizeBytes: 327_322_640, gated: true, cached: true,
  },
  baseModel: {
    id: 'ltx25_mlx_q8', name: 'LTX-2.5 MLX Q8', repo: 'Example/ltx25-mlx-q8', revision: 'abc1234',
    path: '/cache/ltx25-mlx-q8', cached: true, reason: null,
    hardwareCompatibility: { state: 'available', reasons: [], requirements: {} },
  },
};

const missingAdapterPlan = () => ({
  ...READY_PLAN,
  adapter: { ...READY_PLAN.adapter, cached: false },
});

const missingBaseModelPlan = () => ({
  ...READY_PLAN,
  baseModel: {
    ...READY_PLAN.baseModel,
    path: null,
    cached: false,
    reason: 'LTX-2.5 MLX Q8 is not downloaded — download or repair it in Video Gen.',
  },
});

const unsupportedRuntimePlan = () => ({
  ...READY_PLAN,
  runtime: { id: null, label: null, supported: false, installed: false, reason: 'No generative upscale backend exists for this platform.' },
  adapter: { ...READY_PLAN.adapter, cached: false },
});

beforeEach(() => {
  vi.clearAllMocks();
  getUpscalePlan.mockResolvedValue({ plan: READY_PLAN });
  upscaleVideo.mockResolvedValue({ ok: true, video: { id: 'video-2', upscaledFrom: 'video-1' } });
});

afterEach(() => vi.unstubAllGlobals());

describe('VideoUpscaleDrawer', () => {
  it('requires an explicit estimate and start before submitting Topaz', async () => {
    quoteTopazUpscale.mockResolvedValue({ quote: TOPAZ_QUOTE });
    startTopazUpscale.mockResolvedValue({ job: { jobId: 'job-1' } });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Topaz Labs cloud/));
    expect(screen.getByRole('button', { name: 'Start Topaz upscale' })).toBeDisabled();
    expect(quoteTopazUpscale).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Get free estimate' }));
    expect(await screen.findByText(/Estimated 8–9 credits/)).toBeInTheDocument();
    expect(startTopazUpscale).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start Topaz upscale' }));
    await waitFor(() => expect(startTopazUpscale).toHaveBeenCalledWith('video-1', 'quote-1', { silent: true }));
  });

  it('ignores an estimate that finishes after switching videos', async () => {
    let resolveQuote;
    quoteTopazUpscale.mockReturnValue(new Promise(resolve => { resolveQuote = resolve; }));
    const view = render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Topaz Labs cloud/));
    fireEvent.click(screen.getByRole('button', { name: 'Get free estimate' }));
    view.rerender(<VideoUpscaleDrawer item={{ id: 'video-2' }} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await act(async () => resolveQuote({ quote: TOPAZ_QUOTE }));
    fireEvent.click(screen.getByLabelText(/Topaz Labs cloud/));
    expect(screen.queryByText(/Estimated 8–9 credits/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Start Topaz upscale' })).toBeDisabled();
  });

  it('requires a fresh Topaz estimate after the model changes', async () => {
    let resolveProteus;
    quoteTopazUpscale
      .mockImplementationOnce(() => new Promise(resolve => { resolveProteus = resolve; }))
      .mockResolvedValueOnce({ quote: { ...TOPAZ_QUOTE, token: 'starlight-quote' } });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Topaz Labs cloud/));
    fireEvent.click(screen.getByRole('button', { name: 'Get free estimate' }));
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'starlight' } });

    await act(async () => resolveProteus({ quote: TOPAZ_QUOTE }));
    const start = screen.getByRole('button', { name: 'Start Topaz upscale' });
    expect(start).toBeDisabled();
    expect(screen.queryByText(/Estimated 8–9 credits/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Get free estimate' }));
    await screen.findByText(/Estimated 8–9 credits/);
    expect(quoteTopazUpscale).toHaveBeenLastCalledWith('video-1', 'starlight', { silent: true });
    expect(start).toBeEnabled();
  });

  it('downloads the adapter through POST and allows an explicit retry after a dropped stream', async () => {
    getUpscalePlan.mockResolvedValue({ plan: missingAdapterPlan() });
    upscaleAdapterDownloadUrl.mockReturnValue('/api/video-gen/ic-loras/pixel-upscale/download');
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.close(); } })));
    vi.stubGlobal('fetch', fetchMock);
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(await screen.findByText(/^Download adapter/));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await screen.findByText(/^Download adapter/);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    fireEvent.click(screen.getByText(/^Download adapter/));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await screen.findByText(/^Download adapter/);
  });
  it('closing the mounted drawer aborts its download and does not restart for another item', async () => {
    getUpscalePlan.mockResolvedValue({ plan: missingAdapterPlan() });
    upscaleAdapterDownloadUrl.mockReturnValue('/api/video-gen/ic-loras/pixel-upscale/download');
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ start() {} })));
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(await screen.findByText(/^Download adapter/));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    view.rerender(<VideoUpscaleDrawer item={null} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    view.rerender(<VideoUpscaleDrawer item={{ id: 'video-other' }} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await screen.findByText(/^Download adapter/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('ignores an old download completion plan response after the item changes', async () => {
    let finishOldPlan;
    getUpscalePlan.mockResolvedValueOnce({ plan: missingAdapterPlan() })
      .mockImplementationOnce(() => new Promise(resolve => { finishOldPlan = resolve; }))
      .mockResolvedValueOnce({ plan: READY_PLAN });
    upscaleAdapterDownloadUrl.mockReturnValue('/api/video-gen/ic-loras/pixel-upscale/download');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"type":"complete"}\n\n')));
    const view = render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(await screen.findByText(/^Download adapter/));
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalledTimes(2));
    view.rerender(<VideoUpscaleDrawer item={{ id: 'video-other' }} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    const radio = screen.getByRole('radio', { name: /LTX-2.5 generative/ });
    await waitFor(() => expect(radio).not.toBeDisabled());
    await act(async () => finishOldPlan({ plan: missingAdapterPlan() }));
    expect(radio).not.toBeDisabled();
    expect(screen.queryByText(/^Download adapter/)).toBeNull();
  });

  it('opening the drawer fetches the plan but queues no mutation', async () => {
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);

    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalledWith('video-1', 'ltx'));
    expect(upscaleVideo).not.toHaveBeenCalled();
  });

  it('choosing Lanczos (the default) submits method: "lanczos"', async () => {
    const onUpscaled = vi.fn();
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={onUpscaled} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: /upscale 2×/i }));

    await waitFor(() => expect(upscaleVideo).toHaveBeenCalledWith('video-1', { method: 'lanczos', silent: true }));
    await waitFor(() => expect(onUpscaled).toHaveBeenCalledWith({ id: 'video-2', upscaledFrom: 'video-1' }));
  });

  it('leaves the drawer of the next video open and ready when an earlier upscale finishes', async () => {
    let finish;
    upscaleVideo.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const onClose = vi.fn();
    const onUpscaled = vi.fn();
    const view = (item) => <VideoUpscaleDrawer item={item} onClose={onClose} onUpscaled={onUpscaled} />;
    const { rerender } = render(view(ITEM));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Upscale 2×' }));
    rerender(view(null));
    rerender(view({ id: 'video-2' }));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Upscale 2×' })).toBeEnabled();
    await act(async () => finish({ video: { id: 'video-1-2x' } }));
    expect(onUpscaled).toHaveBeenCalledWith({ id: 'video-1-2x' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('choosing the generative method submits method: "ltx" and closes on the queued job', async () => {
    // The generative pass answers with a QUEUED JOB, not a finished row (#6511),
    // so the drawer must close on `job` instead of waiting for a `video` that
    // only arrives minutes later, in history.
    upscaleVideo.mockResolvedValue({ ok: true, job: { jobId: 'job-1', position: 1, status: 'queued' } });
    const onClose = vi.fn();
    const onUpscaled = vi.fn();
    render(<VideoUpscaleDrawer item={ITEM} onClose={onClose} onUpscaled={onUpscaled} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    fireEvent.click(screen.getByLabelText(/LTX-2\.5 generative/i));
    fireEvent.click(screen.getByRole('button', { name: /upscale 2×/i }));

    await waitFor(() => expect(upscaleVideo).toHaveBeenCalledWith('video-1', { method: 'ltx', silent: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onUpscaled).not.toHaveBeenCalled();
  });

  it('renders target dimensions and the synthesized-detail warning once generative is picked', async () => {
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    fireEvent.click(screen.getByLabelText(/LTX-2\.5 generative/i));

    expect(screen.getByText(/1728×960/)).toBeTruthy();
    expect(screen.getByText(/synthesized, not pixel-faithfully refined/i)).toBeTruthy();
  });

  it('disables the generative option with a reason when the adapter is not cached', async () => {
    getUpscalePlan.mockResolvedValue({ plan: missingAdapterPlan() });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);

    const radio = await screen.findByLabelText(/LTX-2\.5 generative/i);
    await waitFor(() => expect(radio).toBeDisabled());
    expect(await screen.findByText(/adapter is not downloaded yet/i)).toBeTruthy();
  });

  it('disables the generative option with a reason when the runtime is unready', async () => {
    getUpscalePlan.mockResolvedValue({ plan: unsupportedRuntimePlan() });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);

    const radio = await screen.findByLabelText(/LTX-2\.5 generative/i);
    await waitFor(() => expect(radio).toBeDisabled());
    expect(await screen.findByText(/no generative upscale backend exists/i)).toBeTruthy();
  });

  it('links the credentials page where a cloud method needs a key', async () => {
    getUpscalePlan.mockImplementation(async (_id, method) => ({
      plan: method === 'fal-seedvr2' ? { runtime: { installed: false, reason: 'fal.ai is not configured.' } } : READY_PLAN,
    }));
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Topaz Labs cloud/));
    expect(screen.getByRole('link', { name: 'Settings → Credentials' })).toHaveAttribute('href', '/settings/credentials');
    fireEvent.click(screen.getByLabelText(/SeedVR2 cloud/));
    expect(await screen.findByText(/fal.ai is not configured/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Settings → Credentials' })).toHaveAttribute('href', '/settings/credentials');
  });

  it.each([
    ['ltx', null],
    ['fal-seedvr2', /SeedVR2 cloud/],
    ['realesrgan', /Real-ESRGAN \(local GPU/],
  ])('a failed %s readiness check can be tried again', async (failing, radio) => {
    let fail = true;
    getUpscalePlan.mockImplementation(async (_id, method) => {
      if (method === failing && fail) throw new Error('server restarted');
      return { plan: method === 'realesrgan' ? realesrganPlan('realesrgan-x4plus')
        : method === 'fal-seedvr2' ? { targetResolution: '1080p', runtime: { installed: true }, estimatedCostUsd: 0.4 } : READY_PLAN };
    });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    if (radio) fireEvent.click(screen.getByLabelText(radio));
    expect(await screen.findByText(/server restarted/)).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/server restarted/)).toBeNull());
    if (!radio) await waitFor(() => expect(screen.getByLabelText(/LTX-2\.5 generative/)).toBeEnabled());
    else await waitFor(() => expect(screen.getByRole('button', { name: /^Start / })).toBeEnabled());
  });

  it('renders nothing when no item is open', () => {
    render(<VideoUpscaleDrawer item={null} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    expect(getUpscalePlan).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeFalsy();
  });

  // #6512: the base pack is a third, independent download. Before this the
  // drawer read ready off runtime + adapter alone and offered a button for a
  // job the dispatch refuses with UPSCALE_BASE_MODEL_UNRESOLVED.
  it('disables the generative method when the base model pack is missing', async () => {
    getUpscalePlan.mockResolvedValue({ plan: missingBaseModelPlan() });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    expect(screen.getByLabelText(/LTX-2\.5 generative/i).disabled).toBe(true);
    expect(await screen.findByText(/is not downloaded/i)).toBeTruthy();
  });

  // #6537: the host is a fourth axis. Every download can be present on a machine
  // that still cannot run the pack — the CUDA pack asks for 64 GB of system
  // memory, and on a 32 GB host the render dies inside the runtime's own loader
  // seconds in. The dispatch refuses that host, so the button must not offer it.
  it('disables the generative method when the host cannot run the pack, even with everything downloaded', async () => {
    getUpscalePlan.mockResolvedValue({
      plan: {
        ...READY_PLAN,
        baseModel: {
          ...READY_PLAN.baseModel,
          name: 'LTX-2.5 CUDA Distilled',
          hardwareCompatibility: {
            state: 'unavailable',
            reasons: ['Requires at least 64 GB of system memory'],
            requirements: { minMemoryGb: 64 },
          },
        },
      },
    });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    // The radio starts disabled while loading; wait for the actual plan
    // disclosure before checking the host refusal. A mock call is not a render.
    expect(await screen.findByText(/unavailable on this machine/i)).toBeTruthy();
    expect(screen.getByLabelText(/LTX-2\.5 generative/i).disabled).toBe(true);
    // The adapter IS cached here, so the inline download button would be a
    // pointless offer — a 327 MB pull that changes nothing about the refusal.
    expect(screen.queryByText(/Download adapter/i)).toBeNull();
  });

  // Forward-compat: a plan from an older server carries no annotation. Absent must
  // not read as incompatible, or updating the client alone would disable a
  // button that install has always been able to press.
  it('stays enabled when an older plan carries no host annotation', async () => {
    const { hardwareCompatibility, ...baseModel } = READY_PLAN.baseModel;
    getUpscalePlan.mockResolvedValue({ plan: { ...READY_PLAN, baseModel } });
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalled());

    expect(screen.getByLabelText(/LTX-2\.5 generative/i).disabled).toBe(false);
  });

  it('fetches the SeedVR2 plan on selection, displays estimated cost, and submits method: "fal-seedvr2"', async () => {
    const onClose = vi.fn();
    getUpscalePlan.mockImplementation(async (_id, method) => ({
      plan: method === 'fal-seedvr2'
        ? {
          id: 'video-1',
          method: 'fal-seedvr2',
          targetResolution: '1080p',
          alreadyUpscaled: false,
          target: { width: 1920, height: 1088, frameCount: 121 },
          runtime: { id: 'fal-seedvr2', label: 'fal.ai SeedVR2', supported: true, installed: true, reason: null },
          estimatedCostUsd: 0.3712,
        }
        : READY_PLAN,
    }));
    upscaleVideo.mockResolvedValue({ ok: true, job: { jobId: 'job-fal-1', status: 'queued' } });

    render(<VideoUpscaleDrawer item={ITEM} onClose={onClose} onUpscaled={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/SeedVR2 cloud/i));
    expect(await screen.findByText(/1920×1088/)).toBeInTheDocument();
    expect(screen.getByText(/\$0\.37/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start SeedVR2 upscale' }));
    await waitFor(() => expect(upscaleVideo).toHaveBeenCalledWith('video-1', { method: 'fal-seedvr2', targetResolution: '1080p', silent: true }));
    expect(onClose).toHaveBeenCalled();
  });

  // #19985: the opt-in local Real-ESRGAN lane.
  const realesrganPlan = (model, runtime = {}) => ({
    id: 'video-1',
    method: 'realesrgan',
    alreadyUpscaled: false,
    source: { width: 848, height: 480, fps: 24, frameCount: 121, durationSeconds: 5, hasAudio: true },
    target: { width: 1696, height: 960, frameCount: 121 },
    runtime: {
      id: 'realesrgan-ncnn-vulkan', label: 'Real-ESRGAN (ncnn Vulkan)', supported: true, installed: true, verified: true, reason: null, gpu: 'Example GPU',
      installTarget: { version: 'v0.2.5.0', archive: 'realesrgan-ncnn-vulkan-20220424-macos.zip', sizeBytes: 51_817_124, releasePage: 'https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0' },
      model: { id: model, label: model, nativeScale: model === 'realesrgan-x4plus' ? 4 : 2 },
      ...runtime,
    },
  });

  it('shows the Real-ESRGAN install target and blocks submit until it is installed', async () => {
    getUpscalePlan.mockImplementation(async (_id, method, options) => ({
      plan: method === 'realesrgan'
        ? realesrganPlan(options.realesrganModel, { installed: false, verified: false, reason: 'Real-ESRGAN (ncnn Vulkan) is not installed on this machine.' })
        : READY_PLAN,
    }));
    render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalledWith('video-1', 'ltx'));
    // Nothing about Real-ESRGAN is read until it is picked.
    expect(getUpscalePlan).not.toHaveBeenCalledWith('video-1', 'realesrgan', expect.anything());
    fireEvent.click(screen.getByLabelText(/Real-ESRGAN \(local GPU/));
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalledWith('video-1', 'realesrgan', { realesrganModel: 'realesrgan-x4plus' }));
    expect(await screen.findByText(/not installed on this machine/)).toBeInTheDocument();
    expect(screen.getByText(/realesrgan-ncnn-vulkan-20220424-macos\.zip/)).toBeInTheDocument();
    expect(screen.getByText(/1696×960/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Install Real-ESRGAN/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Real-ESRGAN upscale' })).toBeDisabled();
    expect(upscaleVideo).not.toHaveBeenCalled();
  });

  it('queues Real-ESRGAN with the selected weights and Music Video attribution', async () => {
    const onClose = vi.fn();
    getUpscalePlan.mockImplementation(async (_id, method, options) => ({
      plan: method === 'realesrgan' ? realesrganPlan(options.realesrganModel) : READY_PLAN,
    }));
    upscaleVideo.mockResolvedValue({ ok: true, job: { jobId: 'job-resr-1', status: 'queued' } });
    render(<VideoUpscaleDrawer item={ITEM} onClose={onClose} onUpscaled={vi.fn()} musicVideo={{ projectId: 'mv-1', sceneId: 'mvs-1' }} />);
    fireEvent.click(screen.getByLabelText(/Real-ESRGAN \(local GPU/));
    expect(await screen.findByText(/Installed and checked on Example GPU/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Weights'), { target: { value: 'realesr-animevideov3' } });
    await waitFor(() => expect(getUpscalePlan).toHaveBeenCalledWith('video-1', 'realesrgan', { realesrganModel: 'realesr-animevideov3' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Real-ESRGAN upscale' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start Real-ESRGAN upscale' }));
    await waitFor(() => expect(upscaleVideo).toHaveBeenCalledWith('video-1', {
      method: 'realesrgan', realesrganModel: 'realesr-animevideov3', musicVideoProjectId: 'mv-1', sceneId: 'mvs-1', silent: true,
    }));
    expect(onClose).toHaveBeenCalled();
  });

  describe('loading toast lifecycle', () => {
    const submitRealesrgan = async () => {
      vi.mocked(toast.loading).mockReturnValue('loading-toast');
      getUpscalePlan.mockImplementation(async (_id, method, options) => ({
        plan: method === 'realesrgan' ? realesrganPlan(options.realesrganModel) : READY_PLAN,
      }));
      render(<VideoUpscaleDrawer item={ITEM} onClose={vi.fn()} onUpscaled={vi.fn()} />);
      fireEvent.click(screen.getByLabelText(/Real-ESRGAN \(local GPU/));
      const start = await screen.findByRole('button', { name: 'Start Real-ESRGAN upscale' });
      await waitFor(() => expect(start).not.toBeDisabled());
      fireEvent.click(start);
      await waitFor(() => expect(upscaleVideo).toHaveBeenCalled());
    };

    it('replaces the loading toast with the queued confirmation', async () => {
      upscaleVideo.mockResolvedValue({ ok: true, job: { jobId: 'job-resr-1', status: 'queued' } });
      await submitRealesrgan();
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Queued — watch it in the render queue', { id: 'loading-toast' }));
      expect(toast.dismiss).not.toHaveBeenCalled();
    });

    it('replaces the loading toast with the failure message', async () => {
      upscaleVideo.mockRejectedValue(new Error('Real-ESRGAN runtime crashed'));
      await submitRealesrgan();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Real-ESRGAN runtime crashed', { id: 'loading-toast' }));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.dismiss).not.toHaveBeenCalled();
    });

    it('dismisses the loading toast when the server answers with neither a job nor a video', async () => {
      upscaleVideo.mockResolvedValue({ ok: true });
      await submitRealesrgan();
      await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith('loading-toast'));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});
