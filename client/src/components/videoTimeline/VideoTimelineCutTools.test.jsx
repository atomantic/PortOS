import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { awaitPageLoaded } from '../../test/pageLoadBarrier';

// Slip and roll, driven through the editor page: what a press saves, what one Undo takes back, and what is refused.

const api = vi.hoisted(() => ({ project: null, history: [], updateTimelineProject: vi.fn() }));

vi.mock('../continuity/ContinuityReportBadge.jsx', () => ({ default: () => null }));
vi.mock('../settings/MediaSettingsDrawer', () => ({ default: () => null }));
vi.mock('../meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: [] }) }));
vi.mock('../../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 0 }),
  listMediaCollectionSummaries: async () => [],
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 0 }),
  getVideoHistoryByIds: async (ids) => api.history.filter((clip) => ids.includes(clip.id)),
  getTimelineProject: async () => api.project,
  listVideoHistory: async () => [],
  getGalleryImages: async (names) => names.map((filename) => ({ filename })),
  updateTimelineProject: (...args) => api.updateTimelineProject(...args),
  renderTimelineProject: vi.fn(),
  cancelTimelineRender: vi.fn(),
}));

const VideoTimelineEditor = (await import('../../pages/VideoTimelineEditor')).default;

const CLIP_A = '11111111-1111-4111-8111-111111111111';
const CLIP_B = '22222222-2222-4222-8222-222222222222';
const entry = (id, prompt) => ({ id, prompt, filename: `${prompt}.mp4`, width: 64, height: 36, fps: 24, numFrames: 240 });
const clip = (clipId, inSec, outSec, extra = {}) => ({ type: 'clip', clipId, inSec, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...extra });
const still = { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3, fadeInSec: 0, fadeOutSec: 0 };
const project = (segments) => ({ id: 'p1', name: 'Example Project', updatedAt: 'u1', schemaVersion: 2, segments, overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [] });

beforeEach(() => {
  window.matchMedia = vi.fn((query) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  api.history = [entry(CLIP_A, 'first'), entry(CLIP_B, 'second')];
  api.project = project([clip(CLIP_A, 2, 5), clip(CLIP_B, 1, 4), still]);
  api.updateTimelineProject.mockReset().mockResolvedValue({ updatedAt: 'u2' });
});

afterEach(() => vi.restoreAllMocks());

const open = async (block = /^first/) => {
  const router = createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] });
  const view = render(<RouterProvider router={router} />);
  await awaitPageLoaded('Loading timeline project');
  // The inspector's look list reads the saved looks when it first shows.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: block })); });
  return view;
};
const button = (name) => screen.getByRole('button', { name });
const press = (name) => fireEvent.click(button(name));
const offset = () => screen.getByRole('spinbutton', { name: 'Offset (frames)' });
const type = (value) => fireEvent.change(offset(), { target: { value } });
const undoButton = () => button(/^Undo/);
const trims = () => api.updateTimelineProject.mock.lastCall[1].segments.map((segment) => segment.durationSec ?? [segment.inSec, segment.outSec]);
const sourceTime = (label) => screen.getByRole('img', { name: label }).querySelector('video').currentTime;

describe('roll', () => {
  it('previews both sides, saves them as one edit and takes both back with one Undo', async () => {
    await open();
    press('Roll cut after');
    type('12');
    // Nothing is saved or changed while choosing.
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Applies +12 frames (0.500s on the timeline).')).toBeInTheDocument();
    // The last picture of the first clip (frame 131 of its source) and the first of the second (frame 36).
    expect(sourceTime('Before the cut')).toBeCloseTo(131.5 / 24, 5);
    expect(sourceTime('After the cut')).toBeCloseTo(36.5 / 24, 5);

    press('Apply');
    expect(screen.queryByRole('group', { name: 'Roll cut after' })).not.toBeInTheDocument();
    expect(button('Roll cut after')).toHaveFocus();
    expect(undoButton()).toHaveAccessibleName('Undo roll of first');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(1));
    expect(trims()).toEqual([[2, 5.5], [1.5, 4], 3]);

    fireEvent.click(undoButton());
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(trims()).toEqual([[2, 5], [1, 4], 3]));
  });

  it('rolls the cut before the second clip, limited to what both sides have', async () => {
    await open(/^second/);
    press('Roll cut before');
    type('-100');
    expect(screen.getByText('Limited from -100 by the start of the second clip\'s source.')).toBeInTheDocument();
    expect(button('−1 frame')).toHaveAttribute('aria-disabled', 'true');
    press('Apply');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    expect(trims()).toEqual([[2, 4], [0, 4], 3]);
  });
});

describe('a refused cut effect', () => {
  it('says why and saves nothing', async () => {
    api.project = project([clip(CLIP_A, 2, 5, { wipeOut: { style: 'iris', lengthSec: 1 } }), clip(CLIP_B, 1, 4)]);
    const view = await open();
    press('Roll cut after');
    type('60');
    expect(screen.getByText(/drop or shorten the wipe between clips 1 and 2/)).toBeInTheDocument();
    expect(screen.queryByText(/^Applies /)).not.toBeInTheDocument();
    press('Apply');
    view.unmount();
    expect(api.updateTimelineProject).not.toHaveBeenCalled();
  });
});

describe('an overlay attached to the second clip', () => {
  // 1 s into the second clip, which starts at 3 s.
  const logo = { type: 'image', assetKind: 'images', assetFile: 'plate.png', startSec: 4, durationSec: 1, placementId: 'logo-1', attachment: { parentId: 'shot-2', offsetSec: 1 } };
  const starts = () => api.updateTimelineProject.mock.lastCall[1].overlays.map(({ startSec }) => startSec);
  beforeEach(() => {
    api.project = { ...project([clip(CLIP_A, 2, 5), clip(CLIP_B, 1, 4, { placementId: 'shot-2' }), still]), overlays: [logo] };
  });

  it('stays over its picture when the cut before it rolls, once the user agrees', async () => {
    await open(/^second/);
    press('Roll cut before');
    type('12');
    press('Apply');
    const question = () => screen.queryByRole('group', { name: /attached overlays and sounds/ });
    fireEvent.click(within(question()).getByRole('button', { name: /Cancel/ }));
    // The planned roll is still there to change or apply.
    expect(offset()).toHaveValue(12);
    press('Apply');
    fireEvent.click(within(question()).getByRole('button', { name: /^Apply/ }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(trims()).toEqual([[2, 5.5], [1.5, 4], 3]);
    expect(starts()).toEqual([4]);
    expect(screen.queryByRole('spinbutton', { name: 'Offset (frames)' })).toBeNull();
  });

  it('keeps its time when its clip slips, without a question', async () => {
    await open(/^second/);
    press('Slip source');
    type('12');
    press('Apply');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(trims()).toEqual([[2, 5], [1.5, 4.5], 3]);
    expect(starts()).toEqual([4]);
  });
});

describe('slip', () => {
  it('steps with the keyboard and saves the moved source window', async () => {
    const user = userEvent.setup();
    await open();
    button('Slip source').focus();
    await user.keyboard('{Enter}');
    button('+1 frame').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Applies +1 frame (0.042s of source).')).toBeInTheDocument();
    await user.keyboard('{Enter}{Enter}');
    expect(offset()).toHaveValue(3);
    // The page removes the selected clip on Backspace and plays on Space; the offset field keeps both keys.
    expect(fireEvent.keyDown(offset(), { key: 'Backspace' })).toBe(true);
    expect(fireEvent.keyDown(offset(), { key: ' ', code: 'Space' })).toBe(true);
    expect(button(/^first/)).toBeInTheDocument();
    expect(sourceTime('First picture')).toBeCloseTo(51.5 / 24, 5);
    expect(sourceTime('Last picture')).toBeCloseTo(122.5 / 24, 5);
    button('Apply').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    expect(trims()).toEqual([[2.125, 5.125], [1, 4], 3]);
    expect(undoButton()).toHaveAccessibleName('Undo slip of first');
  });

  it('saves nothing after Cancel, Escape, an invalid or out-of-range offset, or choosing another clip', async () => {
    const view = await open();
    press('Slip source');
    type('12');
    press('Cancel');
    press('Slip source');
    expect(offset()).toHaveValue(0);
    fireEvent.keyDown(offset(), { key: 'Escape' });
    expect(button('Slip source')).toHaveFocus();
    press('Slip source');
    for (const [value, reason] of [
      ['', 'Enter a whole number of frames.'],
      ['1.5', 'Enter a whole number of frames.'],
      ['500', 'Only +120 frames are available: the picture reaches the end of the source.'],
      ['0', 'Choose a frame offset to apply.'],
    ]) {
      type(value);
      expect(screen.getByText(reason)).toBeInTheDocument();
      expect(button('Apply')).toHaveAttribute('aria-disabled', 'true');
      press('Apply');
    }
    type('12');
    press('Next clip');
    expect(screen.queryByRole('group', { name: 'Slip source' })).not.toBeInTheDocument();
    view.unmount();
    expect(api.updateTimelineProject).not.toHaveBeenCalled();
  });
});

describe('a lane that changed under the panel', () => {
  it('refuses the pending edit until it is started over', async () => {
    await open();
    press('Slip source');
    type('12');
    const volume = screen.getByRole('spinbutton', { name: 'Volume (×)' });
    fireEvent.change(volume, { target: { value: '2' } });
    fireEvent.blur(volume);
    expect(screen.getByText('The timeline changed since this opened, so nothing was applied.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    press('Start over');
    expect(offset()).toHaveValue(0);
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(1));
    expect(trims()).toEqual([[2, 5], [1, 4], 3]);
  });

  it('closes on a reload of a cut saved elsewhere, saving nothing of its own', async () => {
    api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'CONFLICT' }));
    await open();
    const volume = screen.getByRole('spinbutton', { name: 'Volume (×)' });
    fireEvent.change(volume, { target: { value: '2' } });
    fireEvent.blur(volume);
    await screen.findByRole('button', { name: 'Load saved version' });
    press('Slip source');
    type('12');
    await act(async () => press('Load saved version'));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Slip source' })).not.toBeInTheDocument());
    expect(api.updateTimelineProject).toHaveBeenCalledTimes(1);
  });
});

describe('disabled reasons', () => {
  it('names why each edit is unavailable', async () => {
    api.project = project([clip(CLIP_A, 2, 5, { holdSec: 1 }), still]);
    await open();
    expect(button('Roll cut after')).toHaveAccessibleDescription('Roll cut after: The first clip holds its last frame, so its end cannot roll.');
    expect(button('Roll cut before')).toHaveAccessibleDescription('Roll cut before: This is the first clip.');
    press('Roll cut after');
    expect(screen.queryByRole('spinbutton', { name: 'Offset (frames)' })).not.toBeInTheDocument();
    press('Next clip');
    const tools = within(screen.getByRole('region', { name: 'Inspector' }));
    expect(tools.getByRole('button', { name: 'Slip source' })).toHaveAccessibleDescription('Slip source: A still has no source footage to slip.');
    expect(tools.getByRole('button', { name: 'Roll cut after' })).toHaveAccessibleDescription('Roll cut after: This is the last clip.');
  });
});
