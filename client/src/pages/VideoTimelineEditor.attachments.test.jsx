import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { awaitPageLoaded } from '../test/pageLoadBarrier';

// Overlays and sounds attached to a clip, through the real editor page: the link controls, the edits that move them and the
// question an edit asks before it takes one off its clip.

const undoToast = vi.hoisted(() => vi.fn());
vi.mock('../components/ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: undoToast }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('../components/settings/MediaSettingsDrawer', () => ({ default: () => null }));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: [{ filename: 'thunder.wav', label: 'Thunder' }, { filename: 'score.wav', label: 'Score' }] }) }));

const api = vi.hoisted(() => ({ project: null, save: vi.fn() }));
vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getTimelineProject: async () => api.project,
  getVideoHistoryByIds: async () => ['take-a', 'take-b'].map((id) => ({ id, prompt: id, filename: `${id}.mp4`, width: 64, height: 36, fps: 24, numFrames: 240 })),
  getGalleryImages: async () => [{ filename: 'title.png' }, { filename: 'logo.png' }],
  updateTimelineProject: (...args) => api.save(...args),
  renderTimelineProject: vi.fn(), cancelTimelineRender: vi.fn(),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

const clip = (placementId, clipId, outSec) => ({ type: 'clip', placementId, clipId, inSec: 0, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1 });
const sound = (placementId, assetFile, startSec, durationSec) => ({ placementId, assetKind: 'music', assetFile, startSec, offsetSec: 0, durationSec, volume: 1, fadeInSec: 0, fadeOutSec: 0 });
const picture = (placementId, assetFile, startSec) => ({ type: 'image', placementId, assetKind: 'images', assetFile, startSec, durationSec: 1, x: 0, y: 0, width: 0.25, opacity: 1, fadeInSec: 0, fadeOutSec: 0 });
const toB = (startSec) => ({ attachment: { parentId: 'b', offsetSec: Math.round((startSec - 2) * 10) / 10 } });

// Clip A plays 0s to 2s, clip B 2s to 6s. The title and the thunder belong to B; the logo and the score to nothing.
const cut = ({ title = 2.4, thunder = 2.4 } = {}) => ({
  id: 'p1', name: 'Example', updatedAt: 'u1', schemaVersion: 2, clips: [],
  segments: [clip('a', 'take-a', 2), clip('b', 'take-b', 4)],
  overlays: [{ ...picture('title', 'title.png', title), ...toB(title) }, picture('logo', 'logo.png', 1)],
  audio: { clipVolume: 1, tracks: [{ ...sound('thunder', 'thunder.wav', thunder, 1), ...toB(thunder) }, sound('score', 'score.wav', 0, 6)] },
});

beforeEach(() => {
  api.save.mockReset().mockResolvedValue({ updatedAt: 'u2' });
  undoToast.mockClear();
  api.project = cut();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  window.matchMedia = vi.fn((query) => ({ matches: query === '(min-width: 64rem)', media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => vi.restoreAllMocks());

const open = async () => {
  render(<RouterProvider router={createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] })} />);
  await awaitPageLoaded('Loading timeline project');
};
const button = (name) => screen.getByRole('button', { name });
const block = (name) => fireEvent.click(button(name));
const CLIP_A = /^take-a \d/;
const CLIP_B = /^take-b \d/;
const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });
const setField = (name, value) => {
  const field = screen.getByRole('spinbutton', { name });
  fireEvent.change(field, { target: { value: String(value) } });
  fireEvent.blur(field);
};
const undoCount = () => (button(/^Undo/).getAttribute('aria-disabled') ? 0 : 1);
const question = () => screen.queryByRole('group', { name: 'What should happen to the attached overlays and sounds?' });
const choices = (name) => within(within(question()).getByRole('group', { name }));
const lastSave = async (calls = 1) => {
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(calls));
  return api.save.mock.lastCall[1];
};
const starts = ({ overlays, audio }) => Object.fromEntries([...overlays, ...audio.tracks].map((entry) => [entry.placementId, entry.startSec]));
const LEFT_ALONE = { logo: 1, score: 0 };

describe('a moved clip', () => {
  it('takes its title and sound along in one save, and one Undo puts everything back', async () => {
    await open();
    block(CLIP_B);
    block('Move earlier');
    expect(question()).toBeNull();
    const moved = await lastSave();
    expect(moved.supportsAttachments).toBe(true);
    expect(moved.segments.map((segment) => segment.placementId)).toEqual(['b', 'a']);
    expect(starts(moved)).toEqual({ title: 0.4, thunder: 0.4, ...LEFT_ALONE });
    expect(moved.audio.tracks[0].attachment).toEqual({ parentId: 'b', offsetSec: 0.4 });

    block('Undo move of take-b');
    expect(undoCount()).toBe(0);
    const undone = await lastSave(2);
    expect([undone.segments, undone.overlays, undone.audio]).toEqual([api.project.segments, api.project.overlays, api.project.audio]);
  });

  it('is held when a sound would start before the timeline, and says so', async () => {
    api.project = cut({ thunder: 1.5 });
    await open();
    block(CLIP_B);
    block('Move earlier');
    const thunder = choices('Audio: Thunder');
    expect(within(question()).getByText('Staying attached would start it 0.50 s before the timeline begins.')).toBeInTheDocument();
    expect(thunder.queryByRole('radio', { name: /Stay with/ })).toBeNull();
    expect(within(question()).getByRole('button', { name: 'Apply' })).toBeDisabled();
    fireEvent.click(thunder.getByRole('radio', { name: 'Detach and stay at 0:01.50' }));
    fireEvent.click(within(question()).getByRole('button', { name: 'Apply' }));
    const saved = await lastSave();
    expect(starts(saved)).toEqual({ title: 0.4, thunder: 1.5, ...LEFT_ALONE });
    expect(saved.audio.tracks[0]).not.toHaveProperty('attachment');
  });
});

describe('an edit around what is attached', () => {
  it('asks before a split and hands each entry to the part with its moment', async () => {
    api.project = cut({ thunder: 4 });
    await open();
    seekTo(3);
    button('Split').focus();
    block('Split');
    // The keyboard is in the question, and Escape gives it back with nothing changed.
    expect(question()).toHaveFocus();
    expect(within(question()).queryByRole('group', { name: 'Overlay: title.png' })).toBeNull();
    fireEvent.keyDown(question(), { key: 'Escape' });
    expect(question()).toBeNull();
    await waitFor(() => expect(button('Split')).toHaveFocus());
    expect(undoCount()).toBe(0);
    expect(screen.getAllByRole('button', { name: CLIP_B })).toHaveLength(1);

    block('Split');
    expect(choices('Audio: Thunder').getByRole('radio', { name: 'Stay with clip 3, take-b, starting at 0:04.00' })).toBeChecked();
    fireEvent.click(within(question()).getByRole('button', { name: 'Apply' }));
    expect(screen.getByText('Clip 3 of 3')).toBeInTheDocument();
    const { segments, overlays, audio } = await lastSave();
    expect(segments.slice(0, 2).map((segment) => segment.placementId)).toEqual(['a', 'b']);
    expect(new Set(segments.map((segment) => segment.placementId)).size).toBe(3);
    expect(overlays[0]).toMatchObject({ startSec: 2.4, attachment: { parentId: 'b', offsetSec: 0.4 } });
    expect(audio.tracks[0]).toMatchObject({ startSec: 4, attachment: { parentId: segments[2].placementId, offsetSec: 1 } });
    block(/^Undo split/);
    expect(undoCount()).toBe(0);
  });

  it('keeps a sound on its picture when the head of the clip is trimmed, and asks for one whose picture is cut off', async () => {
    api.project = cut({ thunder: 4 });
    await open();
    block(CLIP_B);
    setField('In (s)', 1);
    expect(choices('Audio: Thunder').getByRole('radio', { name: 'Stay with clip 2, take-b, starting at 0:03.00' })).toBeChecked();
    const title = choices('Overlay: title.png');
    expect(title.getByText('The moment it is attached to is no longer in the timeline.')).toBeInTheDocument();
    expect(title.getAllByRole('radio')).toHaveLength(2);
    expect(within(question()).getByRole('button', { name: 'Apply' })).toBeDisabled();
    fireEvent.click(title.getByRole('radio', { name: /^Remove from the timeline/ }));
    fireEvent.click(within(question()).getByRole('button', { name: 'Apply' }));
    const saved = await lastSave();
    expect(saved.segments[1]).toMatchObject({ placementId: 'b', inSec: 1 });
    expect(starts(saved)).toEqual({ thunder: 3, ...LEFT_ALONE });
  });

  it('asks before a removal, also from the keyboard, and does nothing on Cancel', async () => {
    const user = userEvent.setup();
    await open();
    const remove = button('Remove take-b from timeline');
    remove.focus();
    await user.keyboard('{Enter}');
    expect(question()).toHaveFocus();
    const radios = within(question()).getAllByRole('radio');
    expect(radios.map((radio) => radio.checked)).toEqual([false, false, false, false]);
    await user.click(within(question()).getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(undoToast).not.toHaveBeenCalled();
    expect(undoCount()).toBe(0);

    remove.focus();
    await user.keyboard('{Enter}');
    for (const name of ['Overlay: title.png', 'Audio: Thunder']) fireEvent.click(choices(name).getByRole('radio', { name: /^Detach/ }));
    await user.click(within(question()).getByRole('button', { name: 'Apply' }));
    expect(undoToast).toHaveBeenCalledOnce();
    const saved = await lastSave();
    expect(saved.segments.map((segment) => segment.placementId)).toEqual(['a']);
    expect(starts(saved)).toEqual({ title: 2.4, thunder: 2.4, ...LEFT_ALONE });
    expect(JSON.stringify(saved)).not.toContain('attachment');
    block('Undo removal of take-b');
    expect(screen.getAllByTestId('attached-mark')).toHaveLength(2);
  });

  it('drops the question when another change makes it stale', async () => {
    await open();
    block(CLIP_A);
    setField('Volume (×)', 0.5);
    block(CLIP_B);
    block('Remove from timeline');
    expect(question()).not.toBeNull();
    block('Undo volume change of take-a');
    expect(question()).toBeNull();
    expect(screen.getByText('Clip 2 of 2')).toBeInTheDocument();
  });
});

describe('the attachment controls', () => {
  it('attach an entry to the clip at the playhead or a chosen one, and detach it, without moving it', async () => {
    const user = userEvent.setup();
    await open();
    block('Score');
    const panel = within(screen.getByRole('group', { name: 'Attachment' }));
    const status = panel.getByRole('status');
    expect(status).toHaveTextContent('Pinned to program time. Edits to clips do not move it.');
    expect(panel.getByRole('button', { name: 'Detach and keep this time' })).toHaveAttribute('aria-disabled', 'true');

    seekTo(3);
    panel.getByRole('button', { name: 'Attach to clip at playhead' }).focus();
    await user.keyboard('{Enter}');
    expect(status).toHaveTextContent('Attached to clip 2, take-b. It starts 2.00 s before the clip begins.');
    expect((await lastSave()).audio.tracks[1]).toMatchObject({ startSec: 0, attachment: { parentId: 'b', offsetSec: -2 } });

    const select = panel.getByRole('combobox', { name: 'Clip' });
    expect(select).toHaveDisplayValue('2. take-b');
    await user.selectOptions(select, '1. take-a');
    await user.click(panel.getByRole('button', { name: 'Attach to this clip' }));
    expect(status).toHaveTextContent('Attached to clip 1, take-a. It starts with the clip.');
    // A typed start keeps the link and changes its distance.
    setField('Start (s)', 0.5);
    expect(status).toHaveTextContent('It starts 0.50 s after the clip begins.');

    const detach = panel.getByRole('button', { name: 'Detach and keep this time' });
    detach.focus();
    await user.keyboard('{Enter}');
    expect(detach).toHaveFocus();
    expect(status).toHaveTextContent('Pinned to program time');
    await waitFor(() => expect(api.save.mock.lastCall[1].audio.tracks[1]).toEqual({ ...api.project.audio.tracks[1], startSec: 0.5 }));
    block('Undo detachment of Score');
    expect(status).toHaveTextContent('Attached to clip 1');
  });

  it('gives a project from before placement ids its ids once, which stay through the next save', async () => {
    const old = cut();
    const strip = ({ placementId: _id, attachment: _attachment, ...entry }) => entry;
    api.project = { ...old, segments: old.segments.map(strip), overlays: old.overlays.map(strip), audio: { ...old.audio, tracks: old.audio.tracks.map(strip) } };
    await open();
    await act(async () => {});
    expect(api.save).not.toHaveBeenCalled();
    block(CLIP_A);
    setField('Volume (×)', 0.5);
    const ids = ({ segments, overlays, audio }) => [...segments, ...overlays, ...audio.tracks].map((entry) => entry.placementId);
    const first = ids(await lastSave());
    expect(new Set(first).size).toBe(6);
    block(/^Undo volume/);
    expect(ids(await lastSave(2))).toEqual(first);
  });
});
