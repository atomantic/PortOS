import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomSoundtrack, renderFilmVoiceLines } from '../services/apiFilm.js';
import { uploadMusicLibraryFile } from '../services/apiTracks.js';
import { filmScript, filmVoiceSource } from '../lib/filmScript.js';

describe('Film soundtrack', () => {
  const track = (role, filename, offsetSec = 0) => ({ role, filename, label: filename, offsetSec, gain: 1, muted: false });
  const audio = role => document.querySelector(`audio[data-soundtrack="${role}"]`);
  const loaded = (element, duration) => {
    Object.defineProperties(element, {
      readyState: { configurable: true, value: 1 },
      duration: { configurable: true, value: duration },
    });
    element.pause = vi.fn();
    fireEvent.loadedMetadata(element);
  };

  it('plays saved tracks on the picture clock, mixes each alone and reports a missing one', async () => {
    const tracks = [track('score', 'score.wav'), track('effects', 'effects.wav', 2), track('dialogue', 'dialogue.wav')];
    getWritersRoomWork.mockResolvedValue({
      ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', soundtrack: { revision: 'r1', tracks } }],
    });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks: next }) => ({ revision: 'r2', tracks: next }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    expect(audio('score')).toHaveAttribute('src', '/data/music/score.wav');
    loaded(audio('score'), 240);
    loaded(audio('effects'), 240);
    loaded(audio('dialogue'), 1);

    const timeline = within(screen.getByRole('region', { name: 'Timeline' }));
    fireEvent.click(timeline.getByRole('button', { name: /Open shot cabin/ }));
    await screen.findByText('Come in.', { selector: 'blockquote' });
    expect(audio('score').currentTime).toBe(4);
    expect(audio('effects').currentTime).toBe(2);
    expect(audio('dialogue').currentTime).toBe(1);
    expect(timeline.getByText('/ 0:10.00')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    fireEvent.click(screen.getByLabelText('Mute Score'));
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledWith('example', 'one', {
      tracks: [{ ...tracks[0], muted: true }, tracks[1], tracks[2]], baseRevision: 'r1',
    }, { silent: true }));
    expect(audio('score').muted).toBe(true);
    expect(audio('effects').muted).toBe(false);
    const solo = timeline.getByRole('button', { name: 'Solo score.wav' });
    fireEvent.click(solo);
    expect(audio('score').muted).toBe(false);
    expect(audio('effects').muted).toBe(true);
    fireEvent.click(solo);
    expect(audio('score').muted).toBe(true);
    expect(audio('effects').muted).toBe(false);
    expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);

    fireEvent.error(audio('effects'));
    expect(screen.getByRole('alert')).toHaveTextContent('Effects audio is missing');
    expect(screen.queryByText(/Playback failed/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Dialogue level')).toHaveValue('1');
  });

  describe('failed saves', () => {
    const stored = [track('score', 'score.wav')];
    const openSoundtrack = async () => {
      getWritersRoomWork.mockResolvedValue({
        ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', soundtrack: { revision: 'r1', tracks: stored } }],
      });
      open('/film/example');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
      // The Voice lines pickers load the voice catalog when the panel opens.
      await screen.findAllByRole('option', { name: 'alpha' });
    };

    it('keeps the edit visible after a server error and saves it on Retry', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Disk full'), { status: 500 }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r2', tracks }));
      await openSoundtrack();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(screen.getByLabelText('Mute Score'));
      expect(await screen.findByText(/Not saved: Disk full/)).toBeInTheDocument();
      expect(screen.getByLabelText('Mute Score')).toBeChecked();
      expect(getWritersRoomWork.mock.calls).toHaveLength(reads);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(2));
      expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
        tracks: [{ ...stored[0], muted: true }], baseRevision: 'r1',
      }, { silent: true });
      await waitFor(() => expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument());
      expect(screen.getByLabelText('Mute Score')).toBeChecked();
    });

    it('reloads the draft and drops the edit when the save is refused as stale', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Changed elsewhere'), { status: 409 }));
      await openSoundtrack();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(screen.getByLabelText('Mute Score'));
      await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(screen.getByLabelText('Mute Score')).not.toBeChecked());
      expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
    });

    it('sends edits made during a save next, in order, with the revision the previous save returned', async () => {
      let release;
      saveWritersRoomSoundtrack.mockImplementationOnce((_id, _draftId, { tracks }) => new Promise((resolve) => { release = () => resolve({ revision: 'r2', tracks }); }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r3', tracks }));
      await openSoundtrack();
      fireEvent.click(screen.getByLabelText('Mute Score'));
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1));
      const level = screen.getByLabelText('Score level');
      fireEvent.change(level, { target: { value: '0.5' } });
      expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);
      fireEvent.pointerUp(level);
      expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);
      release();
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(2));
      expect(saveWritersRoomSoundtrack.mock.calls[1][2]).toEqual({
        tracks: [{ ...stored[0], muted: true, gain: 0.5 }], baseRevision: 'r2',
      });
    });
  });

  it('imports a local file and binds it to the active draft version', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    uploadMusicLibraryFile.mockResolvedValue({ filename: 'music-1.wav' });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r1', tracks }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    const file = new File(['x'], 'theme.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Upload Master audio'), { target: { files: [file] } });
    const panel = within(screen.getByRole('tabpanel', { name: /Soundtrack/ }));
    expect(await panel.findByText('theme.wav')).toBeInTheDocument();
    const timeline = within(screen.getByRole('region', { name: 'Timeline' }));
    expect(timeline.getByRole('group', { name: 'Audio layer: theme.wav' })).toBeInTheDocument();
    expect(timeline.getByRole('button', { name: 'Solo theme.wav' })).toBeEnabled();
    expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [track('master', 'music-1.wav')].map(item => ({ ...item, label: 'theme.wav', origin: 'file' })), baseRevision: null,
    }, { silent: true });
    expect(screen.queryByLabelText('Upload Score audio')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Upload Dialogue audio')).toBeInTheDocument();
  });
});

describe('Film voice lines', () => {
  it('saves a voice per speaker, names a voice that cannot speak and binds the rendered lines as Dialogue', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'c'.repeat(64) }] });
    let revision = 0;
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices }) => ({ revision: `r${++revision}`, tracks, ...(voices ? { voices } : {}) }));
    const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
    renderFilmVoiceLines.mockRejectedValueOnce(Object.assign(new Error('The voice for CAPTAIN is not installed. Install it in Settings → Voice or choose another voice.'), {
      status: 422, code: 'FILM_VOICE_UNAVAILABLE', context: { speakers: ['CAPTAIN'] },
    }));
    renderFilmVoiceLines.mockResolvedValueOnce({
      soundtrack: { revision: 'r3', voices, tracks: [{ role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false }] },
      filename: 'film-dialogue-1.wav', lineCount: 2, overruns: [{ sceneId: 'pier', overSec: 1.4 }],
    });
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    const renderButton = screen.getByRole('button', { name: 'Render voice lines' });
    expect(renderButton).toBeDisabled();
    expect(screen.getByText('Choose a voice for ME, CAPTAIN.')).toBeInTheDocument();

    await screen.findAllByRole('option', { name: 'alpha' });
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices: { ME: 'piper:alpha' }, baseRevision: null,
    }, { silent: true }));
    fireEvent.change(screen.getByLabelText('CAPTAIN'), { target: { value: 'piper:beta' } });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices, baseRevision: 'r1',
    }, { silent: true }));
    await waitFor(() => expect(renderButton).toBeEnabled());

    fireEvent.click(renderButton);
    const refusal = await screen.findByText(/The voice for CAPTAIN is not installed/);
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(within(refusal).getByRole('link', { name: 'Open Settings → Voice' })).toHaveAttribute('href', '/settings/voice');
    expect(renderFilmVoiceLines).toHaveBeenLastCalledWith('example', 'one', { contentHash: 'c'.repeat(64), baseRevision: 'r2' }, { silent: true });

    fireEvent.click(renderButton);
    expect(await screen.findByText('Bound 2 lines as the Dialogue track.')).toBeInTheDocument();
    expect(screen.getByText('Shot pier: lines run 1.4 s over')).toBeInTheDocument();
    expect(screen.getByText('Voice lines', { selector: 'p' })).toBeInTheDocument();
    expect(document.querySelector('audio[data-soundtrack="dialogue"]')).toHaveAttribute('src', '/data/music/film-dialogue-1.wav');
  });
});

describe('Film Dialogue track follow-ups', () => {
  const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
  const lines = [
    { shotId: 'pier', speaker: 'ME', text: 'My return.', startSec: 0, durationSec: 1.5 },
    { shotId: 'cabin', speaker: 'CAPTAIN', text: 'Come in.', startSec: 4, durationSec: 1 },
  ];
  const dialogue = (extra) => ({ role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false, ...extra });
  const openWith = async (track) => {
    const source = filmVoiceSource(filmScript(draft.activeDraftBody).scenes, voices);
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{
      id: 'one', contentHash: 'c'.repeat(64), soundtrack: { revision: 'r1', voices, tracks: [track(source)] },
    }] });
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    await screen.findAllByRole('option', { name: 'alpha' });
  };

  it('warns once a spoken line changes, and shows nothing for a track without a signature', async () => {
    await openWith((source) => dialogue({ source, lines }));
    expect(screen.queryByText(/Voice lines are out of date/)).not.toBeInTheDocument();
    cleanup();
    await openWith(() => dialogue({ lines }));
    expect(screen.queryByText(/Voice lines are out of date/)).not.toBeInTheDocument();
    cleanup();
    await openWith((source) => dialogue({ source: `${source.slice(1)}0`, lines }));
    expect(screen.getByText(/Voice lines are out of date/)).toBeInTheDocument();
  });

  it('lengthens an overrunning shot in the unsaved script only', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'c'.repeat(64) }] });
    renderFilmVoiceLines.mockResolvedValueOnce({
      soundtrack: { revision: 'r2', voices, tracks: [dialogue({})] }, filename: 'film-dialogue-1.wav', lineCount: 2,
      overruns: [{ sceneId: 'pier', overSec: 1.2 }],
    });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices: saved }) => ({ revision: 'r1', tracks, voices: saved }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    await screen.findAllByRole('option', { name: 'alpha' });
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    fireEvent.change(screen.getByLabelText('CAPTAIN'), { target: { value: 'piper:beta' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render voice lines' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Render voice lines' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lengthen shot by 1.2 s' }));
    expect(screen.queryByRole('button', { name: 'Lengthen shot by 1.2 s' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save script' })).toBeEnabled();
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    const lengthened = draft.activeDraftBody.replace('[[SHOT pier 4s | Long lens.]]', '[[SHOT pier 5.2s | Long lens.]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...draft, activeDraftBody: lengthened });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', lengthened, expect.anything()));
  });
});

