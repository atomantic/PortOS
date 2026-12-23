import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import FilmReferenceTake from './FilmReferenceTake.jsx';
import FilmReferenceFrames from './FilmReferenceFrames.jsx';

const api = vi.hoisted(() => ({
  getFilmReferenceOptions: vi.fn(), listFilmReferenceModels: vi.fn(), previewFilmReferenceTake: vi.fn(), submitFilmReferenceTake: vi.fn(),
  actOnFilmReferenceRun: vi.fn(), submitFilmShotTest: vi.fn(),
}));
vi.mock('../../../services/apiFilm.js', () => api);
vi.mock('../../imageGen/GalleryImagePicker.jsx', () => ({
  default: ({ open, onSelect, onClose }) => (open ? <button type="button" onClick={() => { onSelect({ filename: 'extra.png' }); onClose(); }}>Pick extra</button> : null),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
afterEach(cleanup);

const draft = { draftVersionId: 'wr-draft-0001', expectedContentHash: 'a'.repeat(64) };
const guide = (filename, role, name, more = {}) => ({ filename, role, name, inShot: true, url: `/data/image-refs/${filename}`, blocked: null, ...more });
const options = {
  connected: true, draft, seconds: 5, frameAspect: '16:9', facts: [], suggestedPrompt: 'Two rows of passengers.', runs: [],
  motionTakes: [{ filename: 'rehearsal.mp4', label: 'Blocking pass', blocked: null }],
  guides: [guide('mara.png', 'cast', 'Mara'), guide('gone.png', 'cast', 'Tobias', { url: null, blocked: 'This file is not on this machine.' }), guide('cabin.png', 'set', 'Cabin')],
};
const model = {
  id: 'wan-3-prime', label: 'WAN 3 Prime', promptLimit: 4000, images: { min: 0, max: 2 }, video: { min: 2, max: 15 }, durations: [3, 6, 9], ratios: ['9:16', '16:9'],
  resolutions: [], audio: true,
};
const preview = {
  revision: 'b'.repeat(64), source: { label: 'Blocking pass', durationSec: 6 }, backend: { label: 'WAN 3 Prime · Runway Creative' }, settings: { duration: 6, ratio: '16:9', audio: false },
  attachments: [{ kind: 'image', role: 'cast', name: '@mara', filename: 'mara.png', label: 'Mara' }], facts: [{ id: 'seat', label: 'Seat marks', text: 'Mara holds 1A.' }],
  omissions: [{ kind: 'cast', name: 'Tobias', reason: 'Tobias has no linked guide on this machine.' }], effectivePrompt: 'Exact text sent.', cost: { credits: 60, basis: 'Quoted.' }, blockers: [],
};
const inputs = { motion: { filename: 'rehearsal.mp4' }, images: [{ filename: 'mara.png', role: 'cast', name: 'Mara' }] };
const running = { id: 'frt-1', shotId: 'ROW1', status: 'running', model: model.id, credits: 60, inputs };
const cut = {
  shotId: 'ROW1', previous: null, settings: { ROW2: { clipStartSec: 1 } },
  next: { sceneId: 'ROW2', startSec: 5, endSec: 9, takes: [{ filename: 'reverse.mp4', video: true }] },
};
const show = () => act(async () => { render(<MemoryRouter><FilmReferenceTake workId="wr-work-1" shotId="ROW1" source="rehearsal.mp4" cut={cut} /></MemoryRouter>); });
// Each click settles the request it starts.
const click = async (name, role = 'button') => {
  const target = await screen.findByRole(role, { name });
  await act(async () => { fireEvent.click(target); });
};
const request = { source: 'rehearsal.mp4', model: model.id, prompt: options.suggestedPrompt, duration: 6, audio: false, images: [{ filename: 'mara.png' }], ratio: '16:9' };
const silent = { silent: true };

beforeEach(() => {
  vi.resetAllMocks();
  api.getFilmReferenceOptions.mockResolvedValue(options);
  api.listFilmReferenceModels.mockResolvedValue({ status: 'ready', models: [model], unavailable: [{ id: 'other', label: 'Other', reason: 'Runway cannot quote it.' }] });
  api.previewFilmReferenceTake.mockResolvedValue(preview);
  api.submitFilmReferenceTake.mockResolvedValue({ run: running });
  api.submitFilmShotTest.mockResolvedValue({ id: 'fst-1', run: running });
});

it('submits only the previewed request, then compares the filed take with the rehearsal and the cut', async () => {
  await show();
  await screen.findByRole('checkbox', { name: /Mara/ });
  expect(api.listFilmReferenceModels).not.toHaveBeenCalled();
  expect(screen.getByRole('checkbox', { name: /Tobias/ })).toBeDisabled();
  await click('Show Runway models');
  expect(await screen.findByText(/Runway cannot quote it/)).toBeInTheDocument();
  await click(/Mara/, 'checkbox');
  expect(screen.getByRole('button', { name: 'Upload and generate' })).toBeDisabled();
  await click('Preview request');
  const summary = await screen.findByRole('region', { name: 'Request preview' });
  for (const text of [/@mara: Mara \(cast\)/, 'Seat marks: Mara holds 1A.', 'Tobias has no linked guide on this machine.', 'Exact text sent.', /60 workspace credits/]) expect(within(summary).getByText(text)).toBeInTheDocument();
  expect(api.previewFilmReferenceTake).toHaveBeenCalledExactlyOnceWith('wr-work-1', 'ROW1', { ...draft, ...request }, silent);

  // An edit after the preview needs a new one.
  fireEvent.change(screen.getByLabelText('Length'), { target: { value: '9' } });
  expect(screen.getByRole('button', { name: 'Upload and generate' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Length'), { target: { value: '6' } });
  await click('Upload and generate for 60 workspace credits');
  await waitFor(() => expect(api.submitFilmReferenceTake).toHaveBeenCalledExactlyOnceWith('wr-work-1', 'ROW1',
    { ...draft, ...request, expectedRevision: preview.revision, expectedCredits: 60 }, silent));

  expect(screen.queryByRole('region', { name: 'Compare with the rehearsal' })).toBeNull();
  const filed = { ...running, status: 'filed', filename: 'result.mp4' };
  api.actOnFilmReferenceRun.mockResolvedValue(filed);
  api.getFilmReferenceOptions.mockResolvedValue({ ...options, runs: [filed], motionTakes: [...options.motionTakes, { filename: 'result.mp4', label: 'Clip 2 · Motion reference', blocked: null }] });
  await click('Check');
  const grid = await screen.findByRole('region', { name: 'Compare with the rehearsal' });
  const load = (label, duration) => {
    const video = within(grid).getByLabelText(label);
    Object.defineProperty(video, 'duration', { value: duration });
    fireEvent.loadedMetadata(video);
    return video.currentTime;
  };
  expect(['start', 'action', 'end'].map((name) => load(`Rehearsal, ${name}`, 6))).toEqual([0, 2.5, 4.96]);
  expect(['start', 'action', 'end'].map((name) => load(`Take, ${name}`, 6))).toEqual([0, 2.5, 4.96]);
  // Mid-frame, so a browser cannot land on the frame before.
  expect(load('First frame of ROW2', 6)).toBeCloseTo(1 + 0.5 / 24, 6);
  expect(within(grid).getByText('No shot here.')).toBeInTheDocument();
  expect(within(grid).getByText('Mara')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
});

it('names a gallery still before it can be sent, holds the model’s image limit, and can record a shot test', async () => {
  await show();
  await click('Show Runway models');
  await screen.findByLabelText('Model');
  await click('Add a gallery still');
  await click('Pick extra');
  expect(screen.getByRole('button', { name: 'Preview request' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Who or what it shows'), { target: { value: 'Tobias' } });
  await click(/Mara/, 'checkbox');
  await click(/Cabin/, 'checkbox');
  expect(screen.getByText('This model takes 2 images. Remove 1.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Preview request' })).toBeDisabled();
  await click(/Cabin/, 'checkbox');
  await click('Preview request');
  await screen.findByRole('region', { name: 'Request preview' });
  await click('Record this as a shot test', 'checkbox');
  fireEvent.change(screen.getByLabelText(/What must be visible/), { target: { value: 'Both rows stay occupied' } });
  await click('Upload and generate for 60 workspace credits');
  await waitFor(() => expect(api.submitFilmShotTest).toHaveBeenCalledExactlyOnceWith('wr-work-1', {
    ...draft, shotId: 'ROW1', condition: 'Both rows stay occupied', rerun: true,
    reference: { ...request, images: [{ filename: 'extra.png', role: 'cast', name: 'Tobias' }, { filename: 'mara.png' }], expectedRevision: preview.revision, expectedCredits: 60 },
  }, silent));
  expect(api.submitFilmReferenceTake).not.toHaveBeenCalled();
});

it('blocks a refused quote and links to the workspace when it is not connected', async () => {
  api.previewFilmReferenceTake.mockResolvedValue({ ...preview, cost: { credits: null, basis: 'Quoted.' }, blockers: [{ code: 'FILM_REFERENCE_QUOTE_UNAVAILABLE', message: 'Runway did not quote this combination, so it cannot be sent.' }] });
  await show();
  await click('Show Runway models');
  await screen.findByLabelText('Model');
  await click('Preview request');
  expect(await screen.findByText(/did not quote this combination/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Upload and generate' })).toBeDisabled();
  cleanup();
  api.getFilmReferenceOptions.mockResolvedValue({ ...options, connected: false });
  await show();
  expect(await screen.findByRole('link', { name: 'Runway Creative' })).toHaveAttribute('href', '/media/runway');
  expect(screen.queryByRole('button', { name: 'Show Runway models' })).toBeNull();
});

it('shows the frames a 2x shot really cuts on, on both sides', () => {
  const shot = (sceneId) => ({ sceneId, startSec: 0, endSec: 2, takes: [{ filename: `${sceneId}.mp4`, video: true }] });
  const fast = { speedFps: 24, clipStartSec: 1 };
  render(<FilmReferenceFrames source="rehearsal.mp4" clips={[{ filename: 'take.mp4', label: 'Take' }]} runs={[]} length={2} guides={[]}
    cut={{ shotId: 'ROW', previous: shot('A'), next: shot('B'), settings: { A: fast, B: fast } }} />);
  const load = (label) => {
    const video = screen.getByLabelText(label);
    Object.defineProperty(video, 'duration', { value: 8 });
    fireEvent.loadedMetadata(video);
    // The source frame on screen at 24 fps.
    return Math.floor(video.currentTime * 24);
  };
  // Source seconds 1 to 5: the last frame is 119, and the speed-up resample opens one frame in.
  expect(load('Last frame of A')).toBe(119);
  expect(load('First frame of B')).toBe(25);
});

it('reports a short clip on the side of a reversed shot that reads its far end', () => {
  const shot = (sceneId) => ({ sceneId, startSec: 0, endSec: 2, takes: [{ filename: `${sceneId}.mp4`, video: true }] });
  render(<FilmReferenceFrames source="rehearsal.mp4" clips={[{ filename: 'take.mp4', label: 'Take' }]} runs={[]} length={2} guides={[]}
    cut={{ shotId: 'ROW', previous: null, next: shot('B'), settings: { B: { reverse: true } } }} />);
  const video = screen.getByLabelText('First frame of B');
  Object.defineProperty(video, 'duration', { value: 1 });
  fireEvent.loadedMetadata(video);
  expect(screen.getByText('This clip ends at 1 s.')).toBeInTheDocument();
});
