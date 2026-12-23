import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import CodePanel from './CodePanel';
import {
  writeMusicCode, previewMusicCode, analyzeSynthReference, getSuperColliderStatus, renderSuperCollider,
} from '../../services/apiMusic.js';
import { getRuns, getRunOutput } from '../../services/apiRuns.js';
import { renderTrackCode, listCodeSongs, getTrack } from '../../services/apiTracks.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import * as codePalette from './codePalette';
import { SONG_SYNTH_DEMO_SONG, SONG_SYNTH_DEMOS, SONG_SYNTH_TEMPLATE } from '../../../../server/lib/songSynth/songSynthDemo.js';
import toast, { Toaster } from '../ui/Toast';

vi.mock('../../services/apiMusic.js', () => ({
  writeMusicCode: vi.fn(),
  analyzeSynthReference: vi.fn(),
  previewMusicCode: vi.fn(async () => ({ sentPrompt: 'Example prompt', promptAdditions: [] })),
  getSuperColliderStatus: vi.fn(),
  setupSuperCollider: vi.fn(),
  renderSuperCollider: vi.fn(),
  cancelSuperColliderRender: vi.fn(),
  superColliderRenderEventsUrl: (id) => `/events/${id}`,
}));
vi.mock('../../services/apiRuns.js', () => ({ getRuns: vi.fn(), getRunOutput: vi.fn() }));
vi.mock('../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({
  renderTrackCode: vi.fn(),
  trackAudioUrl: (filename) => `/data/music/${filename}`,
  saveSuperColliderTake: vi.fn(),
  listTrackSummaries: vi.fn(async () => [{ id: 'library-track', title: 'Library harmony', audioFilename: 'harmony.wav' }]),
  listCodeSongs: vi.fn(async () => ({ items: [], total: 0 })),
  getTrack: vi.fn(),
}));

vi.mock('../../hooks/useYoutubeTrackImport.js', () => ({
  default: ({ onComplete }) => ({
    active: false,
    start: () => onComplete({ id: 'imported-track', title: 'Reference sketch' }),
  }),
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
vi.mock('./synthFrame', () => ({
  SYNTH_FRAME_SOURCE: 'portos-synth-frame',
  SYNTH_VERSION: '9.9.9',
  buildSynthFrameDoc: () => '<!doctype html><title>stub-synth</title>',
}));

const scoreHarness = vi.hoisted(() => {
  const score = {
    bpm: 120,
    bars: 4,
    seconds: 8,
    tracks: [{ name: 'kick' }, { name: 'hats', intensity: 0.8 }],
    events: [
      { t: 0, d: 0.2, track: 0 },
      { t: 2, d: 0.2, track: 1 },
    ],
  };
  const session = {
    play: vi.fn(async () => {}),
    update: vi.fn(async () => ({})),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    seek: vi.fn(async () => {}),
    stop: vi.fn(),
    isPlaying: vi.fn(() => true),
    isPaused: vi.fn(() => false),
    position: vi.fn(() => 0),
    loops: vi.fn(() => 0),
    setIntensity: vi.fn(),
    intensity: vi.fn(() => 0.7),
    setTrackLevel: vi.fn(),
    setLoop: vi.fn(),
    setSilent: vi.fn(),
    trackPeaks: vi.fn(() => null),
    mix: vi.fn(),
    analyser: vi.fn(() => null),
    record: vi.fn(async () => new ArrayBuffer(64)),
    load: vi.fn(),
  };
  const validateScore = vi.fn((_compiled, source) => (
    String(source).includes('broken')
      ? { ok: false, error: 'Line 1: not a song', line: 1 }
      : { ok: true, score }
  ));
  return { score, session, validateScore };
});

vi.mock('./synthPlayer', () => ({
  validateSynthScore: scoreHarness.validateScore,
  createSynthSession: () => scoreHarness.session,
  renderSynthPeaks: vi.fn(async () => null),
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
  // Toasts live in a module-level store, so an Undo toast left by one test would leak into the next.
  afterEach(() => { cleanup(); toast.dismiss(); });

  const mountReady = async (props) => {
    renderPanel(props);
    posted = vi.spyOn(frame().contentWindow, 'postMessage').mockImplementation(() => {});
    await fromFrame({ type: 'ready' });
    posted.mockClear();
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

    const toneDoc = real.buildToneFrameDoc();
    expect(toneDoc).not.toContain('portos-palette:');
  });

  it('posts the five local palette buffers once after Strudel is ready and names them in the blurb', async () => {
    renderPanel();
    const spy = vi.spyOn(frame().contentWindow, 'postMessage').mockImplementation(() => {});
    const intro = screen.getByText(/Built-in sounds:/);
    for (const name of ['bd', 'sd', 'hh', 'oh', 'pluck', 'sbd', 'samples(...)']) {
      expect(intro.textContent).toContain(name);
    }

    await fromFrame({ type: 'ready' });
    expect(spy).toHaveBeenCalledTimes(1);
    const [msg, targetOrigin, transfer] = spy.mock.calls[0];
    expect(targetOrigin).toBe('*');
    expect(msg.type).toBe('palette');
    expect(Object.keys(msg.sounds)).toEqual(['bd', 'sd', 'hh', 'oh', 'pluck']);
    expect(transfer).toHaveLength(5);
    for (const buf of transfer) expect(buf).toBeInstanceOf(ArrayBuffer);

    // Tone.js does not receive the Strudel palette or show its sound list.
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    expect(screen.queryByText(/Built-in sounds:/)).toBeNull();
    const toneFrame = screen.getByTitle(/Tone\.js .* player/);
    const toneSpy = vi.spyOn(toneFrame.contentWindow, 'postMessage').mockImplementation(() => {});
    await fromFrame({ type: 'ready' }, toneFrame.contentWindow);
    expect(toneSpy).not.toHaveBeenCalled();
  });

  it('shows a one-line warning and still allows Play when building the local palette fails', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    const buildSpy = vi.spyOn(codePalette, 'buildCodePalette').mockImplementationOnce(() => {
      throw new Error('pcm synth failure');
    });
    renderPanel();
    const spy = vi.spyOn(frame().contentWindow, 'postMessage').mockImplementation(() => {});

    await fromFrame({ type: 'ready' });
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(/Local drum and pluck sounds could not be built/);
    expect(spy).not.toHaveBeenCalled();

    const playBtn = screen.getByRole('button', { name: /^Play$/ });
    expect(playBtn).toBeEnabled();
    fireEvent.click(playBtn);
    expect(spy).toHaveBeenLastCalledWith({ type: 'play', code: CODE }, '*');
    buildSpy.mockRestore();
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

  it('offers Undo when a language switch clears code, and Undo restores the code and language', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
    render(<Toaster />);
    renderPanel();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    expect(screen.getByLabelText('Tone.js code')).toHaveValue('');
    fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Strudel' })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
    expect(JSON.parse(window.localStorage.getItem('portos.musicDesigner.strudelCode'))).toMatchObject({ code: CODE, language: 'strudel' });
    await act(async () => { toast.dismiss(); });
  });

  it('switching language with an empty editor shows no Undo toast', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: '', language: 'strudel' }));
    render(<Toaster />);
    renderPanel();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    expect(screen.getByLabelText('Tone.js code')).toHaveValue('');
    expect(screen.queryByRole('button', { name: /Undo/i })).toBeNull();
  });

  it('saves typed code to the draft after 500 ms without waiting for blur', async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
      renderPanel();
      const draft = () => JSON.parse(window.localStorage.getItem('portos.musicDesigner.strudelCode')).code;
      fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: 'note("e3")' } });
      expect(draft()).toBe(CODE);
      await act(async () => { vi.advanceTimersByTime(499); });
      expect(draft()).toBe(CODE);
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(draft()).toBe('note("e3")');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a refused SuperCollider result in place, then loads a successful retry', async () => {
    getSuperColliderStatus.mockResolvedValue({ ready: true });
    const source = 'Pbind(\\dur, 1)';
    const message = 'The AI returned more than 20000 characters of code.';
    writeMusicCode.mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce({ code: source });
    renderPanel({ initialLanguage: 'supercollider', layout: 'studio' });
    await screen.findByText('Render preview');

    const write = screen.getByRole('button', { name: 'Write the code' });
    fireEvent.click(write);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText('SuperCollider code')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Render preview' })).toBeDisabled();

    fireEvent.click(write);
    await waitFor(() => expect(screen.getByLabelText('SuperCollider code')).toHaveValue(source));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Render preview' })).toBeEnabled();
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('lets the user download a long response without replacing the current draft', async () => {
    const code = 'complete generated source';
    writeMusicCode.mockResolvedValueOnce({ code, exceedsEditorLimit: true });
    await mountReady();
    fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: CODE } });
    fireEvent.click(screen.getByRole('button', { name: 'Write from scratch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Download generated source' }));
    expect(downloadBlob).toHaveBeenCalledWith(code, 'generated-track.js', 'text/plain');
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
  });

  it('recovers a completed run from server history after the editor remounts', async () => {
    const extracted = 'generated source retained on the server';
    const initial = renderPanel({ layout: 'studio' });
    initial.unmount();
    getRuns.mockResolvedValueOnce({ runs: [{ id: 'running' }, { id: 'saved-run', success: true }] });
    getRunOutput.mockResolvedValueOnce(extracted);
    renderPanel({ layout: 'studio' });
    fireEvent.click(screen.getByRole('button', { name: 'Download latest completed music-code run' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(extracted, 'latest-music-code-run.txt', 'text/plain'));
    expect(getRuns).toHaveBeenCalledWith(20, 0, 'music-code', { silent: true });
    expect(getRunOutput).toHaveBeenCalledWith('saved-run', { silent: true });
    expect(writeMusicCode).not.toHaveBeenCalled();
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
    // The take records what was playing, so the song can be reopened from the library.
    expect(form.get('codeLanguage')).toBe('strudel');
    expect(form.get('codeSource')).toBe(CODE);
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

  it('debounces Strudel edits into update messages while playing and clears errors on recovery', async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
      await mountReady();

      fireEvent.click(screen.getByRole('button', { name: /^Play$/ }));
      await fromFrame({ type: 'state', state: 'playing' });
      posted.mockClear();

      // Unedited playing code does not send a redundant update.
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(posted).not.toHaveBeenCalled();

      const editor = screen.getByLabelText('Strudel code');
      const broken = 'setcps(0.5)\nnote("c3 e3 g3").s(';
      fireEvent.change(editor, { target: { value: 'setcps(0.5)\nnote("c3 e3 g3").' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(posted).not.toHaveBeenCalled();

      fireEvent.change(editor, { target: { value: broken } });
      await act(async () => { vi.advanceTimersByTime(399); });
      expect(posted).not.toHaveBeenCalled();

      await act(async () => { vi.advanceTimersByTime(1); });
      expect(posted).toHaveBeenCalledTimes(1);
      expect(posted).toHaveBeenLastCalledWith({ type: 'update', code: broken }, '*');

      // Failed update keeps playback alive, shows error banner, and selects the error line.
      await fromFrame({ type: 'error', message: 'SyntaxError: Unexpected token (2:20)' });
      expect(screen.getByRole('alert')).toHaveTextContent('SyntaxError: Unexpected token (2:20)');
      expect(screen.getByRole('button', { name: /^Re-run$/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Stop$/ })).toBeEnabled();
      expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe('note("c3 e3 g3").s(');

      // Fixing the code posts an update and clears the error once the frame confirms playing.
      const fixed = 'setcps(0.5)\nnote("c3 e3 g3").s("triangle")';
      fireEvent.change(editor, { target: { value: fixed } });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(posted).toHaveBeenLastCalledWith({ type: 'update', code: fixed }, '*');

      await fromFrame({ type: 'state', state: 'playing' });
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the error banner without moving selection when an error has no valid line number', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
    await mountReady();
    const editor = screen.getByLabelText('Strudel code');
    editor.setSelectionRange(2, 5);

    await fromFrame({ type: 'error', message: 'note(...).nope is not a function' });
    expect(screen.getByRole('alert')).toHaveTextContent('note(...).nope is not a function');
    expect(editor.selectionStart).toBe(2);
    expect(editor.selectionEnd).toBe(5);

    await fromFrame({ type: 'error', message: 'SyntaxError at line 99' });
    expect(editor.selectionStart).toBe(2);
    expect(editor.selectionEnd).toBe(5);
  });

  it('does not post update while stopped, while recording, or for Tone.js', async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE }));
      await mountReady();

      // Edits while stopped do not start playback or post update.
      fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: `${CODE}\n// stopped` } });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(posted).not.toHaveBeenCalled();

      // Edits while recording do not post update.
      fireEvent.click(screen.getByRole('button', { name: /^Play$/ }));
      await fromFrame({ type: 'state', state: 'playing' });
      fireEvent.click(screen.getByRole('button', { name: /Save as take/ }));
      await fromFrame({ type: 'state', state: 'recording' });
      posted.mockClear();

      fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: `${CODE}\n// during take` } });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(posted).not.toHaveBeenCalled();

      // Cancel recording so we can switch to Tone.js.
      fireEvent.click(screen.getByRole('button', { name: /^Stop$/ }));
      await fromFrame({ type: 'state', state: 'stopped' });

      // Tone.js does not live-update while playing.
      fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
      const toneFrame = screen.getByTitle(/Tone\.js .* player/);
      const tonePosted = vi.spyOn(toneFrame.contentWindow, 'postMessage').mockImplementation(() => {});
      await fromFrame({ type: 'ready' }, toneFrame.contentWindow);
      fireEvent.change(screen.getByLabelText('Tone.js code'), { target: { value: 'Tone.getTransport().start();' } });
      fireEvent.click(screen.getByRole('button', { name: /^Play$/ }));
      await fromFrame({ type: 'state', state: 'playing' }, toneFrame.contentWindow);
      tonePosted.mockClear();

      fireEvent.change(screen.getByLabelText('Tone.js code'), { target: { value: 'Tone.getTransport().bpm.value = 140;' } });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(tonePosted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders layer gain sliders for simple Strudel stacks, commits on pointer-up, supports one-step undo, and replays when playing', async () => {
    const stackCode = 'stack(s("sbd*4"), note("c3").s("sawtooth"))';
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: stackCode }));
    await mountReady();

    const editor = screen.getByLabelText('Strudel code');
    const kickSlider = screen.getByLabelText('sbd*4');
    const sawSlider = screen.getByLabelText('sawtooth');
    expect(kickSlider).toHaveAttribute('min', '0');
    expect(kickSlider).toHaveAttribute('max', '1.5');
    expect(kickSlider).toHaveAttribute('step', '0.01');

    // Moving the slider previews the value without rewriting code until pointer-up.
    fireEvent.change(sawSlider, { target: { value: '0.4' } });
    expect(editor).toHaveValue(stackCode);
    expect(posted).not.toHaveBeenCalled();

    // Pointer-up commits `.gain(0.40)` on the second chain only; stopped frame gets no play message.
    fireEvent.pointerUp(sawSlider);
    const afterFirstCommit = 'stack(s("sbd*4"), note("c3").s("sawtooth").gain(0.40))';
    expect(editor).toHaveValue(afterFirstCommit);
    expect(posted).not.toHaveBeenCalled();

    // Cmd/Ctrl+Z while editor is focused restores the pre-commit snapshot once.
    editor.focus();
    fireEvent.keyDown(editor, { key: 'z', metaKey: true });
    expect(editor).toHaveValue(stackCode);

    // Commit again while playing -> sends existing `play` message immediately.
    fireEvent.click(screen.getByRole('button', { name: /^Play$/ }));
    await fromFrame({ type: 'state', state: 'playing' });
    posted.mockClear();

    fireEvent.change(sawSlider, { target: { value: '0.2' } });
    fireEvent.pointerUp(sawSlider);
    const withPointTwo = 'stack(s("sbd*4"), note("c3").s("sawtooth").gain(0.20))';
    expect(editor).toHaveValue(withPointTwo);
    expect(posted).toHaveBeenLastCalledWith({ type: 'play', code: withPointTwo }, '*');

    // Adjusting an existing literal `.gain(...)` replaces the number in place.
    fireEvent.change(sawSlider, { target: { value: '0.4' } });
    fireEvent.pointerUp(sawSlider);
    expect(editor).toHaveValue(afterFirstCommit);

    // Typing clears the snapshot so a subsequent Ctrl+Z does not revert typed code.
    const typed = `${afterFirstCommit}\n// edited`;
    fireEvent.change(editor, { target: { value: typed } });
    fireEvent.keyDown(editor, { key: 'z', ctrlKey: true });
    expect(editor).toHaveValue(typed);
  });

  it('explains why non-simple Strudel songs have no mixer and hides sliders on Tone.js and SuperCollider', async () => {
    const patterned = 'stack(s("sbd*4").gain("0.2 0.8"))';
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: patterned }));
    getSuperColliderStatus.mockResolvedValue({ state: 'ready', ready: true, message: 'ready', action: '' });
    await mountReady();

    expect(screen.getByText('This song is not a simple stack, so the mixer will not rewrite it.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Layer gain mixer' })).toBeNull();
    expect(screen.getByLabelText('Strudel code')).toHaveValue(patterned);

    // Tone.js shows no sliders and no mixer notice.
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    fireEvent.change(screen.getByLabelText('Tone.js code'), { target: { value: 'stack(s("sbd*4"))' } });
    expect(screen.queryByRole('region', { name: 'Layer gain mixer' })).toBeNull();
    expect(screen.queryByText(/not a simple stack/)).toBeNull();

    // SuperCollider shows no sliders and no mixer notice.
    fireEvent.click(screen.getByRole('button', { name: 'SuperCollider' }));
    await screen.findByText('Render preview');
    fireEvent.change(screen.getByLabelText('SuperCollider code'), { target: { value: 'stack(s("sbd*4"))' } });
    expect(screen.queryByRole('region', { name: 'Layer gain mixer' })).toBeNull();
    expect(screen.queryByText(/not a simple stack/)).toBeNull();
  });
  it('clears frame errors when loading a saved Strudel song and when Undo restores the earlier song', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
    const first = 's("bd*4")';
    listCodeSongs.mockResolvedValueOnce({ items: [
      { trackId: 'track-a', renderId: 'render-a', title: 'First song', language: 'strudel' },
    ], total: 2 });
    getTrack
      .mockResolvedValueOnce({ id: 'track-a', title: 'First song', renders: [{ id: 'render-a', codeProvenance: { language: 'strudel', source: first } }] });
    render(<Toaster />);
    const onSongLoaded = vi.fn();
    const panel = renderPanel({ layout: 'studio', defaultLanguage: 'strudel', onSongLoaded });
    vi.spyOn(frame().contentWindow, 'postMessage').mockImplementation(() => {});
    await act(async () => {});
    await fromFrame({ type: 'ready' });
    await fromFrame({ type: 'error', message: 'old song failed' });
    expect(screen.getByRole('alert')).toHaveTextContent('old song failed');
    fireEvent.focus(screen.getByRole('combobox', { name: 'Search tracks' }));
    fireEvent.click(await screen.findByRole('option', { name: /First song/ }));
    await waitFor(() => expect(screen.getByLabelText('Strudel code')).toHaveValue(first));
    expect(screen.queryByRole('alert')).toBeNull();
    await fromFrame({ type: 'error', message: 'loaded song failed' });
    expect(screen.getByRole('alert')).toHaveTextContent('loaded song failed');
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
    expect(onSongLoaded).toHaveBeenLastCalledWith(null, 'strudel');
    await act(async () => { toast.dismiss(); });
    panel.unmount();
  });
});

describe('strudelFrame controller', () => {
  const bootStrudelController = async ({ evaluateImpl }) => {
    const real = await vi.importActual('./strudelFrame');
    const doc = new DOMParser().parseFromString(real.buildStrudelFrameDoc(), 'text/html');
    const scripts = [...doc.querySelectorAll('script:not([src])')];
    const paletteBootstrapCode = scripts[1].textContent;
    const controllerCode = scripts[scripts.length - 1].textContent;

    const statusEl = document.createElement('span');
    statusEl.id = 'status';
    const unlockEl = document.createElement('button');
    unlockEl.id = 'unlock';
    unlockEl.hidden = true;
    const listeners = new Map();
    const fakeDoc = {
      getElementById: (id) => (id === 'status' ? statusEl : id === 'unlock' ? unlockEl : null),
      addEventListener: () => {},
    };
    const postedMessages = [];
    const fakeParent = { postMessage: (msg) => postedMessages.push(msg) };
    const ctx = { state: 'running', sampleRate: 48000, resume: vi.fn(async () => {}) };
    let onEvalError;
    let onToggle;
    const callOrder = [];
    const strudel = {
      initStrudel: vi.fn((opts) => {
        onEvalError = opts.onEvalError;
        onToggle = opts.onToggle;
        return Promise.resolve();
      }),
      getAudioContext: vi.fn(() => ctx),
      samples: vi.fn(async (map) => { callOrder.push(['samples', map]); }),
      evaluate: vi.fn(async (code) => {
        callOrder.push(['evaluate', code]);
        return evaluateImpl(code, { onEvalError, onToggle });
      }),
      hush: vi.fn(() => { onToggle?.(false); }),
    };
    const origFetch = vi.fn(async (url) => { throw new TypeError(`CSP blocked ${url}`); });
    const fakeWindow = {
      strudel,
      fetch: origFetch,
      __portosCapture: {
        post: (msg) => postedMessages.push({ source: real.CODE_FRAME_SOURCE, ...msg }),
        start: vi.fn(() => ({ ctx, left: [], right: [], frames: 0, limit: 48000 })),
        cancel: vi.fn(),
        finish: vi.fn(),
      },
      addEventListener: (type, fn) => {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    // Execute the palette bootstrap and controller in isolated Function scopes with our fakes.
    new Function('window', 'Response', paletteBootstrapCode)(fakeWindow, Response);
    new Function('window', 'document', 'parent', controllerCode)(fakeWindow, fakeDoc, fakeParent);
    await Promise.resolve();

    const send = async (data) => {
      for (const fn of listeners.get('message') || []) fn({ source: fakeParent, data });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    return { send, postedMessages, strudel, statusEl, fakeWindow, origFetch, callOrder };
  };

  it('keeps playing on a broken update, recovers on a good edit, and still hushes first Play or Stop', async () => {
    let shouldFail = true;
    const { send, postedMessages, strudel, statusEl } = await bootStrudelController({
      evaluateImpl: (_code, { onEvalError, onToggle }) => {
        if (shouldFail) {
          onEvalError(new SyntaxError('Unexpected token (2:1)'));
          return;
        }
        onToggle(true);
      },
    });

    // First Play fails -> hushes and stops.
    await send({ type: 'play', code: 'broken(' });
    expect(strudel.hush).toHaveBeenCalledTimes(1);
    expect(postedMessages).toContainEqual(expect.objectContaining({ type: 'error', message: 'Unexpected token (2:1)' }));
    expect(postedMessages.at(-1)).toMatchObject({ type: 'state', state: 'stopped' });

    // Update while stopped is ignored.
    strudel.evaluate.mockClear();
    await send({ type: 'update', code: 'note("c3")' });
    expect(strudel.evaluate).not.toHaveBeenCalled();

    // First Play succeeds -> playing, audio context queried once.
    shouldFail = false;
    strudel.hush.mockClear();
    strudel.getAudioContext.mockClear();
    postedMessages.length = 0;
    await send({ type: 'play', code: 'note("c3")' });
    expect(strudel.getAudioContext).toHaveBeenCalledTimes(1);
    expect(postedMessages.at(-1)).toMatchObject({ type: 'state', state: 'playing' });

    // Broken update while playing -> posts error, does NOT hush, does NOT stop, does NOT touch AudioContext.
    shouldFail = true;
    postedMessages.length = 0;
    await send({ type: 'update', code: 'note(' });
    expect(strudel.hush).not.toHaveBeenCalled();
    expect(strudel.getAudioContext).toHaveBeenCalledTimes(1);
    expect(postedMessages).toEqual([expect.objectContaining({ type: 'error', message: 'Unexpected token (2:1)' })]);

    // Fixed update while playing -> evaluates, clears status error, stays playing without restarting AudioContext.
    shouldFail = false;
    postedMessages.length = 0;
    await send({ type: 'update', code: 'note("e3")' });
    expect(strudel.hush).not.toHaveBeenCalled();
    expect(strudel.getAudioContext).toHaveBeenCalledTimes(1);
    expect(statusEl.textContent).toBe('Playing');
    expect(postedMessages.at(-1)).toMatchObject({ type: 'state', state: 'playing' });

    // Stop still hushes and stops.
    await send({ type: 'stop' });
    expect(strudel.hush).toHaveBeenCalledTimes(1);
    expect(postedMessages.at(-1)).toMatchObject({ type: 'state', state: 'stopped' });
  });

  it('ignores update messages while a take is recording', async () => {
    const { send, strudel } = await bootStrudelController({
      evaluateImpl: (_code, { onToggle }) => { onToggle(true); },
    });

    await send({ type: 'record', code: 'note("c3")', seconds: 4, recordingId: 1 });
    strudel.evaluate.mockClear();

    await send({ type: 'update', code: 'note("g3")' });
    expect(strudel.evaluate).not.toHaveBeenCalled();

    await send({ type: 'stop' });
  });

  it('serves portos-palette: URLs from posted buffers, forwards external URLs, and registers samples before evaluate', async () => {
    const { send, strudel, fakeWindow, origFetch, callOrder } = await bootStrudelController({
      evaluateImpl: (_code, { onToggle }) => { onToggle(true); },
    });

    const sounds = codePalette.buildCodePalette();
    const bdBytes = new Uint8Array(sounds.bd.slice(0));
    await send({ type: 'palette', sounds });

    // Local palette URLs are answered in-memory without touching origFetch.
    const bdRes = await fakeWindow.fetch('portos-palette:bd');
    expect(bdRes.status).toBe(200);
    expect(bdRes.headers.get('Content-Type')).toBe('audio/wav');
    expect(new Uint8Array(await bdRes.arrayBuffer())).toEqual(bdBytes);
    expect(origFetch).not.toHaveBeenCalled();

    // Unknown local palette names reject without touching origFetch.
    await expect(fakeWindow.fetch('portos-palette:piano')).rejects.toThrow(/Unknown local palette sound/);
    expect(origFetch).not.toHaveBeenCalled();

    // External URLs pass through to origFetch (which CSP rejects in the browser).
    await expect(fakeWindow.fetch('https://example.com/x')).rejects.toThrow(/CSP blocked/);
    expect(origFetch).toHaveBeenCalledWith('https://example.com/x', undefined);

    // Registration happens before evaluate, leaves user code untouched, and runs once.
    const userCode = 'stack(s("bd*4"), s("pluck").note("c3 e3 g3"))';
    await send({ type: 'play', code: userCode });
    expect(callOrder).toEqual([
      ['samples', {
        bd: 'portos-palette:bd',
        sd: 'portos-palette:sd',
        hh: 'portos-palette:hh',
        oh: 'portos-palette:oh',
        pluck: { c3: 'portos-palette:pluck' },
      }],
      ['evaluate', userCode],
    ]);

    await send({ type: 'update', code: 's("bd*4")' });
    expect(strudel.samples).toHaveBeenCalledTimes(1);
    expect(strudel.evaluate).toHaveBeenLastCalledWith('s("bd*4")', true);
  });

  it('shows the score preview after a score is accepted and keeps Strudel on its gain mixer', async () => {
    expect(screen.queryByRole('region', { name: 'Song player' })).toBeNull();
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'PortOS Synth' }));
    const scoreIframe = await screen.findByTitle(/PortOS Synth 9\.9\.9 compiler/);
    const posted = vi.spyOn(scoreIframe.contentWindow, 'postMessage').mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'ready' },
        source: scoreIframe.contentWindow,
      }));
    });
    const editor = screen.getByLabelText(/PortOS Synth code/i);
    fireEvent.change(editor, { target: { value: 'const kick = sound("bd"); export default song({ bpm: 120, bars: 4 }, { kick });' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const compile = posted.mock.calls.at(-1)[0];
    expect(compile.type).toBe('compile');
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: compile.requestId, result: { score: scoreHarness.score } },
        source: scoreIframe.contentWindow,
      }));
    });

    expect(await screen.findByRole('slider', { name: 'kick lane' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'hats lane' })).toBeTruthy();
    expect(scoreHarness.session.play).toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Layer gain mixer' })).toBeNull();

    fireEvent.change(editor, { target: { value: 'broken' } });
    await waitFor(() => expect(posted.mock.calls.some((call) => call[0]?.code === 'broken')).toBe(true));
    const update = posted.mock.calls.findLast((call) => call[0]?.code === 'broken')[0];
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: update.requestId, result: {} },
        source: scoreIframe.contentWindow,
      }));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/not a song/);
    expect(screen.getByRole('slider', { name: 'kick lane' })).toBeTruthy();
    expect(scoreHarness.session.update).not.toHaveBeenCalled();
    expect(scoreHarness.session.stop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Strudel' }));
    // The sandboxed players share the deck: one lane of the output, no score lanes.
    expect(screen.getByRole('region', { name: 'Song player' })).toBeTruthy();
    expect(screen.queryByRole('slider', { name: 'kick lane' })).toBeNull();
    expect(screen.getByRole('img', { name: 'mix lane' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Strudel code'), { target: { value: 'stack(s("sbd*4"), note("c3").s("sawtooth"))' } });
    expect(screen.getByRole('region', { name: 'Layer gain mixer' })).toBeTruthy();
  });

  it('shows a compile warning in the player without blocking the song, and drops it once the song is clean', async () => {
    renderPanel({ layout: 'studio', initialLanguage: 'synth' });
    const iframe = await screen.findByTitle(/PortOS Synth .* compiler/);
    const sent = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    const receive = (data) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'portos-synth-frame', ...data }, source: iframe.contentWindow }));
    });
    await receive({ type: 'ready' });
    const editor = screen.getByLabelText(/PortOS Synth code/i);
    const compile = async (code) => {
      fireEvent.change(editor, { target: { value: code } });
      fireEvent.blur(editor);
      const request = await waitFor(() => {
        const message = sent.mock.calls.findLast(([msg]) => msg.type === 'compile' && msg.code === code)?.[0];
        expect(message).toBeDefined();
        return message;
      });
      await receive({ type: 'compiled', requestId: request.requestId, result: {} });
    };
    const warning = 'duck() listens to a track named "kick" by default';
    scoreHarness.validateScore.mockReturnValueOnce({ ok: true, score: scoreHarness.score, warning });
    await compile('// ducks nothing');
    const player = screen.getByRole('region', { name: 'Song player' });
    expect(within(player).getByText(warning)).toHaveAttribute('role', 'status');
    expect(within(player).getByText('Song compiles')).toBeInTheDocument();
    expect(within(player).queryByRole('alert')).toBeNull();

    await compile('// clean');
    expect(within(player).queryByText(warning)).toBeNull();
  });

  it('auditions a revision without replacing the draft until acceptance and supports undo', async () => {
    renderPanel({ layout: 'studio', initialLanguage: 'synth' });
    const iframe = await screen.findByTitle(/PortOS Synth .* compiler/);
    const sent = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    const receive = (data) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', ...data }, source: iframe.contentWindow,
      }));
    });
    await receive({ type: 'ready' });
    const editor = screen.getByLabelText(/PortOS Synth code/i);
    const original = SONG_SYNTH_TEMPLATE;
    const variation = '// variation\n' + original;
    let requestId = 0;
    const compiled = async (code) => {
      const request = await waitFor(() => {
        const message = sent.mock.calls.findLast(([msg]) =>
          msg.type === 'compile' && msg.code === code && msg.requestId > requestId)?.[0];
        expect(message).toBeDefined();
        return message;
      });
      requestId = request.requestId;
      await receive({ type: 'compiled', requestId, result: {} });
    };
    fireEvent.change(editor, { target: { value: original } });
    fireEvent.blur(editor);
    await compiled(original);
    writeMusicCode.mockResolvedValueOnce({ code: variation });
    fireEvent.click(screen.getByText('Revise code'));
    const accept = await screen.findByText('Keep variation');
    expect(accept).toBeDisabled();
    expect(editor.value).toBe(variation);
    const draft = () => JSON.parse(window.localStorage.getItem('portos.musicDesigner.strudelCode')).code;
    expect(draft()).toBe(original);
    await compiled(variation);
    expect(accept).toBeEnabled();
    fireEvent.click(screen.getByText('A · Original'));
    await compiled(original);
    expect(editor.value).toBe(original);
    expect(accept).toBeDisabled();
    fireEvent.click(screen.getByText('B · Variation'));
    await compiled(variation);
    const second = '// second proposal\n' + original;
    writeMusicCode.mockResolvedValueOnce({ code: second });
    fireEvent.click(screen.getByText('Another variation'));
    const pick = await screen.findByLabelText('Choose variation');
    expect(writeMusicCode.mock.calls.at(-1)[0].current).toBe(original);
    expect(editor.value).toBe(second);
    expect(draft()).toBe(original);
    await compiled(second);
    fireEvent.change(pick, { target: { value: '0' } });
    await compiled(variation);
    expect(editor.value).toBe(variation);
    fireEvent.click(accept);
    expect(draft()).toBe(variation);
    fireEvent.click(screen.getByText(/Undo revision/));
    expect(draft()).toBe(original);
  });

  it('compiles the song without playing when the editor loses focus, so the lanes match the code', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'PortOS Synth' }));
    const scoreIframe = await screen.findByTitle(/PortOS Synth 9\.9\.9 compiler/);
    const posted = vi.spyOn(scoreIframe.contentWindow, 'postMessage').mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'ready' },
        source: scoreIframe.contentWindow,
      }));
    });
    scoreHarness.session.play.mockClear();
    scoreHarness.session.load.mockClear();
    const editor = screen.getByLabelText(/PortOS Synth code/i);
    const code = 'const kick = sound("bd"); export default song({ bpm: 120, bars: 4 }, { kick });';
    fireEvent.change(editor, { target: { value: code } });
    expect(posted.mock.calls.some((call) => call[0]?.type === 'compile')).toBe(false);
    fireEvent.blur(editor);
    await waitFor(() => expect(posted.mock.calls.some((call) => call[0]?.code === code)).toBe(true));
    const compile = posted.mock.calls.findLast((call) => call[0]?.code === code)[0];
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: compile.requestId, result: { score: scoreHarness.score } },
        source: scoreIframe.contentWindow,
      }));
    });
    expect(await screen.findByRole('slider', { name: 'kick lane' })).toBeTruthy();
    expect(scoreHarness.session.load).toHaveBeenCalledTimes(1);
    expect(scoreHarness.session.play).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();

    // Unchanged code is not compiled again.
    const before = posted.mock.calls.length;
    fireEvent.blur(editor);
    expect(posted.mock.calls).toHaveLength(before);
  });

  it('follows the host language and reports a picked language back', async () => {
    const onLanguageChange = vi.fn();
    const props = {
      trackId: 'track-1', description: 'neon synthwave drive', lyrics: '', title: 'Night Drive',
      providerId: 'provider-a', model: 'model-a', effort: '', providerPicker: <div />, onLanguageChange,
    };
    const { rerender } = render(<CodePanel {...props} initialLanguage="strudel" />);
    await act(async () => {});
    expect(onLanguageChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    expect(onLanguageChange).toHaveBeenLastCalledWith('tonejs');
    // A retired language in an old link opens in its successor.
    rerender(<CodePanel {...props} initialLanguage="walzer" />);
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'PortOS Synth' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a host with its own storage key leaves a track draft untouched, and each reopens its own code', async () => {
    const legacyKey = 'portos.musicDesigner.strudelCode';
    const studioKey = 'portos.musicCode.studio';
    window.localStorage.setItem(legacyKey, JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
    const studio = { trackId: null, draftKey: 'music-code-studio', storageKey: studioKey };

    render(<Toaster />);
    const first = renderPanel(studio);
    await act(async () => {});
    expect(screen.getByLabelText('Strudel code')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Tone.js' }));
    const mine = 'Tone.getTransport().start();';
    const editor = screen.getByLabelText('Tone.js code');
    fireEvent.change(editor, { target: { value: mine } });
    fireEvent.blur(editor);
    fireEvent.click(screen.getByRole('button', { name: 'PortOS Synth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Demo: Neon Arcade' }));
    await act(async () => { toast.dismiss(); });
    first.unmount();

    expect(JSON.parse(window.localStorage.getItem(legacyKey))).toEqual({ trackId: 'track-1', code: CODE, language: 'strudel' });
    expect(JSON.parse(window.localStorage.getItem(studioKey))).toMatchObject({ code: SONG_SYNTH_DEMO_SONG, language: 'synth' });

    const designer = renderPanel();
    await act(async () => {});
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
    designer.unmount();

    renderPanel(studio);
    await act(async () => {});
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMO_SONG);
  });

  it('offers PortOS Synth with its own stage and demo song, with no sample setup', async () => {
    renderPanel({ initialLanguage: 'synth', loadDemo: true });
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'PortOS Synth' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMO_SONG);
    expect(screen.getByTitle(/PortOS Synth .* compiler/)).toBeInTheDocument();
    expect(screen.getByText(/built-in sounds/)).toBeInTheDocument();
    // Each shipped demo has its own button; the loaded one is off.
    expect(screen.getByRole('button', { name: 'Demo: Neon Arcade' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Demo: Black Glass' }));
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMOS[1].song);
    expect(screen.getByRole('button', { name: 'Demo: Neon Arcade' })).toBeEnabled();
    await act(async () => { toast.dismiss(); });
    expect(screen.queryByRole('button', { name: /Set up/ })).toBeNull();
  });

  it('opens a retired Walzer demo link in PortOS Synth with its demo song loaded', async () => {
    const onDemoLoaded = vi.fn();
    renderPanel({ initialLanguage: 'walzer', loadDemo: true, onDemoLoaded });
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'PortOS Synth' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMO_SONG);
    expect(onDemoLoaded).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Demo: Neon Arcade' })).toBeDisabled();
    expect(writeMusicCode).not.toHaveBeenCalled();
  });

  it('a demo link over a Strudel draft offers Undo that restores the Strudel code and language', async () => {
    window.localStorage.setItem('portos.musicDesigner.strudelCode', JSON.stringify({ trackId: 'track-1', code: CODE, language: 'strudel' }));
    render(<Toaster />);
    renderPanel({ initialLanguage: 'synth', loadDemo: true });
    await act(async () => {});
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMO_SONG);
    fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Strudel' })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByLabelText('Strudel code')).toHaveValue(CODE);
    expect(JSON.parse(window.localStorage.getItem('portos.musicDesigner.strudelCode'))).toMatchObject({ code: CODE, language: 'strudel' });
    await act(async () => { toast.dismiss(); });
  });

  it('loads the demo song over existing song code and Undo brings that code back', async () => {
    const mine = 'const kick = sound("bd*4"); export default song({ bpm: 120, bars: 1 }, { kick });';
    render(<Toaster />);
    renderPanel({ initialLanguage: 'synth' });
    await act(async () => {});
    const editor = screen.getByLabelText(/PortOS Synth code/i);
    fireEvent.change(editor, { target: { value: mine } });
    fireEvent.click(screen.getByRole('button', { name: 'Demo: Neon Arcade' }));
    expect(editor).toHaveValue(SONG_SYNTH_DEMO_SONG);
    fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(editor).toHaveValue(mine));
    await act(async () => { toast.dismiss(); });
  });

  it('the studio layout picks the language from a menu and loads songs from the track search', async () => {
    const onSongLoaded = vi.fn();
    render(<Toaster />);
    renderPanel({ layout: 'studio', defaultLanguage: 'synth', briefField: <input aria-label="Ask the AI" />, onSongLoaded });
    // No explanatory copy and no demo buttons: the library holds the demos.
    expect(screen.queryByText(/network-blocked sandbox/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Demo/ })).toBeNull();
    expect(screen.getByLabelText('Ask the AI')).toBeTruthy();
    expect(screen.getByLabelText('Code language')).toHaveValue('synth');

    fireEvent.focus(screen.getByRole('combobox', { name: 'Search tracks' }));
    fireEvent.click(await screen.findByRole('option', { name: /Black Glass/ }));
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMOS[1].song);
    expect(onSongLoaded).toHaveBeenCalledWith({ title: 'Black Glass', trackId: null }, 'synth');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Search tracks' })).toHaveAttribute('placeholder', 'Black Glass');

    // Undo restores the earlier code and tells the host which song that was.
    fireEvent.focus(screen.getByRole('combobox', { name: 'Search tracks' }));
    fireEvent.click(await screen.findByRole('option', { name: /Neon Arcade/ }));
    expect(onSongLoaded).toHaveBeenLastCalledWith({ title: 'Neon Arcade', trackId: null }, 'synth');
    fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(SONG_SYNTH_DEMOS[1].song));
    expect(onSongLoaded).toHaveBeenLastCalledWith({ title: 'Black Glass', trackId: null }, 'synth');

    fireEvent.change(screen.getByLabelText('Code language'), { target: { value: 'tonejs' } });
    expect(screen.getByLabelText(/Tone\.js code/i)).toBeTruthy();

    // New track remains in the selected language and clears the saved identity.
    fireEvent.focus(screen.getByRole('combobox', { name: 'Search tracks' }));
    fireEvent.click(await screen.findByRole('option', { name: /New track/ }));
    expect(screen.getByLabelText('Code language')).toHaveValue('tonejs');
    expect(screen.getByLabelText(/Tone\.js code/i)).toHaveValue('');
    expect(onSongLoaded).toHaveBeenLastCalledWith({ title: '', trackId: null }, 'tonejs');
    await act(async () => { toast.dismiss(); });
  });

  it('remixes a saved take and restores the earlier draft and its language with Undo', async () => {
    const oldCode = 's("bd")';
    const newCode = 'const synth = new Tone.Synth()';
    const storageKey = 'test-remix-draft';
    localStorage.setItem(storageKey, JSON.stringify({ trackId: 'studio', language: 'strudel', code: oldCode }));
    const onSongLoaded = vi.fn();
    const onRemixLoaded = vi.fn();
    render(<Toaster />);
    renderPanel({
      layout: 'studio', draftKey: 'studio', storageKey, onSongLoaded, onRemixLoaded,
      remixSong: { title: 'Saved take', trackId: 'track-1', language: 'tonejs', code: newCode },
    });

    expect(screen.getByLabelText(/Tone\.js code/i)).toHaveValue(newCode);
    expect(onSongLoaded).toHaveBeenCalledWith({ title: 'Saved take', trackId: 'track-1' }, 'tonejs');
    expect(onRemixLoaded).toHaveBeenCalledWith('tonejs');
    fireEvent.click(await screen.findByRole('button', { name: /Undo/i }));
    await waitFor(() => expect(screen.getByLabelText(/Strudel code/i)).toHaveValue(oldCode));
    expect(onSongLoaded).toHaveBeenLastCalledWith(null, 'strudel');
    await act(async () => { toast.dismiss(); });
  });

  it('opens a song saved from the retired Walzer language in PortOS Synth, on its own track', async () => {
    const source = 'import { song, sound } from "walzerjs";\nexport default song({ bpm: 100, bars: 2 }, { kick: sound("bd*4") });';
    listCodeSongs.mockResolvedValueOnce({ items: [{ trackId: 'track-7', renderId: 'render-7', title: 'Old waltz', language: 'walzer' }], total: 1 });
    getTrack.mockResolvedValueOnce({ id: 'track-7', title: 'Old waltz', renders: [{ id: 'render-7', codeProvenance: { language: 'walzer', source } }] });
    const onSongLoaded = vi.fn();
    renderPanel({ layout: 'studio', defaultLanguage: 'strudel', onSongLoaded });
    fireEvent.focus(screen.getByRole('combobox', { name: 'Search tracks' }));
    const row = await screen.findByRole('option', { name: /Old waltz/ });
    expect(row).toHaveTextContent('Walzer (opens in PortOS Synth)');
    fireEvent.click(row);
    await waitFor(() => expect(onSongLoaded).toHaveBeenCalledWith({ title: 'Old waltz', trackId: 'track-7', renderId: 'render-7', language: 'synth' }, 'synth'));
    expect(screen.getByLabelText('Code language')).toHaveValue('synth');
    expect(screen.getByLabelText(/PortOS Synth code/i)).toHaveValue(source);
    await act(async () => { toast.dismiss(); });
  });

  it.each([8.5, 180.25])('saves an untouched Synth take at its exact %s seconds', async (seconds) => {
    renderTrackCode.mockResolvedValue({ track: { id: 'new-track' }, filename: 'music-x.wav', durationSec: 4 });
    const whole = scoreHarness.score.seconds;
    scoreHarness.score.seconds = seconds;
    const resolveTrackId = vi.fn(async () => 'new-track');
    renderPanel({ trackId: null, resolveTrackId });
    fireEvent.click(screen.getByRole('button', { name: 'PortOS Synth' }));
    const scoreIframe = await screen.findByTitle(/PortOS Synth 9\.9\.9 compiler/);
    const posted = vi.spyOn(scoreIframe.contentWindow, 'postMessage').mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'ready' },
        source: scoreIframe.contentWindow,
      }));
    });
    fireEvent.change(screen.getByLabelText(/PortOS Synth code/i), {
      target: { value: 'const kick = sound("bd"); export default song({ bpm: 113, bars: 4 }, { kick });' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const compile = posted.mock.calls.at(-1)[0];
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: compile.requestId, result: {} },
        source: scoreIframe.contentWindow,
      }));
    });
    await screen.findByRole('slider', { name: 'Song ruler' });
    await waitFor(() => expect(screen.getByLabelText('Take length (sec)')).toHaveValue(Math.ceil(seconds)));
    expect(screen.getByLabelText('Take length (sec)')).not.toHaveAttribute('max');
    scoreHarness.session.record.mockClear();
    scoreHarness.session.mix.mockReturnValueOnce({ intensity: 1, levels: { kick: 0.25 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as take' }));
    expect(scoreHarness.session.record).toHaveBeenCalledWith(seconds, expect.any(Function));
    await waitFor(() => expect(renderTrackCode).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save as take' })).toBeEnabled());
    expect(scoreHarness.session.record).toHaveBeenCalledBefore(resolveTrackId);
    const [id, form] = renderTrackCode.mock.calls[0];
    expect(id).toBe('new-track');
    expect(form.get('codeSource')).toMatch(/^\/\/ PortOS mix .*"kick":0\.25/);
    scoreHarness.score.seconds = whole;
  });

  it('saves an accepted song from the parent player and skips a broken edit', async () => {
    const source = 'const kick = sound("bd"); export default song({ bpm: 120, bars: 4 }, { kick });';
    renderTrackCode.mockResolvedValue({ track: { id: 'track-1' }, filename: 'music-x.wav', durationSec: 4 });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'PortOS Synth' }));
    const save = screen.getByRole('button', { name: 'Save as take' });
    expect(save).toBeDisabled();
    expect(screen.getByText('Play the song before saving a take.')).toBeTruthy();
    fireEvent.click(save);
    expect(scoreHarness.session.record).not.toHaveBeenCalled();

    const scoreIframe = await screen.findByTitle(/PortOS Synth 9\.9\.9 compiler/);
    const posted = vi.spyOn(scoreIframe.contentWindow, 'postMessage').mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'ready' },
        source: scoreIframe.contentWindow,
      }));
    });
    fireEvent.change(screen.getByLabelText(/PortOS Synth code/i), { target: { value: source } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const compile = posted.mock.calls.at(-1)[0];
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: compile.requestId, result: {} },
        source: scoreIframe.contentWindow,
      }));
    });
    await screen.findByRole('slider', { name: 'Song ruler' });
    fireEvent.change(screen.getByLabelText('Take length (sec)'), { target: { value: '4' } });
    posted.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Save as take' }));
    await waitFor(() => expect(renderTrackCode).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save as take' })).toBeEnabled());
    expect(posted).not.toHaveBeenCalled();
    expect(scoreHarness.session.record).toHaveBeenCalledWith(4, expect.any(Function));
    const [, form] = renderTrackCode.mock.calls[0];
    expect(form.get('track').type).toBe('audio/wav');
    expect(form.get('codeLanguage')).toBe('synth');
    expect(form.get('codeSource')).toBe(source);
    expect(form.get('runtimeVersion')).toBe('9.9.9');
    expect(form.get('tempoBpm')).toBe('120');

    renderTrackCode.mockClear();
    renderTrackCode.mockResolvedValue({ track: { id: 'track-1' }, filename: 'music-x.wav', durationSec: 4 });
    scoreHarness.session.record.mockClear();
    fireEvent.change(screen.getByLabelText(/PortOS Synth code/i), { target: { value: 'broken' } });
    await waitFor(() => expect(posted.mock.calls.some((call) => call[0]?.code === 'broken')).toBe(true));
    const update = posted.mock.calls.findLast((call) => call[0]?.code === 'broken')[0];
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { source: 'portos-synth-frame', type: 'compiled', requestId: update.requestId, result: {} },
        source: scoreIframe.contentWindow,
      }));
    });
    expect(await screen.findByText(/broken edit is not recorded/)).toBeTruthy();
    const blocked = screen.getByRole('button', { name: 'Save as take' });
    expect(blocked).toBeDisabled();
    fireEvent.click(blocked);
    expect(scoreHarness.session.record).not.toHaveBeenCalled();
    expect(renderTrackCode).not.toHaveBeenCalled();

    writeMusicCode.mockClear();
    writeMusicCode.mockResolvedValue({ code: source });
    fireEvent.click(screen.getByRole('button', { name: /Revise code/ }));
    await waitFor(() => expect(writeMusicCode).toHaveBeenCalled());
    expect(writeMusicCode.mock.calls[0][0]).toMatchObject({
      language: 'synth',
      current: 'broken',
      compileError: 'Line 1: not a song',
    });
    await waitFor(() => expect(previewMusicCode.mock.calls.some((call) => call[0]?.compileError === 'Line 1: not a song')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /Write from scratch/ }));
    await waitFor(() => expect(writeMusicCode).toHaveBeenCalledTimes(2));
    expect(writeMusicCode.mock.calls[1][0].compileError).toBeUndefined();
    expect(writeMusicCode.mock.calls[1][0].current).toBeUndefined();
  });
});

it('expands the Synth workspace without unmounting or clearing the editor', () => {
  render(<CodePanel layout="studio" initialLanguage="synth" loadDemo />);
  const editor = screen.getByLabelText(/PortOS Synth code/i);
  const code = editor.value;
  fireEvent.click(screen.getByText('Collapse code editor'));
  expect(editor).not.toBeVisible();
  fireEvent.click(screen.getByText('Show code editor'));
  expect(screen.getByLabelText(/PortOS Synth code/i)).toBe(editor);
  expect(editor).toHaveValue(code);
  cleanup();
});


it('uses an existing library track as a Synth reference', async () => {
  analyzeSynthReference.mockResolvedValue({ summary: 'Estimated key: C major.', audioFilename: 'harmony.wav' });
  renderPanel({ layout: 'studio', initialLanguage: 'synth', description: '' });
  fireEvent.click(screen.getByRole('button', { name: 'Choose library track' }));
  fireEvent.click(await screen.findByRole('radio', { name: /Library harmony/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Select track' }));
  await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toHaveAttribute('src', '/data/music/harmony.wav'));
  expect(analyzeSynthReference).toHaveBeenCalledWith('library-track', { silent: true });
});

it('imports a Synth reference without calling the writer until explicitly requested', async () => {
  const summary = 'Estimated tempo: 110 BPM; prominent pitch classes A, C, E.';
  writeMusicCode.mockReset().mockResolvedValue(null);
  analyzeSynthReference.mockResolvedValue({ summary, audioFilename: 'reference.mp3' });
  renderPanel({ layout: 'studio', initialLanguage: 'synth', description: '' });
  const link = screen.getByLabelText('YouTube video link');
  expect(screen.getByRole('button', { name: 'Import & analyze' })).toBeDisabled();
  fireEvent.change(link, { target: { value: 'https://youtu.be/testtrack11' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import & analyze' }));
  await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toHaveAttribute('src', '/data/music/reference.mp3'));
  expect(analyzeSynthReference).toHaveBeenCalledWith('imported-track', { silent: true });
  expect(writeMusicCode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Write from reference' }));
  await waitFor(() => expect(writeMusicCode).toHaveBeenCalledWith(expect.objectContaining({ language: 'synth', audioReference: summary }), { silent: true }));
  expect(writeMusicCode.mock.calls[0][0]).not.toHaveProperty('description');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove reference' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Remove reference' }));
  expect(screen.getByRole('button', { name: /Write (the code|from scratch)/ })).toBeDisabled();
});
