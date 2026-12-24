import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const listMusicLibrary = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiTracks', () => ({ listMusicLibrary }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../voice/VoicePicker', () => ({ default: () => null }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a> }));

const { default: FilmSoundtrackPanel } = await import('./FilmSoundtrackPanel.jsx');
const { formatDateTime } = await import('../../lib/formatters.js');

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
