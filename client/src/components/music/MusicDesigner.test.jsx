import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Link, MemoryRouter, Routes, Route, useLocation } from '../../lib/router/index.js';
import MusicDesigner from './MusicDesigner';
import toast from '../ui/Toast';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import { createTrack, getTrack, importTrackFromSuno, updateTrack } from '../../services/apiTracks.js';
import {
  describeMusic, generateLyrics, generateSunoSong, getSunoCapabilities, getSunoStatus, getSuperColliderStatus, previewMusicCode,
} from '../../services/apiMusic.js';
import { findEnabledByLabelText } from '../../test/enabledBarrier.js';
import { MockEventSource, lastEventSource } from '../../test/mockEventSource';

vi.mock('../ui/Toast');

vi.mock('../../services/apiTracks.js', () => ({
  createTrack: vi.fn(),
  getTrack: vi.fn(),
  updateTrack: vi.fn(),
  importTrackFromSuno: vi.fn(),
  importTrackFromYoutube: vi.fn(),
  cancelTrackImport: vi.fn(),
  trackImportEventsUrl: (id) => `/events/${id}`,
}));
vi.mock('../../services/apiMusic.js', () => ({
  describeMusic: vi.fn(),
  generateLyrics: vi.fn(),
  generateSunoSong: vi.fn(),
  getSunoCapabilities: vi.fn(),
  getSunoStatus: vi.fn(),
  getSuperColliderStatus: vi.fn(),
  previewMusicCode: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));

vi.mock('../meatspace/post/MemorizeLyrics.jsx', () => ({
  default: ({ trackId, title, lyrics }) => <div data-testid="memorize" data-track={trackId} data-title={title} data-lyrics={lyrics} />,
}));

// The render step hosts MusicGenPanel unchanged; stub it to a props readout so
// the wizard's hand-off (prompt = the enriched description, lyrics = possibly
// empty) is directly assertable without the engine-list fetch.
vi.mock('./MusicGenPanel', () => ({
  default: ({ title, prompt, lyrics, onGenerated }) => (
    <div data-testid="gen-panel" data-title={title} data-prompt={prompt} data-lyrics={lyrics}>
      <button type="button" onClick={() => onGenerated({ id: 'track-draft', audioFilename: 'take-2.wav', renders: [
        { id: 'render-1', audioFilename: 'take-1.wav' }, { id: 'render-2', audioFilename: 'take-2.wav' },
      ] })}>Finish generation</button>
    </div>
  ),
}));

// One test renders the real panel, so a layout change cannot hide the part mixer unnoticed.
const codePanelStub = vi.hoisted(() => ({ enabled: true }));
vi.mock('./CodePanel', async (importOriginal) => {
  const { default: RealCodePanel } = await importOriginal();
  return {
  default: (props) => {
    if (!codePanelStub.enabled) return <RealCodePanel {...props} />;
    const { trackId, description, initialLanguage, loadDemo, onDemoLoaded } = props;
    return (
    <div
      data-testid="code-panel"
      data-track={trackId}
      data-description={description}
      data-language={initialLanguage || ''}
      data-demo={String(!!loadDemo)}
    >
      <button type="button" onClick={() => onDemoLoaded?.()}>demo loaded</button>
    </div>
    );
  },
  };
});

vi.mock('./WaveformPanel', () => ({
  default: ({ trackId, description, providerId }) => (
    <div data-testid="waveform-panel" data-track={trackId} data-description={description} data-provider={providerId} />
  ),
}));

const { getShellSettings, getActiveProvider } = vi.hoisted(() => ({
  getShellSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: getShellSettings,
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

const renderAt = (path, switchTo) => render(
  <MemoryRouter initialEntries={[path]}>
    {switchTo && <Link to={switchTo}>Switch track</Link>}
    <Routes>
      <Route path="/music/:tab" element={<><LocationDisplay /><MusicDesigner /></>} />
      <Route path="/music/:tab/:id" element={<><LocationDisplay /><MusicDesigner /></>} />
      <Route path="/music/daw/track/:trackId" element={<LocationDisplay />} />
    </Routes>
  </MemoryRouter>,
);

describe('<MusicDesigner>', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'provider-a', providerName: 'Provider A', model: 'model-a', effort: '' }));
    getActiveProvider.mockResolvedValue({ id: 'provider-a', name: 'Provider A' });
    getSettings.mockResolvedValue({ music: {} });
    createTrack.mockResolvedValue({ id: 'track-draft', title: 'Untitled music draft', concept: '', prompt: '', lyrics: '' });
    getTrack.mockResolvedValue({ id: 'track-draft', title: 'Untitled music draft', concept: '', prompt: '', lyrics: '' });
    patchSettingsSlice.mockResolvedValue({});
    updateTrack.mockResolvedValue({ id: 'track-draft', title: 'Untitled music draft' });
  });

  afterEach(cleanup);

  describe('track load failures', () => {
    const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

    it('keeps the stored draft on a read failure, shows Retry and loads on retry', async () => {
      window.localStorage.setItem('portos.musicDesigner.activeDraft', 'track-saved');
      getTrack.mockRejectedValueOnce(httpError(500));
      getTrack.mockResolvedValueOnce({ id: 'track-saved', title: 'Untitled music draft', concept: 'folk', prompt: '', lyrics: '' });
      renderAt('/music/generate/concept');

      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
      expect(await screen.findByDisplayValue('folk')).toBeInTheDocument();
      expect(createTrack).not.toHaveBeenCalled();
      expect(window.localStorage.getItem('portos.musicDesigner.activeDraft')).toBe('track-saved');
    });

    it('clears a stale resume hint and opens an unsaved draft', async () => {
      window.localStorage.setItem('portos.musicDesigner.activeDraft', 'gone');
      getTrack.mockRejectedValueOnce(httpError(404));
      renderAt('/music/generate/concept');
      expect(await findEnabledByLabelText(/what do you want to hear/i)).toHaveValue('');
      expect(window.localStorage.getItem('portos.musicDesigner.activeDraft')).toBeNull();
      expect(createTrack).not.toHaveBeenCalled();
    });

    it('keeps an explicit missing track in the URL until the user starts a fresh draft', async () => {
      const activeDraftKey = 'portos.musicDesigner.activeDraft';
      window.localStorage.setItem(activeDraftKey, 'track-old');
      getTrack.mockRejectedValueOnce(httpError(404));
      renderAt('/music/generate/concept?trackId=missing');

      expect(await screen.findByText('Track not found.')).toBeInTheDocument();
      expect(createTrack).not.toHaveBeenCalled();
      expect(screen.getByTestId('location')).toHaveTextContent('trackId=missing');
      fireEvent.click(screen.getByRole('button', { name: 'Start a new track' }));
      expect(await findEnabledByLabelText(/what do you want to hear/i)).toHaveValue('');
      expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/generate\/concept$/);
      expect(window.localStorage.getItem(activeDraftKey)).toBeNull();
      expect(createTrack).not.toHaveBeenCalled();
      expect(getTrack.mock.calls.map(([id]) => id)).toEqual(['missing']);
    });

    it('keeps the first edit available when creation fails and retries on save', async () => {
      createTrack.mockRejectedValueOnce(new Error('Service unavailable'));
      renderAt('/music/generate/concept');
      const editor = await findEnabledByLabelText(/what do you want to hear/i);
      fireEvent.change(editor, { target: { value: 'folk' } });

      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('Service unavailable'));
      expect(editor).toHaveValue('folk');
      expect(updateTrack).not.toHaveBeenCalled();
      fireEvent.blur(editor);

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('trackId=track-draft'));
      expect(createTrack).toHaveBeenCalledTimes(2);
      expect(updateTrack).toHaveBeenCalledExactlyOnceWith('track-draft', { concept: 'folk' }, { silent: true });
      expect(getTrack).not.toHaveBeenCalled();
    });
  });

  describe('track sessions', () => {
    it('clears the old session during navigation and sends edits to the newly hydrated track', async () => {
      const nextTrack = Promise.withResolvers();
      getTrack.mockResolvedValueOnce({ id: 'track-a', concept: 'First draft' });
      getTrack.mockReturnValueOnce(nextTrack.promise);
      renderAt('/music/generate/concept?trackId=track-a', '/music/generate/concept?trackId=track-b');

      expect(await findEnabledByLabelText(/what do you want to hear/i)).toHaveValue('First draft');
      fireEvent.change(screen.getByLabelText(/extra guidance/i), { target: { value: 'First draft guidance' } });
      fireEvent.click(screen.getByRole('link', { name: 'Switch track' }));

      await waitFor(() => expect(getTrack).toHaveBeenLastCalledWith('track-b', { silent: true }));
      expect(screen.getByLabelText(/what do you want to hear/i)).toBeDisabled();
      expect(screen.getByLabelText(/what do you want to hear/i)).toHaveValue('');
      expect(screen.getByLabelText(/extra guidance/i)).toHaveValue('');

      await act(async () => nextTrack.resolve({ id: 'track-b', concept: 'Second draft' }));
      const editor = await findEnabledByLabelText(/what do you want to hear/i);
      expect(editor).toHaveValue('Second draft');
      fireEvent.change(editor, { target: { value: 'Edited second draft' } });
      fireEvent.blur(editor);
      await waitFor(() => expect(updateTrack).toHaveBeenCalledExactlyOnceWith(
        'track-b', { concept: 'Edited second draft' }, { silent: true },
      ));
    });

    it.each([
      {
        step: 'concept',
        readyField: [/what do you want to hear/i],
        runLabel: /describe it/i,
        request: describeMusic,
        response: { description: 'Superseded description', sentPrompt: 'Old prompt' },
        expectedValue: 'Second concept',
        initialSave: { concept: 'First concept' },
      },
      {
        step: 'lyrics',
        readyField: ['Lyrics', { selector: 'textarea' }],
        runLabel: /generate lyrics/i,
        request: generateLyrics,
        response: { lyrics: 'Superseded lyrics', sentPrompt: 'Old prompt' },
        expectedValue: 'Second lyrics',
        initialSave: { prompt: 'First description' },
      },
    ])('ignores a pending $step response after switching tracks', async ({
      step, readyField, runLabel, request, response, expectedValue, initialSave,
    }) => {
      const generation = Promise.withResolvers();
      request.mockReturnValueOnce(generation.promise);
      getTrack.mockResolvedValueOnce({ id: 'track-a', concept: 'First concept', prompt: 'First description' });
      getTrack.mockResolvedValueOnce({
        id: 'track-b', concept: 'Second concept', prompt: 'Second description', lyrics: 'Second lyrics',
      });
      renderAt(`/music/generate/${step}?trackId=track-a`, `/music/generate/${step}?trackId=track-b`);

      await findEnabledByLabelText(...readyField);
      fireEvent.click(screen.getByRole('button', { name: runLabel }));
      expect(request).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('link', { name: 'Switch track' }));
      expect(await findEnabledByLabelText(...readyField)).toHaveValue(expectedValue);

      await act(async () => generation.resolve(response));
      expect(screen.getByLabelText(...readyField)).toHaveValue(expectedValue);
      expect(screen.getByTestId('location')).toHaveTextContent(`/music/generate/${step}?trackId=track-b`);
      expect(updateTrack).toHaveBeenCalledExactlyOnceWith('track-a', initialSave, { silent: true });
      expect(patchSettingsSlice).not.toHaveBeenCalled();
      expect(screen.queryByText('Last sent to the AI')).not.toBeInTheDocument();
    });
  });

  describe('step routing', () => {
    it('defaults a bare /music/generate to the concept step', async () => {
      renderAt('/music/generate');
      expect(await screen.findByLabelText(/what do you want to hear/i)).toBeInTheDocument();
    });

    it('renders the step named in the URL', async () => {
      renderAt('/music/generate/lyrics');
      expect(await screen.findByLabelText('Lyrics', { selector: 'textarea' })).toBeInTheDocument();
      expect(screen.queryByLabelText(/what do you want to hear/i)).toBeNull();
    });

    it('redirects an unknown step to the first step instead of an empty shell', async () => {
      renderAt('/music/generate/bogus');
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/concept'));
      expect(screen.getByLabelText(/what do you want to hear/i)).toBeInTheDocument();
    });

    it('moves the URL when a step in the step bar is clicked', async () => {
      renderAt('/music/generate/concept');
      await screen.findByLabelText(/what do you want to hear/i);
      fireEvent.click(screen.getByRole('tab', { name: /render/i }));
      expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/render');
    });

    it('opens a blank draft and skips empty text and title saves', async () => {
      renderAt('/music/generate/concept');
      const concept = await findEnabledByLabelText(/what do you want to hear/i);
      expect(concept).toHaveValue('');
      fireEvent.blur(concept);
      fireEvent.click(screen.getByRole('tab', { name: /render/i }));
      fireEvent.blur(await findEnabledByLabelText(/title \(optional\)/i));

      expect(createTrack).not.toHaveBeenCalled();
      expect(updateTrack).not.toHaveBeenCalled();
      expect(getTrack).not.toHaveBeenCalled();
      expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/generate\/render$/);
    });

    it('creates and saves on the first character, then reopens the same draft', async () => {
      renderAt('/music/generate/concept?engine=code');
      const editor = await findEnabledByLabelText(/what do you want to hear/i);
      expect(createTrack).not.toHaveBeenCalled();
      fireEvent.change(editor, { target: { value: 'x' } });

      await waitFor(() => {
        expect(updateTrack).toHaveBeenCalledExactlyOnceWith('track-draft', { concept: 'x' }, { silent: true });
        expect(screen.getByTestId('location')).toHaveTextContent('?engine=code&trackId=track-draft');
      });
      expect(createTrack).toHaveBeenCalledExactlyOnceWith({ title: 'Untitled music draft' }, { silent: true });
      expect(editor).toHaveValue('x');
      expect(getTrack).not.toHaveBeenCalled();
      cleanup();

      getTrack.mockResolvedValueOnce({ id: 'track-draft', title: 'Untitled music draft', concept: 'x' });
      renderAt('/music/generate/concept');
      expect(await findEnabledByLabelText(/what do you want to hear/i)).toHaveValue('x');
      expect(getTrack).toHaveBeenCalledExactlyOnceWith('track-draft', { silent: true });
      expect(createTrack).toHaveBeenCalledTimes(1);
    });

    it('shares the first create across overlapping saves and a Describe action', async () => {
      const creation = Promise.withResolvers();
      createTrack.mockReturnValueOnce(creation.promise);
      describeMusic.mockResolvedValueOnce({ description: 'Fictional folk arrangement.' });
      renderAt('/music/generate/concept');
      const editor = await findEnabledByLabelText(/what do you want to hear/i);

      fireEvent.change(editor, { target: { value: 'x' } });
      fireEvent.change(editor, { target: { value: 'xy' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      expect(createTrack).toHaveBeenCalledTimes(1);
      expect(updateTrack).not.toHaveBeenCalled();
      expect(describeMusic).not.toHaveBeenCalled();

      await act(async () => creation.resolve({ id: 'track-draft', title: 'Untitled music draft' }));
      expect(await findEnabledByLabelText(/music description/i)).toHaveValue('Fictional folk arrangement.');
      expect(updateTrack).toHaveBeenNthCalledWith(1, 'track-draft', { concept: 'x' }, { silent: true });
      expect(updateTrack).toHaveBeenNthCalledWith(2, 'track-draft', { concept: 'xy' }, { silent: true });
      expect(describeMusic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ concept: 'xy' }), { silent: true });
      expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/description?trackId=track-draft');
      expect(createTrack).toHaveBeenCalledTimes(1);
    });

    it('hydrates a saved draft when returning through its track id', async () => {
      getTrack.mockResolvedValue({
        id: 'track-saved', title: 'Untitled music draft', concept: 'A dusk-time pulse',
        prompt: 'Warm synths and a patient beat.', lyrics: '[verse]\nKeep moving',
      });
      renderAt('/music/generate/lyrics?trackId=track-saved');

      expect(await findEnabledByLabelText('Lyrics', { selector: 'textarea' })).toHaveValue('[verse]\nKeep moving');
      expect(getTrack).toHaveBeenCalledWith('track-saved', { silent: true });
      expect(createTrack).not.toHaveBeenCalled();
    });

    it('keeps an unrelated unnamed draft resumable while designing a saved track', async () => {
      window.localStorage.setItem('portos.musicDesigner.activeDraft', 'track-draft');
      getTrack.mockResolvedValue({
        id: 'track-saved', title: 'Named Track', concept: '', prompt: '', lyrics: '',
      });
      renderAt('/music/generate/concept?trackId=track-saved');

      // Hydration is what could clobber the unrelated `activeDraft` key, so the
      // assertion below only means something once it has actually run.
      await findEnabledByLabelText(/what do you want to hear/i);
      expect(window.localStorage.getItem('portos.musicDesigner.activeDraft')).toBe('track-draft');
    });

    it('saves the lyric editor exactly as authored before proceeding to render', async () => {
      const lyrics = '  [verse]\nKeep these spaces \n';
      getTrack.mockResolvedValue({ id: 'track-saved', title: 'Named Track', concept: '', prompt: 'folk', lyrics: '' });
      renderAt('/music/generate/lyrics?trackId=track-saved');
      const editor = await findEnabledByLabelText('Lyrics', { selector: 'textarea' });
      fireEvent.change(editor, { target: { value: lyrics } });
      fireEvent.blur(editor);
      await waitFor(() => expect(updateTrack).toHaveBeenCalledWith('track-saved', { lyrics }, { silent: true }));
      expect(editor).toHaveValue(lyrics);
    });

    it('keeps the render prompt visible and editable for a saved draft', async () => {
      getTrack.mockResolvedValue({
        id: 'track-saved', title: 'Named Track', concept: 'A dusk-time pulse',
        prompt: 'Warm synths and a patient beat.', lyrics: '',
      });
      renderAt('/music/generate/render?trackId=track-saved');

      const prompt = await findEnabledByLabelText(/prompt for this render/i);
      expect(prompt).toHaveValue('Warm synths and a patient beat.');
      fireEvent.change(prompt, { target: { value: 'A brighter pulse with hand percussion.' } });
      expect(screen.getByTestId('gen-panel')).toHaveAttribute('data-prompt', 'A brighter pulse with hand percussion.');
      fireEvent.blur(prompt);

      await waitFor(() => expect(updateTrack).toHaveBeenCalledWith(
        'track-saved', { prompt: 'A brighter pulse with hand percussion.' }, { silent: true },
      ));
    });

    it('lets a direct render visit supply the prompt before generating', async () => {
      renderAt('/music/generate/render?trackId=track-draft');

      const prompt = await findEnabledByLabelText(/prompt for this render/i);
      expect(prompt).toHaveValue('');
      fireEvent.change(prompt, { target: { value: 'A quiet piano loop with tape hiss.' } });

      expect(screen.getByTestId('gen-panel')).toHaveAttribute('data-prompt', 'A quiet piano loop with tape hiss.');
    });
  });

  describe('Suno results', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it('imports each result as a take of the draft and shows why an import failed', async () => {
      MockEventSource.reset();
      vi.stubGlobal('EventSource', MockEventSource);
      const urls = ['ba144294-bf3b-4198-80e6-beb44ef5f863', '23f0b3ef-84a9-4f11-bbf9-5ed0d2ec3667']
        .map((id) => `https://suno.com/song/${id}`);
      getTrack.mockResolvedValue({ id: 'track-saved', title: 'My title', concept: '', prompt: 'Warm folk.', lyrics: 'My words' });
      getSunoStatus.mockResolvedValue({ connected: true });
      getSunoCapabilities.mockResolvedValue({ operations: ['create'] });
      generateSunoSong.mockResolvedValue({ songs: urls.map((songUrl, i) => ({ id: `song-${i}`, songUrl })) });
      importTrackFromSuno.mockResolvedValueOnce({ jobId: 'job-1' }).mockResolvedValueOnce({ jobId: 'job-2' });
      renderAt('/music/generate/render?trackId=track-saved&engine=suno');

      fireEvent.click(await screen.findByRole('button', { name: 'Check available tools' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Create on Suno (uses credits)' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Import result 1' }));
      await waitFor(() => expect(lastEventSource()).toBeDefined());
      expect(importTrackFromSuno).toHaveBeenLastCalledWith(urls[0], { trackId: 'track-saved', silent: true });
      await act(async () => { lastEventSource().emit({ type: 'complete', track: { id: 'track-saved', title: 'My title' }, renderId: 'render-suno', source: 'suno' }); });

      expect(screen.getByRole('link', { name: 'Open in DAW' })).toHaveAttribute('href', '/music/daw/track/track-saved?renderId=render-suno');
      expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/render');
      fireEvent.click(screen.getByRole('button', { name: 'Import result 2' }));
      await waitFor(() => expect(lastEventSource().url).toContain('job-2'));
      expect(importTrackFromSuno).toHaveBeenLastCalledWith(urls[1], { trackId: 'track-saved', silent: true });
      await act(async () => { lastEventSource().emit({ type: 'error', error: 'The WAV did not arrive from Suno.' }); });

      expect(screen.getByRole('alert')).toHaveTextContent('The WAV did not arrive from Suno.');
      expect(updateTrack).not.toHaveBeenCalled();
      expect(createTrack).not.toHaveBeenCalled();
    });
  });

  describe('the render engine', () => {
    it('opens a finished take directly in the DAW', async () => {
      renderAt('/music/generate/render?trackId=track-draft');
      fireEvent.click(await screen.findByRole('button', { name: 'Finish generation' }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/track/track-draft?renderId=render-2'));
    });

    it('swaps to the drawn-waveform engine and keeps it across step navigation', async () => {
      getTrack.mockResolvedValue({
        id: 'track-saved', title: 'Named Track', concept: 'x', prompt: 'Glassy tidal ambient.', lyrics: '',
      });
      renderAt('/music/generate/render?trackId=track-saved');
      await findEnabledByLabelText(/prompt for this render/i);
      expect(screen.getByTestId('gen-panel')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: /drawn waveform/i }));
      const panel = await screen.findByTestId('waveform-panel');
      expect(panel).toHaveAttribute('data-track', 'track-saved');
      expect(panel).toHaveAttribute('data-description', 'Glassy tidal ambient.');
      expect(panel).toHaveAttribute('data-provider', 'provider-a');
      expect(screen.queryByTestId('gen-panel')).toBeNull();

      fireEvent.click(screen.getByRole('tab', { name: /^lyrics$/i }));
      fireEvent.click(await screen.findByRole('tab', { name: /^render$/i }));
      expect(await screen.findByTestId('waveform-panel')).toBeInTheDocument();
    });

    it('opens the code engine from ?engine=code and drops the param when switching back', async () => {
      getTrack.mockResolvedValue({
        id: 'track-saved', title: 'Named Track', concept: 'x', prompt: 'Neon synthwave.', lyrics: '',
      });
      renderAt('/music/generate/render?trackId=track-saved&engine=code');
      await findEnabledByLabelText(/prompt for this render/i);
      const panel = await screen.findByTestId('code-panel');
      expect(panel).toHaveAttribute('data-track', 'track-saved');
      expect(panel).toHaveAttribute('data-description', 'Neon synthwave.');
      expect(screen.getByText(/writes the code \(Strudel, Tone\.js, SuperCollider or PortOS Synth\)/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: /audio model/i }));
      expect(await screen.findByTestId('gen-panel')).toBeInTheDocument();
      expect(screen.getByTestId('location')).not.toHaveTextContent('engine=');
    });
  });

  it('offers the SuperCollider part mixer on the code engine', async () => {
    codePanelStub.enabled = false;
    getSuperColliderStatus.mockResolvedValue({ ready: true });
    previewMusicCode.mockResolvedValue({});
    onTestFinished(() => { codePanelStub.enabled = true; });
    renderAt('/music/generate/render?engine=code&lang=supercollider');
    expect(await screen.findByRole('button', { name: 'Open part mixer' })).toBeInTheDocument();
  });

  it('opens a command demo link as a scratch session without resuming the active draft', async () => {
    window.localStorage.setItem('portos.musicDesigner.activeDraft', 'track-old');
    renderAt('/music/generate/render?engine=code&lang=synth&demo=1');
    const panel = await screen.findByTestId('code-panel');
    expect(panel).toHaveAttribute('data-track', '');
    expect(panel).toHaveAttribute('data-demo', 'true');
    expect(getTrack).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('portos.musicDesigner.activeDraft')).toBe('track-old');
  });

  it('hands a demo link to the code panel and drops demo once it is loaded', async () => {
    getTrack.mockResolvedValue({
      id: 'track-saved', title: 'Named Track', concept: 'x', prompt: '', lyrics: '',
    });
    renderAt('/music/generate/render?trackId=track-saved&engine=code&lang=synth&demo=1');
    const panel = await screen.findByTestId('code-panel');
    expect(panel).toHaveAttribute('data-language', 'synth');
    expect(panel).toHaveAttribute('data-demo', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'demo loaded' }));
    await waitFor(() => expect(screen.getByTestId('location')).not.toHaveTextContent('demo='));
    expect(screen.getByTestId('location')).toHaveTextContent('lang=synth');
    expect(screen.getByTestId('code-panel')).toHaveAttribute('data-demo', 'false');
  });

  // Uniquely catches whitespace loss in blur saves, either LLM submission,
  // template preferences, or the final description handoff to the renderer.
  it('preserves authored text across editor saves, AI requests and render handoff', async () => {
    const concept = '  Paper moons\n  ';
    const description = ' \nSoft fictional piano\n  ';
    const template = ' \nMy custom instruction\n  ';
    const lyrics = '  [verse]\nPaper moons\n  ';
    describeMusic.mockResolvedValue({ description, llm: {} });
    generateLyrics.mockResolvedValue({ lyrics, llm: {} });
    renderAt('/music/generate/concept');
    const conceptBox = await findEnabledByLabelText(/what do you want to hear/i);
    fireEvent.change(conceptBox, { target: { value: concept } });
    fireEvent.blur(conceptBox);
    fireEvent.change(screen.getByLabelText(/extra guidance/i), { target: { value: '  Soft pulse  ' } });
    fireEvent.click(screen.getByRole('button', { name: /advanced — meta-prompts/i }));
    const templateBox = screen.getByLabelText(/description instruction/i);
    fireEvent.change(templateBox, { target: { value: template } });
    fireEvent.blur(templateBox);
    fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
    await findEnabledByLabelText(/music description/i);
    expect(describeMusic).toHaveBeenCalledWith(expect.objectContaining({ concept, guidance: '  Soft pulse  ', template }), { silent: true });
    expect(patchSettingsSlice).toHaveBeenCalledWith('music.designer', { describeTemplate: template }, { silent: true });
    await waitFor(() => expect(updateTrack).toHaveBeenCalledWith('track-draft', { concept }, { silent: true }));
    const edited = description + 'Keep my ending.  ';
    fireEvent.change(screen.getByLabelText(/music description/i), { target: { value: edited } });
    fireEvent.blur(screen.getByLabelText(/music description/i));
    fireEvent.click(screen.getByRole('button', { name: /next: lyrics/i }));
    fireEvent.change(screen.getByLabelText(/lyric guidance/i), { target: { value: '  Keep the hook  ' } });
    fireEvent.click(screen.getByRole('button', { name: /generate lyrics/i }));
    await waitFor(() => expect(screen.getByLabelText('Lyrics', { selector: 'textarea' })).toHaveValue(lyrics));
    expect(generateLyrics).toHaveBeenCalledWith(expect.objectContaining({ description: edited, guidance: '  Keep the hook  ' }), { silent: true });
    fireEvent.click(screen.getByRole('button', { name: /next: render/i }));
    expect(await screen.findByTestId('gen-panel')).toHaveAttribute('data-prompt', edited);
    expect(screen.getByTestId('gen-panel')).toHaveAttribute('data-lyrics', lyrics);
    await waitFor(() => expect(updateTrack).toHaveBeenCalledWith('track-draft', { prompt: edited, lyrics }, { silent: true }));
  });

  it('keeps oversized authored text editable when its submission is refused', async () => {
    describeMusic.mockRejectedValue(new Error('concept has 8001 characters; limit is 8000'));
    renderAt('/music/generate/concept');
    const input = await findEnabledByLabelText(/what do you want to hear/i);
    expect(input).not.toHaveAttribute('maxlength');
    const concept = 'x'.repeat(8001);
    fireEvent.change(input, { target: { value: concept } });
    fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
    await waitFor(() => expect(describeMusic).toHaveBeenCalledWith(expect.objectContaining({ concept }), { silent: true }));
    expect(input).toHaveValue(concept);
    expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/concept');
  });

  describe('the describe step', () => {
    it('fires no LLM call on mount — both provider calls need an explicit press', async () => {
      renderAt('/music/generate/concept');
      await screen.findByLabelText(/what do you want to hear/i);
      await waitFor(() => expect(getSettings).toHaveBeenCalled());
      expect(describeMusic).not.toHaveBeenCalled();
      expect(generateLyrics).not.toHaveBeenCalled();
    });

    it('sends the concept, guidance and fixed global default model, then advances with the result editable', async () => {
      describeMusic.mockResolvedValue({ description: 'Lush pads over a broken beat.', llm: { provider: 'provider-a', model: 'model-a' } });
      renderAt('/music/generate/concept');

      expect(await screen.findByRole('button', { name: /Default model: Provider A · model-a/ })).toBeInTheDocument();
      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'a rainy downtempo loop' } });
      fireEvent.change(screen.getByLabelText(/extra guidance/i), { target: { value: 'under 100 BPM' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/description'));
      expect(describeMusic).toHaveBeenCalledWith({
        concept: 'a rainy downtempo loop',
        guidance: 'under 100 BPM',
        template: undefined,
        providerId: 'provider-a',
        model: 'model-a',
      }, { silent: true });

      const box = screen.getByLabelText(/music description/i);
      expect(box).toHaveValue('Lush pads over a broken beat.');
      expect(screen.getByText(/MiniMax structured caption/i)).toBeInTheDocument();
      expect(screen.getByText(/meter or time signature/i)).toBeInTheDocument();
      fireEvent.change(box, { target: { value: 'My own words.' } });
      expect(box).toHaveValue('My own words.');
      await waitFor(() => expect(updateTrack).toHaveBeenCalledWith(
        'track-draft', { prompt: 'Lush pads over a broken beat.' }, { silent: true },
      ));
    });

    it('closes the description while the AI rewrites it and does not store an older concept over a newer one', async () => {
      getTrack.mockResolvedValue({ id: 'track-1', title: 'Song', concept: 'first idea', prompt: 'My words.', lyrics: '' });
      let answer;
      describeMusic.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      renderAt('/music/generate/description?trackId=track-1');
      const box = await findEnabledByLabelText(/music description/i);
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
      await waitFor(() => expect(answer).toBeTruthy());
      expect(box).toBeDisabled();

      fireEvent.click(screen.getByRole('tab', { name: 'Concept' }));
      const concept = screen.getByLabelText(/what do you want to hear/i);
      fireEvent.change(concept, { target: { value: 'second idea' } });
      fireEvent.blur(concept);
      await act(async () => { answer({ description: 'AI words.' }); });
      await waitFor(() => expect(updateTrack.mock.calls.at(-1)[1]).toHaveProperty('prompt', 'AI words.'));
      const stored = Object.assign({}, ...updateTrack.mock.calls.map(([, patch]) => patch));
      expect(stored).toMatchObject({ concept: 'second idea', prompt: 'AI words.' });
      fireEvent.click(screen.getByRole('tab', { name: 'Description' }));
      expect(await findEnabledByLabelText(/music description/i)).toHaveValue('AI words.');
    });

    // Uniquely catches the designer's instructions and policy clause staying
    // hidden after Describe (#11317).
    it('lists what Describe sent the AI under the description', async () => {
      describeMusic.mockResolvedValue({
        description: 'Lush pads.', llm: {},
        sentPrompt: 'policy\n\nbrief\n\nMUSICAL REFERENCE / VIBE:\nx',
        promptAdditions: [{ id: 'creative-latitude', label: 'Creative latitude (operator policy)', text: 'policy' }],
      });
      renderAt('/music/generate/concept');
      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      expect(await screen.findByRole('button', { name: '+ Creative latitude (operator policy)' })).toBeInTheDocument();
      expect(screen.getByText('Last sent to the AI')).toBeInTheDocument();
    });

    it('omits providerId and model in Auto mode', async () => {
      localStorage.removeItem('portos.defaultModel.browserPick');
      describeMusic.mockResolvedValue({ description: 'Lush pads.', llm: {} });
      renderAt('/music/generate/concept');
      expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));

      await waitFor(() => expect(describeMusic).toHaveBeenCalledWith({
        concept: 'x',
        guidance: undefined,
        template: undefined,
      }, { silent: true }));
    });

    it('keeps the user on the concept step when the call fails', async () => {
      describeMusic.mockRejectedValue(new Error('no provider'));
      renderAt('/music/generate/concept');
      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));

      await waitFor(() => expect(describeMusic).toHaveBeenCalled());
      expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/concept');
    });
  });

  describe('the lyrics step', () => {
    it('generates lyrics from the description without leaving the step', async () => {
      describeMusic.mockResolvedValue({ description: 'Lush pads over a broken beat.', llm: {} });
      generateLyrics.mockResolvedValue({ lyrics: '[verse]\nrain on the window', llm: {} });
      renderAt('/music/generate/concept');

      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'a rainy downtempo loop' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/description'));
      fireEvent.click(screen.getByRole('button', { name: /next: lyrics/i }));

      fireEvent.change(screen.getByLabelText(/lyric guidance/i), { target: { value: 'about leaving at dawn' } });
      fireEvent.click(screen.getByRole('button', { name: /generate lyrics/i }));

      await waitFor(() => expect(screen.getByLabelText('Lyrics', { selector: 'textarea' })).toHaveValue('[verse]\nrain on the window'));
      const lyricsField = screen.getByLabelText('Lyrics', { selector: 'textarea' });
      const guide = screen.getByText(/manual composition structure/i);
      expect(guide).toBeInTheDocument();
      expect(guide.closest('details')).not.toHaveAttribute('open');
      expect(lyricsField.compareDocumentPosition(guide)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      fireEvent.click(guide);
      expect(guide.closest('details')).toHaveAttribute('open');
      expect(generateLyrics).toHaveBeenCalledWith({
        description: 'Lush pads over a broken beat.',
        guidance: 'about leaving at dawn',
        template: undefined,
        providerId: 'provider-a',
        model: 'model-a',
      }, { silent: true });
      expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/lyrics');
    });

    it('lets the user continue without lyrics while leaving vocal intent for the render step', async () => {
      describeMusic.mockResolvedValue({ description: 'Lush pads over a broken beat.', llm: {} });
      renderAt('/music/generate/concept');

      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'a rainy downtempo loop' } });
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/description'));
      fireEvent.click(screen.getByRole('button', { name: /next: lyrics/i }));

      expect(screen.getByText(/enable instrumental only to prohibit wordless or background vocals/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /continue without lyrics/i }));

      const panel = await screen.findByTestId('gen-panel');
      expect(panel).toHaveAttribute('data-prompt', 'Lush pads over a broken beat.');
      expect(panel).toHaveAttribute('data-lyrics', '');
      expect(generateLyrics).not.toHaveBeenCalled();
    });
  });

  // A blocked localStorage (Safari private mode, disabled cookies) throws from
  // the accessor. The draft-id read happens in the component RENDER BODY, so
  // before #5689 that throw was a render-phase exception and the whole Music
  // Designer route unmounted — the user lost the page, not a preference.
  describe('blocked storage', () => {
    // `vi.stubGlobal`, not `vi.spyOn`: a method assigned onto jsdom's Storage
    // proxy is swallowed as a stored key, so a spy never installs and the test
    // would pass against the unguarded component it is meant to fail.
    afterEach(() => { vi.unstubAllGlobals(); });

    it('still renders the designer when every storage access throws', async () => {
      const boom = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
      vi.stubGlobal('localStorage', {
        getItem: boom, setItem: boom, removeItem: boom, clear: () => {},
      });

      renderAt('/music/generate');

      const editor = await findEnabledByLabelText(/what do you want to hear/i);
      expect(createTrack).not.toHaveBeenCalled();
      fireEvent.change(editor, { target: { value: 'x' } });
      await waitFor(() => expect(updateTrack).toHaveBeenCalledExactlyOnceWith('track-draft', { concept: 'x' }, { silent: true }));
      // The URL gains the draft id after the save resolves, not with the call.
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('trackId=track-draft'));
    });
  });

  describe('meta-prompt overrides', () => {
    it('sends a saved override as the template, and stops sending it once reset', async () => {
      getSettings.mockResolvedValue({ music: { designer: { describeTemplate: 'Be terse.' } } });
      describeMusic.mockResolvedValue({ description: 'Terse.', llm: {} });
      renderAt('/music/generate/concept');

      fireEvent.change(await findEnabledByLabelText(/what do you want to hear/i), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: /advanced — meta-prompts/i }));
      await waitFor(() => expect(screen.getByLabelText(/description instruction/i)).toHaveValue('Be terse.'));

      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      await waitFor(() => expect(describeMusic).toHaveBeenCalledWith(
        expect.objectContaining({ template: 'Be terse.' }),
        { silent: true },
      ));
      // The CALL landing is not the end of the round-trip: its result advances the
      // wizard to the description step. Stepping back before that lands means the
      // late navigation overwrites the step and the concept controls disappear.
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/generate/description'));

      // Reset clears the override so the server falls back to the shipped default.
      fireEvent.click(screen.getByRole('tab', { name: /concept/i }));
      fireEvent.click(screen.getAllByRole('button', { name: /reset to default/i })[0]);
      fireEvent.click(screen.getByRole('button', { name: /describe it/i }));
      await waitFor(() => expect(describeMusic).toHaveBeenLastCalledWith(
        expect.objectContaining({ template: undefined }),
        { silent: true },
      ));
    });
  });
});
