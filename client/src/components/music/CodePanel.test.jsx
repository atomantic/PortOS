import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import CodePanel from './CodePanel';
import { writeMusicCode, getSuperColliderStatus, renderSuperCollider } from '../../services/apiMusic.js';
import { renderTrackCode } from '../../services/apiTracks.js';

vi.mock('../../services/apiMusic.js', () => ({
  writeMusicCode: vi.fn(),
  previewMusicCode: vi.fn(async () => ({ sentPrompt: 'Example prompt', promptAdditions: [] })),
  getSuperColliderStatus: vi.fn(),
  setupSuperCollider: vi.fn(),
  renderSuperCollider: vi.fn(),
  cancelSuperColliderRender: vi.fn(),
  superColliderRenderEventsUrl: (id) => `/events/${id}`,
}));
vi.mock('../../services/apiTracks.js', () => ({
  renderTrackCode: vi.fn(),
  saveSuperColliderTake: vi.fn(),
}));

// The real frame documents load Strudel/Tone.js from a CDN; the tests stub
// both frames and speak their shared postMessage protocol directly.
vi.mock('./strudelFrame', () => ({
  CODE_FRAME_SOURCE: 'portos-code-frame',
  STRUDEL_VERSION: '0.0.0-test',
  TONE_VERSION: '0.0.0-test',
  buildStrudelFrameDoc: () => '<!doctype html><title>stub-strudel</title>',
  buildToneFrameDoc: () => '<!doctype html><title>stub-tonejs</title>',
}));

const CODE = 'setcps(0.5)\nnote("c3 e3 g3").s("sawtooth")';

const renderPanel = (props = {}) => render(
  <CodePanel
    trackId="track-1"
    description="neon synthwave drive"
    lyrics=""
    title="Night Drive"
    providerId="provider-a"
    model="model-a"
    effort=""
    providerPicker={<div data-testid="picker" />}
    {...props}
  />,
);

const frame = () => screen.getByTitle(/Strudel .* player/);
// Deliver a message as if the frame had posted it.
const fromFrame = (data, source = frame().contentWindow) => act(() => {
  window.dispatchEvent(new MessageEvent('message', { data: { source: 'portos-code-frame', ...data }, source }));
});

describe('<CodePanel>', () => {
  let posted;
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    writeMusicCode.mockResolvedValue({ language: 'strudel', code: CODE, llm: { provider: 'provider-a', model: 'model-a' } });
    renderTrackCode.mockResolvedValue({ track: { id: 'track-1' }, filename: 'music-x.wav', durationSec: 4 });
  });
  afterEach(() => { cleanup(); });

  const mountReady = async (props) => {
    renderPanel(props);
    posted = vi.spyOn(frame().contentWindow, 'postMessage').mockImplementation(() => {});
    await fromFrame({ type: 'ready' });
  };

  it('swaps the browser player for the server-side SuperCollider stage', async () => {
    getSuperColliderStatus.mockResolvedValue({ state: 'ready', ready: true, message: 'ready', action: '' });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'SuperCollider' }));
    expect(await screen.findByText('Render preview')).toBeTruthy();
    expect(screen.queryByTitle(/player/)).toBeNull(); // no browser frame runs SuperCollider code
    expect(screen.queryByText('Save as take')).toBeNull(); // nothing to save before a preview exists
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('runs the code only in an opaque-origin sandboxed frame', () => {
    renderPanel();
    // allow-same-origin would hand LLM code the PortOS origin: cookies, storage, and API.
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('ships a frame document that blocks network access and pins the bundle by hash', async () => {
    const real = await vi.importActual('./strudelFrame');
    const doc = new DOMParser().parseFromString(real.buildStrudelFrameDoc(), 'text/html');
    const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    // connect-src none is what stops frame code from calling the PortOS API.
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("default-src 'none'");
    const bundle = doc.querySelector('script[src]');
    expect(bundle.getAttribute('src')).toBe(real.STRUDEL_BUNDLE_URL);
    expect(bundle.getAttribute('integrity')).toMatch(/^sha384-/);
  });

  it('switches the code language, clearing the code and remounting the matching frame', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
    await mountReady();
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);

    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    expect(screen.getByRole('button', { name: 'Tone.js' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Strudel' })).toHaveAttribute('aria-pressed', 'false');
    // The old language's code is invalid in the new frame, so it's cleared.
    expect(screen.getByLabelText('Tone.js code')).toHaveValue('');
    expect(screen.getByTitle(/Tone\.js .* player/)).toBeInTheDocument();

    writeMusicCode.mockResolvedValueOnce({ language: 'tonejs', code: 'Tone.getTransport().start();', llm: {} });
    fireEvent.click(screen.getByRole('button', { name: /Write the code/ }));
    await waitFor(() => expect(writeMusicCode).toHaveBeenCalledWith(
      expect.objectContaining({ language: 'tonejs' }),
      { silent: true },
    ));
  });

  it('writes code from the description with the chosen provider, then revises the edited code', async () => {
    await mountReady();
    fireEvent.change(screen.getByLabelText('Code guidance (optional)'), { target: { value: '124 BPM' } });
    fireEvent.click(screen.getByRole('button', { name: /Write the code/ }));

    await waitFor(() => expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE));
    expect(writeMusicCode).toHaveBeenCalledWith({
      description: 'neon synthwave drive',
      lyrics: undefined,
      guidance: '124 BPM',
      language: 'strudel',
      providerId: 'provider-a',
      model: 'model-a',
      effort: undefined,
    }, { silent: true });

    const edited = `${CODE}.lpf(800)`;
    fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: edited } });
    fireEvent.click(screen.getByRole('button', { name: /Revise code/ }));
    await waitFor(() => expect(writeMusicCode).toHaveBeenCalledTimes(2));
    expect(writeMusicCode.mock.calls[1][0].current).toBe(edited);
  });

  it('plays and stops through the frame, and shows a thrown error inline', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    await mountReady();
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);

    fireEvent.click(screen.getByRole('button', { name: /^Play$/ }));
    expect(posted).toHaveBeenLastCalledWith({ type: 'play', code: CODE }, '*');
    await fromFrame({ type: 'state', state: 'playing' });
    await fromFrame({ type: 'recorded', wav: new ArrayBuffer(64), durationSec: 4 });
    expect(renderTrackCode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Stop$/ }));
    expect(posted).toHaveBeenLastCalledWith({ type: 'stop' }, '*');

    await fromFrame({ type: 'error', message: 'note(...).nope is not a function' });
    expect(screen.getByRole('alert')).toHaveTextContent('note(...).nope is not a function');
    // A message from anywhere but our frame is ignored.
    await fromFrame({ type: 'error', message: 'spoofed' }, window);
    expect(screen.getByRole('alert')).not.toHaveTextContent('spoofed');
  });

  it('records the take in the frame and uploads it as a WAV to the draft track', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    const onRendered = vi.fn();
    await mountReady({ onRendered });
    fireEvent.change(screen.getByLabelText('Take length (sec)'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
    const { recordingId } = posted.mock.lastCall[0];
    expect(posted).toHaveBeenLastCalledWith({ type: 'record', code: CODE, seconds: 4, recordingId: expect.any(Number) }, '*');
    expect(screen.getByRole('button', { name: /Recording/ })).toBeDisabled();

    const completed = { type: 'recorded', wav: new ArrayBuffer(64), durationSec: 4, recordingId };
    await fromFrame(completed);
    await waitFor(() => expect(onRendered).toHaveBeenCalledWith({ id: 'track-1' }));
    await fromFrame(completed);
    expect(renderTrackCode).toHaveBeenCalledTimes(1);
    const [trackId, form] = renderTrackCode.mock.calls[0];
    expect(trackId).toBe('track-1');
    expect(form.get('track').type).toBe('audio/wav');
    expect(form.get('prompt')).toBe('neon synthwave drive');
    expect(form.get('title')).toBe('Night Drive');
  });

  it('keeps unsaved Designer code when a render gives its draft an ID', async () => {
    const creation = Promise.withResolvers();
    const resolveTrackId = vi.fn(() => creation.promise);
    const panel = (id) => <CodePanel trackId={id} resolveTrackId={resolveTrackId} />;
    const { rerender } = render(panel(''));
    posted = vi.spyOn(frame().contentWindow, 'postMessage');
    await fromFrame({ type: 'ready' });
    fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: CODE } });
    expect(resolveTrackId).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
    expect(resolveTrackId).toHaveBeenCalledTimes(1);
    expect(posted).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'record' }), '*');

    await act(async () => {
      rerender(panel('track-designer'));
      creation.resolve('track-designer');
    });
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
    expect(JSON.parse(window.localStorage.getItem('portos.musicDesigner.strudelCode'))).toMatchObject({
      trackId: 'track-designer', code: CODE,
    });
    const { recordingId } = posted.mock.lastCall[0];
    expect(posted.mock.lastCall[0]).toMatchObject({ type: 'record', recordingId: expect.any(Number) });
    await fromFrame({ type: 'recorded', wav: new ArrayBuffer(64), durationSec: 4, recordingId });
    await waitFor(() => expect(renderTrackCode).toHaveBeenCalledWith('track-designer', expect.any(FormData), { silent: true }));
  });

  it('scores an animation at the film length, creating its soundtrack track on the first save', async () => {
    const resolveTrackId = vi.fn(async () => 'soundtrack-track');
    await mountReady({ trackId: null, draftKey: 'code-animation:job-1', resolveTrackId, description: '', title: '', scene: 'Boot sequence', fixedLengthSec: 20 });
    expect(screen.queryByLabelText('Take length (sec)')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Write the code/ }));
    await waitFor(() => expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE));
    expect(writeMusicCode.mock.calls[0][0]).toMatchObject({ scene: 'Boot sequence', durationSec: 20 });
    expect(writeMusicCode.mock.calls[0][0]).not.toHaveProperty('description');

    fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
    await waitFor(() => expect(posted).toHaveBeenLastCalledWith({ type: 'record', code: CODE, seconds: 20, recordingId: expect.any(Number) }, '*'));
    await fromFrame({ type: 'recorded', wav: new ArrayBuffer(64), durationSec: 20, recordingId: posted.mock.lastCall[0].recordingId });
    await waitFor(() => expect(renderTrackCode).toHaveBeenCalled());
    expect(resolveTrackId).toHaveBeenCalledTimes(1);
    expect(renderTrackCode.mock.calls[0][0]).toBe('soundtrack-track');
  });

  it('refuses to record a film longer than coded audio can render', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'job-2', code: CODE }));
    await mountReady({ trackId: null, draftKey: 'job-2', resolveTrackId: vi.fn(), scene: 'Long film', fixedLengthSec: 150 });
    expect(screen.getByRole('alert').textContent).toContain('The film is 150s; coded audio renders at most 120s');
    expect(screen.getByRole('button', { name: /Save as take/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Write from scratch/ })).toBeDisabled();
  });

  it('lets Stop cancel a recording that is waiting on the audio unlock', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    await mountReady();
    fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
    const { recordingId } = posted.mock.lastCall[0];
    await fromFrame({ type: 'state', state: 'blocked' });
    expect(screen.getByText(/holding audio back/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Stop$/ }));
    expect(posted).toHaveBeenLastCalledWith({ type: 'stop' }, '*');
    expect(screen.getByRole('button', { name: /Save as take/ })).toBeEnabled();
    await fromFrame({ type: 'recorded', wav: new ArrayBuffer(64), durationSec: 4, recordingId });
    expect(renderTrackCode).not.toHaveBeenCalled();
  });

  it('ends a failed recording without uploading', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    await mountReady();
    fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
    await fromFrame({ type: 'error', message: 'The code played only silence, so there is nothing to save.' });
    expect(screen.getByRole('button', { name: /Save as take/ })).toBeEnabled();
    expect(renderTrackCode).not.toHaveBeenCalled();
  });
});
