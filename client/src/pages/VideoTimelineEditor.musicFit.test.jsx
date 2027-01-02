/** Fit music to cut, mounted in the editor: the plan, the audition, Apply as one edit, its undo, and everything that must leave the cut alone. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { awaitPageLoaded } from '../test/pageLoadBarrier';

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: toast }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
const api = vi.hoisted(() => ({ project: null, saved: [], music: [], plan: vi.fn(), apply: vi.fn(), play: vi.fn(), stop: vi.fn() }));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: api.music }) }));
vi.mock('../services/apiMusicFit.js', () => ({
  planMusicFit: (...args) => api.plan(...args), applyMusicFit: (...args) => api.apply(...args),
}));
vi.mock('../lib/musicFitPlayback.js', () => ({ createFitPlayer: () => ({ play: api.play, stop: api.stop }) }));
vi.mock('../components/videoTimeline/TimelineProposalDrawer', () => ({ default: () => null }));
vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  getTimelineProject: async () => api.project,
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getVideoHistoryByIds: async () => [],
  getGalleryImages: async () => [{ filename: 'plate.png' }],
  updateTimelineProject: async (_id, patch) => { api.saved.push(patch); return { updatedAt: `u${api.saved.length + 1}` }; },
  renderTimelineProject: vi.fn(),
  cancelTimelineRender: vi.fn(),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

// Both are attached to the picture, so a fit that lost an id or a link would show in what is saved.
const attachment = { parentId: 'plate', offsetSec: 0 };
const other = { placementId: 'rain', attachment, assetKind: 'music', assetFile: 'rain.wav', label: 'Rain', startSec: 0, offsetSec: 0, durationSec: 24, volume: 0.4, fadeInSec: 0, fadeOutSec: 0 };
const bed = { placementId: 'theme', attachment, assetKind: 'music', assetFile: 'score.wav', label: 'Evening Theme', startSec: 0, offsetSec: 1, durationSec: 30, volume: 0.6, fadeInSec: 0.5, fadeOutSec: 2 };
const seams = [
  { id: '1-2', outSec: 9, inSec: 16, fadeSec: 0.06, curve: 'tri', durationSec: 24, removedSec: 7, offBySec: 0, removedBeats: 16, wholeBars: true, confidence: 1, rating: 'strong' },
  { id: '3-4', outSec: 11, inSec: 18.4, fadeSec: 0.06, curve: 'qsin', durationSec: 23.6, removedSec: 7.4, offBySec: -0.4, removedBeats: 17, wholeBars: false, confidence: 0.7, rating: 'fair' },
];
const planned = { planId: 'a'.repeat(32), range: { startSec: 1, endSec: 32 }, targetSec: 24, protect: { startSec: 3.5, endSec: 3.5 }, bpm: 120, seams };
const made = { filename: 'music-fit-Evening-Theme-24000-0123456789abcdef.wav', durationSec: 24, recipe: {} };
const deferred = () => { const parts = {}; parts.promise = new Promise((resolve, reject) => Object.assign(parts, { resolve, reject })); return parts; };

beforeEach(() => {
  vi.clearAllMocks();
  api.saved = [];
  api.music = [{ filename: 'score.wav' }, { filename: 'rain.wav' }];
  api.project = {
    id: 'p1', name: 'Example Project', updatedAt: 'u1', schemaVersion: 2,
    segments: [{ type: 'still', placementId: 'plate', assetKind: 'images', assetFile: 'plate.png', durationSec: 24, fadeInSec: 0, fadeOutSec: 0 }],
    overlays: [], audio: { clipVolume: 1, tracks: [other, bed] }, clips: [],
  };
  api.plan.mockReset().mockResolvedValue(planned);
  api.apply.mockReset().mockImplementation(async () => { api.music = [...api.music, { filename: made.filename }]; return made; });
  api.play.mockReset().mockResolvedValue(true);
  window.matchMedia = vi.fn((query) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});

const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const setField = (name, value) => {
  const field = screen.getByRole('spinbutton', { name });
  fireEvent.change(field, { target: { value: String(value) } });
  fireEvent.blur(field);
};
const flushed = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 450); }); });

async function openFit() {
  const router = createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] });
  const view = render(<RouterProvider router={router} />);
  await awaitPageLoaded('Loading timeline project');
  press('Evening Theme');
  press('Fit music to cut');
  await waitFor(() => expect(api.plan).toHaveBeenCalled());
  return view;
}
const panel = () => within(screen.getByRole('region', { name: 'Fit music to cut' }));

describe('Fit music to cut', () => {
  it('plans the selected track, shows what each join gives, and changes nothing by itself', async () => {
    await openFit();
    expect(api.plan).toHaveBeenLastCalledWith('p1', { trackIndex: 1, assetKind: 'music', assetFile: 'score.wav', playedPartOnly: false }, expect.objectContaining({ silent: true }));
    expect(await screen.findByRole('radio', { name: /At 0:08\.0, strong match\s*Removes 7\.00 s \(4 bars\)/ })).toBeChecked();
    expect(panel().getByText(/Plays 24\.00 s of 24\.00 s asked: exact length/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /fair match.*17 beats, so the bar shifts/ }));
    expect(panel().getByText(/Plays 23\.60 s of 24\.00 s asked: 0\.40 s shorter than asked/)).toBeInTheDocument();
    await flushed();
    expect(api.saved).toEqual([]);
    expect(api.apply).not.toHaveBeenCalled();
  });

  it('plans again with the changed settings, from the saved cut', async () => {
    await openFit();
    await screen.findByRole('button', { name: 'Apply' });
    setField('Keep start (s)', 6);
    await waitFor(() => expect(api.plan).toHaveBeenCalledTimes(2));
    expect(api.plan.mock.lastCall[1]).toMatchObject({ protectStartSec: 6 });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Fit only the part this track plays now' }));
    await waitFor(() => expect(api.plan.mock.lastCall[1]).toMatchObject({ protectStartSec: 6, playedPartOnly: true }));
    setField('Source offset (s)', 2);
    await waitFor(() => expect(api.plan).toHaveBeenCalledTimes(4));
    expect(api.saved.at(-1).audio.tracks[1].offsetSec).toBe(2);
  });

  it('auditions the join and the whole score from the original file, fitted or not', async () => {
    await openFit();
    fireEvent.click(await screen.findByRole('button', { name: 'Hear the join' }));
    expect(api.play).toHaveBeenLastCalledWith(expect.objectContaining({ url: '/data/music/score.wav', volume: 0.6 }));
    const [out, back] = api.play.mock.lastCall[0].parts;
    expect(out.sourceSec + out.durationSec).toBeCloseTo(9.03, 6);
    expect(back.sourceSec).toBeCloseTo(15.97, 6);
    await screen.findByRole('button', { name: 'Stop' });
    // Switching while it plays goes on with the other version.
    press('Original');
    await waitFor(() => expect(api.play).toHaveBeenCalledTimes(2));
    expect(api.play.mock.lastCall[0].parts).toEqual([{ atSec: 0, sourceSec: 6, durationSec: 6 }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    press('Hear it all');
    await screen.findByRole('button', { name: 'Stop' });
    expect(api.play.mock.lastCall[0].parts).toEqual([{ atSec: 0, sourceSec: 1, durationSec: 31 }]);
    expect(api.saved).toEqual([]);
  });

  it('stops the audition when the Suggest edits panel opens, which plays the cut itself', async () => {
    await openFit();
    fireEvent.click(await screen.findByRole('button', { name: 'Hear it all' }));
    await screen.findByRole('button', { name: 'Stop' });
    api.stop.mockClear();
    press('Suggest edits');
    await waitFor(() => expect(api.stop).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('puts the fitted score on the track as one edit, which one Undo takes back exactly', async () => {
    await openFit();
    fireEvent.click(await screen.findByRole('radio', { name: /fair match/ }));
    // A second press while the first one runs asks for nothing more.
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole('button', { name: 'Writing the score…' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo fit of Evening Theme' })).toBeInTheDocument());
    expect(api.apply).toHaveBeenCalledTimes(1);
    expect(api.apply.mock.lastCall[1]).toMatchObject({ trackIndex: 1, assetFile: 'score.wav', planId: planned.planId, seamId: '3-4' });
    await waitFor(() => expect(api.saved).toHaveLength(1));
    expect(api.saved[0]).toMatchObject({ segments: api.project.segments, overlays: [] });
    expect(api.saved[0].audio.tracks).toEqual([other, { ...bed, assetFile: made.filename, label: 'Evening Theme · fitted', offsetSec: 0, durationSec: 24 }]);
    expect(screen.queryByText(/Source missing/)).not.toBeInTheDocument();
    press('Undo fit of Evening Theme');
    await waitFor(() => expect(api.saved).toHaveLength(2));
    expect(api.saved[1].audio.tracks).toEqual([other, bed]);
  });

  it('says when a later trim leaves the fitted score past the picture, until a new fit or a trim by hand', async () => {
    // Nothing attached to the picture, so trimming it asks no question.
    api.project = { ...api.project, audio: { clipVolume: 1, tracks: [other, bed].map(({ attachment: _attachment, ...track }) => track) } };
    await openFit();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fit music to cut' })).toBeInTheDocument());
    expect(screen.queryByText(/the picture$/)).toBeNull();

    press(/still · 24\.00s/);
    setField('Hold (s)', 20.8);
    press('Evening Theme · fitted');
    expect(screen.getByText('Ends 3.2 s after the picture')).toBeInTheDocument();

    const refitted = { ...made, filename: 'music-fit-Evening-Theme-20800-0123456789abcdef.wav', durationSec: 20.8 };
    api.apply.mockImplementationOnce(async () => { api.music = [...api.music, { filename: refitted.filename }]; return refitted; });
    press('Fit again');
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fit music to cut' })).toBeInTheDocument());
    expect(screen.queryByText(/the picture$/)).toBeNull();

    setField('Duration (s)', 10);
    expect(screen.queryByText(/the picture$/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Fit music to cut' })).toBeInTheDocument();
  });

  it('leaves the cut alone and says why when the score cannot be fitted or written', async () => {
    api.plan.mockRejectedValueOnce(new Error('PortOS found no steady beat to join this score on.'));
    await openFit();
    expect(await screen.findByRole('alert')).toHaveTextContent(/found no steady beat to join this score on\.\s*Nothing was changed\. To trim by hand instead, set Duration and Fade out above\./);
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    press('Plan again');
    api.apply.mockRejectedValueOnce(new Error('FFmpeg could not write the fitted score.'));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('FFmpeg could not write the fitted score.');
    await flushed();
    expect(api.saved).toEqual([]);
  });

  it('cancels a running Apply, by hand and when the cut changes under it', async () => {
    const running = [];
    api.apply.mockImplementation((_id, _body, { signal }) => {
      running.push(signal);
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    });
    const view = await openFit();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    press('Cancel');
    expect(running[0].aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(running).toHaveLength(2);
    setField('Volume (×)', 0.9);
    await waitFor(() => expect(running[1].aborted).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    view.unmount();
    expect(running[2].aborted).toBe(true);
    expect(api.saved.every(({ audio }) => audio.tracks[1].assetFile === 'score.wav')).toBe(true);
  });

  it('does not put a score on a cut that changed while it was written', async () => {
    const writing = deferred();
    api.apply.mockReturnValue(writing.promise);
    await openFit();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    setField('Volume (×)', 0.9);
    await act(async () => writing.resolve(made));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('The fitted score was already written. It is in the music library.'));
    await flushed();
    expect(api.saved.at(-1).audio.tracks).toEqual([other, { ...bed, volume: 0.9 }]);
  });

  it('is offered only for an audio track under a picture', async () => {
    api.project = { ...api.project, segments: [] };
    const router = createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] });
    render(<RouterProvider router={router} />);
    await awaitPageLoaded('Loading timeline project');
    press('Evening Theme');
    expect(screen.queryByRole('button', { name: 'Fit music to cut' })).not.toBeInTheDocument();
  });
});
