// Hosted sources for a soundtrack cue (#25167) on the Film page, with fake providers: no request here can spend credits.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { actOnFilmAudioCue, previewFilmAudioCue, readElevenLabsAccount, readFilmLineWithElevenLabs, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { getTrack, importTrackFromSuno, uploadMusicLibraryFile } from '../services/apiTracks.js';
import { filmScript } from '../lib/filmScript.js';
import { filmCuePicture } from '../../../server/lib/film/soundtrack/cuePicture.js';

const api = vi.hoisted(() => ({
  runwayCreativeModels: vi.fn(), listMusicEngines: vi.fn(), previewMusicPrompt: vi.fn(), generateMusic: vi.fn(),
  progress: { status: 'unknown' }, slot: null, suno: null,
}));
vi.mock('../services/apiRunwayCreative.js', () => ({ runwayCreativeModels: api.runwayCreativeModels }));
vi.mock('../services/apiMusic.js', async (original) => ({ ...await original(), listMusicEngines: api.listMusicEngines, previewMusicPrompt: api.previewMusicPrompt, generateMusic: api.generateMusic }));
vi.mock('../hooks/useMediaJobProgress', async (original) => ({ ...await original(), default: () => api.progress }));
vi.mock('../components/music/SunoMcpPanel.jsx', () => ({ default: (props) => { api.suno = props; return <p>Suno account</p>; } }));
vi.mock('../hooks/useSseJobSlot.js', () => ({ default: (options) => { api.slot = options; return { active: null, percent: 0, start: options.startRequest, cancel: vi.fn() }; } }));

const scratch = { role: 'voiceover', id: 'line-1', filename: 'scratch.wav', label: 'Scratch', origin: 'microphone', durationSec: 3,
  offsetSec: 0.5, gain: 0.6, muted: false, anchorShotId: 'pier', anchorAtSec: 0 };
const score = { role: 'score', filename: 'score.wav', label: 'Score', durationSec: 8, offsetSec: 1, gain: 0.8, muted: false };
let stored;
const openChooser = async (tracks, name, source) => {
  stored = { revision: 'r0', tracks };
  getWritersRoomWork.mockImplementation(async () => ({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'hash', soundtrack: structuredClone(stored) }] }));
  open('/film/example/shot/pier');
  await screen.findAllByText('A boat drifts.');
  fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
  await screen.findAllByRole('option', { name: 'alpha' });
  fireEvent.click(screen.getByRole('button', { name: `Try another source for ${name}` }));
  const view = within(screen.getByRole('region', { name: `Audio source for ${name}` }));
  // A source reads its account or model list when it opens.
  await act(async () => { fireEvent.change(view.getByLabelText('Source'), { target: { value: source } }); });
  return view;
};
const account = { connected: true, credits: { tier: 'starter', remaining: 900 }, voices: [{ id: 'v1', label: 'First', category: 'premade' }],
  models: [{ id: 'multi', label: 'Multilingual', maxText: 5000, creditsPerCharacter: 0.5 }, { id: 'new', label: 'New', maxText: null, creditsPerCharacter: null }] };

beforeEach(() => {
  for (const mock of [actOnFilmAudioCue, previewFilmAudioCue, readElevenLabsAccount, readFilmLineWithElevenLabs, saveWritersRoomSoundtrack, getTrack, importTrackFromSuno,
    api.runwayCreativeModels, api.listMusicEngines, api.previewMusicPrompt, api.generateMusic]) mock.mockReset();
  api.progress = { status: 'unknown' };
  let revision = 0;
  saveWritersRoomSoundtrack.mockImplementation(async (_work, _draft, { tracks }) => {
    revision += 1;
    stored = { revision: `r${revision}`, tracks: structuredClone(tracks) };
    return stored;
  });
});

describe('ElevenLabs', () => {
  it('names the missing key with a setup link, and picks it up once added', async () => {
    readElevenLabsAccount.mockResolvedValueOnce({ connected: false, voices: [], models: [], credits: null }).mockResolvedValueOnce(account);
    const view = await openChooser([scratch], 'Voiceover cue Scratch', 'elevenlabs');
    expect(await view.findByText(/ElevenLabs is not connected/)).toBeInTheDocument();
    expect(view.getByRole('link', { name: 'Add an ElevenLabs key' })).toHaveAttribute('href', '/settings/credentials');
    fireEvent.click(view.getByRole('button', { name: 'Check again' }));
    expect(await view.findByLabelText('ElevenLabs voice')).toBeInTheDocument();
    expect(readFilmLineWithElevenLabs).not.toHaveBeenCalled();
  });

  it('shows the estimate or that there is none, speaks once per click, and applies the read in place', async () => {
    readElevenLabsAccount.mockResolvedValue(account);
    const view = await openChooser([scratch], 'Voiceover cue Scratch', 'elevenlabs');
    expect(await view.findByText('About 5 ElevenLabs credits for 10 characters. 900 left on your starter plan.')).toBeInTheDocument();
    fireEvent.change(view.getByLabelText('ElevenLabs model'), { target: { value: 'new' } });
    expect(view.getByText(/^Cost unknown/)).toBeInTheDocument();
    const speak = view.getByRole('button', { name: 'Speak with ElevenLabs credits' });
    expect(speak).toBeDisabled();
    fireEvent.change(view.getByLabelText('ElevenLabs voice'), { target: { value: 'v1' } });
    const pending = Promise.withResolvers();
    readFilmLineWithElevenLabs.mockReturnValueOnce(pending.promise);
    fireEvent.click(speak);
    fireEvent.click(speak);
    expect(readFilmLineWithElevenLabs).toHaveBeenCalledExactlyOnceWith('example', { text: 'My return.', voiceId: 'v1', modelId: 'new' }, { silent: true });
    const take = { filename: 'read.mp3', label: 'My return.', origin: 'generated', durationSec: 1.75, generation: { provider: 'ElevenLabs', model: 'new · v1', input: 'My return.' } };
    pending.resolve(take);
    fireEvent.click(await view.findByRole('button', { name: 'Use this take' }));
    const { filename, label, origin, durationSec, ...place } = scratch;
    await waitFor(() => expect(stored.tracks).toEqual([{ ...place, ...take, takes: [{ filename, label, origin, durationSec }] }]));
  });
});

describe('Runway Creative', () => {
  const models = { catalog: { status: 'ready' }, models: { audio: [{ id: 'seed-audio-1.0', label: 'Seed Audio 1.0', promptLimit: 8000 }] } };
  const candidate = { id: 'candidate-1', status: 'imported', contentHash: 'hash', finishingRevision: null, soundtrackRevision: 'r0', role: 'voiceover', model: 'seed-audio-1.0',
    prompt: 'My return.', additions: [], credits: null, durationSec: 4, mediaSec: 2, pictureDependent: false, filename: 'runway.wav',
    picture: filmCuePicture(filmScript(draft.activeDraftBody).scenes, { shots: {} }, 'pier', 'pier') };

  it('opens for the cue without generating, sends the line as text only, and offers the result as a take of that cue', async () => {
    api.runwayCreativeModels.mockResolvedValue(models);
    const view = await openChooser([scratch, score], 'Voiceover cue Scratch', 'runway');
    expect(view.getByText(/not an ElevenLabs or Runway developer account/)).toBeInTheDocument();
    expect(api.runwayCreativeModels).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Open Runway Creative' }));
    const panel = within(await screen.findByRole('region', { name: 'Generate audio for shot range' }));
    await panel.findByRole('option', { name: 'Seed Audio 1.0' });
    expect(panel.getByLabelText('Audio pass')).toHaveValue('voice');
    expect(panel.getByLabelText('Line to speak')).toHaveValue('My return.');
    previewFilmAudioCue.mockResolvedValue({ candidate, candidateRevision: 'c1', previousCandidateRevision: null });
    fireEvent.click(panel.getByRole('button', { name: 'Preview reference and prompt' }));
    expect(await panel.findByLabelText('Exact prompt')).toHaveValue('My return.');
    expect(previewFilmAudioCue).toHaveBeenCalledWith('example', 'one', expect.objectContaining({ source: 'voice', role: 'voiceover', prompt: 'My return.', includeSoundNotes: false, syncPicture: false }), expect.anything());
    expect(panel.getByText(/Price unavailable/)).toBeInTheDocument();
    // The cue that asked is preselected, and only tracks of its kind are offered.
    const destination = panel.getByLabelText('Use this audio for');
    expect(destination).toHaveValue('line-1');
    expect(within(destination).queryByRole('option', { name: /Score/ })).toBeNull();
    expect(panel.getByText('This take plays for 2 s; the current one plays for 3 s.')).toBeInTheDocument();
    fireEvent.click(panel.getByRole('button', { name: 'Audition with picture and mix' }));
    expect(document.querySelector('audio[data-soundtrack="line-1"]')).toHaveAttribute('src', '/data/music/runway.wav');
    actOnFilmAudioCue.mockReturnValue(new Promise(() => {}));
    fireEvent.click(panel.getByRole('button', { name: 'Keep as alternative' }));
    expect(actOnFilmAudioCue).toHaveBeenCalledWith('example', 'one', expect.objectContaining({ action: 'attach', trackKey: 'line-1', keep: true }), expect.anything());
    expect(document.querySelector('audio[data-soundtrack="line-1"]')).toHaveAttribute('src', '/data/music/scratch.wav');
  });
});

describe('music models', () => {
  const engines = { defaultEngine: 'gemini-web', engines: [
    { id: 'gemini-web', name: 'Gemini app', hosted: true, ready: true, durationFixed: true, minDurationSec: 1, maxDurationSec: 300, defaultDurationSec: 60, defaultModelId: 'standard', models: [{ id: 'standard', name: 'Standard' }] },
    { id: 'local', name: 'Local model', ready: false, minDurationSec: 5, maxDurationSec: 30, defaultDurationSec: 10, defaultModelId: 'm', models: [{ id: 'm', name: 'Medium' }] },
  ] };

  it('shows the exact prompt and unknown cost before generating, then offers a delayed result as a take', async () => {
    api.listMusicEngines.mockResolvedValue(engines);
    api.previewMusicPrompt.mockResolvedValue({ sentPrompt: 'Low strings. No vocals.', promptAdditions: [] });
    const view = await openChooser([score], 'Score', 'music');
    expect(await view.findByText(/so the cost is unknown/)).toBeInTheDocument();
    fireEvent.change(view.getByLabelText('Music prompt'), { target: { value: 'Low strings.' } });
    const generate = view.getByRole('button', { name: 'Generate on Gemini' });
    expect(generate).toBeDisabled();
    await waitFor(() => expect(generate).toBeEnabled(), { timeout: 3000 });
    expect(view.getByText('Low strings. No vocals.')).toBeInTheDocument();
    expect(api.generateMusic).not.toHaveBeenCalled();
    api.generateMusic.mockResolvedValue({ jobId: 'job-1', status: 'queued' });
    fireEvent.click(generate);
    fireEvent.click(generate);
    expect(await view.findByRole('button', { name: 'Cancel render' })).toBeInTheDocument();
    expect(api.generateMusic).toHaveBeenCalledTimes(1);
    expect(api.generateMusic.mock.calls[0][0]).toEqual({ prompt: 'Low strings.', instrumentalOnly: true, engine: 'gemini-web', modelId: 'standard', title: 'A Journey · Score' });
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    getTrack.mockResolvedValue({ id: 'track-1', title: 'Strings', audioFilename: 'strings.wav', durationSec: 8 });
    api.progress = { status: 'completed', trackId: 'track-1' };
    // Any edit re-renders the form, as the job's own socket event would.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Mute Score' })); });
    fireEvent.click(await view.findByRole('button', { name: 'Keep as alternative' }));
    await waitFor(() => expect(stored.tracks[0]).toMatchObject({ filename: 'score.wav', takes: [{ filename: 'strings.wav', durationSec: 8,
      generation: { provider: 'Gemini app', model: 'standard', input: 'Low strings. No vocals.' } }] }));
  });

  it('links to setup for a model that is not ready', async () => {
    api.listMusicEngines.mockResolvedValue({ ...engines, engines: [engines.engines[1]] });
    const view = await openChooser([score], 'Score', 'music');
    expect(await view.findByRole('link', { name: 'Set it up in Music' })).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Generate on this machine' })).toBeDisabled();
  });
});

it('brings a finished Suno song back as a take from a result or a link, and never imports on open', async () => {
  const view = await openChooser([score], 'Score', 'suno');
  expect(view.getByText(/so the cost is unknown/)).toBeInTheDocument();
  expect(importTrackFromSuno).not.toHaveBeenCalled();
  fireEvent.change(view.getByLabelText('Suno prompt'), { target: { value: 'Slow brass' } });
  expect(api.suno).toMatchObject({ prompt: 'Slow brass', title: 'A Journey · Score' });
  const importSong = view.getByRole('button', { name: 'Import song' });
  fireEvent.change(view.getByLabelText('Finished Suno song link'), { target: { value: 'https://example.test/song/1' } });
  expect(importSong).toBeDisabled();
  const url = 'https://suno.com/song/00000000-0000-4000-8000-000000000001';
  act(() => api.suno.onUseSong(url));
  expect(importTrackFromSuno).toHaveBeenCalledExactlyOnceWith(url, { silent: true });
  act(() => api.slot.onComplete({ track: { title: 'Brass', audioFilename: 'brass.mp3', durationSec: 8, prompt: 'Slow brass' } }, url));
  fireEvent.click(await view.findByRole('button', { name: 'Use this take' }));
  await waitFor(() => expect(stored.tracks[0]).toMatchObject({ filename: 'brass.mp3', offsetSec: 1, gain: 0.8, generation: { provider: 'Suno', input: 'Slow brass' }, takes: [{ filename: 'score.wav' }] }));
});

it('keeps the reason of a failed Suno import on the cue and takes the downloaded file there', async () => {
  const view = await openChooser([score], 'Score', 'suno');
  expect(view.queryByText('Upload the song file')).toBeNull();
  act(() => { api.slot.onErrorFrame({ type: 'error', error: 'The song was not imported: the WAV did not arrive from Suno.' }); });
  expect(view.getByRole('alert')).toHaveTextContent('the WAV did not arrive from Suno');
  uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'brass.wav' });
  fireEvent.change(view.getByLabelText('Upload the song file'), { target: { files: [new File(['audio'], 'Brass.wav', { type: 'audio/wav' })] } });
  expect(await view.findByRole('button', { name: 'Use this take' })).toBeInTheDocument();
  expect(view.queryByRole('alert')).toBeNull();
});
