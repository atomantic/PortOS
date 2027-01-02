import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const listMusicLibrary = vi.hoisted(() => vi.fn());
const readFilmLine = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiFilm', async (original) => ({ ...await original(), readFilmLine }));
vi.mock('../../services/apiTracks', () => ({ listMusicLibrary, trackAudioUrl: (filename) => `/data/music/${filename}` }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../voice/VoicePicker', () => ({ default: () => null }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a> }));

const { default: FilmSoundtrackPanel } = await import('./FilmSoundtrackPanel.jsx');
const { formatDateTime } = await import('../../lib/formatters.js');
const { filmScript } = await import('../../lib/filmScript.js');
const { filmChecklist } = await import('../../lib/filmChecklist.js');

const track = { role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 0, gain: 1, muted: false };
const make = (extra = {}) => ({
  available: true, tracks: [track], voices: {}, uploading: false, rendering: false, busy: false, libraryEpoch: 0,
  patch: vi.fn(), remove: vi.fn(), bind: vi.fn(), upload: vi.fn(), setVoice: vi.fn(), renderVoices: vi.fn(), ...extra,
});
const ui = (soundtrack) => <FilmSoundtrackPanel soundtrack={soundtrack} missing={{}} />;

describe('FilmSoundtrackPanel (#24896)', () => {
  beforeEach(() => { listMusicLibrary.mockReset(); });

  it('locks every track edit while voice lines render', () => {
    render(ui(make({ rendering: true })));
    for (const name of ['Remove Score track', 'Score start in seconds', 'Score level', 'Mute Score', 'Score from audio library']) {
      expect(screen.getByLabelText(name)).toBeDisabled();
    }
    expect(screen.getByLabelText('Upload Score audio')).toBeDisabled();
  });

  const spoken = filmScript('[[SHOT a 5s]]\nADA\nHello.\n\nBEN\n(at +2s)\nWell?\n\n[[SHOT b 5s]]\nADA\nBye.\n').scenes;
  const openLines = (props) => {
    const view = render(<FilmSoundtrackPanel missing={{}} speakers={['ADA', 'BEN']} shots={spoken} {...props} />);
    fireEvent.click(screen.getByText('Lines', { selector: 'summary' }));
    return view;
  };

  it('speaks one bound voice line again by its place in the track, which has no recorded lines (#28659)', async () => {
    const lines = [{ shotId: 'a', speaker: 'ADA', text: 'Hello.' }, { shotId: 'b', speaker: 'ADA', text: 'Bye.' }];
    const soundtrack = make({ tracks: [{ ...track, role: 'dialogue', source: 'abc', lines }], voices: { ADA: 'piper:alpha', BEN: 'recorded:none' } });
    openLines({ soundtrack });
    fireEvent.click(await screen.findByRole('button', { name: 'Speak again: ADA, Bye.' }));
    expect(soundtrack.renderVoices).toHaveBeenCalledExactlyOnceWith(1);
    expect(screen.queryByRole('button', { name: 'Speak again: BEN, Well?' })).toBeNull();
  });

  it('shows when each line starts before anything is rendered and saves a typed start once, on leaving the field (#28660)', async () => {
    const onLineStart = vi.fn();
    const { rerender } = openLines({ soundtrack: make({ tracks: [] }), onLineStart });
    const ben = await screen.findByLabelText('Starts: BEN, Well?');
    expect([screen.getByLabelText('Starts: ADA, Hello.'), ben, screen.getByLabelText('Starts: ADA, Bye.')].map((field) => field.value)).toEqual(['0', '2', '0']);
    expect(screen.queryByRole('button', { name: /^Speak again/ })).toBeNull();
    // Its arrows would count in tenths from a `min`, such as 0.07 for a shot that starts at 8.33 s.
    expect(ben).not.toHaveAttribute('min');
    ben.focus();
    fireEvent.change(ben, { target: { value: '1' } });
    fireEvent.change(ben, { target: { value: '1.25' } });
    expect(onLineStart).not.toHaveBeenCalled();
    fireEvent.keyDown(ben, { key: 'Enter' });
    expect(onLineStart).toHaveBeenCalledExactlyOnceWith('a', 1, 1.25);
    rerender(<FilmSoundtrackPanel missing={{}} speakers={['ADA', 'BEN']} shots={spoken} soundtrack={make({ tracks: [] })} />);
    expect(ben).toBeDisabled();
  });

  it('says which voice comes from Casting and returns a film choice to it (#28662)', () => {
    const soundtrack = make({ tracks: [], voices: { BEN: 'piper:alpha' } });
    const castVoices = { ADA: { voice: 'studio:2.voice-a', fromCast: true, cast: { name: 'Ada', voice: 'studio:2.voice-a', studio: { voiceId: 'piper:beta' }, warning: null } },
      BEN: { voice: 'piper:alpha', fromCast: false, cast: { name: 'Ben', voice: 'piper:beta' } } };
    const { rerender } = render(<FilmSoundtrackPanel soundtrack={soundtrack} missing={{}} speakers={['ADA', 'BEN']} castVoices={castVoices} castStatus="ready" />);
    expect(screen.getAllByText('From Casting')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Render voice lines' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Use Casting voice for BEN' }));
    expect(soundtrack.setVoice).toHaveBeenCalledWith('BEN', '');
    rerender(<FilmSoundtrackPanel soundtrack={soundtrack} missing={{}} speakers={['ADA', 'BEN']} castStatus="error" />);
    expect(screen.getByText(/Casting voices could not be read/)).toBeTruthy();
  });

  it('speaks a catalog voice cue again and plays the new read (#28659)', async () => {
    const cue = { role: 'voiceover', id: 'v1', filename: 'read.wav', label: 'Hello.', offsetSec: 0, gain: 1, muted: false,
      generation: { provider: 'Local voice', model: 'piper:alpha', input: 'Hello.' } };
    const take = { filename: 'read-2.wav', label: 'Hello.' };
    readFilmLine.mockResolvedValueOnce(take);
    const soundtrack = make({ tracks: [cue], libraryChanged: vi.fn(), applyTake: vi.fn() });
    render(<FilmSoundtrackPanel soundtrack={soundtrack} missing={{}} workId="w1" />);
    fireEvent.click(screen.getByRole('button', { name: /^Speak Voiceover cue Hello\. again$/ }));
    await waitFor(() => expect(soundtrack.applyTake).toHaveBeenCalledWith(expect.objectContaining({ key: 'v1', sourceFilename: 'read.wav' }), take));
    expect(readFilmLine).toHaveBeenCalledWith('w1', { text: 'Hello.', voice: 'piper:alpha', again: true }, { silent: true });
  });

  it('warns the cue and the checklist when a spoken script line changes, and speaks the new one (#28664)', async () => {
    const shotsFor = (line) => filmScript(`[[SHOT a 4s]]\nADA\n${line}\n`).scenes;
    const dialogue = (shots, tracks) => filmChecklist({ scenes: shots }, { voiceStatus: 'unknown', tracks }).find((item) => item.id === 'dialogue');
    const applyTake = vi.fn(() => true);
    const base = { canAddCue: true, voices: { ADA: 'piper:alpha' }, libraryChanged: vi.fn(), applyTake };
    const panel = (tracks, shots) => <FilmSoundtrackPanel soundtrack={make({ ...base, tracks })} missing={{}} workId="w1" shots={shots} shotId="a" />;

    // Speak the shot's script line as a new cue.
    readFilmLine.mockResolvedValueOnce({ filename: 'read.wav', label: 'Hello.', durationSec: 2 });
    const { rerender } = render(panel([], shotsFor('Hello.')));
    fireEvent.change(screen.getByLabelText('Cue type'), { target: { value: 'voiceover' } });
    fireEvent.click(screen.getByText('New cue from another source'));
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'voice' } });
    fireEvent.click(screen.getByText('Speak line'));
    fireEvent.click(await screen.findByText('Add to soundtrack'));
    fireEvent.click(screen.getByText('Close'));
    const cue = { role: 'voiceover', id: 'v1', anchorShotId: 'a', offsetSec: 0, gain: 1, muted: false, ...applyTake.mock.calls[0][1] };

    rerender(panel([cue], shotsFor('Goodbye.')));
    expect(screen.getByText('The script line changed since this was spoken.')).toBeTruthy();
    const open = dialogue(shotsFor('Goodbye.'), [cue]);
    expect(open.done).toBe(false);
    expect(open.shots.map((shot) => shot.sceneId)).toEqual(['a']);
    fireEvent.click(screen.getByText('Speak the new line'));
    expect(screen.getByLabelText('Line to speak')).toHaveValue('Goodbye.');

    rerender(panel([cue], shotsFor('Hello.')));
    expect(screen.queryByText('The script line changed since this was spoken.')).toBeNull();
    expect(dialogue(shotsFor('Hello.'), [cue]).done).toBe(true);
  });

  it('refetches the audio library after an upload or render bumps the epoch', async () => {
    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'a.wav', title: 'A' }] });
    const { rerender } = render(ui(make()));
    const effects = () => screen.getByLabelText('Effects from audio library');
    fireEvent.focus(effects());
    await waitFor(() => expect(within(effects()).getByRole('option', { name: 'A' })).toBeTruthy());

    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'a.wav', title: 'A' }, { filename: 'b.wav', title: 'B' }] });
    rerender(ui(make({ libraryEpoch: 1 })));
    expect(within(effects()).queryByRole('option', { name: 'A' })).toBeNull();
    fireEvent.focus(effects());
    await waitFor(() => expect(within(effects()).getByRole('option', { name: 'B' })).toBeTruthy());
    expect(listMusicLibrary).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Score from audio library', ['score']],
    ['Cue from audio library at the start of the film', ['score']],
  ])('%s shows and saves the date of an unnamed file, never its id', async (label) => {
    const updatedAt = '2026-01-02T03:04:00.000Z';
    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'music-a.wav', label: 'music-a', updatedAt }] });
    const soundtrack = make({ tracks: [], canAddCue: true });
    render(ui(soundtrack));
    const select = screen.getByLabelText(label);
    fireEvent.focus(select);
    const name = `Audio from ${formatDateTime(updatedAt)}`;
    await waitFor(() => expect(within(select).getByRole('option', { name })).toBeTruthy());
    fireEvent.change(select, { target: { value: 'music-a.wav' } });
    expect(soundtrack.bind.mock.calls[0].slice(1, 3)).toEqual(['music-a.wav', name]);
  });

  describe('cues (#25002)', () => {
    const shots = [{ sceneId: 'a', startSec: 0, endSec: 3 }, { sceneId: 'b', startSec: 3, endSec: 8 }];
    const cue = { role: 'score', id: 'cue-1', filename: 'theme.wav', label: 'Theme', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'b' };
    const cueUi = (soundtrack, shotId = 'b', missing = {}) => <FilmSoundtrackPanel soundtrack={soundtrack} missing={missing} shots={shots} shotId={shotId} />;

    it('adds a cue from the audio library anchored to the open shot', async () => {
      listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'hit.wav', title: 'Hit' }] });
      const soundtrack = make({ tracks: [], canAddCue: true });
      render(cueUi(soundtrack));
      const select = screen.getByLabelText('Cue from audio library at shot b');
      fireEvent.focus(select);
      await waitFor(() => expect(within(select).getByRole('option', { name: 'Hit' })).toBeTruthy());
      fireEvent.change(screen.getByLabelText('Cue type'), { target: { value: 'effects' } });
      fireEvent.change(select, { target: { value: 'hit.wav' } });
      expect(soundtrack.bind).toHaveBeenCalledWith('effects', 'hit.wav', 'Hit', { anchorShotId: 'b' });
    });

    it('keeps the shot an open chooser or picker named when the playhead moves on (#28728)', async () => {
      listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'hit.wav', title: 'Hit' }] });
      const soundtrack = make({ tracks: [], canAddCue: true });
      const { rerender } = render(cueUi(soundtrack, 'b'));
      const select = screen.getByLabelText('Cue from audio library at shot b');
      fireEvent.pointerDown(select);
      await waitFor(() => expect(within(select).getByRole('option', { name: 'Hit' })).toBeTruthy());
      rerender(cueUi(soundtrack, 'a'));
      fireEvent.change(select, { target: { value: 'hit.wav' } });
      expect(soundtrack.bind).toHaveBeenCalledWith('score', 'hit.wav', 'Hit', { anchorShotId: 'b' });

      fireEvent.click(screen.getByRole('button', { name: 'New cue from another source' }));
      expect(screen.getByRole('region', { name: /new score cue at shot a/ })).toBeTruthy();
      rerender(cueUi(soundtrack, 'b'));
      expect(screen.getByRole('region', { name: /new score cue at shot a/ })).toBeTruthy();
    });

    it('lists a cue under its shot with its own start, length and remove, keyed by id', () => {
      const soundtrack = make({ tracks: [cue], canAddCue: true });
      render(cueUi(soundtrack));
      expect(screen.getByRole('heading', { name: 'Shot b' })).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Remove Score cue Theme track'));
      expect(soundtrack.remove).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
      expect(soundtrack.remove).not.toHaveBeenCalled();
      fireEvent.click(screen.getByLabelText('Remove Score cue Theme track'));
      fireEvent.click(screen.getByLabelText('Confirm remove Score cue Theme track'));
      expect(soundtrack.remove).toHaveBeenCalledWith('cue-1');
      expect(screen.getByLabelText('Score cue Theme length in seconds')).toBeTruthy();
      expect(screen.queryByLabelText('Upload Score cue Theme audio')).toBeNull();
      // The film-wide Score row is still empty: the cue does not fill it.
      expect(screen.queryByLabelText('Remove Score track')).toBeNull();
    });

    it('flags a cue whose anchor shot left the script and refuses new cues past the cap', () => {
      const gone = { ...cue, anchorShotId: 'gone', anchorAtSec: 4 };
      render(cueUi(make({ tracks: [gone], canAddCue: false })));
      expect(screen.getByText(/Anchor missing: shot gone/)).toBeTruthy();
      expect(screen.getByLabelText('Cue type')).toBeDisabled();
      expect(screen.getByLabelText('Cue from audio library at shot b')).toBeDisabled();
    });
  });
});
