import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DawLaneCodeWriter from './DawLaneCodeWriter';
import { analyzeSynthReference, previewMusicCode, writeMusicCode } from '../../../services/apiMusic.js';
import { getRunOutput, getRuns } from '../../../services/apiRuns.js';
import { downloadBlob } from '../../../lib/downloadBlob.js';

vi.mock('../../../services/apiMusic.js', () => ({
  analyzeSynthReference: vi.fn(),
  previewMusicCode: vi.fn(async (body) => ({ sentPrompt: `Example prompt ${body.audioReference ?? ''}`, promptAdditions: [] })),
  writeMusicCode: vi.fn(),
}));
vi.mock('../../../services/apiRuns.js', () => ({ getRuns: vi.fn(), getRunOutput: vi.fn() }));
vi.mock('../../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../../services/apiTracks.js', () => ({
  listTrackSummaries: vi.fn(async () => [{ id: 'library-track', title: 'Library harmony', audioFilename: 'harmony.wav' }]),
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));
vi.mock('../../../hooks/useYoutubeTrackImport.js', () => ({
  default: ({ onComplete }) => ({ active: false, start: () => onComplete({ id: 'imported-track', title: 'Reference sketch' }) }),
}));
vi.mock('../../../hooks/useDefaultModel', () => ({
  default: () => null,
  defaultModelSelection: () => ({ providerId: 'provider-a', model: 'model-a' }),
}));
vi.mock('../../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => null }));
// jsdom runs no sandbox frame, so compile in-process with the real compiler and validator: the guard sees real scores.
vi.mock('./useDawSynthCompiler.js', async () => {
  const { compileSongSynth } = await import('../../../../../server/lib/songSynth/songSynthLanguage.js');
  const { validateStudioScore } = await import('../../../../../server/lib/songSynth/songSynthStudio.js');
  const compile = async (source) => {
    const checked = validateStudioScore(compileSongSynth(source), source);
    if (!checked.ok) throw new Error(checked.error);
    return { engineScore: checked.score };
  };
  return { default: () => ({ frameProps: { title: 'compiler' }, compile }) };
});

const song = (lead, bass) => `export default song({ bpm: 120, bars: 4 }, { lead: note("${lead}"), bass: note("${bass}") });`;
const SOURCE = song('a4', 'a2');

const renderWriter = (props = {}) => {
  const onApply = vi.fn();
  render(<DawLaneCodeWriter language="synth" source={SOURCE} bpm={120} meter={[4, 4]} maxLength={20000} onApply={onApply} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'AI code editor' }));
  return onApply;
};

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { cleanup(); });

it('sends a YouTube reference summary only on request, shows it first and proposes a score', async () => {
  const summary = 'Estimated tempo: 110 BPM; prominent pitch classes A, C, E.';
  analyzeSynthReference.mockResolvedValue({ summary, audioFilename: 'reference.mp3' });
  writeMusicCode.mockResolvedValue({ code: song('c5', 'c2') });
  const onApply = renderWriter();
  fireEvent.change(screen.getByLabelText('YouTube video link'), { target: { value: 'https://youtu.be/testtrack11' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import & analyze' }));
  await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toHaveAttribute('src', '/data/music/reference.mp3'));
  expect(analyzeSynthReference).toHaveBeenCalledWith('imported-track', { silent: true });
  await waitFor(() => expect(previewMusicCode).toHaveBeenCalledWith(expect.objectContaining({ language: 'synth', audioReference: summary }), expect.anything()));
  expect(writeMusicCode).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Write from reference' }));
  expect(await screen.findByLabelText('Proposed lane source')).toHaveValue(song('c5', 'c2'));
  const [body] = writeMusicCode.mock.calls[0];
  expect(body).toMatchObject({ language: 'synth', audioReference: summary });
  // A reference alone is enough to write from, and a fresh score does not send the lane's code.
  expect(body).not.toHaveProperty('description');
  expect(body).not.toHaveProperty('current');
  expect(onApply).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Remove reference' }));
  expect(screen.getByRole('button', { name: 'Write from scratch' })).toBeDisabled();
});

it('takes a library track as the reference', async () => {
  analyzeSynthReference.mockResolvedValue({ summary: 'Estimated key: C major.', audioFilename: 'harmony.wav' });
  renderWriter();
  fireEvent.click(screen.getByRole('button', { name: 'Choose library track' }));
  fireEvent.click(await screen.findByRole('radio', { name: /Library harmony/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Select track' }));
  await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toHaveAttribute('src', '/data/music/harmony.wav'));
  expect(analyzeSynthReference).toHaveBeenCalledWith('library-track', { silent: true });
});

it('refuses a one-track revision that changes another track, and applies one that does not', async () => {
  const onApply = renderWriter();
  await screen.findByRole('option', { name: 'lead' });
  expect(screen.getByText('New song input')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Revision target'), { target: { value: 'lead' } });
  fireEvent.change(screen.getByLabelText('Describe the lane or an edit'), { target: { value: 'Raise the lead' } });
  expect(screen.getByRole('button', { name: 'Write from scratch' })).toBeDisabled();
  expect(screen.queryByText('New song input')).toBeNull();
  expect(screen.getByText('Revision input')).toBeTruthy();
  const apply = () => screen.getByRole('button', { name: 'Apply to lane' });

  writeMusicCode.mockResolvedValueOnce({ code: song('c5', 'c2') });
  fireEvent.click(screen.getByRole('button', { name: 'Revise code' }));
  expect(await screen.findByText(/Revision changed a kept track: bass/)).toBeTruthy();
  expect(apply()).toBeDisabled();
  expect(writeMusicCode.mock.calls[0][0]).toMatchObject({ current: SOURCE, guidance: expect.stringContaining('Change only the track named "lead".') });

  writeMusicCode.mockResolvedValueOnce({ code: song('c5', 'a2') });
  fireEvent.click(screen.getByRole('button', { name: 'Revise code' }));
  await waitFor(() => expect(apply()).toBeEnabled());
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.click(apply());
  expect(onApply).toHaveBeenCalledWith(song('c5', 'a2'), SOURCE);
});

it('holds kept tracks and the looped bars against a revision', async () => {
  // One bar is 2 s at 120 BPM, so this loop is the second bar.
  renderWriter({ loopRange: { startSec: 2, endSec: 4 } });
  fireEvent.click(await screen.findByRole('button', { name: 'Lock bass' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Revise only bar 2' }));
  fireEvent.change(screen.getByLabelText('Describe the lane or an edit'), { target: { value: 'Vary it' } });
  writeMusicCode.mockResolvedValueOnce({ code: song('c5', 'a2') });
  fireEvent.click(screen.getByRole('button', { name: 'Revise code' }));
  expect(await screen.findByText(/changed lead outside the selected bars/)).toBeTruthy();
  const { guidance } = writeMusicCode.mock.calls[0][0];
  expect(guidance).toContain('.during("1-2")');
  expect(guidance).toContain('["bass"]');
});

it('downloads the latest completed run from server history without writing again', async () => {
  getRuns.mockResolvedValueOnce({ runs: [{ id: 'running' }, { id: 'saved-run', success: true }] });
  getRunOutput.mockResolvedValueOnce('generated source retained on the server');
  renderWriter({ language: 'tonejs', source: '' });
  expect(screen.queryByText('Reference audio')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Download latest completed music-code run' }));
  await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith('generated source retained on the server', 'latest-music-code-run.txt', 'text/plain'));
  expect(getRuns).toHaveBeenCalledWith(20, 0, 'music-code', { silent: true });
  expect(getRunOutput).toHaveBeenCalledWith('saved-run', { silent: true });
  expect(writeMusicCode).not.toHaveBeenCalled();
});
