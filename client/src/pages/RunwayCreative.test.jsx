import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import RenderPracticeOffer, { __resetRenderPracticeOfferCache } from '../components/meatspace/post/RenderPracticeOffer.jsx';
import RunwayCreative from './RunwayCreative.jsx';

const api = vi.hoisted(() => vi.fn());
vi.mock('../services/apiCore.js', () => ({ request: api }));
const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
// The picker has its own suite; this stand-in offers fixed gallery records.
const gallery = [
  { filename: 'previz.png', thumbnailUrl: '/data/image-thumbnails/previz.webp', fileSizeBytes: 1024 },
  { filename: 'cast.png', thumbnailUrl: '/data/image-thumbnails/cast.webp', fileSizeBytes: 2048 },
  { filename: 'landscape.png', fileSizeBytes: 1024 },
  { filename: 'loop.gif', thumbnailUrl: '/data/images/loop.gif', fileSizeBytes: 512 },
];
vi.mock('../components/imageGen/GalleryImagePicker.jsx', () => ({
  default: ({ open, onSelect, onClose }) => open ? (
    <div role="dialog" aria-label="Gallery">
      {gallery.map(item => <button key={item.filename} type="button" onClick={() => { onSelect(item); onClose(); }}>Pick {item.filename}</button>)}
    </div>
  ) : null,
}));
const root = '/video-gen/runway-creative';
const task = { id: 'synthetic-task', kind: 'video' };
const page = () => render(<MemoryRouter><RunwayCreative /></MemoryRouter>);

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/media/runway');
  api.mockReset();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  postMock.getInstanceFeatures.mockReset().mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
  postMock.getPostStats.mockReset().mockResolvedValue({ completedToday: false });
  postMock.reportPostFunnelStep.mockReset();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Media Gen Runway Creative', () => {
  it('does not start sign-in, fetch models, or generate on an unconnected visit', async () => {
    api.mockResolvedValue({ connected: false });
    page();
    expect(await screen.findByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();
    expect(api).toHaveBeenCalledExactlyOnceWith(`${root}/status`, { silent: true });
  });

  it('totals the credits PortOS was quoted and refreshes them when Runway fails a task', async () => {
    const usage = (used, refunded, status, credits) => ({ connected: true, credits: {
      used, count: used ? 1 : 0, unquoted: 0, refunded, unconfirmed: 0,
      recent: [{ id: 'runway-creative:synthetic-task', kind: 'video', model: 'gen-4.5', status, credits, at: '2026-12-01T00:00:00.000Z' }],
    } });
    let status = usage(40, 0, 'submitted', 40);
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }]));
    api.mockImplementation(async (path) => {
      if (path.endsWith('/status')) return status;
      status = usage(0, 1, 'refunded', 0);
      return { status: 'failed' };
    });
    page();
    expect(await screen.findByRole('heading', { name: 'Credits used on this computer 40 credits' })).toBeInTheDocument();
    expect(screen.getByText(/billing page is the source of truth/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    expect(await screen.findByRole('heading', { name: 'Credits used on this computer 0 credits' })).toBeInTheDocument();
    expect(screen.getByText(/gen-4\.5 · video · Refunded/)).toBeInTheDocument();
  });

  it('re-reads the credit total when another tab changes the task list', async () => {
    const total = (used) => ({ connected: true, credits: { used, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0, recent: [{ id: 'a', kind: 'video', model: 'gen-4.5', status: 'submitted', credits: used, at: '2026-12-01T00:00:00.000Z' }] } });
    let used = 10;
    api.mockImplementation(async () => total(used));
    page();
    await screen.findByRole('heading', { name: 'Credits used on this computer 10 credits' });
    used = 50;
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'portos-runway-creative-tasks' })); });
    expect(await screen.findByRole('heading', { name: 'Credits used on this computer 50 credits' })).toBeInTheDocument();
  });

  it('keeps the newest credit total when an older read finishes last', async () => {
    const total = (used) => ({ connected: true, credits: { used, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0, recent: [{ id: 'a', kind: 'video', model: 'gen-4.5', status: 'submitted', credits: used, at: '2026-12-01T00:00:00.000Z' }] } });
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }, { ...task, id: 'synthetic-second', status: 'running' }]));
    let finishOlder;
    const reads = [total(10), new Promise((resolve) => { finishOlder = resolve; }), total(30)];
    api.mockImplementation(async (path) => (path.endsWith('/status') ? reads.shift() : { status: 'ready' }));
    page();
    await screen.findByRole('heading', { name: 'Credits used on this computer 10 credits' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Check status' })[0]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Check status' })).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByRole('heading', { name: 'Credits used on this computer 30 credits' });
    await act(async () => finishOlder(total(20)));
    expect(screen.getByRole('heading', { name: 'Credits used on this computer 30 credits' })).toBeInTheDocument();
  });

  it('finds the model, sends one generation and saves the result to the standard history link', async () => {
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { catalog: { status: 'ready' }, models: { image: [], video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } },
      generate: task, task: { status: 'ready' }, import: { key: 'video:upload-example' },
    })[path.split('/').at(-1)]);
    const { unmount } = page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'The empty platform' } });
    const generate = screen.getByRole('button', { name: 'Generate with Runway credits' });
    fireEvent.click(generate);
    await screen.findByText('Submitted to Runway.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'A different scene' } });
    unmount();
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByRole('link', { name: 'Open result' })).toHaveAttribute('href', '/media/history?preview=video%3Aupload-example');
    const submits = api.mock.calls.filter(([path]) => path.endsWith('/generate'));
    expect(submits).toHaveLength(1);
    const submittedImport = api.mock.calls.find(([path]) => path.endsWith('/import'));
    expect(JSON.parse(submittedImport[1].body)).toEqual({ ...task, prompt: 'The empty platform', model: 'gen-4.5' });
    expect(JSON.parse(submits[0][1].body)).toEqual({ kind: 'video', model: 'gen-4.5', prompt: 'The empty platform' });
  });

  it('offers the advertised Seedream image models and submits the chosen one', async () => {
    const image = [{ id: 'gen-4', label: 'Gen-4 Image' }, { id: 'seedream-5-pro', label: 'Seedream 5.0 Pro' }];
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { catalog: { status: 'ready' }, models: { image, video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } },
      generate: { id: 'synthetic-image', kind: 'image' },
    })[path.split('/').at(-1)]);
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'image' } });
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect([...model.options].map(({ textContent }) => textContent)).toEqual(['Gen-4 Image', 'Seedream 5.0 Pro']);
    fireEvent.change(model, { target: { value: 'seedream-5-pro' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Morning sun' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    const submits = api.mock.calls.filter(([path]) => path.endsWith('/generate'));
    expect(submits.map(([, options]) => JSON.parse(options.body))).toEqual([{ kind: 'image', model: 'seedream-5-pro', prompt: 'Morning sun' }]);
  });

  it.each(['stale', 'unavailable', 'failed'])('disables generation after a %s refresh', async (status) => {
    const ready = { catalog: { status: 'ready' }, models: { video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } };
    api.mockResolvedValueOnce({ connected: true }).mockResolvedValueOnce(ready);
    if (status === 'failed') api.mockRejectedValueOnce(new Error('Runway catalog failed'));
    else api.mockResolvedValueOnce({ ...ready, catalog: { status } });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    expect(await screen.findByRole('combobox', { name: 'Model' })).toHaveValue('gen-4.5');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    if (status === 'failed') expect(await screen.findByRole('alert')).toHaveTextContent('Runway catalog failed');
    else expect(await screen.findByRole('status')).toHaveTextContent(status === 'stale' ? 'out-of-date' : 'could not verify');
    expect(screen.queryByRole('button', { name: 'Generate with Runway credits' })).toBeNull();
  });

  it('removes the OAuth query before exchanging it and does not start a generation', async () => {
    window.history.replaceState(null, '', '/media/runway?code=synthetic&state=nonce');
    api.mockResolvedValue({ connected: true });
    page();
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(window.location.search).toBe('');
    expect(api.mock.calls[0][0]).toBe(`${root}/callback`);
  });

  it('preserves backend=runway when stripping OAuth params while embedded in Video Gen', async () => {
    window.history.replaceState(null, '', '/media/video?backend=runway&code=synthetic&state=nonce');
    api.mockResolvedValue({ connected: true });
    render(<MemoryRouter><RunwayCreative embedded /></MemoryRouter>);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(window.location.pathname).toBe('/media/video');
    expect(window.location.search).toBe('?backend=runway');
    expect(api.mock.calls[0][0]).toBe(`${root}/callback`);
  });
});

describe('Runway Creative video frames and shot settings', () => {
  const frames = { end: true, ratios: ['16:9', '9:16'], mimeTypes: ['image/png'] };
  const prime = {
    id: 'wan-3.0-prime', label: 'WAN 3.0 Prime', ratios: ['16:9'], durations: [5],
    resolutions: [{ value: '720p', durations: [5, 6] }], frames, audio: true,
  };
  const startOnly = { id: 'gen-4.5', label: 'Gen-4.5', ratios: ['16:9'], durations: [5, 10], frames: { ...frames, end: false } };
  const previewed = { model: prime.id, prompt: 'Dawn over the platform', settings: { duration: 6, ratio: '16:9', resolution: '720p', audio: true },
    frames: [{ role: 'start', filename: 'previz.png' }, { role: 'end', filename: 'cast.png' }] };
  const mockApi = (extra = {}) => api.mockImplementation(async (path) => ({
    status: { connected: true },
    models: { catalog: { status: 'ready' }, models: { video: [prime, startOnly] } },
    generate: task, preview: previewed, task: { status: 'ready' }, import: { key: 'video:upload-example' }, ...extra,
  })[path.split('/').at(-1)]);
  const load = async () => {
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    await screen.findByRole('combobox', { name: 'Model' });
  };
  const choose = async (button, still) => {
    fireEvent.click(screen.getByRole('button', { name: button }));
    fireEvent.click(await screen.findByRole('button', { name: `Pick ${still}` }));
  };
  const bodies = suffix => api.mock.calls.filter(([path]) => path.endsWith(suffix)).map(([, options]) => JSON.parse(options.body));

  it('submits a two-frame six-second 720p take with audio, shows the exact request, and imports with the same settings', async () => {
    mockApi();
    await load();
    await choose('Choose start frame', 'previz.png');
    await choose('Choose end frame', 'cast.png');
    expect([...document.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['/data/image-thumbnails/previz.webp', '/data/image-thumbnails/cast.webp']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Resolution' }), { target: { value: '720p' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Duration' }), { target: { value: '6' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Generate audio' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Dawn over the platform' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' }));
    expect(await screen.findByText('Dawn over the platform', { selector: 'pre' })).toBeInTheDocument();
    expect(screen.getByText('6 seconds, 16:9, 720p, with generated audio')).toBeInTheDocument();
    expect(screen.getByText('End frame: cast.png')).toBeInTheDocument();
    const sent = { kind: 'video', model: prime.id, prompt: 'Dawn over the platform', ratio: '16:9', resolution: '720p', duration: 6, audio: true, startFrame: 'previz.png', endFrame: 'cast.png' };
    expect(bodies('/preview')).toEqual([sent]);
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([sent]);
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Media History' }));
    await screen.findByRole('link', { name: 'Open result' });
    // The take keeps its prompt, model, settings and frame filenames; the stills stay where they were saved.
    expect(bodies('/import')).toEqual([{ id: task.id, ...sent }]);
  });

  it.each(['start', 'end'])('adds an image reference after using the video %s picker', async (target) => {
    mockApi({
      models: { catalog: { status: 'ready' }, models: {
        video: [prime], image: [{ id: 'seedream-5-pro', label: 'Seedream 5.0 Pro', references: { min: 1, max: 2 } }],
      } },
    });
    await load();
    await choose('Choose start frame', 'previz.png');
    await choose('Choose end frame', 'cast.png');
    if (target === 'start') await choose('Change start frame', 'previz.png');

    const output = screen.getByRole('combobox', { name: 'Output' });
    fireEvent.change(output, { target: { value: 'image' } });
    await choose('Add gallery still', 'landscape.png');
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Dawn' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' })));
    expect(bodies('/preview')).toEqual([{
      kind: 'image', model: 'seedream-5-pro', prompt: 'Dawn', referenceImages: ['landscape.png'],
    }]);

    fireEvent.change(output, { target: { value: 'video' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{
      kind: 'video', model: prime.id, prompt: 'Dawn', ratio: '16:9', startFrame: 'previz.png', endFrame: 'cast.png',
    }]);
  });

  it.each([
    ['removing Start', 'landscape.png'],
    ['replacing Start with End', 'cast.png'],
  ])('clears End after %s', async (action, nextStart) => {
    mockApi();
    await load();
    await choose('Choose start frame', 'previz.png');
    await choose('Choose end frame', 'cast.png');
    if (action === 'removing Start') fireEvent.click(screen.getByRole('button', { name: 'Remove start frame' }));
    await choose(action === 'removing Start' ? 'Choose start frame' : 'Change start frame', nextStart);

    expect(screen.queryByRole('button', { name: 'Remove end frame' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Dawn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{
      kind: 'video', model: prime.id, prompt: 'Dawn', ratio: '16:9', startFrame: nextStart,
    }]);
  });

  it('offers only a start frame on a start-only model and drops an end frame when switching to it', async () => {
    mockApi();
    await load();
    await choose('Choose start frame', 'previz.png');
    await choose('Choose end frame', 'cast.png');
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: startOnly.id } });
    expect(screen.queryByRole('button', { name: /end frame/i })).toBeNull();
    expect(screen.getByText('Gen-4.5 uses a start frame only.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Dawn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{ kind: 'video', model: startOnly.id, prompt: 'Dawn', ratio: '16:9', startFrame: 'previz.png' }]);
  });

  it('keeps a legacy prompt-only request unchanged and refuses an unsupported gallery file', async () => {
    mockApi();
    await load();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Plain take' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{ kind: 'video', model: prime.id, prompt: 'Plain take' }]);
    await choose('Choose start frame', 'loop.gif');
    expect(screen.getByRole('alert')).toHaveTextContent('PNG, JPEG or WebP');
    expect(screen.getByRole('button', { name: 'Choose end frame' })).toBeDisabled();
  });
});

describe('Runway Seed Audio', () => {
  const filmAudio = [
    { id: 'mirelo-sfx-2.1', label: 'Mirelo SFX 2.1', source: 'effects' },
    { id: 'eleven-music-2.5', label: 'Eleven Music 2.5', source: 'music' },
  ];
  const seedAudio = { id: 'seed-audio-1.5', label: 'Seed Audio 1.5' };

  async function loadAudioModels(audio) {
    api.mockImplementation(async (path) => path.endsWith('/models')
      ? { catalog: { status: 'ready' }, models: { audio } }
      : { connected: true });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });
    return screen.getByRole('combobox', { name: 'Model' });
  }

  it('offers only Seed Audio when the catalog also includes Film audio models', async () => {
    const model = await loadAudioModels([...filmAudio, seedAudio]);
    expect([...model.options].map(option => option.value)).toEqual([seedAudio.id]);
    expect(model).toHaveValue(seedAudio.id);
  });

  it('shows the compatible-model empty state when the catalog has only Film audio', async () => {
    const model = await loadAudioModels(filmAudio);
    expect([...model.options].map(option => option.textContent)).toEqual(['No compatible models returned']);
    expect(screen.getByRole('status')).toHaveTextContent('This Runway workspace did not advertise a compatible Seed Audio model.');
  });

  it('enforces the catalog upload limit for both preview and generation', async () => {
    const model = {
      id: 'seed-audio-1.5', label: 'Seed Audio 1.5',
      videoReference: { min: 4, max: 360, localUpload: true, maxBytes: 1024 },
    };
    api.mockImplementation(async (path) => {
      if (path === `${root}/status`) return { connected: true };
      if (path === `${root}/models`) return { catalog: { status: 'ready' }, models: { audio: [model] } };
      throw new Error(`Unexpected call: ${path}`);
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });
    expect(screen.getByText(/MP4 uploads are limited to 1 KB/)).toBeInTheDocument();

    const upload = screen.getByLabelText('Upload an MP4 to Runway');
    const selectVideo = (size) => {
      const file = new File([new Uint8Array(size)], 'cut.mp4', { type: 'video/mp4' });
      fireEvent.change(upload, { target: { files: [file] } });
    };
    selectVideo(1025);
    fireEvent.change(screen.getByRole('textbox', { name: 'Soundtrack direction' }), { target: { value: 'Quiet background.' } });
    const preview = screen.getByRole('button', { name: 'Preview exact request' });
    const generate = screen.getByRole('button', { name: 'Generate with Runway credits' });
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a nonempty MP4 no larger than 1 KB.');
    expect(preview).toBeDisabled();
    expect(generate).toBeDisabled();

    selectVideo(1024);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(preview).toBeEnabled();
    expect(generate).toBeEnabled();
  });

  it('submits one selected MP4 and saves separate outputs without exposing their remote URLs', async () => {
    const model = { id: 'seed-audio-1.5', label: 'Seed Audio 1.5', promptLimit: 8000, videoReference: { min: 4, max: 360, localUpload: true } };
    const outputs = [{ index: 0, label: 'Sound bed' }, { index: 1, label: 'Dialogue' }];
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { catalog: { status: 'ready' }, models: { audio: [model] } },
      generate: { id: 'synthetic-audio', kind: 'audio' },
      task: { status: 'ready', outputs },
      import: { trackId: 'track-dialogue', filename: 'dialogue.wav' },
    })[path.split('/').at(-1)]);
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });
    expect(screen.getByText(/MP4 uploads are limited to 128 MB/)).toBeInTheDocument();
    const file = new File(['test fixture'], 'cut.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByLabelText('Upload an MP4 to Runway'), { target: { files: [file] } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Soundtrack direction' }), { target: { value: 'Quiet background.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save Dialogue to Music Tracks' }));
    expect(await screen.findByRole('link', { name: 'Open Music DAW' })).toHaveAttribute('href', '/music/daw');
    expect(screen.getByLabelText('Dialogue')).toHaveAttribute('src', '/data/music/dialogue.wav');
    expect(screen.getByRole('button', { name: 'Save Sound bed to Music Tracks' })).toBeEnabled();
    const submits = api.mock.calls.filter(([path]) => path.endsWith('/generate'));
    expect(submits).toHaveLength(1);
    expect(Object.fromEntries(submits[0][1].body)).toEqual({ kind: 'audio', model: model.id, prompt: 'Quiet background.', video: file });
    const [, options] = api.mock.calls.find(([path]) => path.endsWith('/import'));
    expect(JSON.parse(options.body)).toMatchObject({ kind: 'audio', model: model.id, prompt: 'Quiet background.', outputIndex: 1, uploadedReference: true });
  });
});

describe('Runway Creative task list', () => {
  let nextId;
  const mockList = () => {
    nextId = 0;
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { catalog: { status: 'ready' }, models: { video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } },
      generate: { get id() { return `synthetic-task-${++nextId}`; }, kind: 'video' },
      task: { status: 'ready' }, import: { key: 'video:saved' },
    })[path.split('/').at(-1)]);
  };
  const generateOne = async (text) => {
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await waitFor(() => expect(api.mock.calls.filter(([path]) => path.endsWith('/generate'))).toHaveLength(nextId + 1));
  };
  const open = async () => {
    mockList();
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    await screen.findByRole('textbox', { name: 'Prompt' });
  };

  it('keeps a finished unsaved result saveable when the next generation starts', async () => {
    await open();
    await generateOne('first');
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    await screen.findByRole('button', { name: 'Save to Media History' });
    await generateOne('second');
    await waitFor(() => expect(screen.getAllByText('Submitted to Runway.')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByRole('link', { name: 'Open result' })).toBeInTheDocument();
    expect(JSON.parse(api.mock.calls.find(([path]) => path.endsWith('/import'))[1].body)).toMatchObject({ id: 'synthetic-task-1', prompt: 'first' });
  });

  it('persists tasks across reloads, migrates the old session record, and shares them with other tabs', async () => {
    sessionStorage.setItem('portos-runway-creative-task', JSON.stringify({ id: 'legacy-task', kind: 'video', status: 'running' }));
    await open();
    expect(await screen.findByText('Submitted to Runway.')).toBeInTheDocument();
    expect(sessionStorage.getItem('portos-runway-creative-task')).toBeNull();
    await generateOne('after upgrade');
    expect(screen.getAllByRole('button', { name: 'Check status' })).toHaveLength(2);
    const stored = localStorage.getItem('portos-runway-creative-tasks');
    expect(JSON.parse(stored).map(({ id }) => id)).toEqual(['synthetic-task-1', 'legacy-task']);
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([...JSON.parse(stored), { id: 'other-tab', kind: 'video', status: 'failed' }]));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'portos-runway-creative-tasks' })); });
    expect(await screen.findByText('Runway reported a failed generation.')).toBeInTheDocument();
  });

  it('shows why Runway failed a task, and keeps the reason on its card', async () => {
    const failure = { kind: 'moderation', message: 'Moderation refusal: Start frame flagged.' };
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ id: 'refused-task', kind: 'video', status: 'running' }]));
    api.mockImplementation(async (path) => (path.endsWith('/task') ? { status: 'failed', failure } : { connected: true }));
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    expect(await screen.findByText(failure.message)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks'))[0].failure).toEqual(failure);
  });

  it('clears only its own card and asks before discarding an unsaved ready result', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([
      { id: 'ready-task', kind: 'video', status: 'ready' }, { id: 'failed-task', kind: 'video', status: 'failed' },
    ]));
    await open();
    const clears = await screen.findAllByRole('button', { name: 'Clear result' });
    fireEvent.click(clears[1]);
    expect(screen.queryByText('Runway reported a failed generation.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear result' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Ready to import.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear result' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard' }));
    expect(screen.queryByText('Ready to import.')).not.toBeInTheDocument();
  });

  it('caps the list at 20, evicting saved entries first and refusing when all are unsaved', async () => {
    const unsaved = Array.from({ length: 20 }, (_, i) => ({ id: `ready-${i}`, kind: 'video', status: 'ready' }));
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(unsaved));
    await open();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'one more' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(false);
  });
});

describe('Runway Creative retrieval of a task this browser does not list', () => {
  const row = (taskId, fields = {}) => ({ id: `runway-creative:${taskId}`, taskId, kind: 'video', model: 'gen-4.5', status: 'submitted', credits: 40, at: '2026-12-01T00:00:00.000Z', ...fields });
  const mockUsage = (recent, replies = {}) => api.mockImplementation(async (path) => ({
    status: { connected: true, credits: { used: 40, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0, recent } }, ...replies,
  })[path.split('/').at(-1)]);
  const retrieves = () => screen.queryAllByRole('button', { name: /^Retrieve / });

  it('lists, checks and saves a generation whose submit response was lost, without submitting again', async () => {
    mockUsage([row('lost-task')], {
      models: { catalog: { status: 'ready' }, models: { video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } },
      task: { status: 'ready' }, import: { key: 'video:saved' },
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    expect(retrieves()).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByRole('link', { name: 'Open result' })).toBeInTheDocument();
    expect(JSON.parse(api.mock.calls.find(([path]) => path.endsWith('/import'))[1].body)).toEqual({ id: 'lost-task', kind: 'video', model: 'gen-4.5' });
    expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(false);
  });

  it('saves retrieved audio without a prompt', async () => {
    mockUsage([row('lost-audio', { kind: 'audio', model: 'seed-audio-1.5' })], {
      task: { status: 'ready', outputs: [{ index: 0, label: 'Voice' }] }, import: { trackId: 'track-voice', filename: 'voice.wav' },
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: /^Retrieve / }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save Voice to Music Tracks' }));
    expect(await screen.findByLabelText('Voice')).toHaveAttribute('src', '/data/music/voice.wav');
    expect(JSON.parse(api.mock.calls.find(([path]) => path.endsWith('/import'))[1].body)).toEqual({ id: 'lost-audio', kind: 'audio', model: 'seed-audio-1.5', outputIndex: 0 });
  });

  it('offers it only for a retrievable task that is not on the page already', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, id: 'listed-task', status: 'running' }]));
    mockUsage([
      row('listed-task'), row('refused-task', { status: 'refunded' }), row('unknown-task', { status: 'unconfirmed' }),
      { ...row('film'), taskId: undefined }, row('finished-task', { status: 'succeeded' }),
    ]);
    page();
    await screen.findByText('Recent generations');
    expect(retrieves()).toHaveLength(1);
  });

  it('refuses when every slot holds an unsaved result', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ id: `ready-${i}`, kind: 'video', status: 'ready' }))));
    mockUsage([row('lost-task')]);
    page();
    fireEvent.click(await screen.findByRole('button', { name: /^Retrieve / }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks'))).toHaveLength(20);
  });
});

describe('Runway Creative still framing and references', () => {
  const seedream = { id: 'seedream-5-pro', label: 'Seedream 5.0 Pro', ratios: ['1:1', '16:9'], references: { min: 1, max: 2, mimeTypes: ['image/png'] } };
  const plain = { id: 'gen-4-image', label: 'Gen-4 Image' };
  const mockApi = (imported = { key: 'image:saved.png', width: 2752, height: 1536 }) => api.mockImplementation(async (path) => ({
    status: { connected: true },
    models: { catalog: { status: 'ready' }, models: { image: [seedream, plain], video: [] } },
    generate: { id: 'synthetic-still', kind: 'image' }, task: { status: 'ready' }, import: imported,
  })[path.split('/').at(-1)]);
  const openStills = async () => {
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'image' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Wide platform at dawn' } });
  };
  const pick = (name) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add gallery still' }));
    fireEvent.click(screen.getByRole('button', { name: `Pick ${name}` }));
  };
  const bodies = (endpoint) => api.mock.calls.filter(([path]) => path.endsWith(endpoint)).map(([, options]) => JSON.parse(options.body));

  it('submits an explicit 16:9 still with ordered gallery references and records them on import', async () => {
    mockApi();
    await openStills();
    fireEvent.change(screen.getByRole('combobox', { name: 'Aspect ratio' }), { target: { value: '16:9' } });
    pick('previz.png');
    pick('cast.png');
    expect(screen.getByRole('button', { name: 'Add gallery still' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Move cast.png up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByText('Saved at 2752 × 1536 pixels.')).toBeInTheDocument();
    const sent = { kind: 'image', model: seedream.id, prompt: 'Wide platform at dawn', ratio: '16:9', referenceImages: ['cast.png', 'previz.png'] };
    expect(bodies('/generate')).toEqual([sent]);
    expect(bodies('/import')).toEqual([{ id: 'synthetic-still', kind: 'image', prompt: sent.prompt, model: sent.model, ratio: '16:9', referenceImages: sent.referenceImages }]);
  });

  it('keeps an unchanged default text-only still and labels a model without these controls', async () => {
    mockApi({ key: 'image:saved.png' });
    await openStills();
    expect(screen.getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: plain.id } });
    expect(screen.queryByRole('combobox', { name: 'Aspect ratio' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add gallery still' })).toBeNull();
    expect(screen.getByText(/does not advertise an aspect ratio setting/)).toBeInTheDocument();
    expect(screen.getByText(/does not accept gallery references here/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{ kind: 'image', model: plain.id, prompt: 'Wide platform at dawn' }]);
  });

  it('drops a stale ratio and references after switching models and refuses an unsupported still', async () => {
    mockApi();
    await openStills();
    fireEvent.change(screen.getByRole('combobox', { name: 'Aspect ratio' }), { target: { value: '16:9' } });
    pick('loop.gif');
    expect(screen.getByRole('alert')).toHaveTextContent('PNG, JPEG or WebP');
    pick('previz.png');
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: plain.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await screen.findByText('Submitted to Runway.');
    expect(bodies('/generate')).toEqual([{ kind: 'image', model: plain.id, prompt: 'Wide platform at dawn' }]);
  });
});

describe('Runway Creative preview for images/audio and catalog defaults', () => {
  it('labels video default options from the catalog defaults', async () => {
    const customVideo = {
      id: 'custom-clip', label: 'Custom Clip',
      defaults: { duration: 8, ratio: '9:16', resolution: '1080p' },
      ratios: ['16:9', '9:16'], durations: [5, 8],
      resolutions: [{ value: '720p', durations: [5, 8] }, { value: '1080p', durations: [8] }],
    };
    api.mockImplementation(async (path) => {
      if (path.endsWith('/status')) return { connected: true };
      if (path.endsWith('/models')) return { catalog: { status: 'ready' }, models: { image: [], video: [customVideo], audio: [] } };
      throw new Error(`Unexpected call: ${path}`);
    });
    render(<RunwayCreative />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    expect(await screen.findByRole('option', { name: 'Default (9:16)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Default (1080p)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '8 seconds (default)' })).toBeInTheDocument();
  });

  it('previews image and audio requests with sent prompt, settings, and estimate or no-estimate line', async () => {
    const imgModel = { id: 'seedream-5-pro', label: 'Seedream 5.0 Pro', ratios: ['16:9', '1:1'] };
    const audioModel = { id: 'seed-audio-1.5', label: 'Seed Audio 1.5', promptLimit: 8000, videoReference: { min: 4, max: 360, localUpload: true } };
    api.mockImplementation(async (path, opts) => {
      if (path.endsWith('/status')) return { connected: true };
      if (path.endsWith('/models')) return { catalog: { status: 'ready' }, models: { image: [imgModel], video: [], audio: [audioModel] } };
      if (path.endsWith('/preview')) {
        const body = JSON.parse(opts.body);
        if (body.kind === 'image') {
          return { kind: 'image', credits: 12, model: body.model, prompt: body.prompt, settings: { count: 1, ratio: body.ratio }, referenceImages: [] };
        }
        return {
          kind: 'audio', credits: null, creditsReason: 'Example decline reason.', model: body.model, prompt: body.prompt,
          settings: body.uploadedReference
            ? { mode: 'soundtrack', uploadedReference: true, note: 'plus the uploaded reference video' }
            : { mode: 'voice' },
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    });
    render(<RunwayCreative />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));

    // Image preview with credit estimate
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'image' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Aspect ratio' }), { target: { value: '16:9' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Harbor at sunrise' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' }));
    expect(await screen.findByText('Harbor at sunrise')).toBeInTheDocument();
    expect(screen.getByText('Aspect ratio: 16:9')).toBeInTheDocument();
    expect(screen.getByText('Runway estimates 12 workspace credits for this request.')).toBeInTheDocument();

    // Audio preview with uploaded reference video and no-estimate line
    fireEvent.change(screen.getByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });
    const file = new File(['mp4'], 'scene.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByLabelText('Upload an MP4 to Runway'), { target: { files: [file] } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Soundtrack direction' }), { target: { value: 'Gentle cello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' }));
    expect(await screen.findByText('Gentle cello')).toBeInTheDocument();
    expect(screen.getByText(/Soundtrack.*plus the uploaded reference video/)).toBeInTheDocument();
    expect(screen.getByText(/Runway did not provide an estimate for this request\. Example decline reason\./)).toBeInTheDocument();
  });
});

describe('Runway Creative Remix hand-off', () => {
  const frames = { end: true, ratios: ['16:9', '9:16'], mimeTypes: ['image/png'] };
  const prime = {
    id: 'wan-3.0-prime', label: 'WAN 3.0 Prime', ratios: ['16:9'], durations: [5],
    resolutions: [{ value: '720p', durations: [5, 6] }], frames, audio: true,
  };
  const still = { id: 'gen4_image', label: 'Gen-4 Image', ratios: ['16:9', '1:1'], references: { min: 2, max: 3 } };
  const clip = {
    id: 'upload-ab12cd34', modelId: `runway-creative:${prime.id}`, prompt: 'Dawn over the platform', aspectRatio: '16:9',
    duration: 6, resolution: '720p', generatedAudio: true, sourceImageFile: 'previz.png', lastImageFile: 'cast.png',
  };
  const picture = {
    filename: 'upload-ef56ab78.png', model: still.id, modelId: `runway-creative:${still.id}`, prompt: 'Morning sun', aspectRatio: '1:1',
    referenceImageFilenames: ['previz.png', 'cast.png'],
  };
  const mockApi = (records = {}, models = { video: [prime], image: [still] }) => api.mockImplementation(async (path) => {
    if (path.startsWith('/video-gen/history/')) return records.video ?? null;
    if (path.includes('/variants')) return { items: records.image ? [records.image] : [] };
    return ({
      status: { connected: true },
      callback: { connected: true },
      models: { catalog: { status: 'ready' }, models },
    })[path.split('/').at(-1)];
  });
  const writes = () => api.mock.calls.filter(([path]) => /\/(generate|import|preview)$/.test(path));

  it('prefills a clip remix from its record, clears the param and makes no generation request', async () => {
    window.history.replaceState(null, '', '/media/runway?remix=video:upload-ab12cd34');
    mockApi({ video: clip });
    page();
    expect(await screen.findByRole('textbox', { name: 'Prompt' })).toHaveValue('Dawn over the platform');
    expect(window.location.search).toBe('');
    expect(screen.getByRole('combobox', { name: 'Output' })).toHaveValue('video');
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(prime.id);
    expect(screen.getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('16:9');
    expect(screen.getByRole('combobox', { name: 'Resolution' })).toHaveValue('720p');
    expect(screen.getByRole('combobox', { name: 'Duration' })).toHaveValue('6');
    expect(screen.getByRole('checkbox', { name: 'Generate audio' })).toBeChecked();
    expect(screen.getByText('previz.png')).toBeInTheDocument();
    expect(screen.getByText('cast.png')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(api.mock.calls.map(([path]) => path)).toContain('/video-gen/history/upload-ab12cd34');
    expect(writes()).toEqual([]);
  });

  it('prefills an image remix with its references and ratio', async () => {
    window.history.replaceState(null, '', '/media/runway?remix=image:upload-ef56ab78.png');
    mockApi({ image: picture });
    page();
    expect(await screen.findByRole('textbox', { name: 'Prompt' })).toHaveValue('Morning sun');
    expect(screen.getByRole('combobox', { name: 'Output' })).toHaveValue('image');
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(still.id);
    expect(screen.getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('1:1');
    expect(screen.getByText('previz.png')).toBeInTheDocument();
    expect(screen.getByText('cast.png')).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('prefills the rest and says so when the recorded model is no longer offered', async () => {
    window.history.replaceState(null, '', '/media/runway?remix=video:upload-ab12cd34');
    mockApi({ video: { ...clip, modelId: 'runway-creative:retired-model' } });
    page();
    expect(await screen.findByRole('textbox', { name: 'Prompt' })).toHaveValue('Dawn over the platform');
    expect(screen.getByRole('status')).toHaveTextContent('That model is no longer offered');
    expect(screen.getByRole('combobox', { name: 'Output' })).toHaveValue('video');
    expect(screen.getByText('previz.png')).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('never shows a blank form when the catalog arrives before the record', async () => {
    window.history.replaceState(null, '', '/media/runway?remix=video:upload-ab12cd34');
    let release;
    const slowRecord = new Promise((resolve) => { release = () => resolve(clip); });
    mockApi();
    const base = api.getMockImplementation();
    api.mockImplementation((path, options) => (path.startsWith('/video-gen/history/') ? slowRecord : base(path, options)));
    page();
    await waitFor(() => expect(api.mock.calls.map(([path]) => path)).toContain(`${root}/models`));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull();
    await act(async () => { release(); });
    expect(await screen.findByRole('textbox', { name: 'Prompt' })).toHaveValue('Dawn over the platform');
  });

  it('ignores a remix beside an OAuth return', async () => {
    window.history.replaceState(null, '', '/media/runway?code=synthetic&state=nonce&remix=video:upload-ab12cd34');
    mockApi({ video: clip });
    page();
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(api.mock.calls[0][0]).toBe(`${root}/callback`);
    expect(window.location.search).toBe('');
    expect(api.mock.calls.map(([path]) => path)).not.toContain('/video-gen/history/upload-ab12cd34');
  });

  it('shows an error and leaves the form blank when the record is gone', async () => {
    window.history.replaceState(null, '', '/media/runway?remix=video:missing');
    mockApi({ video: null });
    page();
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer in Media History');
    expect(writes()).toEqual([]);
  });

  it('remixes a saved result from its own card without generating', async () => {
    mockApi({ video: clip });
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ id: 'done', kind: 'video', key: 'video:upload-ab12cd34', status: 'imported' }]));
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Remix' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' })).toHaveValue('Dawn over the platform'));
    expect(screen.getByRole('combobox', { name: 'Duration' })).toHaveValue('6');
    expect(writes()).toEqual([]);
  });
});

describe('Runway Creative — RenderPracticeOffer', () => {
  const renderStandalone = () => render(<MemoryRouter initialEntries={['/media/runway']}><RunwayCreative /></MemoryRouter>);
  const renderEmbedded = () => render(<MemoryRouter initialEntries={['/media/video?backend=runway']}><RunwayCreative embedded /></MemoryRouter>);

  it.each([
    ['standalone /media/runway', renderStandalone],
    ['embedded /media/video', renderEmbedded],
  ])('mounts while running on %s and unmounts when status becomes ready, imported, or failed', async (_label, mountPage) => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }]));
    let nextStatus = 'ready';
    api.mockImplementation(async (path) => {
      if (path.endsWith('/status')) return { connected: true };
      if (path.endsWith('/task')) return { status: nextStatus };
      if (path.endsWith('/import')) return { key: 'video:upload-example' };
      return {};
    });

    const view = mountPage();
    const offer = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(offer.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render' });
    expect(offer).toHaveAttribute('target', '_blank');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    // Transitions from running -> ready -> imported: offer stays unmounted.
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByRole('button', { name: 'Save to Media History' });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save to Media History' }));
    await screen.findByRole('link', { name: 'Open result' });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    view.unmount();

    // Transitions from running -> failed: offer unmounts.
    nextStatus = 'failed';
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, id: 'failed-task', status: 'running' }]));
    mountPage();
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByText('Runway reported a failed generation.');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('stays hidden when idle (no running tasks)', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'ready' }]));
    api.mockResolvedValue({ connected: true });
    renderStandalone();
    await screen.findByText('Ready to import.');
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it.each([
    ['POST is completed today', () => postMock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['POST is disabled', () => postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
  ])('omits the offer while running when %s', async (_label, arrange) => {
    arrange();
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }]));
    api.mockResolvedValue({ connected: true });
    renderStandalone();
    await screen.findByText('Submitted to Runway.');
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides the offer for the rest of the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 29, 10) });
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }]));
    api.mockResolvedValue({ connected: true });
    renderStandalone();
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 29, 10).toDateString());
  });

  it('renders at most one offer pill and logs at most one shown event when embedded alongside another active Video Gen render surface', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{ ...task, status: 'running' }]));
    api.mockResolvedValue({ connected: true });
    render(
      <MemoryRouter initialEntries={['/media/video?backend=runway']}>
        <RunwayCreative embedded />
        <div data-testid="sibling-video-render">
          <RenderPracticeOffer />
        </div>
      </MemoryRouter>,
    );
    await screen.findByText('Submitted to Runway.');
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
  });
});

describe('Runway Creative scoped controls, task dismissal, and audio validation', () => {
  const audioModel = {
    id: 'seed-audio-1.5', label: 'Seed Audio 1.5', promptLimit: 8000,
    videoReference: { min: 4, max: 360, localUpload: true },
  };
  const videoModel = { id: 'gen-4.5', label: 'Gen-4.5' };

  it('requires inline confirmation before dismissing a running task, flags stale tasks, and frees a 20-task slot', async () => {
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const twentyRunning = Array.from({ length: 20 }, (_, i) => ({
      id: `running-${i}`, kind: 'video', status: 'running', ...(i === 0 ? { createdAt: staleAt } : {}),
    }));
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(twentyRunning));
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { catalog: { status: 'ready' }, models: { video: [videoModel] } },
      generate: { id: 'fresh-task', kind: 'video' },
    })[path.split('/').at(-1)]);
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    await screen.findByRole('textbox', { name: 'Prompt' });
    expect(screen.getByText('May have expired — check status or dismiss.')).toBeInTheDocument();

    // All 20 slots are occupied by running tasks, so generation is blocked initially.
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'New shot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(false);

    // Dismiss requires confirmation; canceling keeps the running task in storage.
    const dismissButtons = screen.getAllByRole('button', { name: 'Dismiss' });
    expect(dismissButtons).toHaveLength(20);
    fireEvent.click(dismissButtons[0]);
    expect(screen.getByText(/Runway may still complete it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks'))).toHaveLength(20);

    // Confirming dismissal removes the task and frees a slot for generate (which records createdAt).
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, dismiss' }));
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks'))).toHaveLength(19);
    expect(screen.queryByText('May have expired — check status or dismiss.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await waitFor(() => expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(true));
    const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
    expect(stored).toHaveLength(20);
    expect(stored[0].id).toBe('fresh-task');
    expect(typeof stored[0].createdAt).toBe('string');
    expect(Number.isFinite(Date.parse(stored[0].createdAt))).toBe(true);
  });

  it('scopes loading feedback to the active card action while keeping other cards and workspace controls enabled', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([
      { id: 'task-a', kind: 'video', status: 'running' },
      { id: 'task-b', kind: 'video', status: 'running' },
      { id: 'task-c', kind: 'video', status: 'ready', prompt: 'Ready clip', model: 'gen-4.5' },
    ]));
    let resolveStatusA;
    let resolveImportC;
    api.mockImplementation((path, options) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/task')) {
        const id = new URL(path, 'http://localhost').searchParams.get('id');
        if (id === 'task-a' || options?.body?.includes('task-a')) {
          return new Promise((resolve) => { resolveStatusA = resolve; });
        }
        return Promise.resolve({ status: 'ready' });
      }
      if (path.endsWith('/import')) {
        return new Promise((resolve) => { resolveImportC = resolve; });
      }
      return Promise.resolve({});
    });
    page();
    const checkButtons = await screen.findAllByRole('button', { name: 'Check status' });
    expect(checkButtons).toHaveLength(2);

    // Trigger Check status on card A: only card A disables and shows loading feedback.
    fireEvent.click(checkButtons[0]);
    const checkingButton = await screen.findByRole('button', { name: 'Checking status…' });
    expect(checkingButton).toBeDisabled();
    expect(checkingButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Check connection and load models' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();

    // Concurrently trigger Save to Media History on card C while card A is still checking.
    fireEvent.click(screen.getByRole('button', { name: 'Save to Media History' }));
    const savingButton = await screen.findByRole('button', { name: 'Saving…' });
    expect(savingButton).toBeDisabled();
    expect(savingButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled();

    // Card B can also run concurrently and complete before A and C.
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByRole('button', { name: 'Save to Media History' })).toBeEnabled();

    await act(async () => {
      resolveStatusA({ status: 'ready' });
      resolveImportC({ key: 'video:imported-c' });
    });
    expect(await screen.findByRole('link', { name: 'Open result' })).toBeInTheDocument();
  });

  it('shows inline loading states for model refresh, preview, and generate', async () => {
    let resolveModels;
    let resolvePreview;
    let resolveGenerate;
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/models')) return new Promise((resolve) => { resolveModels = resolve; });
      if (path.endsWith('/preview')) return new Promise((resolve) => { resolvePreview = resolve; });
      if (path.endsWith('/generate')) return new Promise((resolve) => { resolveGenerate = resolve; });
      return Promise.resolve({});
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    const loadingModels = await screen.findByRole('button', { name: 'Loading models…' });
    expect(loadingModels).toBeDisabled();
    expect(loadingModels).toHaveAttribute('aria-busy', 'true');
    await act(async () => resolveModels({ catalog: { status: 'ready' }, models: { video: [videoModel] } }));

    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'Harbor fog' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' }));
    const previewing = await screen.findByRole('button', { name: 'Previewing…' });
    expect(previewing).toBeDisabled();
    expect(previewing).toHaveAttribute('aria-busy', 'true');
    // Generate remains enabled while preview is in flight.
    expect(screen.getByRole('button', { name: 'Generate with Runway credits' })).toBeEnabled();
    await act(async () => resolvePreview({ kind: 'video', model: 'gen-4.5', prompt: 'Harbor fog', settings: { duration: 5, ratio: '16:9' } }));
    expect(await screen.findByRole('button', { name: 'Preview exact request' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    const generating = await screen.findByRole('button', { name: 'Generating…' });
    expect(generating).toBeDisabled();
    expect(generating).toHaveAttribute('aria-busy', 'true');
    await act(async () => resolveGenerate({ id: 'gen-1', kind: 'video' }));
    expect(await screen.findByText('Submitted to Runway.')).toBeInTheDocument();
  });

  it('requires confirmation before disconnecting Runway Creative and shows busy state while disconnecting', async () => {
    let resolveDisconnect;
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/disconnect')) return new Promise((resolve) => { resolveDisconnect = resolve; });
      return Promise.resolve({});
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(screen.getByText('Disconnect Runway Creative?')).toBeInTheDocument();
    expect(api.mock.calls.some(([path]) => path.endsWith('/disconnect'))).toBe(false);

    // Canceling keeps the session connected.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(api.mock.calls.some(([path]) => path.endsWith('/disconnect'))).toBe(false);

    // Confirming invokes disconnect and shows busy text until resolved.
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, disconnect' }));
    const disconnectingBtn = await screen.findByRole('button', { name: 'Disconnecting…' });
    expect(disconnectingBtn).toBeDisabled();
    expect(api.mock.calls.filter(([path]) => path.endsWith('/disconnect'))).toHaveLength(1);

    await act(async () => resolveDisconnect({ connected: false }));
    expect(await screen.findByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();
  });

  it('clears a selected MP4 via Clear file, resets the file input on Remix, and validates Runway video task IDs inline', async () => {
    const clip = {
      id: 'upload-ab12cd34', modelId: 'runway-creative:gen-4.5', prompt: 'Dawn over the platform', aspectRatio: '16:9',
    };
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([
      { id: 'done-clip', kind: 'video', key: 'video:upload-ab12cd34', status: 'imported' },
    ]));
    api.mockImplementation(async (path) => {
      if (path.startsWith('/video-gen/history/')) return clip;
      return ({
        status: { connected: true },
        models: { catalog: { status: 'ready' }, models: { video: [videoModel], audio: [audioModel] } },
      })[path.split('/').at(-1)];
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });

    const upload = screen.getByLabelText('Upload an MP4 to Runway');
    const refInput = screen.getByLabelText(/Runway video task ID/);
    let domFileValue = '';
    Object.defineProperty(upload, 'value', {
      configurable: true,
      get: () => domFileValue,
      set: (next) => { domFileValue = next; },
    });

    // Selecting an MP4 disables task ID and shows Clear file.
    const file = new File(['mp4-bytes'], 'scene.mp4', { type: 'video/mp4' });
    domFileValue = 'C:\\fakepath\\scene.mp4';
    fireEvent.change(upload, { target: { files: [file] } });
    expect(refInput).toBeDisabled();
    const clearBtn = screen.getByRole('button', { name: 'Clear file' });

    // Clicking Clear file clears both state and the underlying file input DOM value and re-enables task ID.
    fireEvent.click(clearBtn);
    expect(domFileValue).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear file' })).not.toBeInTheDocument();
    expect(refInput).toBeEnabled();

    // Entering an invalid task ID displays an accessible inline alert and sets aria-invalid="true".
    fireEvent.change(screen.getByRole('textbox', { name: 'Script or sound description' }), { target: { value: 'Quiet strings' } });
    fireEvent.change(refInput, { target: { value: 'bad!' } });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/8 to 120/);
    expect(refInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Generate with Runway credits' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Preview exact request' })).toBeDisabled();

    // Entering a valid task ID clears the alert and re-enables submit.
    fireEvent.change(refInput, { target: { value: 'task_valid_123456' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(refInput).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('button', { name: 'Generate with Runway credits' })).toBeEnabled();

    // Selecting an MP4 again and triggering Remix resets both referenceFile state and the file input DOM value.
    domFileValue = 'C:\\fakepath\\scene.mp4';
    fireEvent.change(upload, { target: { files: [file] } });
    expect(screen.getByRole('button', { name: 'Clear file' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remix' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' })).toHaveValue('Dawn over the platform'));
    expect(domFileValue).toBe('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Output' }), { target: { value: 'audio' } });
    expect(screen.queryByRole('button', { name: 'Clear file' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Runway video task ID/)).toBeEnabled();
  });

  it('preserves both imported audio tracks when concurrent same-task imports complete in reverse order', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([{
      id: 'audio-race',
      kind: 'audio',
      status: 'ready',
      prompt: 'Rainy street jazz',
      model: 'seed-audio-1.5',
      outputs: [
        { index: 0, label: 'Audio 1' },
        { index: 1, label: 'Audio 2' },
      ],
    }]));
    const resolvers = {};
    api.mockImplementation((path, options) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/import')) {
        const body = JSON.parse(options.body);
        return new Promise((resolve) => { resolvers[body.outputIndex] = resolve; });
      }
      return Promise.resolve({});
    });
    page();

    // Start both audio imports concurrently; each row keeps its own spinner and Clear result is blocked.
    fireEvent.click(await screen.findByRole('button', { name: 'Save Audio 1 to Music Tracks' }));
    const savingFirst = await screen.findByRole('button', { name: 'Saving Audio 1…' });
    expect(savingFirst).toBeDisabled();
    expect(savingFirst).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Save Audio 2 to Music Tracks' }));
    const savingSecond = await screen.findByRole('button', { name: 'Saving Audio 2…' });
    expect(savingSecond).toBeDisabled();
    expect(savingSecond).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeDisabled();

    // Resolve the second import first, then the first import (reversed completion order).
    await act(async () => {
      resolvers[1]({ filename: 'audio-two.mp3' });
    });
    expect(await screen.findByLabelText('Audio 2')).toHaveAttribute('src', '/data/music/audio-two.mp3');
    // Output 0 is still saving, so Clear result remains blocked.
    expect(screen.getByRole('button', { name: 'Saving Audio 1…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeDisabled();

    await act(async () => {
      resolvers[0]({ filename: 'audio-one.mp3' });
    });
    expect(await screen.findByLabelText('Audio 1')).toHaveAttribute('src', '/data/music/audio-one.mp3');
    expect(screen.getByLabelText('Audio 2')).toHaveAttribute('src', '/data/music/audio-two.mp3');
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeEnabled();

    const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
    expect(stored).toHaveLength(1);
    expect(stored[0].savedAudio).toEqual({
      0: { filename: 'audio-one.mp3' },
      1: { filename: 'audio-two.mp3' },
    });
  });

  it('blocks dismiss and clear while status check or import is pending, and keeps dismiss local-only', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([
      { id: 'run-pending', kind: 'video', status: 'running' },
      { id: 'ready-pending', kind: 'video', status: 'ready', prompt: 'Ready clip', model: 'gen-4.5' },
    ]));
    let resolveStatus;
    let resolveImport;
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/task')) return new Promise((resolve) => { resolveStatus = resolve; });
      if (path.endsWith('/import')) return new Promise((resolve) => { resolveImport = resolve; });
      return Promise.resolve({});
    });
    page();

    // Open Dismiss confirm first, then start Check status — confirm closes and Dismiss is disabled until status settles.
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.getByRole('button', { name: 'Yes, dismiss' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByRole('button', { name: 'Checking status…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Yes, dismiss' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled();

    // Open Discard confirm on ready card, then start Save to Media History — Clear result is disabled until import settles.
    fireEvent.click(screen.getByRole('button', { name: 'Clear result' }));
    expect(screen.getByRole('button', { name: 'Yes, discard' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Yes, discard' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeDisabled();

    // Complete both pending actions; both late results land and controls re-enable.
    await act(async () => {
      resolveStatus({ status: 'running' });
      resolveImport({ key: 'video:imported-clip' });
    });
    expect(await screen.findByRole('link', { name: 'Open result' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Clear result' })).toBeEnabled();

    // Confirming Dismiss removes only locally with no provider cancel API call.
    const callsBeforeDismiss = api.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, dismiss' }));
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks')).map(item => item.id)).toEqual(['ready-pending']);
    expect(api.mock.calls).toHaveLength(callsBeforeDismiss);
  });

  it('fences disconnect against pending provider calls and drops late model loads after session reconnect errors', async () => {
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([
      { id: 'running-1', kind: 'video', status: 'running' },
    ]));
    let resolveModels;
    let resolvePreview;
    let resolveGenerate;
    let rejectTask;
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/models')) return new Promise((resolve) => { resolveModels = resolve; });
      if (path.endsWith('/preview')) return new Promise((resolve) => { resolvePreview = resolve; });
      if (path.endsWith('/generate')) return new Promise((resolve) => { resolveGenerate = resolve; });
      if (path.endsWith('/task')) return new Promise((_, reject) => { rejectTask = reject; });
      return Promise.resolve({});
    });
    page();

    // Open Disconnect confirm before starting Refresh models; Yes, disconnect becomes disabled while Refresh is pending.
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(screen.getByRole('button', { name: 'Yes, disconnect' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check connection and load models' }));
    expect(await screen.findByRole('button', { name: 'Loading models…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Yes, disconnect' })).toBeDisabled();
    expect(api.mock.calls.some(([path]) => path.endsWith('/disconnect'))).toBe(false);

    await act(async () => resolveModels({ catalog: { status: 'ready' }, models: { video: [videoModel] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Disconnect is disabled while Preview and Generate are pending.
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'Harbor fog' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview exact request' }));
    expect(await screen.findByRole('button', { name: 'Previewing…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    await act(async () => resolvePreview({ kind: 'video', model: 'gen-4.5', prompt: 'Harbor fog', settings: { duration: 5, ratio: '16:9' } }));
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('button', { name: 'Generating…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    await act(async () => resolveGenerate({ id: 'gen-fenced', kind: 'video' }));
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeEnabled();

    // Start Refresh models and Check status concurrently; Check status triggers RUNWAY_CREATIVE_RECONNECT.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Check status' })[0]);
    const reconnectErr = new Error('Runway session expired. Connect again.');
    reconnectErr.code = 'RUNWAY_CREATIVE_RECONNECT';
    await act(async () => { rejectTask(reconnectErr); });
    expect(await screen.findByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();

    // Late model catalog response from the earlier session epoch must not repopulate models post-disconnect.
    await act(async () => {
      resolveModels({ catalog: { status: 'ready' }, models: { video: [videoModel] } });
    });
    expect(screen.getByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: 'Prompt' })).not.toBeInTheDocument();
  });

  it('reserves the final task slot across concurrent generate and retrieve so storage never exceeds 20', async () => {
    const nineteenUnsaved = Array.from({ length: 19 }, (_, i) => ({
      id: `unsaved-${i}`, kind: 'video', status: 'running',
    }));
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(nineteenUnsaved));
    let resolveGenerate;
    let rejectGenerate;
    const statusWithRecent = {
      connected: true,
      credits: {
        used: 40, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0,
        recent: [{ id: 'runway-creative:orphan-20', taskId: 'orphan-20', kind: 'video', model: 'gen-4.5', status: 'submitted', credits: 40, at: '2026-12-01T00:00:00.000Z' }],
      },
    };
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve(statusWithRecent);
      if (path.endsWith('/models')) return Promise.resolve({ catalog: { status: 'ready' }, models: { video: [videoModel] } });
      if (path.endsWith('/generate')) {
        return new Promise((resolve, reject) => {
          resolveGenerate = resolve;
          rejectGenerate = reject;
        });
      }
      return Promise.resolve({});
    });
    page();

    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'Final slot clip' } });

    // Start Generate to reserve the 20th slot; Retrieve while Generate is in flight must be refused.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('button', { name: 'Generating…' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks'))).toHaveLength(19);

    // If Generate fails, the reserved slot is released and a subsequent Generate + Retrieve behaves cleanly.
    await act(async () => { rejectGenerate(new Error('Runway busy')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Runway busy');

    // Start Generate again and let it succeed; total stays capped at exactly 20.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('button', { name: 'Generating…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');

    await act(async () => { resolveGenerate({ id: 'gen-slot-20', kind: 'video' }); });
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
      expect(stored).toHaveLength(20);
      expect(stored[0].id).toBe('gen-slot-20');
    });
  });

  it('keeps partially saved audio unsaved until all outputs are imported and never evicts an in-flight import card at 20 cards', async () => {
    const nineteenUnsaved = Array.from({ length: 19 }, (_, i) => ({
      id: `unsaved-${i}`, kind: 'video', status: 'running',
    }));
    const partialAudio = {
      id: 'partial-audio-20',
      kind: 'audio',
      status: 'ready',
      prompt: 'Midnight strings',
      model: 'seed-audio-1.5',
      outputs: [
        { index: 0, label: 'Audio 1' },
        { index: 1, label: 'Audio 2' },
      ],
      savedAudio: {
        0: { filename: 'audio-one.mp3' },
      },
    };
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([...nineteenUnsaved, partialAudio]));
    let resolveSecondImport;
    const statusWithRecent = {
      connected: true,
      credits: {
        used: 40, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0,
        recent: [{ id: 'runway-creative:orphan-21', taskId: 'orphan-21', kind: 'video', model: 'gen-4.5', status: 'submitted', credits: 40, at: '2026-12-01T00:00:00.000Z' }],
      },
    };
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve(statusWithRecent);
      if (path.endsWith('/models')) return Promise.resolve({ catalog: { status: 'ready' }, models: { video: [videoModel] } });
      if (path.endsWith('/import')) return new Promise((resolve) => { resolveSecondImport = resolve; });
      if (path.endsWith('/generate')) return Promise.resolve({ id: 'after-all-audio-saved', kind: 'video' });
      return Promise.resolve({});
    });
    page();

    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'Next shot' } });

    // Even before starting the second import, the partially saved audio card is still unsaved and cannot be evicted.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(false);

    // Start the second audio import on the oldest card; neither Generate nor Retrieve may evict it while in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Save Audio 2 to Music Tracks' }));
    expect(await screen.findByRole('button', { name: 'Saving Audio 2…' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(api.mock.calls.some(([path]) => path.endsWith('/generate'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks')).some(item => item.id === 'partial-audio-20')).toBe(true);

    // Completing the second import maps onto the still-present card and preserves both savedAudio receipts.
    await act(async () => {
      resolveSecondImport({ filename: 'audio-two.mp3' });
    });
    expect(await screen.findByLabelText('Audio 2')).toHaveAttribute('src', '/data/music/audio-two.mp3');
    expect(screen.getByLabelText('Audio 1')).toHaveAttribute('src', '/data/music/audio-one.mp3');
    const savedCard = JSON.parse(localStorage.getItem('portos-runway-creative-tasks')).find(item => item.id === 'partial-audio-20');
    expect(savedCard.savedAudio).toEqual({
      0: { filename: 'audio-one.mp3' },
      1: { filename: 'audio-two.mp3' },
    });

    // Once every audio output is imported and no action is pending, the card becomes evictable.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
      expect(stored).toHaveLength(20);
      expect(stored[0].id).toBe('after-all-audio-saved');
      expect(stored.some(item => item.id === 'partial-audio-20')).toBe(false);
    });
  });

  it('excludes an otherwise evictable card with a pending task action from capacity eviction', async () => {
    const nineteenUnsaved = Array.from({ length: 19 }, (_, i) => ({
      id: `unsaved-${i}`, kind: 'video', status: 'running',
    }));
    const importedCard = {
      id: 'imported-remix-card', kind: 'video', key: 'video:clip-remix', status: 'imported',
    };
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify([...nineteenUnsaved, importedCard]));
    let resolveHistory;
    const statusWithRecent = {
      connected: true,
      credits: {
        used: 40, count: 1, unquoted: 0, refunded: 0, unconfirmed: 0,
        recent: [{ id: 'runway-creative:orphan-remix', taskId: 'orphan-remix', kind: 'video', model: 'gen-4.5', status: 'submitted', credits: 40, at: '2026-12-01T00:00:00.000Z' }],
      },
    };
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve(statusWithRecent);
      if (path.endsWith('/models')) return Promise.resolve({ catalog: { status: 'ready' }, models: { video: [videoModel] } });
      if (path.startsWith('/video-gen/history/')) return new Promise((resolve) => { resolveHistory = resolve; });
      return Promise.resolve({});
    });
    page();

    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    await screen.findByRole('textbox', { name: 'Prompt' });

    // Start Remix on the oldest imported card; while Remix is pending, Retrieve cannot evict it.
    fireEvent.click(screen.getByRole('button', { name: 'Remix' }));
    expect(await screen.findByRole('button', { name: 'Loading…' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(JSON.parse(localStorage.getItem('portos-runway-creative-tasks')).some(item => item.id === 'imported-remix-card')).toBe(true);

    // Once Remix settles, the imported card is no longer pending and Retrieve can evict it.
    await act(async () => {
      resolveHistory({ id: 'clip-remix', modelId: 'runway-creative:gen-4.5', prompt: 'Remixed clip', aspectRatio: '16:9' });
    });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' })).toHaveValue('Remixed clip'));

    fireEvent.click(screen.getByRole('button', { name: /^Retrieve gen-4\.5 video/ }));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
      expect(stored).toHaveLength(20);
      expect(stored[0].id).toBe('orphan-remix');
      expect(stored.some(item => item.id === 'imported-remix-card')).toBe(false);
    });
  });

  it('preserves a paid Generate receipt when another tab fills capacity via storage event during the request', async () => {
    const nineteenUnsaved = Array.from({ length: 19 }, (_, i) => ({
      id: `tab-a-${i}`, kind: 'video', status: 'running',
    }));
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(nineteenUnsaved));
    let resolveGenerate;
    api.mockImplementation((path) => {
      if (path.endsWith('/status')) return Promise.resolve({ connected: true });
      if (path.endsWith('/models')) return Promise.resolve({ catalog: { status: 'ready' }, models: { video: [videoModel] } });
      if (path.endsWith('/generate')) return new Promise((resolve) => { resolveGenerate = resolve; });
      return Promise.resolve({});
    });
    page();

    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'Paid multi-tab clip' } });

    // Start Generate while 19 slots are occupied; paid provider request is now in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('button', { name: 'Generating…' })).toBeDisabled();

    // Another tab fills the 20th unsaved slot and notifies this tab via StorageEvent while Generate is awaiting.
    const externalTwenty = [{ id: 'tab-b-slot-20', kind: 'video', status: 'running' }, ...nineteenUnsaved];
    localStorage.setItem('portos-runway-creative-tasks', JSON.stringify(externalTwenty));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'portos-runway-creative-tasks' }));
    });

    // Provider succeeds: preserve the paid task receipt even though the list overflows 20 rather than throwing.
    await act(async () => {
      resolveGenerate({ id: 'paid-overflow-receipt', kind: 'video' });
    });
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('portos-runway-creative-tasks'));
      expect(stored).toHaveLength(21);
      expect(stored[0].id).toBe('paid-overflow-receipt');
      expect(stored[1].id).toBe('tab-b-slot-20');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Subsequent submissions are still blocked until unsaved slots are freed below 20.
    fireEvent.click(screen.getByRole('button', { name: 'Generate with Runway credits' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('All 20 Runway results are still unsaved');
    expect(api.mock.calls.filter(([path]) => path.endsWith('/generate'))).toHaveLength(1);
  });
});
