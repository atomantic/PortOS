import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { awaitPageLoaded } from '../test/pageLoadBarrier';

// Trimming by the edges of a block, through the real editor page.

vi.mock('../components/ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('../components/settings/MediaSettingsDrawer', () => ({ default: () => null }));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: [{ filename: 'score.wav', label: 'Score' }] }) }));

const api = vi.hoisted(() => ({ project: null, save: vi.fn() }));
vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getTimelineProject: async () => api.project,
  // Each take is 10 s long.
  getVideoHistoryByIds: async () => ['take-a', 'take-b'].map((id) => ({ id, prompt: id, filename: `${id}.mp4`, width: 64, height: 36, fps: 24, numFrames: 240 })),
  getGalleryImages: async () => [{ filename: 'title.png' }],
  updateTimelineProject: (...args) => api.save(...args),
  renderTimelineProject: vi.fn(), cancelTimelineRender: vi.fn(),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

const clip = (placementId, clipId, outSec) => ({ type: 'clip', placementId, clipId, inSec: 0, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1 });

// Clip A plays 0s to 2s, clip B 2s to 6s, then a still to 8s. The sound runs under all of the clips.
const cut = () => ({
  id: 'p1', name: 'Example', updatedAt: 'u1', schemaVersion: 2, clips: [],
  segments: [clip('a', 'take-a', 2), clip('b', 'take-b', 4), { type: 'still', placementId: 's', assetKind: 'images', assetFile: 'title.png', durationSec: 2, fadeInSec: 0, fadeOutSec: 0 }],
  overlays: [],
  audio: { clipVolume: 1, tracks: [{ placementId: 'score', assetKind: 'music', assetFile: 'score.wav', startSec: 0, offsetSec: 0, durationSec: 6, volume: 1, fadeInSec: 0, fadeOutSec: 0 }] },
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
const select = (name) => fireEvent.click(lanes().getByRole('button', { name }));
const handle = (name) => screen.getByRole('slider', { name });
const drag = (element, dx) => {
  fireEvent.pointerDown(element, { pointerId: 1, button: 0, clientX: 500, clientY: 10 });
  fireEvent.pointerMove(element, { pointerId: 1, clientX: 500 + dx, clientY: 10 });
};
const release = (element) => fireEvent.pointerUp(element, { pointerId: 1 });
// The zoom starts at 60 px a second.
const trimBy = (name, dx) => { const element = handle(name); drag(element, dx); release(element); };
const undo = () => screen.getByRole('button', { name: /^Undo/ });
const saved = async (calls = 1) => {
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(calls));
  return api.save.mock.lastCall[1];
};

describe('dragging the edge of a clip', () => {
  it('shows the new length while dragging, then saves once and undoes in one step', async () => {
    await open();
    select(/^take-a \d/);
    const end = handle('Trim end of take-a');
    drag(end, 60);
    drag(end, 120);
    expect(screen.getByTestId('trim-length')).toHaveTextContent('4.00s');
    expect(undo()).toHaveAttribute('aria-disabled');
    expect(api.save).not.toHaveBeenCalled();
    release(end);
    expect((await saved()).segments[0]).toMatchObject({ inSec: 0, outSec: 4 });
    fireEvent.click(undo());
    expect(undo()).toHaveAttribute('aria-disabled');
    expect((await saved(2)).segments).toEqual(api.project.segments);
  });

  it('changes In from the start edge, and stops at the last frame of the source', async () => {
    await open();
    select(/^take-a \d/);
    trimBy('Trim start of take-a', 60);
    trimBy('Trim end of take-a', 6000);
    expect((await saved()).segments[0]).toMatchObject({ inSec: 1, outSec: 10 });
  });

  it('puts the clip back on Escape, with nothing to save or undo', async () => {
    await open();
    select(/^take-a \d/);
    const end = handle('Trim end of take-a');
    drag(end, 120);
    fireEvent.keyDown(window, { key: 'Escape' });
    release(end);
    expect(screen.queryByTestId('trim-length')).not.toBeInTheDocument();
    expect(lanes().getByRole('button', { name: /^take-a 2\.00s/ })).toBeInTheDocument();
    expect(undo()).toHaveAttribute('aria-disabled');
  });

  it('steps a frame with an arrow key and ten with Shift, and a held key is one undo step', async () => {
    await open();
    select(/^take-a \d/);
    const end = handle('Trim end of take-a');
    fireEvent.keyDown(end, { key: 'ArrowLeft' });
    fireEvent.keyDown(end, { key: 'ArrowLeft', shiftKey: true, repeat: true });
    expect((await saved()).segments[0].outSec).toBeCloseTo(2 - 11 / 24);
    fireEvent.click(undo());
    expect(undo()).toHaveAttribute('aria-disabled');
  });

  it('gives a still an end handle only', async () => {
    await open();
    select(/still · 2\.00s/);
    expect(screen.queryByRole('slider', { name: /^Trim start of/ })).not.toBeInTheDocument();
    trimBy(/^Trim end of/, 60);
    expect((await saved()).segments[2]).toMatchObject({ durationSec: 3 });
  });
});

describe('dragging the edge of a sound', () => {
  it('snaps its end to a cut', async () => {
    await open();
    select('Score');
    // 6 s less 236 px is 2.07 s, within reach of the cut at 2 s.
    trimBy('Trim end of Score', -236);
    expect((await saved()).audio.tracks[0]).toMatchObject({ startSec: 0, offsetSec: 0, durationSec: 2 });
  });

  it('keeps the rest of the sound against the picture when its start moves', async () => {
    await open();
    select('Score');
    trimBy('Trim start of Score', 60);
    expect((await saved()).audio.tracks[0]).toMatchObject({ startSec: 1, offsetSec: 1, durationSec: 5 });
  });
});

describe('the page keys beside fields and handles', () => {
  const playhead = () => screen.getByRole('slider', { name: 'Playhead position' });
  const field = (name) => screen.getByRole('spinbutton', { name });

  it('leaves the arrows of a focused trim handle to the handle', async () => {
    await open();
    select(/^take-a \d/);
    const before = playhead().value;
    const end = handle('Trim end of take-a');
    for (const key of ['ArrowLeft', '.', 'ArrowDown']) fireEvent.keyDown(end, { key });
    expect(playhead().value).toBe(before);
    expect((await saved()).segments).toHaveLength(3);
    expect(api.save.mock.lastCall[1].segments[0].outSec).toBeCloseTo(2 - 1 / 24);
  });

  it.each([
    ['the ruler', async (user) => {
      // One second in, at 60 px a second.
      await user.pointer({ keys: '[MouseLeft]', target: handle('Timeline ruler'), coords: { clientX: 60 } });
      return handle('Timeline ruler');
    }],
    ['a trim handle', async () => {
      select(/^take-a \d/);
      fireEvent.change(playhead(), { target: { value: '1' } });
      const end = handle('Trim end of take-a');
      act(() => end.focus());
      return end;
    }],
  ])('splits with S while %s has the focus, in one undo step', async (_name, place) => {
    const user = userEvent.setup();
    await open();
    const focused = await place(user);
    expect(focused).toHaveFocus();
    await user.keyboard('s');
    expect((await saved()).segments).toHaveLength(4);
    fireEvent.click(undo());
    expect(undo()).toHaveAttribute('aria-disabled');
    expect((await saved(2)).segments).toEqual(api.project.segments);
  });

  it('moves In and Out by one source frame, and a look at the field saves nothing', async () => {
    await open();
    select(/^take-a \d/);
    const out = field('Out (s)');
    fireEvent.focus(out);
    fireEvent.blur(out);
    expect(out).toHaveValue(2);
    expect(undo()).toHaveAttribute('aria-disabled');

    fireEvent.keyDown(field('In (s)'), { key: 'ArrowUp' });
    expect(field('In (s)').value).toBe('0.042');
    fireEvent.keyDown(field('Out (s)'), { key: 'ArrowDown' });
    fireEvent.keyDown(field('Out (s)'), { key: 's' });
    const [first] = (await saved()).segments;
    expect(first.inSec).toBeCloseTo(1 / 24, 10);
    expect(first.outSec).toBeCloseTo(2 - 1 / 24, 10);
    expect(api.save.mock.lastCall[1].segments).toHaveLength(3);
  });
});
