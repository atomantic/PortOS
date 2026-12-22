// Trying another source for a soundtrack cue (#25167), from the Film page through save and reload, with fake media and voices.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { readFilmLine, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { createTrack, listMusicLibrary, uploadMusicLibraryFile } from '../services/apiTracks.js';

const studio = vi.hoisted(() => ({ props: null }));
vi.mock('../components/music/CodePanel', () => ({ default: (props) => { studio.props = props; return <p>Code studio: {props.initialLanguage}</p>; } }));
vi.mock('../components/models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => null }));
vi.mock('../hooks/useDefaultModel', () => ({ default: () => null, defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }) }));

const score = { role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 1, gain: 0.8, muted: false };
const scratch = { role: 'voiceover', id: 'line-1', filename: 'scratch.wav', label: 'Scratch', origin: 'microphone', durationSec: 3,
  offsetSec: 0.5, gain: 0.6, muted: false, anchorShotId: 'pier', anchorAtSec: 0, endSec: 2.5 };
let stored;
const audio = (key) => document.querySelector(`audio[data-soundtrack="${key}"]`);
const openSoundtrack = async (tracks) => {
  if (tracks) stored = { revision: 'r0', tracks };
  getWritersRoomWork.mockImplementation(async () => ({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'hash', soundtrack: structuredClone(stored) }] }));
  open('/film/example/shot/pier');
  await screen.findAllByText('A boat drifts.');
  fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
  // The Voice lines pickers load the voice catalog when the panel opens.
  await screen.findAllByRole('option', { name: 'alpha' });
};
const chooser = (name) => within(screen.getByRole('region', { name: `Audio source for ${name}` }));
const pick = (view, source) => fireEvent.change(view.getByLabelText('Source'), { target: { value: source } });
const measured = (view, duration) => {
  const player = view.getByLabelText('Review take');
  Object.defineProperty(player, 'duration', { configurable: true, value: duration });
  fireEvent.loadedMetadata(player);
};

beforeEach(() => {
  for (const mock of [saveWritersRoomSoundtrack, readFilmLine, uploadMusicLibraryFile, createTrack, listMusicLibrary]) mock.mockReset();
  studio.props = null;
  let revision = 0;
  saveWritersRoomSoundtrack.mockImplementation(async (_work, _draft, { tracks, voices }) => {
    revision += 1;
    stored = { revision: `r${revision}`, tracks: structuredClone(tracks), ...(voices ? { voices } : {}) };
    return stored;
  });
});

describe('Film audio sources (#25167)', () => {
  it('compares a scratch read with a generated one and restores the scratch after reload', async () => {
    await openSoundtrack([score, scratch]);
    fireEvent.click(screen.getByRole('button', { name: 'Try another source for Voiceover cue Scratch' }));
    const view = chooser('Voiceover cue Scratch');
    pick(view, 'voice');
    expect(view.getByLabelText('Line to speak')).toHaveValue('My return.');
    expect(readFilmLine).not.toHaveBeenCalled();
    await view.findByRole('option', { name: 'alpha' });
    fireEvent.change(view.getByRole('combobox', { name: 'Voice' }), { target: { value: 'piper:alpha' } });
    const pending = Promise.withResolvers();
    readFilmLine.mockReturnValueOnce(pending.promise);
    const speak = view.getByRole('button', { name: 'Speak line' });
    fireEvent.click(speak);
    fireEvent.click(speak);
    expect(readFilmLine).toHaveBeenCalledTimes(1);
    const read = { filename: 'read.wav', label: 'My return.', origin: 'generated', durationSec: 1.25,
      generation: { provider: 'Local voice', model: 'piper:alpha', input: 'My return.' } };
    pending.resolve(read);
    expect(await view.findByText(/shorter than the 2.5 s set for this cue/)).toBeInTheDocument();
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();

    fireEvent.click(view.getByRole('button', { name: 'Use this take' }));
    await waitFor(() => expect(stored.tracks[1].filename).toBe('read.wav'));
    const { label, filename, origin, durationSec, ...place } = scratch;
    expect(stored.tracks).toEqual([score, { ...place, ...read, endSec: 1.25, fullEndSec: 2.5, takes: [{ label, filename, origin, durationSec }] }]);

    cleanup();
    await openSoundtrack();
    fireEvent.click(await screen.findByRole('button', { name: 'Use this take: Scratch' }));
    await waitFor(() => expect(stored.tracks[1].filename).toBe('scratch.wav'));
    expect(stored.tracks).toEqual([score, { ...scratch, takes: [read] }]);
  });

  it('keeps the current audio when a voice fails or its result arrives after another source was opened', async () => {
    await openSoundtrack([score, scratch]);
    fireEvent.click(screen.getByRole('button', { name: 'Try another source for Voiceover cue Scratch' }));
    const view = chooser('Voiceover cue Scratch');
    pick(view, 'voice');
    await view.findByRole('option', { name: 'alpha' });
    fireEvent.change(view.getByRole('combobox', { name: 'Voice' }), { target: { value: 'piper:alpha' } });
    readFilmLine.mockRejectedValueOnce(new Error('Voice engine stopped'));
    fireEvent.click(view.getByRole('button', { name: 'Speak line' }));
    expect(await view.findByText('Voice engine stopped')).toBeInTheDocument();
    const late = Promise.withResolvers();
    readFilmLine.mockReturnValueOnce(late.promise);
    fireEvent.click(view.getByRole('button', { name: 'Speak line' }));
    pick(view, 'library');
    await act(async () => late.resolve({ filename: 'late.wav', label: 'Late', durationSec: 1 }));
    expect(view.queryByRole('group', { name: /Review take/ })).toBeNull();
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
  });

  it('imports a score alternative, auditions it in place without saving, and leaves the score alone when it is only kept', async () => {
    await openSoundtrack([score]);
    fireEvent.click(screen.getByRole('button', { name: 'Try another source for Score' }));
    const view = chooser('Score');
    pick(view, 'file');
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'other.wav' });
    fireEvent.change(view.getByLabelText('Choose file for Score'), { target: { files: [new File(['x'], `${'Other'.repeat(50)}.wav`, { type: 'audio/wav' })] } });
    await view.findByRole('group', { name: 'Review take for Score' });
    // A length conflict must be known before the take can replace the current one.
    expect(view.getByRole('button', { name: 'Use this take' })).toBeDisabled();
    measured(view, 9);
    fireEvent.click(view.getByRole('button', { name: 'Audition with picture and mix' }));
    expect(audio('score')).toHaveAttribute('src', '/data/music/other.wav');
    fireEvent.click(view.getByRole('button', { name: 'Stop audition' }));
    expect(audio('score')).toHaveAttribute('src', '/data/music/score.wav');
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Keep as alternative' }));
    await waitFor(() => expect(stored.tracks).toEqual([{ ...score, takes: [{ filename: 'other.wav', label: 'Other'.repeat(40), origin: 'file', durationSec: 9 }] }]));
    expect(audio('score')).toHaveAttribute('src', '/data/music/score.wav');
  });

  it.each([['synth', 'PortOS Synth'], ['supercollider', 'SuperCollider']])('places a %s bounce as an effect without running the patch on open', async (language, name) => {
    await openSoundtrack([]);
    fireEvent.change(screen.getByLabelText('Cue type'), { target: { value: 'effects' } });
    fireEvent.click(screen.getByRole('button', { name: 'New cue from another source' }));
    const view = chooser('new effects cue at shot pier');
    pick(view, language);
    expect(studio.props).toBeNull();
    fireEvent.click(view.getByRole('button', { name: `Open ${name}` }));
    expect(await screen.findByText(`Code studio: ${language}`)).toBeInTheDocument();
    expect(createTrack).not.toHaveBeenCalled();
    createTrack.mockResolvedValueOnce({ id: 'track-1' });
    expect(await studio.props.resolveTrackId()).toBe('track-1');
    act(() => studio.props.onRendered({ audioFilename: 'bounce.wav', title: 'Gull', durationSec: 4 }));
    await view.findByRole('group', { name: 'Review take for new effects cue at shot pier' });
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Add to soundtrack' }));
    await waitFor(() => expect(stored.tracks).toEqual([{ role: 'effects', id: expect.any(String), filename: 'bounce.wav', label: 'Gull',
      origin: language, durationSec: 4, offsetSec: 0, gain: 1, muted: false, anchorShotId: 'pier', anchorAtSec: 0 }]));
  });

  describe('microphone', () => {
    const release = vi.fn();
    const stub = (getUserMedia) => {
      vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } });
      vi.stubGlobal('MediaRecorder', function Recorder() {
        this.state = 'inactive';
        this.start = () => { this.state = 'recording'; };
        this.stop = () => {
          this.state = 'inactive';
          this.ondataavailable({ data: new Blob(['audio']) });
          queueMicrotask(() => this.onstop());
        };
      });
      vi.stubGlobal('OfflineAudioContext', function Decoder() {
        this.decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 48000, length: 2, duration: 2, getChannelData: () => [0, 0.5] });
      });
    };
    const start = async () => {
      await openSoundtrack([score, scratch]);
      fireEvent.click(screen.getByRole('button', { name: 'Try another source for Voiceover cue Scratch' }));
      fireEvent.click(chooser('Voiceover cue Scratch').getByRole('button', { name: /^Record from/ }));
    };

    it('leaves the cue alone when the microphone is denied', async () => {
      stub(async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); });
      try {
        await start();
        expect(await screen.findByText(/Allow microphone access/)).toBeInTheDocument();
        expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
      } finally { vi.unstubAllGlobals(); }
    });

    it('records from the cue, lets the take be redone, and applies it through a failed upload', async () => {
      stub(async () => ({ getTracks: () => [{ stop: release }] }));
      try {
        await start();
        const stop = async () => fireEvent.click(await screen.findByRole('button', { name: 'Stop recording' }));
        await stop();
        expect(await screen.findByText(/This take is 2 s, shorter than the 2.5 s/)).toBeInTheDocument();
        expect(release).toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Record again' }));
        await stop();
        fireEvent.change(await screen.findByLabelText('Take for Voiceover cue Scratch'), { target: { value: 'Second go' } });
        uploadMusicLibraryFile.mockRejectedValueOnce(new Error('Disk full')).mockResolvedValueOnce({ filename: 'second.wav' });
        fireEvent.click(screen.getByRole('button', { name: 'Use this take' }));
        expect(await screen.findByText(/The current audio is unchanged/)).toBeInTheDocument();
        expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Use this take' }));
        await waitFor(() => expect(stored.tracks[1]).toMatchObject({ id: 'line-1', filename: 'second.wav', label: 'Second go', origin: 'microphone',
          offsetSec: 0.5, gain: 0.6, endSec: 2, takes: [{ filename: 'scratch.wav' }] }));
        expect(stored.tracks[0]).toEqual(score);
      } finally { vi.unstubAllGlobals(); }
    });
  });
});
