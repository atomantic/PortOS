import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MAX_SEGMENTS } from '../../../server/lib/video/videoTimelineConstraints.js';
import { updateBodySchema } from '../../../server/lib/video/videoTimelineValidation.js';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { awaitPageLoaded } from '../test/pageLoadBarrier';

// The transitions, in-shot effects, look and text of a clip, through the real editor page.

vi.mock('../components/ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('../components/settings/MediaSettingsDrawer', () => ({ default: () => null }));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: async () => ({}), updateSettings: vi.fn() }));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: async () => ({ tracks: [] }) }));
vi.mock('../services/apiWritersRoom.js', () => ({ getWritersRoomWork: async () => ({ title: 'Example film' }) }));
// Counted, because it plans every clip of the cut.
vi.mock('../lib/timelineEffectsPlan.js', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, timelineEffectsPlan: vi.fn(original.timelineEffectsPlan) };
});

const api = vi.hoisted(() => ({ project: null, save: vi.fn() }));
vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getTimelineProject: async () => api.project,
  getVideoHistoryByIds: async () => ['take-a', 'take-b', 'take-c'].map((id) => ({ id, prompt: id, filename: `${id}.mp4`, width: 64, height: 36, fps: 24, numFrames: 240 })),
  getGalleryImages: async () => [{ filename: 'card.png' }],
  updateTimelineProject: (...args) => api.save(...args),
  renderTimelineProject: vi.fn(), cancelTimelineRender: vi.fn(),
}));

const { timelineEffectsPlan } = await import('../lib/timelineEffectsPlan.js');
const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

const clip = (placementId, clipId, extra) => ({ type: 'clip', placementId, clipId, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...extra });
const cut = (segments) => ({ id: 'p1', name: 'Example', updatedAt: 'u1', schemaVersion: 2, clips: [], segments, overlays: [], audio: { clipVolume: 1, tracks: [] } });

beforeEach(() => {
  localStorage.clear();
  timelineEffectsPlan.mockClear();
  // The page sends what the server's schema takes, and the schema changes none of it.
  api.save.mockReset().mockImplementation(async (_id, body) => {
    expect(updateBodySchema.parse(body).segments).toEqual(JSON.parse(JSON.stringify(body.segments)));
    return { updatedAt: 'u2' };
  });
  // Three clips and a still, four seconds each.
  api.project = cut([
    clip('a', 'take-a'), clip('b', 'take-b'), clip('c', 'take-c'),
    { type: 'still', placementId: 's', assetKind: 'images', assetFile: 'card.png', durationSec: 4, fadeInSec: 0, fadeOutSec: 0 },
  ]);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  window.matchMedia = vi.fn((query) => ({ matches: query === '(min-width: 64rem)', media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});

const open = async () => {
  render(<RouterProvider router={createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] })} />);
  await awaitPageLoaded('Loading timeline project');
};
const block = (name) => within(screen.getByRole('group', { name: 'Timeline lanes' })).getByRole('button', { name });
const select = (name) => fireEvent.click(block(name));
const panel = () => within(screen.getByRole('group', { name: 'Clip effects' }));
const choose = (name, value) => fireEvent.change(panel().getByRole('combobox', { name }), { target: { value } });
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (name, value) => {
  const field = panel().getByLabelText(name);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};
const playhead = () => Number(screen.getByRole('slider', { name: 'Playhead position' }).value);
const marked = (name) => within(block(name)).queryByTestId('effects-mark') !== null;
// Sends the edit now, not after the page's pause, and waits until the page knows the answer.
const save = async () => {
  const saves = api.save.mock.calls.length;
  // By text: names of roles take long to find among hundreds of clips.
  fireEvent.click(screen.getByText('Save now'));
  await screen.findByText('Saved');
  expect(api.save).toHaveBeenCalledTimes(saves + 1);
};
// The second clip as the page saves it now, without what it had from the start.
const savedClip = async () => {
  await save();
  const { segments: [a, { placementId, clipId, type: kind, inSec, outSec, fadeInSec, fadeOutSec, volume, ...effects }, c, still] } = api.save.mock.lastCall[1];
  expect([a, c, still]).toEqual([0, 2, 3].map((i) => api.project.segments[i]));
  expect([placementId, clipId, kind, inSec, outSec, fadeInSec, fadeOutSec, volume]).toEqual(['b', 'take-b', 'clip', 0, 4, 0, 0, 1]);
  return effects;
};

describe('the effects of a clip', () => {
  it.each([
    {
      name: 'a dissolve', what: 'effect change', mark: 'Dissolve', shows: 7.75,
      set: () => choose('Into next shot', 'dissolve'), saved: { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1, rate: 'beat' } },
      change: () => choose('Into next shot length', '2'), changed: { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 2, rate: 'beat' } },
      clear: () => choose('Into next shot', ''),
    },
    {
      name: 'a wipe', what: 'effect change', mark: 'Iris wipe', shows: 8.125,
      set: () => choose('Effect out', 'iris'), saved: { wipeOut: { style: 'iris' } },
      change: () => choose('Effect out wipe length', '1'), changed: { wipeOut: { style: 'iris', lengthSec: 1 } },
      clear: () => choose('Effect out', ''),
    },
    {
      name: 'a glitch over the cut', what: 'effect change', mark: 'Tracking tear', shows: 7.979,
      set: () => choose('Effect out', 'vhs-tear'), saved: { transitionOut: 'vhs-tear' },
      change: () => press('Effect out right half'), changed: { transitionOut: 'vhs-tear', transitionOutPlacement: { x: 25, y: 0, width: 50, height: 100 } },
      clear: () => choose('Effect out', ''),
    },
    {
      name: 'a glitch in the clip', what: 'effect change', mark: 'Color block', shows: 6.021,
      set: () => press('Add effect'), saved: { glitches: [{ atSec: 2, style: 'color-block' }] },
      change: () => choose('Effect 1 length', '1'), changed: { glitches: [{ atSec: 2, style: 'color-block', lengthSec: 1 }] },
      clear: () => press('Remove effect 1'),
    },
    {
      name: 'a look', what: 'look change', mark: 'Film look', shows: 4,
      set: () => choose('Film look', 'super8'), saved: { filmLook: expect.objectContaining({ preset: 'super8' }) },
      change: () => choose('Film look', 'kodak-double-x'), changed: { filmLook: expect.objectContaining({ preset: 'kodak-double-x' }) },
      clear: () => choose('Film look', 'video'),
    },
    {
      name: 'a text', what: 'text change', mark: 'Text', shows: 6,
      set: () => type('Text', ' One year  later '), saved: { textEffect: { text: 'One year later', font: 'sans', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70 } },
      change: () => type('Size (%)', '120'), changed: { textEffect: { text: 'One year later', font: 'sans', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 120 } },
      clear: () => press('Remove text'),
    },
  ])('sets, changes and removes $name, each in one undo step, and marks the clip', async ({ what, mark, shows, set, saved, change, changed, clear }) => {
    await open();
    select(/^take-b \d/);
    expect([playhead(), marked(/^take-b/)]).toEqual([4, false]);
    set();
    expect(await savedClip()).toEqual(saved);
    // The paused playhead goes where the effect shows.
    expect(playhead()).toBeCloseTo(shows, 3);
    expect(marked(/^take-b/)).toBe(true);
    expect(block(/^take-b/)).toHaveAccessibleName(expect.stringContaining(`effects: ${mark}`));

    change();
    expect(await savedClip()).toEqual(changed);
    press(`Undo ${what} of take-b`);
    expect(await savedClip()).toEqual(saved);
    press(`Redo ${what} of take-b`);
    expect(await savedClip()).toEqual(changed);

    clear();
    expect(await savedClip()).toEqual({});
    expect(marked(/^take-b/)).toBe(false);
    press(`Undo ${what} of take-b`);
    expect(await savedClip()).toEqual(changed);
  });

  it('are there after a reload', async () => {
    await open();
    select(/^take-b \d/);
    choose('Into next shot', 'dissolve');
    choose('Effect in', 'iris');
    press('Add effect');
    choose('Film look', 'super8');
    type('Text', 'One year later');
    await savedClip();
    const project = { ...api.project, segments: JSON.parse(JSON.stringify(api.save.mock.lastCall[1].segments)) };
    cleanup();
    api.project = project;

    await open();
    select(/^take-b \d/);
    const values = ['Into next shot', 'Effect in', 'Effect 1 style', 'Film look'].map((name) => panel().getByRole('combobox', { name }).value);
    expect([...values, panel().getByLabelText('Text').value]).toEqual(['dissolve', 'iris', 'color-block', 'super8', 'One year later']);
  });

  it('offers no effect into a next clip on the last one, which can still end in black, and no wipe into the first one', async () => {
    Object.assign(api.project.segments[3], { wipeOut: { style: 'iris' } });
    const options = (name) => within(panel().getByRole('combobox', { name })).getAllByRole('option').map((option) => option.textContent);
    await open();
    select(/still · 4\.00s/);
    expect(panel().queryByRole('combobox', { name: 'Effect out' })).toBeNull();
    expect(panel().queryByRole('combobox', { name: 'Into next shot' })).toBeNull();
    expect(options('At the end')).toEqual(['Cut', 'Fade to black']);
    // A wipe from an earlier place in the cut can be taken off.
    expect(options('Glitch at the end').filter((name) => /wipe/i.test(name))).toEqual(['Iris wipe']);
    expect(panel().getByText(/This wipe does not play/)).toBeInTheDocument();
    choose('Glitch at the end', '');
    await save();
    expect(api.save.mock.lastCall[1].segments[3].wipeOut).toBeUndefined();
    expect(options('Glitch at the end')).not.toContain('Iris wipe');

    choose('At the end', 'fade-black');
    type('Text', 'The end');
    choose('Film look', 'super8');
    await save();
    expect(api.save.mock.lastCall[1].segments[3]).toMatchObject({ cutEffect: { style: 'fade-black' }, textEffect: { text: 'The end' }, filmLook: { preset: 'super8' } });

    select(/^take-a \d/);
    expect(panel().queryByRole('combobox', { name: 'Effect in' })).toBeNull();
    expect(options('Glitch at the start')).not.toContain('Iris');
  });

  it('says when another effect has the same cut', async () => {
    await open();
    select(/^take-b \d/);
    choose('Effect out', 'iris');
    expect(panel().queryByText(/does not play/)).toBeNull();
    choose('Into next shot', 'dissolve');
    expect(panel().getByText('The wipe out does not play: this clip has another effect into the next one.')).toBeInTheDocument();
    select(/^take-c \d/);
    choose('Effect in', 'iris');
    expect(panel().getByText('The effect in does not play: the clip before has an effect on the same cut.')).toBeInTheDocument();
  });
});

describe('a change that is still being made', () => {
  it('follows a slider in the player, as one save and one undo step, without planning a long cut again', async () => {
    const plain = Array.from({ length: MAX_SEGMENTS - 2 }, (_, i) => clip(`p${i}`, 'take-c'));
    api.project.segments = [clip('a', 'take-a'), clip('b', 'take-b', { glitches: [{ atSec: 2, style: 'color-block' }], wipeOut: { style: 'iris' } }), ...plain];
    await open();
    select(/^take-b \d/);
    timelineEffectsPlan.mockClear();

    const drag = (control, values) => { for (const value of values) fireEvent.change(control, { target: { value } }); };
    const strength = panel().getByRole('slider', { name: /^Effect 1 strength/ });
    drag(strength, Array.from({ length: 19 }, (_, i) => String((19 - i) * 5 / 100)));
    expect([timelineEffectsPlan.mock.calls.length, playhead()]).toEqual([0, 6.021]);
    fireEvent.pointerUp(strength);
    fireEvent.blur(strength);
    await save();
    expect(api.save.mock.lastCall[1].segments[1].glitches).toEqual([{ atSec: 2, style: 'color-block', strength: 0.05 }]);
    expect(timelineEffectsPlan).toHaveBeenCalledTimes(1);

    const edge = panel().getByLabelText('Edge');
    drag(edge, ['#110000', '#220000', '#330000']);
    fireEvent.blur(edge);
    await save();
    expect(api.save.mock.lastCall[1].segments[1].wipeOut).toEqual({ style: 'iris', color: '#330000' });
    expect(timelineEffectsPlan).toHaveBeenCalledTimes(2);

    press('Undo effect change of take-b');
    press('Undo effect change of take-b');
    await save();
    expect(api.save.mock.lastCall[1].segments).toEqual(api.project.segments);
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows a text over the picture while it is typed, and keeps the saved words when the field is emptied', async () => {
    await open();
    select(/^take-b \d/);
    const words = () => panel().getByLabelText('Text');
    fireEvent.change(words(), { target: { value: 'One year' } });
    expect(screen.getByRole('img', { name: 'One year' })).toBeInTheDocument();
    fireEvent.change(words(), { target: { value: 'One year later' } });
    expect(screen.getByRole('img', { name: 'One year later' })).toBeInTheDocument();
    fireEvent.blur(words());
    expect((await savedClip()).textEffect.text).toBe('One year later');

    type('Text', ' ');
    expect(words()).toHaveValue('One year later');
    type('Starts at (s)', '1.5');
    expect((await savedClip()).textEffect.startSec).toBe(1.5);
    expect(api.save).toHaveBeenCalledTimes(2);
  });
});

it('keeps the keys of the cut away from the fields', async () => {
  const user = userEvent.setup();
  api.project.segments[1].glitches = [{ atSec: 2, style: 'color-block' }];
  await open();
  select(/^take-b \d/);
  await user.type(panel().getByLabelText('Text'), 'sqw,.{ArrowLeft}{Delete}{Enter}');
  await save();
  expect(api.save.mock.lastCall[1].segments[1].textEffect.text).toBe('sqw,');
  panel().getByRole('slider', { name: /^Effect 1 strength/ }).focus();
  const at = playhead();
  await user.keyboard('sqw,.{ArrowUp}{Delete}{Backspace}');
  expect([playhead(), screen.getAllByTestId('effects-mark').length]).toEqual([at, 1]);
  expect(screen.getByText('Clip 2 of 4')).toBeInTheDocument();
  // After Enter the page has its keys back.
  await user.type(panel().getByLabelText('Text'), 'x{Enter}');
  await user.keyboard('s');
  expect(screen.getByText(/of 5$/)).toBeInTheDocument();
});
