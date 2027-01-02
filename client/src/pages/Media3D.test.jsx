afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({ default: {
  on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
  off: (event, fn) => socketHandlers.get(event)?.delete(fn),
} }));
const emitModel = async (event, payload) => act(async () => {
  for (const fn of socketHandlers.get(event) || []) fn(payload);
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { imageTo3dTarget } from '../test/imageTo3dTargetFixture';
import Media3D from './Media3D';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...a) => postMock.getInstanceFeatures(...a),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...a) => postMock.getPostStats(...a),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...a) => postMock.reportPostFunnelStep(...a),
}));

const getImageTo3dTargets = vi.fn();
const createImageTo3dModel = vi.fn();
const getImageTo3dModel = vi.fn();
const cancelImageTo3dModel = vi.fn();
const listImageTo3dModelSummaries = vi.fn();
const getHfTokenStatus = vi.fn();
vi.mock('../services/apiImageTo3d.js', () => ({
  getImageTo3dTargets: (...a) => getImageTo3dTargets(...a),
  createImageTo3dModel: (...a) => createImageTo3dModel(...a),
  getImageTo3dModel: (...a) => getImageTo3dModel(...a),
  cancelImageTo3dModel: (...a) => cancelImageTo3dModel(...a),
  listImageTo3dModelSummaries: (...a) => listImageTo3dModelSummaries(...a),
}));
const listBlenderModelSummaries = vi.fn();
const createBlenderModel = vi.fn();
vi.mock('../services/apiBlenderModels.js', () => ({
  listBlenderModelSummaries: (...a) => listBlenderModelSummaries(...a),
  createBlenderModel: (...a) => createBlenderModel(...a),
}));
const getWorldModelUses = vi.fn();
vi.mock('../services/apiCodeAnimation.js', () => ({ getCodeAnimationExecution: vi.fn(async () => ({ tools: { blender: {} } })) }));
vi.mock('../services/apiWorldBuilder.js', () => ({ getWorldModelUses: (...a) => getWorldModelUses(...a) }));
const READY = { ready: true, reason: null, executionMode: 'trusted-local', version: '5.3.0' };
beforeEach(() => {
  localStorage.clear();
  __resetInstanceFeatureCache();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  postMock.getInstanceFeatures.mockReset().mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
  postMock.getPostStats.mockReset().mockResolvedValue({ completedToday: false });
  postMock.reportPostFunnelStep.mockReset();
  listBlenderModelSummaries.mockReset().mockResolvedValue({ models: [], tool: READY });
  getWorldModelUses.mockReset().mockResolvedValue({});
});
vi.mock('../services/apiImageVideo.js', () => ({
  getHfTokenStatus: (...a) => getHfTokenStatus(...a),
}));

// GlbViewer wraps a WebGL canvas jsdom can't render — stub to a marker that
// echoes the src so the ?glb= deep-link wiring is assertable without three.js.
vi.mock('../components/media/GlbViewer', () => ({
  default: ({ src }) => <div data-testid="glb-viewer">{src}</div>,
}));

// Minimal gallery picker that hands back a fixed selection on click.
vi.mock('../components/imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect }) => open ? (
    <button type="button" onClick={() => onSelect({ filename: 'picked-hero.png' })}>Pick hero</button>
  ) : null,
}));

vi.mock('../components/MediaImage', () => ({ default: ({ alt }) => <img alt={alt} /> }));

const target = imageTo3dTarget;

function LocationProbe() {
  return <output aria-label="Current query">{useLocation().search}</output>;
}

// Media3D reads the source image / target / glb from the URL, so every render
// needs a router. The path is irrelevant to useSearchParams — only the query is.
function renderAt(entry = '/3d', extra = null) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Media3D />
      {extra}
    </MemoryRouter>,
  );
}

// Install/repair moved to Models → 3D (#4728) and is covered by
// `components/models/Image3dRuntimes.test.jsx`. What stays here is the contract
// the generate flow still owns: it must name the runtime state and point at the
// page that fixes it, rather than silently offering a dead Generate button.
describe('Media3D — runtime state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    listImageTo3dModelSummaries.mockResolvedValue([]);
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: false, source: 'none' });
  });

  it('summarizes how many runtimes are ready and links to the manager', async () => {
    getImageTo3dTargets.mockResolvedValue({
      targets: [target({ installed: true }), target({ id: 'pixal3dCuda', label: 'Pixal3D (CUDA)' })],
    });
    renderAt();
    expect(await screen.findByText(/1 of 2 ready on this host/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /manage runtimes/i }).getAttribute('href')).toBe('/models/3d');
  });

  it('surfaces a target-load failure and recovers from it without a page reload', async () => {
    // The same failed list also gates Generate (no target resolves), so leaving the
    // error with no Retry strands the user on a page whose primary action is dead.
    getImageTo3dTargets.mockRejectedValueOnce(new Error('boom'));
    renderAt();
    expect(screen.getByText('Loading models…')).toBeInTheDocument();
    expect(screen.queryByText('No image-to-3D models registered.')).toBeNull();
    expect(await screen.findByText(/Could not load image-to-3D models.*boom/)).toBeInTheDocument();
    expect(screen.queryByText('No image-to-3D models registered.')).toBeNull();

    getImageTo3dTargets.mockResolvedValueOnce({ targets: [target({ installed: true })] });
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/1 of 1 ready on this host/i)).toBeInTheDocument();
  });

  it('shows the empty model registry after a successful read', async () => {
    getImageTo3dTargets.mockResolvedValue({ targets: [] });
    renderAt();
    expect(await screen.findByText('No image-to-3D models registered.')).toBeInTheDocument();
  });

  it('does not host the install controls any more', async () => {
    getImageTo3dTargets.mockResolvedValue({ targets: [target()] });
    renderAt();
    await screen.findByRole('link', { name: /manage runtimes/i });
    expect(screen.queryByRole('button', { name: /install/i })).toBeNull();
  });
});

describe('Media3D — generation workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    listImageTo3dModelSummaries.mockResolvedValue([]);
    getImageTo3dTargets.mockResolvedValue({ targets: [target({ installed: true })] });
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: false, source: 'none' });
  });

  it('shows the source image from the ?image= deep link', async () => {
    renderAt('/3d?image=example-robot.png');
    expect(await screen.findByAltText('Selected source image')).toBeInTheDocument();
    expect(screen.queryByText(/Pick a source image to continue/i)).not.toBeInTheDocument();
  });

  it('enables Generate when an image + ready target are staged, and previews the produced mesh', async () => {
    createImageTo3dModel.mockResolvedValue({ id: 'm1', status: 'generating', assetPath: null, runs: [] });
    getImageTo3dModel.mockResolvedValue({
      id: 'm1', status: 'ready', assetPath: '/data/image-to-3d/m1/model.glb', runs: [{ percent: 100 }],
    });
    renderAt('/3d?image=example-robot.png');
    const btn = await screen.findByRole('button', { name: /Generate 3D/i });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => expect(createImageTo3dModel).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'example-robot.png', target: 'trellis2', name: 'Example Robot' }),
      expect.anything(),
    ));
    expect(await screen.findByTestId('glb-viewer')).toHaveTextContent('/data/image-to-3d/m1/model.glb');
  });

  it('updates generation from matching events, reconnect and tab show without status polling', async () => {
    createImageTo3dModel.mockResolvedValue({ id: 'm1', status: 'generating', runs: [] });
    getImageTo3dModel.mockResolvedValue({ id: 'm1', status: 'generating', runs: [{ percent: 10 }] });
    renderAt('/3d?image=example-robot.png');
    fireEvent.click(await screen.findByRole('button', { name: /Generate 3D/i }));
    await screen.findByRole('button', { name: /Generating 10%/ });
    vi.useFakeTimers();
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await emitModel('image-to-3d:changed', { id: 'other' });
    expect(getImageTo3dModel).toHaveBeenCalledTimes(1);
    getImageTo3dModel.mockResolvedValue({ id: 'm1', status: 'generating', runs: [{ percent: 70 }] });
    await emitModel('image-to-3d:changed', { id: 'm1' });
    expect(screen.getByRole('button', { name: /Generating 70%/ })).toBeInTheDocument();
    await emitModel('connect');
    // The m1 event reads it twice (generation lifecycle + its library row); the library row is not re-read on connect.
    expect(getImageTo3dModel).toHaveBeenCalledTimes(4);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    getImageTo3dModel.mockResolvedValue({ id: 'm1', status: 'ready', assetPath: '/example.glb', runs: [] });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.getByTestId('glb-viewer')).toHaveTextContent('/example.glb');
    expect(getImageTo3dModel).toHaveBeenCalledTimes(5);
    vi.useRealTimers();
  });

  it('sends per-run options chosen after mount, not the values captured at mount', async () => {
    // Guards a stale-closure class of bug: handleGenerate is a useCallback, and a new
    // option added to its body without extending its dependency array silently sends
    // the mount-time default. Found exactly that way on both the create and re-render
    // paths — the existing create assertion used objectContaining and could not see it.
    createImageTo3dModel.mockResolvedValue({ id: 'm3', status: 'generating', runs: [] });
    getImageTo3dModel.mockResolvedValue({ id: 'm3', status: 'generating', runs: [] });
    renderAt('/3d?image=example-robot.png');
    await screen.findByRole('button', { name: /Generate 3D/i });

    fireEvent.change(screen.getByLabelText(/detail/i), { target: { value: 'fast' } });
    fireEvent.change(screen.getByLabelText(/transparency/i), { target: { value: 'BLEND' } });
    // Defaults off, so clicking it turns the bake ON — which is also the direction
    // that matters here: an opt-in the user selected must survive to the request.
    fireEvent.click(screen.getByLabelText(/bake normal map/i));
    fireEvent.click(screen.getByRole('button', { name: /Generate 3D/i }));

    await waitFor(() => expect(createImageTo3dModel).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'fast', alphaMode: 'BLEND', normalMap: true }),
      expect.anything(),
    ));
  });

  it('surfaces the render error (e.g. the Hugging Face auth guidance) on failure', async () => {
    createImageTo3dModel.mockResolvedValue({ id: 'm2', status: 'generating', runs: [] });
    getImageTo3dModel.mockResolvedValue({
      id: 'm2', status: 'failed', assetPath: null,
      error: 'TRELLIS.2 could not download a gated model dependency from Hugging Face. Accept the terms … huggingface-cli login',
    });
    renderAt('/3d?image=example-robot.png');
    fireEvent.click(await screen.findByRole('button', { name: /Generate 3D/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not download a gated model dependency from Hugging Face/i);
    // No mesh preview on failure.
    expect(screen.queryByTestId('glb-viewer')).toBeNull();
  });

  it('offers inline token entry, not terminal instructions, when no HF token is stored', async () => {
    renderAt('/3d?image=example-robot.png');
    expect(await screen.findByText(/needs a free Hugging Face account/i)).toBeInTheDocument();
    // The fix for #3032: a paste-and-save field, not a "run huggingface-cli login" nag.
    expect(screen.getByPlaceholderText('hf_…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save token/i })).toBeInTheDocument();
    expect(screen.queryByText(/huggingface-cli login/i)).toBeNull();
    // Both gated repos stay linked — terms acceptance is separate from having a token.
    expect(screen.getByRole('link', { name: /dinov3-vitl16-pretrain-lvd1689m/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /RMBG-2\.0/i })).toBeInTheDocument();
  });

  it('renders no gated-access notice when the selected target omits gatedRepos', async () => {
    getImageTo3dTargets.mockResolvedValue({ targets: [target({ gatedRepos: undefined, installed: true })] });
    renderAt('/3d?image=example-robot.png');
    await screen.findByRole('button', { name: /Generate 3D/i });
    await waitFor(() => expect(getHfTokenStatus).toHaveBeenCalled());
    expect(screen.queryByPlaceholderText('hf_…')).toBeNull();
    expect(screen.queryByText(/Hugging Face token configured/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /dinov3-vitl16-pretrain-lvd1689m/i })).toBeNull();
  });

  it('collapses to a confirmation naming the source when a token already exists', async () => {
    // The user's real complaint: an HF_TOKEN set for imagegen/local-LLM downloads was
    // ignored here, so the page kept demanding a terminal login.
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: true, source: 'env' });
    renderAt('/3d?image=example-robot.png');
    expect(await screen.findByText(/Hugging Face token configured/i)).toBeInTheDocument();
    expect(screen.getByText(/HF_TOKEN environment variable/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('hf_…')).toBeNull();
    // Terms links persist — a token alone doesn't grant gated access.
    expect(screen.getByRole('link', { name: /dinov3-vitl16-pretrain-lvd1689m/i })).toBeInTheDocument();
  });

  it('lets a user with a configured token reach the paste form to replace a stale one', async () => {
    // The runner's HF-auth guidance also fires on `401` / `Invalid user token` and
    // tells the user to add a token on THIS page — so the form must stay reachable
    // when one is already configured, or that instruction can't be followed here.
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: true, source: 'stored' });
    renderAt('/3d?image=example-robot.png');
    fireEvent.click(await screen.findByRole('button', { name: /use a different token/i }));
    expect(screen.getByPlaceholderText('hf_…')).toBeInTheDocument();
  });

  it('shows neither the banner nor the confirmation while token status is still unknown', async () => {
    // Absent-vs-failed: a pending/failed status must not flash "add a token" at a user
    // who has one (nor claim one is configured).
    getHfTokenStatus.mockRejectedValue(new Error('offline'));
    renderAt('/3d?image=example-robot.png');
    await screen.findByRole('button', { name: /Generate 3D/i });
    expect(screen.queryByPlaceholderText('hf_…')).toBeNull();
    expect(screen.queryByText(/Hugging Face token configured/i)).toBeNull();
  });

  it('announces which model is selected and makes each model touch-sized', async () => {
    getImageTo3dTargets.mockResolvedValue({ targets: [
      target({ installed: true }),
      target({ id: 'example-model', label: 'Example model' }),
    ] });
    renderAt('/3d?image=example-robot.png', <LocationProbe />);
    const first = await screen.findByRole('button', { name: 'TRELLIS.2', pressed: true });
    const second = screen.getByRole('button', { name: 'Example model', pressed: false });
    expect(first).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    expect(second).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    // The page writes its resolved default into `?target=` from an effect.
    // Clicking before that lands lets the pending effect overwrite the choice.
    await waitFor(() => expect(screen.getByLabelText('Current query')).toHaveTextContent('target=trellis2'));
    fireEvent.click(second);
    // The router commits location updates in a transition.
    expect(await screen.findByRole('button', { name: 'Example model', pressed: true })).toBe(second);
    expect(screen.getByRole('button', { name: 'TRELLIS.2', pressed: false })).toBe(first);
  });

  it('keeps Generate disabled and explains why when no image is picked', async () => {
    renderAt('/3d');
    const btn = await screen.findByRole('button', { name: /Generate 3D/i });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/Pick a source image to continue/i)).toBeInTheDocument();
  });

  it('puts the primary action before closed render options on a narrow viewport', async () => {
    const { container } = renderAt('/3d');
    const generate = await screen.findByRole('button', { name: /Generate 3D/i });
    const options = container.querySelector('details');

    expect(options).toBeInTheDocument();
    expect(options).not.toHaveAttribute('open');
    expect(generate.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('gates Generate when the chosen target still needs installing', async () => {
    getImageTo3dTargets.mockResolvedValue({ targets: [target({ installed: false })] });
    renderAt('/3d?image=example-robot.png');
    const btn = await screen.findByRole('button', { name: /Generate 3D/i });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/Install TRELLIS\.2 from Models → 3D before generating/i)).toBeInTheDocument();
  });

  it('shows the unresolved profile beside Generate for an uninstalled target', async () => {
    const reason = 'Install and Repair require a locked TRELLIS.2 Metal profile.';
    getImageTo3dTargets.mockResolvedValue({
      targets: [target({ installed: false, installBlockedReason: reason })],
    });
    renderAt('/3d?image=example-robot.png');
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Generate 3D/i })).toBeDisabled();
  });

  it('writes a picked image into the shareable URL', async () => {
    renderAt('/3d', <LocationProbe />);
    fireEvent.click(await screen.findByRole('button', { name: /Pick source image/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick hero' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Current query')).toHaveTextContent('image=picked-hero.png');
    });
  });

  it('reflects the resolved default target back into the URL', async () => {
    renderAt('/3d', <LocationProbe />);
    await waitFor(() => {
      expect(screen.getByLabelText('Current query')).toHaveTextContent('target=trellis2');
    });
  });

  it('renders the mesh preview from a ?glb= deep link', async () => {
    renderAt('/3d?image=example-robot.png&glb=%2Fdata%2Fmodels3d%2Frobot.glb');
    expect(await screen.findByTestId('glb-viewer')).toHaveTextContent('/data/models3d/robot.glb');
  });

  it('distinguishes a pending or failed library from empty and lets users recover and select an image', async () => {
    let rejectList;
    listImageTo3dModelSummaries.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectList = reject; }));
    renderAt();
    expect(screen.getByText('Loading your 3D models…')).toBeInTheDocument();
    expect(screen.queryByText('No 3D models yet')).not.toBeInTheDocument();
    await act(async () => rejectList(new Error('offline')));
    expect(await screen.findByText('Could not load your 3D models')).toBeInTheDocument();
    expect(screen.queryByText('No 3D models yet')).not.toBeInTheDocument();

    listImageTo3dModelSummaries.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading models' }));
    expect(await screen.findByText('No 3D models yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select a source image' }));
    expect(screen.getByRole('button', { name: 'Pick hero' })).toBeInTheDocument();
  });

  it('lists existing 3D records as deep links to their detail route', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([
      { id: 'image3d-abc', name: 'Example Beacon', status: 'ready', updatedAt: new Date(0).toISOString(), sourceImage: { path: '/data/images/beacon.png' } },
    ]);
    renderAt();
    const link = await screen.findByRole('link', { name: /Example Beacon/i });
    expect(link.getAttribute('href')).toBe('/3d/image3d-abc');
  });
});

describe('Media3D — Blender models', () => {
  beforeEach(() => {
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    listImageTo3dModelSummaries.mockResolvedValue([]);
    getImageTo3dTargets.mockResolvedValue({ targets: [] });
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: false, source: 'none' });
  });

  it('waits for Blender before showing the library and keeps image models after a Blender failure', async () => {
    const blenderRead = Promise.withResolvers();
    listBlenderModelSummaries.mockReturnValue(blenderRead.promise);
    listImageTo3dModelSummaries.mockResolvedValue([{ id: 'm1', name: 'Example mesh', status: 'ready' }]);
    renderAt();
    await waitFor(() => expect(listBlenderModelSummaries).toHaveBeenCalled());
    expect(screen.getByText('Loading your 3D models…')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Example mesh/ })).toBeNull();

    await act(async () => blenderRead.reject(new Error('Blender unavailable')));
    expect(screen.getByRole('link', { name: /Example mesh/ })).toBeInTheDocument();
    expect(screen.getByText(/Could not load your Blender models.*Blender unavailable/)).toBeInTheDocument();
  });

  it('updates a render tile in place when its completion event arrives, without reloading the list', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([{ id: 'm1', name: 'Example mesh', status: 'generating', updatedAt: '2026-11-01T00:00:00.000Z' }]);
    getImageTo3dModel.mockResolvedValue({ id: 'm1', name: 'Example mesh', status: 'ready', updatedAt: '2026-11-03T00:00:00.000Z' });
    renderAt();
    expect(await screen.findByRole('link', { name: /Example mesh/ })).toHaveTextContent('Rendering on-device');
    listImageTo3dModelSummaries.mockClear();
    await emitModel('image-to-3d:changed', { id: 'm1' });
    await waitFor(() => expect(screen.getByRole('link', { name: /Example mesh/ })).toHaveTextContent('Ready'));
    expect(getImageTo3dModel).toHaveBeenCalledTimes(1);
    expect(getImageTo3dModel).toHaveBeenCalledWith('m1', { silent: true });
    expect(listImageTo3dModelSummaries).not.toHaveBeenCalled();
  });

  it('offers Stop on a rendering library tile only, without navigating into the record', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([
      { id: 'm1', name: 'Example mesh', status: 'generating', updatedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'm2', name: 'Finished mesh', status: 'ready', updatedAt: '2026-11-02T00:00:00.000Z' },
    ]);
    cancelImageTo3dModel.mockResolvedValue({ ok: true });
    renderAt();
    await screen.findByRole('link', { name: /Example mesh/ });
    const stops = screen.getAllByRole('button', { name: 'Stop' });
    expect(stops).toHaveLength(1);
    fireEvent.click(stops[0]);
    expect(cancelImageTo3dModel).toHaveBeenCalledWith('m1', { silent: true });
  });

  it('coalesces a burst of progress events into one in-flight read plus one trailing read', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([{ id: 'm1', name: 'Example mesh', status: 'generating', updatedAt: '2026-11-01T00:00:00.000Z' }]);
    getImageTo3dModel.mockResolvedValue({ id: 'm1', name: 'Example mesh', status: 'generating', updatedAt: '2026-11-01T00:00:00.000Z' });
    renderAt();
    await screen.findByRole('link', { name: /Example mesh/ });
    getImageTo3dModel.mockClear();
    getImageTo3dModel.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve({ id: 'm1', name: 'Example mesh', status: 'ready', updatedAt: '2026-11-03T00:00:00.000Z' }), 0); }));
    await act(async () => {
      for (let i = 0; i < 100; i += 1) {
        for (const fn of socketHandlers.get('image-to-3d:changed') || []) fn({ id: 'm1' });
      }
    });
    await waitFor(() => expect(screen.getByRole('link', { name: /Example mesh/ })).toHaveTextContent('Ready'));
    expect(getImageTo3dModel.mock.calls.length).toBeLessThanOrEqual(2);
    getImageTo3dModel.mockReset();
  });

  it('removes a row whose record was deleted elsewhere', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([{ id: 'm1', name: 'Example mesh', status: 'ready', updatedAt: '2026-11-01T00:00:00.000Z' }]);
    getImageTo3dModel.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    renderAt();
    await screen.findByRole('link', { name: /Example mesh/ });
    await emitModel('image-to-3d:changed', { id: 'm1' });
    await waitFor(() => expect(screen.queryByRole('link', { name: /Example mesh/ })).toBeNull());
  });

  it('lists them in the same library with a tag, newest first, and updates on a socket event', async () => {
    listImageTo3dModelSummaries.mockResolvedValue([{ id: 'm1', name: 'Example mesh', status: 'ready', updatedAt: '2026-11-01T00:00:00.000Z' }]);
    listBlenderModelSummaries.mockResolvedValue({ models: [{ id: 'bmodel-1', name: 'Example lamp', status: 'building', updatedAt: '2026-11-02T00:00:00.000Z' }], tool: READY });
    renderAt();
    const lamp = await screen.findByRole('link', { name: /Example lamp/ });
    expect(lamp).toHaveAttribute('href', '/3d/blender/bmodel-1');
    expect(lamp).toHaveTextContent('Blender');
    expect(lamp).toHaveTextContent('Building…');
    const mesh = await screen.findByRole('link', { name: /Example mesh/ });
    expect(lamp.compareDocumentPosition(mesh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    listBlenderModelSummaries.mockResolvedValue({ models: [{ id: 'bmodel-1', name: 'Example lamp', status: 'published', updatedAt: '2026-11-02T00:00:00.000Z' }], tool: READY });
    await emitModel('blender-model:changed', { id: 'bmodel-1' });
    expect(screen.getByRole('link', { name: /Example lamp/ })).toHaveTextContent('Published');
  });

  it('names the World Builder worlds that use a Blender model under its tile', async () => {
    listBlenderModelSummaries.mockResolvedValue({ models: [{ id: 'bmodel-1', name: 'Example lamp', status: 'published', updatedAt: '2026-11-02T00:00:00.000Z' }], tool: READY });
    getWorldModelUses.mockResolvedValue({ 'bmodel-1': [{ id: 'world-1', name: 'Reading room', catalogId: 'lamp' }, { id: 'world-2', name: 'Study', catalogId: 'lamp' }] });
    renderAt();
    expect(await screen.findByRole('link', { name: 'Reading room' })).toHaveAttribute('href', '/world-builder/world-1');
    expect(screen.getByRole('link', { name: 'Study' })).toHaveAttribute('href', '/world-builder/world-2');
  });

  it('names what is missing on the create form, creates the model and opens it', async () => {
    listBlenderModelSummaries.mockResolvedValue({ models: [], tool: { ready: false, reason: 'Blender: Not configured.', executionMode: 'contained' } });
    createBlenderModel.mockResolvedValue({ id: 'bmodel-2' });
    function PathProbe() { return <output aria-label="Current path">{useLocation().pathname}</output>; }
    renderAt('/3d', <PathProbe />);
    fireEvent.click(screen.getByRole('button', { name: 'New Blender model' }));
    expect(await screen.findByText(/Blender: Not configured/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Blender setup' })).toHaveAttribute('href', '/code-animation/production#blender-execution');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example lamp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create model' }));
    await waitFor(() => expect(screen.getByLabelText('Current path')).toHaveTextContent('/3d/blender/bmodel-2'));
    expect(createBlenderModel).toHaveBeenCalledWith({ name: 'Example lamp' }, { silent: true });
  });

  it('never shows a failed Blender list as an empty library', async () => {
    listBlenderModelSummaries.mockRejectedValue(new Error('boom'));
    renderAt();
    expect(await screen.findByText(/Could not load your Blender models/)).toBeInTheDocument();
    expect(screen.queryByText('No 3D models yet')).toBeNull();
  });
});

describe('Media3D — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    listImageTo3dModelSummaries.mockResolvedValue([]);
    getImageTo3dTargets.mockResolvedValue({ targets: [target({ installed: true })] });
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: false, source: 'none' });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  it('shows RenderPracticeOffer while generating on-device and hides it when idle', async () => {
    createImageTo3dModel.mockResolvedValue({ id: 'm-active', status: 'generating', progress: 0.25 });
    renderAt('/3d?image=example-robot.png');
    const generateBtn = await screen.findByRole('button', { name: /generate 3d/i });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    fireEvent.click(generateBtn);
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render' });
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    getImageTo3dModel.mockResolvedValue({ id: 'm-active', status: 'ready' });
    await emitModel('image-to-3d:changed', { id: 'm-active', status: 'ready' });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull());
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 10) });
    createImageTo3dModel.mockResolvedValue({ id: 'm-active', status: 'generating', progress: 0.25 });
    renderAt('/3d?image=example-robot.png');
    fireEvent.click(await screen.findByRole('button', { name: /generate 3d/i }));
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 23, 10).toDateString());
  });
});

describe('Media3D — name search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    getImageTo3dTargets.mockResolvedValue({ targets: [] });
    getHfTokenStatus.mockResolvedValue({ hfTokenPresent: false, source: 'none' });
    listImageTo3dModelSummaries.mockResolvedValue([
      { id: 'm-1', name: 'Clock Tower', status: 'ready' },
      { id: 'm-2', name: 'Harbor Crane', status: 'ready' },
    ]);
  });

  it('finds a model by part of its name', async () => {
    renderAt('/3d', <LocationProbe />);
    await screen.findByText('Clock Tower');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search 3D models' }), { target: { value: 'tow' } });
    expect(screen.getByText('Clock Tower')).toBeInTheDocument();
    expect(screen.queryByText('Harbor Crane')).toBeNull();
    expect(screen.getByLabelText('Current query')).toHaveTextContent('?q=tow');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search 3D models' }), { target: { value: 'zz' } });
    expect(screen.getByText('No 3D models match “zz”.')).toBeInTheDocument();
  });
});
