import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { filmScript } from '../../../lib/filmScript.js';
import { filmCuePicture } from '../../../../../server/lib/film/soundtrack/cuePicture.js';
import FilmAudioCueGeneration from './FilmAudioCueGeneration.jsx';

const api = vi.hoisted(() => ({ runwayCreativeModels: vi.fn(), previewFilmAudioCue: vi.fn(), actOnFilmAudioCue: vi.fn() }));
vi.mock('../../../services/apiFilm.js', () => api);
vi.mock('../../../services/apiRunwayCreative.js', () => api);
vi.mock('../../../lib/router/index.js', () => ({ Link: ({ children }) => <a>{children}</a> }));
const body = '[[SHOT a 2s]]\n[[TAKE a.mp4]]\nOne.\n[[SHOT b 2s]]\n[[TAKE b.mp4]]\n[[SOUND Door closes]]\nTwo.\n[[SHOT c 2s]]\n[[TAKE c.mp4]]\nThree.';
const shots = filmScript(body).scenes;
const finishing = { revision: null, shots: {} };
const draft = { id: 'draft-1', contentHash: 'hash' };
const source = { id: 'candidate-1', status: 'preview', contentHash: 'hash', finishingRevision: null, soundtrackRevision: null,
  picture: filmCuePicture(shots, finishing, 'b', 'c'), durationSec: 4, role: 'effects', model: 'seed-audio-1.5', size: 1000, credits: null,
  prompt: 'Footsteps\n\nShot b: Door closes', additions: ['Shot b: Door closes'] };
const audition = vi.fn();
const stop = vi.fn();
const change = vi.fn();
function Harness({ initial = null, scenes = shots, canAddCue = true, scriptDirty = false, soundtrackError, finishingError, auditioning = false }) {
  const [candidate, setCandidate] = useState(initial);
  return <FilmAudioCueGeneration workId="film-1" draft={draft} shots={scenes} shotId="b" finishing={{ ...finishing, error: finishingError }} scriptDirty={scriptDirty} auditioning={auditioning}
    soundtrack={{ tracks: [], revision: null, audioCue: candidate, canAddCue, error: soundtrackError, applyAudioCue: result => { change(result); setCandidate(result.candidate); } }}
    onAudition={audition} onStopAudition={stop} />;
}

beforeEach(() => {
  vi.resetAllMocks();
  api.runwayCreativeModels.mockResolvedValue({ catalog: { status: 'ready' }, models: { audio: [
    { id: 'seed-audio-1.5', label: 'Seed Audio 1.5', promptLimit: 8000, videoReference: { min: 4, max: 360, localUpload: true } },
    { id: 'seed-audio-1.0', label: 'Voice only' },
  ] } });
});

it('defaults to the current shot, extends short ranges, and displays the paid input before a single explicit submission', async () => {
  api.previewFilmAudioCue.mockResolvedValue({ candidate: source });
  const submission = Promise.withResolvers();
  api.actOnFilmAudioCue.mockReturnValue(submission.promise);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Generate audio for shot range' }));
  expect(screen.getByLabelText('Start shot')).toHaveValue('b');
  expect(screen.getByLabelText('End shot')).toHaveValue('b');
  await screen.findByRole('option', { name: 'Seed Audio 1.5' });
  fireEvent.change(screen.getByLabelText('Audio prompt'), { target: { value: 'Footsteps' } });
  expect(screen.getByText('Extend the selection to at least 4 seconds.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Preview reference and prompt' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('End shot'), { target: { value: 'c' } });
  fireEvent.click(screen.getByLabelText('Include sound notes from these shots'));
  fireEvent.click(screen.getByRole('button', { name: 'Preview reference and prompt' }));
  expect(await screen.findByLabelText('Exact prompt')).toHaveValue(source.prompt);
  expect(api.previewFilmAudioCue).toHaveBeenCalledWith('film-1', 'draft-1', expect.objectContaining({ startShotId: 'b', endShotId: 'c', prompt: 'Footsteps', includeSoundNotes: true }), expect.anything());
  expect(screen.getByText(/Price unavailable/)).toBeTruthy();
  expect(screen.getByText(/b\.mp4/)).toBeTruthy();
  expect(api.actOnFilmAudioCue).not.toHaveBeenCalled();
  const generate = screen.getByRole('button', { name: 'Generate with Runway credits' });
  fireEvent.click(generate);
  fireEvent.click(generate);
  expect(api.actOnFilmAudioCue).toHaveBeenCalledTimes(1);
  submission.resolve({ candidate: { ...source, status: 'running', taskId: 'task-1' } });
  await screen.findByRole('button', { name: 'Refresh Runway task' });
});

it('retries a failed library import, auditions at the chosen level, and attaches using the current draft guards', async () => {
  const ready = { ...source, status: 'ready', outputs: [{ index: 0, label: 'Audio 1' }] };
  const imported = { ...ready, status: 'imported', filename: 'cue.wav' };
  api.actOnFilmAudioCue.mockRejectedValueOnce(new Error('Import failed')).mockResolvedValueOnce({ candidate: imported }).mockResolvedValueOnce({ candidate: null, soundtrack: { revision: 'next', tracks: [] } });
  const { rerender } = render(<Harness initial={ready} />);
  fireEvent.click(screen.getByRole('button', { name: 'Import for audition' }));
  await screen.findByRole('alert');
  expect(screen.getByText('Import failed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Import for audition' }));
  await screen.findByRole('button', { name: 'Audition with picture and mix' });
  fireEvent.change(screen.getByLabelText('Cue level'), { target: { value: '0.6' } });
  fireEvent.click(screen.getByRole('button', { name: 'Audition with picture and mix' }));
  expect(audition).toHaveBeenCalledWith(imported, 0.6);
  rerender(<Harness initial={ready} canAddCue={false} />);
  expect(screen.getByRole('button', { name: 'Attach cue' })).toBeDisabled();
  rerender(<Harness initial={ready} scenes={filmScript(body.replace('[[SHOT c 2s]]', '[[SHOT c 3s]]')).scenes} />);
  expect(screen.getByText(/picture in this range changed/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Attach cue' })).toBeDisabled();
  rerender(<Harness initial={ready} />);
  fireEvent.change(screen.getByLabelText('Cue name'), { target: { value: 'Door and steps' } });
  fireEvent.click(screen.getByRole('button', { name: 'Attach cue' }));
  await waitFor(() => expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ candidate: null })));
  expect(api.actOnFilmAudioCue).toHaveBeenLastCalledWith('film-1', 'draft-1', { action: 'attach', id: source.id, contentHash: 'hash', finishingRevision: null, soundtrackRevision: null, label: 'Door and steps', gain: 0.6 }, expect.anything());
});


it('blocks paid generation and attachment on failed saves while keeping an active audition stoppable', () => {
  const preview = render(<Harness initial={source} soundtrackError="Save failed" />);
  expect(screen.getByRole('button', { name: 'Generate with Runway credits' })).toBeDisabled();
  preview.rerender(<Harness initial={source} finishingError="Save failed" />);
  expect(screen.getByRole('button', { name: 'Generate with Runway credits' })).toBeDisabled();
  preview.unmount();
  render(<Harness initial={{ ...source, status: 'imported', filename: 'cue.wav' }} soundtrackError="Save failed" scriptDirty auditioning />);
  expect(screen.getByRole('button', { name: 'Attach cue' })).toBeDisabled();
  const stopButton = screen.getByRole('button', { name: 'Stop audition' });
  expect(stopButton).toBeEnabled();
  fireEvent.click(stopButton);
  expect(stop).toHaveBeenCalledTimes(1);
});

it('offers effects and instrumental score as separate text-only passes with an explicit price state', async () => {
  api.runwayCreativeModels.mockResolvedValue({ catalog: { status: 'ready' }, models: { audio: [
    { id: 'seed-audio-1.5', label: 'Seed Audio 1.5', promptLimit: 8000, videoReference: { min: 4, max: 360, localUpload: true } },
    { id: 'sfx-model', label: 'SFX model', source: 'effects', promptLimit: 8000, seconds: { min: 1, max: 30 }, videoReference: { min: 4, max: 60, localUpload: true } },
    { id: 'music-model', label: 'Music model', source: 'music', instrumental: true, promptLimit: 8000, seconds: { min: 3, max: 120 } },
    { id: 'vocal-model', label: 'Vocal model', source: 'music', instrumental: false, promptLimit: 8000, seconds: { min: 3, max: 120 } },
  ] } });
  api.previewFilmAudioCue.mockResolvedValue({ candidate: { ...source, status: 'preview', model: 'music-model', role: 'score', size: undefined, credits: null, generatedSeconds: 4, pictureDependent: false } });
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Generate audio for shot range' }));
  await screen.findByRole('option', { name: 'Seed Audio 1.5' });
  fireEvent.change(screen.getByLabelText('Audio pass'), { target: { value: 'score' } });
  expect(screen.getByRole('option', { name: 'Music model' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Vocal model' })).toBeNull();
  expect(screen.queryByLabelText('Audio role')).toBeNull();
  expect(screen.getByText('Sends the prompt only. Price is shown after preview; it stays unavailable if Runway offers no estimate.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('End shot'), { target: { value: 'c' } });
  fireEvent.change(screen.getByLabelText('Audio prompt'), { target: { value: 'Strings' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview reference and prompt' }));
  await screen.findByLabelText('Exact prompt');
  expect(api.previewFilmAudioCue).toHaveBeenCalledWith('film-1', 'draft-1', expect.objectContaining({ role: 'score', source: 'music', syncPicture: false, model: 'music-model' }), expect.anything());
  expect(screen.getByText(/text only/)).toBeTruthy();
  expect(screen.queryByText(/silent picture reference/)).toBeNull();
});
