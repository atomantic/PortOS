import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  cabinLine, draft, errorAlert, muteScore, openFilm, openPanel, openSoundtrack, panel, renderVoicesButton, savedWork, saveScriptButton,
  slotsSaved, soundtrackAudio, staleVoiceLines, timeline,
} from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomSoundtrack, renderFilmVoiceLines } from '../services/apiFilm.js';
import { uploadMusicLibraryFile } from '../services/apiTracks.js';
import { filmScript, filmVoiceSource } from '../lib/filmScript.js';

describe('Film soundtrack', () => {
  const track = (role, filename, offsetSec = 0) => ({ role, filename, label: filename, offsetSec, gain: 1, muted: false });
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
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks: next }) => ({ revision: 'r2', tracks: next }));
    await openFilm(savedWork({ soundtrack: { revision: 'r1', tracks } }));
    expect(soundtrackAudio('score')).toHaveAttribute('src', '/data/music/score.wav');
    loaded(soundtrackAudio('score'), 240);
    loaded(soundtrackAudio('effects'), 240);
    loaded(soundtrackAudio('dialogue'), 1);

    const lanes = timeline();
    fireEvent.click(lanes.getByRole('button', { name: /Open shot cabin/ }));
    await waitFor(cabinLine);
    expect(soundtrackAudio('score').currentTime).toBe(4);
    expect(soundtrackAudio('effects').currentTime).toBe(2);
    expect(soundtrackAudio('dialogue').currentTime).toBe(1);
    expect(lanes.getByText('/ 0:10.00')).toBeInTheDocument();

    openPanel('soundtrack');
    fireEvent.click(muteScore());
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledWith('example', 'one', {
      tracks: [{ ...tracks[0], muted: true }, tracks[1], tracks[2]], baseRevision: 'r1',
    }, { silent: true }));
    expect(soundtrackAudio('score').muted).toBe(true);
    expect(soundtrackAudio('effects').muted).toBe(false);
    const solo = lanes.getByRole('button', { name: 'Solo score.wav' });
    fireEvent.click(solo);
    expect(soundtrackAudio('score').muted).toBe(false);
    expect(soundtrackAudio('effects').muted).toBe(true);
    fireEvent.click(solo);
    expect(soundtrackAudio('score').muted).toBe(true);
    expect(soundtrackAudio('effects').muted).toBe(false);
    expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);

    fireEvent.error(soundtrackAudio('effects'));
    expect(errorAlert()).toHaveTextContent('Effects audio is missing');
    expect(screen.queryByText(/Playback failed/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Dialogue level')).toHaveValue('1');
  });

  describe('failed saves', () => {
    const stored = [track('score', 'score.wav')];
    const openStored = async () => {
      await openSoundtrack(savedWork({ soundtrack: { revision: 'r1', tracks: stored } }));
    };

    it('keeps the edit visible after a server error and saves it on Retry', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Disk full'), { status: 500 }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r2', tracks }));
      await openStored();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(muteScore());
      expect(await screen.findByText(/Not saved: Disk full/)).toBeInTheDocument();
      expect(muteScore()).toBeChecked();
      expect(getWritersRoomWork.mock.calls).toHaveLength(reads);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(2));
      expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
        tracks: [{ ...stored[0], muted: true }], baseRevision: 'r1',
      }, { silent: true });
      await waitFor(() => expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument());
      expect(muteScore()).toBeChecked();
    });

    it('reloads the draft and drops the edit when the save is refused as stale', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Changed elsewhere'), { status: 409 }));
      await openStored();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(muteScore());
      await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(muteScore()).not.toBeChecked());
      expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
    });

    it('sends edits made during a save next, in order, with the revision the previous save returned', async () => {
      let release;
      saveWritersRoomSoundtrack.mockImplementationOnce((_id, _draftId, { tracks }) => new Promise((resolve) => { release = () => resolve({ revision: 'r2', tracks }); }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r3', tracks }));
      await openStored();
      fireEvent.click(muteScore());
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
    uploadMusicLibraryFile.mockResolvedValue({ filename: 'music-1.wav' });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r1', tracks }));
    await openFilm(savedWork());
    openPanel('soundtrack');
    const file = new File(['x'], 'theme.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Upload Master audio'), { target: { files: [file] } });
    expect(await panel('soundtrack').findByText('theme.wav')).toBeInTheDocument();
    const lanes = timeline();
    expect(lanes.getByRole('group', { name: 'Audio layer: theme.wav' })).toBeInTheDocument();
    expect(lanes.getByRole('button', { name: 'Solo theme.wav' })).toBeEnabled();
    expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [track('master', 'music-1.wav')].map(item => ({ ...item, label: 'theme.wav', origin: 'file' })), baseRevision: null,
    }, { silent: true });
    expect(screen.queryByLabelText('Upload Score audio')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Upload Dialogue audio')).toBeInTheDocument();
  });
});

describe('Film voice lines', () => {
  it('saves a voice per speaker, names a voice that cannot speak and binds the rendered lines as Dialogue', async () => {
    getWritersRoomWork.mockResolvedValue(savedWork({ contentHash: 'c'.repeat(64) }));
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
    await openFilm();
    openPanel('soundtrack');
    const renderButton = renderVoicesButton();
    expect(renderButton).toBeDisabled();
    expect(screen.getByText('Choose a voice for ME, CAPTAIN.')).toBeInTheDocument();

    await screen.findAllByRole('option', { name: 'alpha' });
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices: { ME: 'piper:alpha' }, baseRevision: null,
    }, { silent: true }));
    await slotsSaved();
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
    expect(soundtrackAudio('dialogue')).toHaveAttribute('src', '/data/music/film-dialogue-1.wav');
  });
});

describe('Film recorded voices (#28663)', () => {
  it('marks a speaker as recorded, so only the others need a voice, and offers subtitles before any render', async () => {
    getWritersRoomWork.mockResolvedValue(savedWork({ contentHash: 'c'.repeat(64) }));
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices }) => ({ revision: 'r1', tracks, voices }));
    await openSoundtrack();
    fireEvent.click(screen.getByLabelText("Recorded, don't speak ME"));
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices: { ME: 'recorded:none' }, baseRevision: null,
    }, { silent: true }));
    expect(screen.getByText('Choose a voice for CAPTAIN.')).toBeInTheDocument();
    expect(screen.queryByLabelText('ME')).not.toBeInTheDocument();
    openPanel('shots');
    expect(panel('shots').getByRole('button', { name: 'Subtitles (.srt)' })).toBeEnabled();
    expect(panel('shots').getByText(/lines are timed from their shot/)).toBeInTheDocument();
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
    getWritersRoomWork.mockResolvedValue(savedWork({
      contentHash: 'c'.repeat(64), soundtrack: { revision: 'r1', voices, tracks: [track(source)] },
    }));
    await openSoundtrack();
  };

  it('warns once a spoken line changes, and shows nothing for a track without a signature', async () => {
    await openWith((source) => dialogue({ source, lines }));
    expect(staleVoiceLines()).not.toBeInTheDocument();
    cleanup();
    await openWith(() => dialogue({ lines }));
    expect(staleVoiceLines()).not.toBeInTheDocument();
    cleanup();
    await openWith((source) => dialogue({ source: `${source.slice(1)}0`, lines }));
    expect(staleVoiceLines()).toBeInTheDocument();
  });

  it('lengthens an overrunning shot and saves the script', async () => {
    getWritersRoomWork.mockResolvedValue(savedWork({ contentHash: 'c'.repeat(64) }));
    renderFilmVoiceLines.mockResolvedValueOnce({
      soundtrack: { revision: 'r2', voices, tracks: [dialogue({})] }, filename: 'film-dialogue-1.wav', lineCount: 2,
      overruns: [{ sceneId: 'pier', overSec: 1.2 }],
    });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices: saved }) => ({ revision: 'r1', tracks, voices: saved }));
    await openSoundtrack();
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    fireEvent.change(screen.getByLabelText('CAPTAIN'), { target: { value: 'piper:beta' } });
    await waitFor(() => expect(renderVoicesButton()).toBeEnabled());
    fireEvent.click(renderVoicesButton());
    const lengthen = await screen.findByRole('button', { name: 'Lengthen shot by 1.2 s' });
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    const lengthened = draft.activeDraftBody.replace('[[SHOT pier 4s | Long lens.]]', '[[SHOT pier 5.2s | Long lens.]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...draft, activeDraftBody: lengthened });
    fireEvent.click(lengthen);
    expect(screen.queryByRole('button', { name: 'Lengthen shot by 1.2 s' })).not.toBeInTheDocument();
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', lengthened, expect.anything()));
    await waitFor(() => expect(saveScriptButton()).not.toBeInTheDocument());
  });
});

