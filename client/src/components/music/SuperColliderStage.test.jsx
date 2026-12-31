import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';
import SuperColliderStage from './SuperColliderStage';
import {
  bounceSuperCollider,
  getSuperColliderStatus,
  renderSuperCollider,
  setupSuperCollider as apiSetupSuperCollider,
} from '../../services/apiMusic.js';
import { saveSuperColliderTake } from '../../services/apiTracks.js';
import toast from '../ui/Toast';
vi.mock('../ui/Toast');
import { useSseProgress } from '../../hooks/useSseProgress';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../services/apiMusic.js', () => ({
  bounceSuperCollider: vi.fn(),
  getSuperColliderStatus: vi.fn(),
  setupSuperCollider: vi.fn(),
  renderSuperCollider: vi.fn(),
  cancelSuperColliderRender: vi.fn(),
  superColliderRenderEventsUrl: (id) => `/events/${id}`,
}));
vi.mock('../../services/apiTracks.js', () => ({
  saveSuperColliderTake: vi.fn(),
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
vi.mock('../../hooks/useSseProgress', () => ({
  useSseProgress: vi.fn(),
  isTerminalSseFrame: (frame) => ['complete', 'error', 'canceled', 'cancelled'].includes(frame?.type),
}));
// The deck's own behavior (decode, transport, seek) is covered in studio/AudioDeck.test.jsx.
vi.mock('./studio/AudioDeck', () => ({
  default: ({ url, label }) => <div role="group" aria-label={label} data-url={url} />,
}));

vi.mock('../../lib/audioContext.js', () => {
  const createNode = () => ({
    connect: (target) => target,
    disconnect: vi.fn(),
    gain: { setTargetAtTime: vi.fn() },
  });
  return {
    getAudioContext: () => ({
      createChannelSplitter: createNode,
      createChannelMerger: createNode,
      createAnalyser: createNode,
      createGain: createNode,
      decodeAudioData: async () => ({
        duration: 8, numberOfChannels: 4, length: 128, getChannelData: () => new Float32Array(128),
      }),
    }),
    acquireAudioSession: vi.fn(),
    resumeAudioContext: vi.fn(),
  };
});

const CODE = 'Pbind(\\degree, Pseq([0, 2, 4], inf))';
const READY = { state: 'ready', ready: true, message: 'ready', action: '' };
const PREVIEW = {
  jobId: 'job-12345678', audioUrl: '/api/music/supercollider/renders/job-12345678/audio', seed: 7,
  settings: { durationSec: 8, sampleRate: 48000 },
};

const mount = (props = {}) => render(
  <SuperColliderStage code={CODE} durationSec={8} trackId="track-1" description="a drone" title="Drone" {...props} />,
);

describe('<SuperColliderStage>', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) })));
    useSseProgress.mockReturnValue({ latest: null, closed: false });
    getSuperColliderStatus.mockResolvedValue(READY);
    renderSuperCollider.mockResolvedValue({ jobId: 'job-12345678', position: 1, seed: 7 });
    saveSuperColliderTake.mockResolvedValue({ track: { id: 'track-1' }, durationSec: 8 });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('offers setup, without building, when the runtime is not ready', async () => {
    getSuperColliderStatus.mockResolvedValue({ state: 'image-missing', ready: false, message: 'image not built', action: 'Run setup' });
    apiSetupSuperCollider.mockResolvedValue();
    mount();
    expect(await screen.findByText(/image not built/)).toBeTruthy();
    expect(apiSetupSuperCollider).not.toHaveBeenCalled();
    expect(screen.queryByText('Render preview')).toBeNull();
    fireEvent.click(screen.getByText('Set up SuperCollider'));
    await waitFor(() => expect(apiSetupSuperCollider).toHaveBeenCalledWith({ rebuild: false }, expect.any(Function)));
  });

  it('renders a preview without saving, then saves exactly that job as the take', async () => {
    const onRendered = vi.fn();
    const ui = (code) => <SuperColliderStage code={code} durationSec={8} trackId="track-1" description="a drone" title="Drone" onRendered={onRendered} />;
    const { rerender } = render(ui(CODE));
    fireEvent.click(await screen.findByText('Render preview'));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalledWith({ code: CODE, durationSec: 8, tempoBpm: 120 }, { silent: true }));
    expect(saveSuperColliderTake).not.toHaveBeenCalled();

    useSseProgress.mockReturnValue({ latest: { type: 'complete', result: PREVIEW } });
    rerender(ui(CODE));
    expect(await screen.findByLabelText('SuperCollider preview')).toBeTruthy();
    expect(saveSuperColliderTake).not.toHaveBeenCalled(); // previewing never saves

    fireEvent.click(screen.getByText('Save as take'));
    await waitFor(() => expect(saveSuperColliderTake).toHaveBeenCalledWith('track-1', { jobId: 'job-12345678', prompt: 'a drone', title: 'Drone' }, { silent: true }));
    await waitFor(() => expect(onRendered).toHaveBeenCalledWith({ id: 'track-1' }));
  });

  it('bounces the current mixer controls as a take and exports independent stems', async () => {
    const onRendered = vi.fn();
    const ui = () => <SuperColliderStage code={CODE} durationSec={8} trackId="track-1" allowParts onRendered={onRendered} />;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByRole('button', { name: 'Open part mixer' }));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalledWith(
      { code: CODE, durationSec: 8, mixParts: true, tempoBpm: 120 }, { silent: true },
    ));
    useSseProgress.mockReturnValue({ latest: { type: 'complete', result: { ...PREVIEW, partCount: 2, partNames: ['Pad', 'Bass'] } } });
    rerender(ui());
    fireEvent.change(await screen.findByLabelText('Pad level'), { target: { value: '0.4' } });
    fireEvent.click(screen.getByLabelText('Solo Pad'));
    expect(screen.queryByRole('button', { name: 'Save as take' })).toBeNull();
    expect(saveSuperColliderTake).not.toHaveBeenCalled();
    bounceSuperCollider.mockResolvedValueOnce({ track: { id: 'track-1' }, durationSec: 8 });
    fireEvent.click(screen.getByRole('button', { name: 'Bounce Mix as Take' }));
    await waitFor(() => expect(onRendered).toHaveBeenCalledWith({ id: 'track-1' }));
    expect(bounceSuperCollider).toHaveBeenLastCalledWith(PREVIEW.jobId, expect.objectContaining({
      mode: 'mix', trackId: 'track-1', parts: [{ index: 0, gain: 0.4, muted: false }, { index: 1, gain: 1, muted: true }],
    }), { silent: true });

    bounceSuperCollider.mockResolvedValueOnce([{ index: 0, name: 'Pad', audioFilename: 'pad.wav' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Export Part Stems to Library' }));
    expect(await screen.findByRole('link', { name: 'Pad WAV' })).toHaveAttribute('href', '/data/music/pad.wav');
    expect(screen.getByRole('link', { name: 'Audition Pad' })).toHaveAttribute('href', '/data/music/pad.wav');
    expect(bounceSuperCollider).toHaveBeenLastCalledWith(PREVIEW.jobId, { mode: 'stems' }, { silent: true });
  });

  it('uses a separate short listening length without changing the stereo take length', async () => {
    mount({ allowParts: true, durationSec: 120 });
    expect(await screen.findByLabelText('Mixer preview length (sec)')).toHaveValue(20);
    fireEvent.change(screen.getByLabelText('Mixer preview length (sec)'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open part mixer' }));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalledWith(
      { code: CODE, durationSec: 15, mixParts: true, tempoBpm: 120 }, { silent: true },
    ));
  });

  it('renders at the entered BPM and disables rendering outside the tempo range', async () => {
    mount();
    const input = await screen.findByLabelText('Tempo (BPM)');
    expect(input).toHaveValue(120);
    fireEvent.change(input, { target: { value: '241' } });
    expect(screen.getByRole('button', { name: 'Render preview' })).toBeDisabled();
    fireEvent.change(input, { target: { value: '138.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Render preview' }));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalledWith(
      { code: CODE, durationSec: 8, tempoBpm: 138.5 }, { silent: true },
    ));
  });

  it('blocks saving a preview once the code has changed', async () => {
    const ui = (code) => <SuperColliderStage code={code} durationSec={8} trackId="track-1" />;
    const { rerender } = render(ui(CODE));
    fireEvent.click(await screen.findByText('Render preview'));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalled());
    useSseProgress.mockReturnValue({ latest: { type: 'complete', result: PREVIEW } });
    rerender(ui(CODE));
    await screen.findByLabelText('SuperCollider preview');
    rerender(ui(CODE + ' // edited'));
    expect(screen.getByText('Save as take').closest('button').disabled).toBe(true);
  });

  it('shows a failed render and leaves nothing to save', async () => {
    const ui = () => <SuperColliderStage code={CODE} durationSec={8} trackId="track-1" />;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByText('Render preview'));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalled());
    useSseProgress.mockReturnValue({ latest: { type: 'error', error: 'parse error at line 2' } });
    rerender(ui());
    expect((await screen.findByRole('alert')).textContent).toContain('parse error at line 2');
    expect(screen.queryByText('Save as take')).toBeNull();
    expect(saveSuperColliderTake).not.toHaveBeenCalled();
  });

  it('recovers when the event stream closes before a terminal frame', async () => {
    const ui = () => <SuperColliderStage code={CODE} durationSec={8} trackId="track-1" />;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByText('Render preview'));
    await waitFor(() => expect(renderSuperCollider).toHaveBeenCalledTimes(1));

    useSseProgress.mockReturnValue({ latest: null, closed: true });
    rerender(ui());

    expect(await screen.findByRole('alert')).toHaveTextContent('The render stopped before it finished. Render again.');
    expect(screen.getByText('Render preview').closest('button').disabled).toBe(false);
    expect(screen.queryByText('Cancel')).toBeNull();
  });

  it('shows RenderPracticeOffer while rendering offline audio and hides it once complete', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    const ui = () => <SuperColliderStage code={CODE} durationSec={8} trackId="track-1" />;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByText('Render preview'));

    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
    await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

    useSseProgress.mockReturnValue({ latest: { type: 'complete', result: PREVIEW }, closed: true });
    rerender(ui());
    await screen.findByLabelText('SuperCollider preview');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});

it('does not report readiness when the real setup stream ends without completion', async () => {
  const { setupSuperCollider } = await vi.importActual('../../services/apiMusic.js');
  apiSetupSuperCollider.mockImplementation(setupSuperCollider);
  getSuperColliderStatus.mockResolvedValue({ state: 'image-missing', ready: false, message: 'not built' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: new ReadableStream({ start(c) { c.close(); } }) }));
  mount();
  fireEvent.click(await screen.findByText('Set up SuperCollider'));
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(toast.success).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
