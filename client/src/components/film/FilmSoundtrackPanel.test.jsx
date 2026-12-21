import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const listMusicLibrary = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiTracks', () => ({ listMusicLibrary }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../voice/VoicePicker', () => ({ default: () => null }));
vi.mock('../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a> }));

const { default: FilmSoundtrackPanel } = await import('./FilmSoundtrackPanel.jsx');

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
});
