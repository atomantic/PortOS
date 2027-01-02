// Trying another source for a soundtrack cue (#25167), from the Film page through save and reload, with fake media and voices.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  audioChooser, findVoices, keepAlternativeButton, openSoundtrack, openSources, savedWork, soundtrackAudio, speakButton,
  takeUseButton, timeline,
} from '../test/filmPageMocks.jsx';
import { formatDateTime } from '../lib/formatters.js';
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
const load = async (tracks) => {
  if (tracks) stored = { revision: 'r0', tracks };
  getWritersRoomWork.mockImplementation(async () => savedWork({ contentHash: 'hash', soundtrack: structuredClone(stored) }));
  await openSoundtrack(undefined, '/film/example/shot/pier');
};
const openScratch = () => openSources('Voiceover cue Scratch');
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
  it('directs a line independently from its script and hands its unbound take to Video Gen', async () => {
    await load([score, scratch]);
    const view = openScratch();
    pick(view, 'voice');
    fireEvent.change(view.getByLabelText('Performance'), { target: { value: 'auk' } });
    expect(speakButton(view)).toBeDisabled();
    fireEvent.change(view.getByLabelText('Voice direction'), { target: { value: 'Low alto' } });
    fireEvent.change(view.getByLabelText('Acting direction'), { target: { value: 'Sound relieved' } });
    fireEvent.click(view.getByRole('button', { name: 'Vary' }));
    await waitFor(() => expect(speakButton(view)).toBeEnabled());
    readFilmLine.mockResolvedValueOnce({ filename: 'test voice.wav', label: 'Read', durationSec: 2, origin: 'generated' });
    fireEvent.click(speakButton(view));
    const link = await view.findByRole('link', { name: 'Animate from voice' });
    expect(readFilmLine).toHaveBeenCalledWith(expect.anything(), { text: 'My return.', engine: 'auk', seed: 43,
      instructions: 'Low alto', direction: 'Sound relieved' }, { silent: true, signal: expect.any(AbortSignal) });
    const params = new URL(link.href).searchParams;
    expect(params.get('audioFilename')).toBe('test voice.wav');
    expect(params.get('mode')).toBe('a2v');
    expect(params.get('sourceImageFile')).toBe('pier.png');
    // The whole shot, filed on it, with silence until the cue starts.
    expect(Object.fromEntries(params)).toMatchObject({ film: 'example', filmDraft: 'one', filmShot: 'pier', shotSec: '4', audioLeadSec: '0.5' });
    expect(Number(params.get('width'))).toBeGreaterThan(0);
    expect(Number(params.get('height'))).toBeGreaterThan(0);
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
  });

  const voiceLink = () => screen.queryByRole('link', { name: 'Animate from voice' });
  const dialogue = { role: 'dialogue', filename: 'lines.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false };

  it('offers the Dialogue track for the shot at the playhead, and sends that shot\'s part of it', async () => {
    stored = { revision: 'r0', tracks: [dialogue] };
    const spoken = savedWork({ contentHash: 'hash', soundtrack: structuredClone(stored) },
      { activeDraftBody: '[[SHOT intro 2s]]\nA boat drifts.\n\n[[SHOT pier 4s]]\nA boat drifts.\n\nME\nHello.' });
    getWritersRoomWork.mockImplementation(async () => spoken);
    // The playhead opens in a shot without a spoken line.
    await openSoundtrack(spoken);
    expect(screen.getByLabelText('Dialogue level')).toBeInTheDocument();
    expect(voiceLink()).toBeNull();

    // A shot later in the film gets its own seconds of the track.
    cleanup();
    await openSoundtrack(spoken, '/film/example/shot/pier');
    expect(Object.fromEntries(new URL(voiceLink().href).searchParams)).toMatchObject({
      filmShot: 'pier', shotSec: '4', audioLeadSec: '0', audioStartSec: '2', audioLengthSec: '4' });
  });

  it('gives no button to a cue that starts after its shot ends', async () => {
    await load([{ ...scratch, offsetSec: 4 }]);
    expect(screen.getByLabelText('Voiceover cue Scratch level')).toBeInTheDocument();
    expect(voiceLink()).toBeNull();
  });

  it('says to name a provisional shot before animating it', async () => {
    stored = { revision: 'r0', tracks: [{ ...scratch, anchorShotId: 'auto-1' }] };
    await openSoundtrack(savedWork({ contentHash: 'hash', soundtrack: structuredClone(stored) }, { activeDraftBody: 'A boat drifts.\n\nME\nHello.' }));
    expect(screen.getByRole('button', { name: 'Animate from voice' })).toBeDisabled();
    expect(screen.getByText('Name this shot first')).toBeInTheDocument();
    expect(voiceLink()).toBeNull();
  });

  it('boosts a voiceover from its timeline row, compares edits before saving and keeps the original on the cue', async () => {
    await load([score, { ...scratch, gain: 1 }]);
    fireEvent.click(timeline().getByRole('button', { name: 'Adjust level for Scratch' }));
    const gain = timeline().getByLabelText('Gain (0 dB)');
    expect(gain.max).toBe('12');
    fireEvent.change(gain, { target: { value: '6' } });
    fireEvent.pointerUp(gain);
    await waitFor(() => expect(stored.tracks[1].gain).toBe(1.995));
    expect(screen.getByLabelText('Voiceover cue Scratch level').max).toBe('4');
    expect(screen.getByLabelText('Score level').max).toBe('1');
    const read = vi.fn(async () => new Response(new Blob(['audio'])));
    const workers = [];
    vi.stubGlobal('fetch', read);
    vi.stubGlobal('OfflineAudioContext', function Decoder() {
      this.decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 48000, length: 2, duration: 3, getChannelData: () => [0, 0.01] });
    });
    vi.stubGlobal('Worker', function Worker() {
      this.terminate = vi.fn();
      this.postMessage = vi.fn();
      workers.push(this);
    });
    try {
      fireEvent.click(timeline().getByRole('button', { name: 'Touch up' }));
      const normalize = await screen.findByLabelText('Normalize');
      expect(read).toHaveBeenCalledWith('/data/music/scratch.wav', expect.objectContaining({ mode: 'same-origin' }));
      const player = screen.getByLabelText('Review recording');
      // The preview URL is set by an effect, which can run after the review controls first appear.
      await waitFor(() => expect(player.src).toMatch(/^blob:/));
      const raw = player.src;
      fireEvent.click(normalize);
      fireEvent.click(screen.getByLabelText('Clean up'));
      expect(workers[0].terminate).toHaveBeenCalled();
      expect(workers[1].postMessage).toHaveBeenCalledWith(expect.objectContaining({ normalize: true, clean: true }));
      expect(takeUseButton(screen)).toBeDisabled();
      act(() => workers[1].onerror());
      expect(workers[1].terminate).toHaveBeenCalled();
      expect(takeUseButton(screen)).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      act(() => workers[2].onmessage({ data: { wav: new Uint8Array([1, 2, 3]).buffer, lufs: -16, peak: -5 } }));
      act(() => workers[0].onmessage({ data: { error: 'Outdated result' } }));
      expect(screen.getByText(/-16.0 LUFS/)).toBeVisible();
      expect(screen.getByText(/could clip/)).toBeVisible();
      const edited = player.src;
      expect(edited).not.toBe(raw);
      fireEvent.click(screen.getByRole('button', { name: 'Hear in film' }));
      expect(soundtrackAudio('line-1').src).toBe(edited);
      expect(soundtrackAudio('score').volume).toBe(score.gain);
      expect(stored.tracks[1].filename).toBe('scratch.wav');
      fireEvent.click(screen.getByRole('button', { name: 'Hear original' }));
      expect(soundtrackAudio('line-1').src).toMatch(/scratch\.wav$/);
      expect(player.src).toBe(raw);
      expect(takeUseButton(screen)).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Hear edit' }));
      expect(player.src).toBe(edited);
      expect(uploadMusicLibraryFile).not.toHaveBeenCalled();
      uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'adjusted.wav' });
      fireEvent.click(takeUseButton(screen));
      await waitFor(() => expect(stored.tracks[1].filename).toBe('adjusted.wav'));
      expect(uploadMusicLibraryFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ size: 3 }), { silent: true });
      expect(stored.tracks[1]).toMatchObject({ id: 'line-1', gain: 1.995, offsetSec: 0.5, anchorShotId: 'pier', endSec: 2.5,
        takes: [{ filename: scratch.filename, label: scratch.label, origin: 'microphone' }] });
      expect(stored.tracks[0]).toEqual(score);
    } finally { vi.unstubAllGlobals(); }
  });

  it('compares a scratch read with a generated one and restores the scratch after reload', async () => {
    await load([score, scratch]);
    const view = openScratch();
    pick(view, 'voice');
    expect(view.getByLabelText('Line to speak')).toHaveValue('My return.');
    expect(readFilmLine).not.toHaveBeenCalled();
    await findVoices(view);
    fireEvent.change(view.getByRole('combobox', { name: 'Voice' }), { target: { value: 'piper:alpha' } });
    const pending = Promise.withResolvers();
    readFilmLine.mockReturnValueOnce(pending.promise);
    const speak = speakButton(view);
    fireEvent.click(speak);
    fireEvent.click(speak);
    expect(readFilmLine).toHaveBeenCalledTimes(1);
    const read = { filename: 'read.wav', label: 'My return.', origin: 'generated', durationSec: 1.25,
      generation: { provider: 'Local voice', model: 'piper:alpha', input: 'My return.' } };
    pending.resolve(read);
    expect(await view.findByText(/shorter than the 2.5 s set for this cue/)).toBeInTheDocument();
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();

    fireEvent.click(takeUseButton(view));
    await waitFor(() => expect(stored.tracks[1].filename).toBe('read.wav'));
    const { label, filename, origin, durationSec, ...place } = scratch;
    // The read says a script line of the shot, so the take keeps that line (#28664).
    const lines = [{ shotId: 'pier', speaker: expect.any(String), text: 'My return.', startSec: 0, durationSec: 1.25 }];
    expect(stored.tracks).toEqual([score, { ...place, ...read, lines, endSec: 1.25, fullEndSec: 2.5, takes: [{ label, filename, origin, durationSec }] }]);

    cleanup();
    await load();
    fireEvent.click(await screen.findByRole('button', { name: 'Use this take: Scratch' }));
    await waitFor(() => expect(stored.tracks[1].filename).toBe('scratch.wav'));
    expect(stored.tracks).toEqual([score, { ...scratch, takes: [{ ...read, lines }] }]);
  });

  it('keeps the current audio when a voice fails or its result arrives after another source was opened', async () => {
    await load([score, scratch]);
    const view = openScratch();
    pick(view, 'voice');
    await findVoices(view);
    fireEvent.change(view.getByRole('combobox', { name: 'Voice' }), { target: { value: 'piper:alpha' } });
    readFilmLine.mockRejectedValueOnce(new Error('Voice engine stopped'));
    fireEvent.click(speakButton(view));
    expect(await view.findByText('Voice engine stopped')).toBeInTheDocument();
    const late = Promise.withResolvers();
    readFilmLine.mockReturnValueOnce(late.promise);
    fireEvent.click(speakButton(view));
    pick(view, 'library');
    await act(async () => late.resolve({ filename: 'late.wav', label: 'Late', durationSec: 1 }));
    expect(view.queryByRole('group', { name: /Review take/ })).toBeNull();
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
  });

  it('imports a score alternative, auditions it in place without saving, and leaves the score alone when it is only kept', async () => {
    await load([score]);
    const view = openSources('Score');
    pick(view, 'file');
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'other.wav' });
    fireEvent.change(view.getByLabelText('Choose file for Score'), { target: { files: [new File(['x'], `${'Other'.repeat(50)}.wav`, { type: 'audio/wav' })] } });
    await view.findByRole('group', { name: 'Review take for Score' });
    // A length conflict must be known before the take can replace the current one.
    expect(takeUseButton(view)).toBeDisabled();
    measured(view, 9);
    fireEvent.click(view.getByRole('button', { name: 'Audition with picture and mix' }));
    expect(soundtrackAudio('score')).toHaveAttribute('src', '/data/music/other.wav');
    fireEvent.click(view.getByRole('button', { name: 'Stop audition' }));
    expect(soundtrackAudio('score')).toHaveAttribute('src', '/data/music/score.wav');
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    fireEvent.click(keepAlternativeButton(view));
    await waitFor(() => expect(stored.tracks).toEqual([{ ...score, takes: [{ filename: 'other.wav', label: 'Other'.repeat(40), origin: 'file', durationSec: 9 }] }]));
    expect(soundtrackAudio('score')).toHaveAttribute('src', '/data/music/score.wav');
  });

  it('names every library entry, by date when nothing names the file, with its length', async () => {
    await load([score]);
    const view = openSources('Score');
    const updatedAt = '2026-01-02T03:04:00.000Z';
    listMusicLibrary.mockResolvedValueOnce({ tracks: [
      { filename: 'music-a.wav', label: 'music-a', title: 'Door slam', durationSec: 75, updatedAt },
      { filename: 'music-b.wav', label: 'music-b', updatedAt },
    ] });
    pick(view, 'library');
    const menu = view.getByLabelText('Library audio for Score');
    fireEvent.focus(menu);
    expect(await view.findByRole('option', { name: 'Door slam · 1:15' })).toBeInTheDocument();
    expect(view.getByRole('option', { name: `Audio from ${formatDateTime(updatedAt)}` })).toBeInTheDocument();
  });

  it.each([['synth', 'PortOS Synth'], ['supercollider', 'SuperCollider']])('places a %s bounce as an effect without running the patch on open', async (language, name) => {
    await load([]);
    fireEvent.change(screen.getByLabelText('Cue type'), { target: { value: 'effects' } });
    fireEvent.click(screen.getByRole('button', { name: 'New cue from another source' }));
    const view = audioChooser('new effects cue at shot pier');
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
      await load([score, scratch]);
      fireEvent.click(openScratch().getByRole('button', { name: /^Record from/ }));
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
      // The recorder gives the picture 6 s of clock time to start playing, which a loaded runner can exceed.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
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
        fireEvent.click(takeUseButton(screen));
        expect(await screen.findByText(/The current audio is unchanged/)).toBeInTheDocument();
        expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
        fireEvent.click(takeUseButton(screen));
        await waitFor(() => expect(stored.tracks[1]).toMatchObject({ id: 'line-1', filename: 'second.wav', label: 'Second go', origin: 'microphone',
          offsetSec: 0.5, gain: 0.6, endSec: 2, takes: [{ filename: 'scratch.wav' }] }));
        expect(stored.tracks[0]).toEqual(score);
      } finally {
        clock.mockRestore();
        vi.unstubAllGlobals();
      }
    });
  });
});
