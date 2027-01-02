import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { pictureCropStyle } from '../lib/videoFrame.js';
import { awaitPageLoaded } from '../test/pageLoadBarrier';

// Speed, reverse, mirror and the held last frame of a clip, through the real editor page.

vi.mock('../components/ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('../components/settings/MediaSettingsDrawer', () => ({ default: () => null }));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: [] }) }));
vi.mock('../services/apiWritersRoom.js', () => ({ getWritersRoomWork: async () => ({ title: 'Example film' }) }));

const api = vi.hoisted(() => ({ project: null, save: vi.fn() }));
vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getTimelineProject: async () => api.project,
  // Each take is 10 s long.
  getVideoHistoryByIds: async () => ['take-a', 'take-b', 'take-c'].map((id) => ({ id, prompt: id, filename: `${id}.mp4`, width: 64, height: 36, fps: 24, numFrames: 240 })),
  getGalleryImages: async () => [{ filename: 'title.png' }, { filename: 'card.png' }],
  updateTimelineProject: (...args) => api.save(...args),
  renderTimelineProject: vi.fn(), cancelTimelineRender: vi.fn(),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

const clip = (placementId, clipId, outSec, extra) => ({ type: 'clip', placementId, clipId, inSec: 0, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...extra });
const TEXT = { text: 'One year later', font: 'sans', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70, startSec: 1, endSec: 3 };

// Clip A plays 0s to 2s, B 2s to 6s with everything timed inside it, C 6s to 8s, then a still to 10s. The title is attached 1 s into B.
const cut = () => ({
  id: 'p1', name: 'Example', updatedAt: 'u1', schemaVersion: 2, clips: [],
  segments: [
    clip('a', 'take-a', 2),
    clip('b', 'take-b', 4, { fadeInSec: 2, fadeOutSec: 2, textEffect: TEXT, glitches: [{ atSec: 2, style: 'camera-flash', lengthSec: 0.25 }] }),
    clip('c', 'take-c', 2),
    { type: 'still', placementId: 's', assetKind: 'images', assetFile: 'card.png', durationSec: 2, fadeInSec: 0, fadeOutSec: 0 },
  ],
  overlays: [{
    type: 'image', placementId: 'title', assetKind: 'images', assetFile: 'title.png', startSec: 3, durationSec: 1, x: 0, y: 0, width: 0.25, opacity: 1, fadeInSec: 0, fadeOutSec: 0,
    attachment: { parentId: 'b', offsetSec: 1 },
  }],
  audio: { clipVolume: 1, tracks: [] },
});

beforeEach(() => {
  api.save.mockReset().mockResolvedValue({ updatedAt: 'u2' });
  api.project = cut();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  window.matchMedia = vi.fn((query) => ({ matches: query === '(min-width: 64rem)', media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});

const open = async () => {
  render(<RouterProvider router={createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] })} />);
  await awaitPageLoaded('Loading timeline project');
};
const lanes = () => within(screen.getByRole('group', { name: 'Timeline lanes' }));
const block = (name) => lanes().getByRole('button', { name });
const select = (name) => fireEvent.click(block(name));
const field = (name) => screen.getByRole('spinbutton', { name });
const setField = (name, value) => {
  fireEvent.change(field(name), { target: { value: String(value) } });
  fireEvent.blur(field(name));
};
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const playhead = () => screen.getByRole('slider', { name: 'Playhead position' });
// Where a clip's block starts, at 60 px a second.
const startOf = (name) => parseFloat(block(name).closest('[data-entry-key]').style.left) / 60;
const saved = async (calls = 1) => {
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(calls));
  return api.save.mock.lastCall[1];
};
const keepAttached = () => press('Apply');

describe('the speed of a clip', () => {
  it('keeps the text, the glitch and the attached title on their pictures, fits the fades and moves the later clips', async () => {
    await open();
    select(/^take-b \d/);
    setField('Speed', 24);
    expect(screen.getByRole('radio', { name: /^Stay with clip 2, take-b/ })).toBeChecked();
    keepAttached();
    const after = await saved();
    expect(after.segments[1]).toEqual({
      ...api.project.segments[1], speedFps: 24, fadeInSec: 1, fadeOutSec: 1,
      textEffect: { ...TEXT, startSec: 0.5, endSec: 1.5 },
      glitches: [{ atSec: 1, style: 'camera-flash', lengthSec: 0.25 }],
    });
    // The title was on the picture at 1 s of the file, which now plays half a second into the clip.
    expect(after.overlays[0]).toMatchObject({ startSec: 2.5, attachment: { parentId: 'b', offsetSec: 0.5 } });
    expect(block(/^take-b 2\.00s/)).toBeInTheDocument();
    expect(startOf(/^take-c/)).toBe(4);
    expect(screen.getByText('48 fps (2×)')).toBeInTheDocument();

    press('Undo speed change of take-b');
    const undone = await saved(2);
    expect([undone.segments, undone.overlays]).toEqual([api.project.segments, api.project.overlays]);
    press('Redo speed change of take-b');
    const redone = await saved(3);
    expect([redone.segments, redone.overlays]).toEqual([after.segments, after.overlays]);
  });

  it('goes back to normal, and stops the playhead at the end of a cut that got shorter', async () => {
    await open();
    select(/^take-c \d/);
    press('Play the clip one fps faster');
    expect((await saved()).segments[2].speedFps).toBe(1);
    fireEvent.change(playhead(), { target: { value: '9.5' } });
    setField('Speed', 24);
    expect((await saved(2)).segments[2].speedFps).toBe(24);
    expect([playhead().value, playhead().max]).toEqual(['9', '9']);
    press('Normal speed');
    expect((await saved(3)).segments).toEqual(api.project.segments);
    expect([playhead().value, playhead().max]).toEqual(['9', '10']);
  });

  it('keeps what sits in the held last frame at its distance from it', async () => {
    api.project.overlays = [];
    Object.assign(api.project.segments[1], { holdSec: 2, textEffect: { ...TEXT, startSec: 5, endSec: undefined }, glitches: undefined });
    await open();
    select(/^take-b \d/);
    setField('Speed', -12);
    expect((await saved()).segments[1].textEffect.startSec).toBe(9);
  });
});

describe('hold, reverse and mirror', () => {
  it('sets and clears each one, one undo step each', async () => {
    await open();
    select(/^take-c \d/);
    setField('Hold last frame (s)', 1.5);
    expect((await saved()).segments[2]).toMatchObject({ holdSec: 1.5, outSec: 2 });
    expect(block(/^take-c 3\.50s · hold/)).toBeInTheDocument();
    expect(startOf(/^card|still/)).toBe(9.5);
    setField('Hold last frame (s)', 0);

    for (const name of [/^Reverse/, /^Mirror/]) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
      expect(screen.getByRole('checkbox', { name })).toBeChecked();
    }
    expect((await saved(2)).segments[2]).toMatchObject({ reverse: true, mirror: true });
    press('Undo mirror change of take-c');
    expect(screen.getByRole('checkbox', { name: /^Mirror/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Reverse/ }));
    expect((await saved(3)).segments).toEqual(api.project.segments);
  });

  it('leaves a moving crop as it is, and the move takes the new length (#28325)', async () => {
    const crop = { x: 20, y: 50, zoom: 1.2, to: { x: 70, y: 50, zoom: 2 } };
    api.project.segments[2].crop = crop;
    await open();
    select(/^take-c \d/);
    fireEvent.change(playhead(), { target: { value: '6.5' } });
    const shows = (mirrored, progress) => expect(document.querySelector('video[src*="take-c"]').style.transform)
      .toBe(pictureCropStyle(crop, mirrored, progress).transform);
    shows(false, 0.25);
    setField('Speed', 24);
    shows(false, 0.5);
    setField('Hold last frame (s)', 1);
    shows(false, 0.25);
    fireEvent.click(screen.getByRole('checkbox', { name: /^Mirror/ }));
    shows(true, 0.25);
    fireEvent.click(screen.getByRole('checkbox', { name: /^Reverse/ }));
    // The picture plays backwards and the move does not.
    shows(true, 0.25);
    await waitFor(() => expect(api.save.mock.lastCall?.[1].segments[2]).toMatchObject({ speedFps: 24, holdSec: 1, mirror: true, reverse: true }));
    expect(api.save.mock.lastCall[1].segments[2].crop).toEqual(crop);
  });

  it('offers a still the mirror only', async () => {
    await open();
    select(/still · 2\.00s/);
    expect(screen.queryByRole('spinbutton', { name: 'Speed' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^Reverse/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Mirror/ }));
    expect((await saved()).segments[3].mirror).toBe(true);
  });
});

it('types in the speed field without cutting the clip', async () => {
  const user = userEvent.setup();
  await open();
  select(/^take-c \d/);
  await user.type(field('Speed'), 'sqw{ArrowUp}{ArrowLeft}');
  expect(playhead().value).toBe('6');
  await user.clear(field('Speed'));
  await user.type(field('Speed'), '12{Enter}');
  expect((await saved()).segments).toHaveLength(4);
  expect(api.save.mock.lastCall[1].segments[2].speedFps).toBe(12);
});

it.each([
  ['a cut that Film prepared', {}, 'Edits here do not update the Film. Update cut in Film refreshes this timeline from the film and replaces them.'],
  ['a copy, which Film leaves alone', { copy: true }, 'Edits here do not update the Film.'],
])('says what Film does with edits of %s', async (_name, extra, note) => {
  api.project.source = { kind: 'film', workId: 'w1', draftId: 'wr-draft-1', chapterId: null, ...extra };
  await open();
  select(/^take-c \d/);
  expect(screen.getByText(note)).toBeInTheDocument();
});
