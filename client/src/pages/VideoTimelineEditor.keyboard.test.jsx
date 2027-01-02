import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { awaitPageLoaded } from '../test/pageLoadBarrier';
import { stubSequentialLayout, pressKey, dndAnnouncement } from '../test/dndKeyboardDrag';
import { installVoiceHotkeySpy } from '../test/voiceHotkeySpy';

// Guards #7243. This lives in its own file rather than in VideoTimelineEditor.test.jsx
// because that suite mocks `useSortable` down to empty attributes/listeners —
// exactly the wiring a keyboard drag has to exercise for real.
//
// Two defects are pinned here. The page registered a PointerSensor alone, so
// `arrayMove` inside onDragEnd — the only clip-reorder path there is — was
// unreachable without a mouse. And `TimelineBlock` spread `clickableProps`
// AFTER dnd-kit's `listeners`, which REPLACES the keyboard activator outright,
// so adding the sensor alone would still have left Space doing nothing.

const toastError = vi.hoisted(() => vi.fn());
vi.mock('../components/ui/Toast', () => ({
  default: Object.assign(vi.fn(), { error: toastError, success: vi.fn() }),
}));

vi.mock('../hooks/useSseProgress', () => ({
  useSseProgress: () => ({ latest: null, closed: false }),
  isTerminalSseFrame: () => false,
}));

const api = vi.hoisted(() => ({ project: null, saved: [] }));

vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));

vi.mock('../services/apiTracks.js', () => ({
  listMusicLibrary: async () => ({ tracks: [] }),
}));

vi.mock('../services/apiImageVideo', () => ({
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 24 }),
  listMediaCollectionSummaries: async () => [],
  getTimelineProject: async () => api.project,
  listMediaGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  getVideoHistoryByIds: async () => [],
  getGalleryImages: async () => [{ filename: 'first.png' }, { filename: 'second.png' }],
  updateTimelineProject: async (_id, patch) => { api.saved.push(patch); return { updatedAt: 'u2' }; },
  renderTimelineProject: async () => ({ jobId: 'j1' }),
  cancelTimelineRender: async () => ({ ok: true }),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;

const still = (assetFile) => ({
  type: 'still', assetKind: 'images', assetFile, durationSec: 3, fadeInSec: 0, fadeOutSec: 0,
});

let restoreLayout;
beforeEach(() => {
  api.saved = [];
  api.project = {
    id: 'p1', name: 'Example Project', updatedAt: 'u1', schemaVersion: 2,
    segments: [still('first.png'), still('second.png')],
    overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [],
  };
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  window.matchMedia = vi.fn((query) => ({
    matches: query === '(min-width: 64rem)', media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  // The clip lane is a horizontal sortable list.
  restoreLayout = stubSequentialLayout({ axis: 'horizontal' });
});
afterEach(() => restoreLayout());

const renderEditor = async () => {
  const router = createMemoryRouter([{ path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> }], { initialEntries: ['/media/timeline/p1'] });
  render(<RouterProvider router={router} />);
  await awaitPageLoaded('Loading timeline project');
};

const blockFor = (assetFile) => screen.findByRole('button', { name: `${assetFile} still · 3.00s` });

describe('VideoTimelineEditor keyboard clip reordering (#7243)', () => {
  it('reorders segments with Space, arrows and Space', async () => {
    await renderEditor();
    const first = await blockFor('first.png');
    first.focus();

    await pressKey('Space', first);
    // Collision resolves immediately after the pickup, so the live region
    // already carries the onDragOver announcement by the time it is read.
    expect(dndAnnouncement()).toMatch(/Clip 1 is over position 1 of 2/);

    await pressKey('ArrowRight');
    await pressKey('Space');

    expect(dndAnnouncement()).toMatch(/Dropped clip in position 2 of 2/);
    expect(first).toHaveFocus();
    await waitFor(() => expect(api.saved.length).toBeGreaterThan(0));
    expect(api.saved.at(-1).segments.map((s) => s.assetFile)).toEqual(['second.png', 'first.png']);

    // The whole drag is one step.
    await userEvent.setup().keyboard('{Meta>}z{/Meta}');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(api.saved.at(-1).segments.map((s) => s.assetFile)).toEqual(['first.png', 'second.png']));
  });

  it('cancels on Escape and leaves the order untouched', async () => {
    await renderEditor();
    const first = await blockFor('first.png');
    first.focus();

    await pressKey('Space', first);
    await pressKey('ArrowRight');
    await pressKey('Escape');

    expect(dndAnnouncement()).toMatch(/Cancelled moving clip 1/);
    expect(api.saved).toEqual([]);
  });

  it('still selects the block on Enter, which the drag must not swallow', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const second = await blockFor('second.png');
    second.focus();

    await user.keyboard('{Enter}');

    expect(dndAnnouncement()).not.toMatch(/Picked up/);
    // The inspector only renders a Hold field once a still segment is selected.
    expect(screen.getByRole('spinbutton', { name: 'Hold (s)' })).toBeInTheDocument();
  });
});

describe('Delete removes the selected entry (#26811)', () => {
  const savedOrder = () => api.saved.at(-1)?.segments.map((s) => s.assetFile);

  it.each(['Delete', 'Backspace'])('removes the clip with %s, once per press, and Cmd+Z brings it back', async (key) => {
    const user = userEvent.setup();
    await renderEditor();
    const first = await blockFor('first.png');
    await user.keyboard(`{${key}}`);
    expect(first).toBeInTheDocument();

    await user.click(first);
    fireEvent.keyDown(document.body, { key });
    fireEvent.keyDown(document.body, { key, repeat: true });
    expect(first).not.toBeInTheDocument();
    await waitFor(() => expect(savedOrder()).toEqual(['second.png']));
    await user.keyboard('{Meta>}z{/Meta}');
    await waitFor(() => expect(savedOrder()).toEqual(['first.png', 'second.png']));
  });

  it('removes an audio piece, edits a field, and leaves the selected clip alone while another one has the focus', async () => {
    const user = userEvent.setup();
    api.project.audio.tracks = [{ assetKind: 'music', assetFile: 'bed.mp3', label: 'Bed', startSec: 0, offsetSec: 0, durationSec: 4, volume: 1, fadeInSec: 0, fadeOutSec: 0 }];
    await renderEditor();
    await user.click(await blockFor('first.png'));
    await user.type(screen.getByRole('spinbutton', { name: 'Hold (s)' }), '{Backspace}');
    const second = await blockFor('second.png');
    act(() => second.focus());
    await user.keyboard('{Delete}');
    expect(await blockFor('first.png')).toBeInTheDocument();
    expect(second).toBeInTheDocument();

    const bed = screen.getByRole('button', { name: '(missing)' });
    act(() => bed.focus());
    await user.keyboard('{Enter}{Delete}');
    expect(bed).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Timeline lanes' })).toHaveFocus();
    await waitFor(() => expect(api.saved.at(-1).audio.tracks).toEqual([]));
  });
});

it('keeps the keyboard at the lanes after a clip was removed with its button or in the inspector', async () => {
  const user = userEvent.setup();
  await renderEditor();
  await blockFor('first.png');
  const lanes = screen.getByRole('group', { name: 'Timeline lanes' });
  act(() => screen.getByRole('button', { name: 'Remove first.png from timeline' }).focus());
  await user.keyboard('{Enter}');
  expect(lanes).toHaveFocus();

  const second = await blockFor('second.png');
  act(() => second.focus());
  await user.keyboard('{Enter}');
  act(() => screen.getByRole('button', { name: 'Remove from timeline' }).focus());
  await user.keyboard('{Enter}');
  expect(second).not.toBeInTheDocument();
  expect(lanes).toHaveFocus();
});

describe('Space plays the cut (#26135)', () => {
  const voiceHotkey = installVoiceHotkeySpy();
  const player = (state) => screen.getByRole('button', { name: state });
  const savedOrder = () => api.saved.map((patch) => patch.segments.map((s) => s.assetFile));

  it('starts and pauses it with nothing focused, and keeps the key from the voice hotkey', async () => {
    const user = userEvent.setup();
    await renderEditor();
    expect(document.body).toHaveFocus();

    await user.keyboard(' ');
    expect(player('Pause')).toBeInTheDocument();
    await user.keyboard(' ');
    expect(player('Play')).toBeInTheDocument();
    expect(voiceHotkey()).not.toHaveBeenCalled();
  });

  it('plays it after a mouse click on a clip, and the arrows then step the playhead, not the clip', async () => {
    const user = userEvent.setup();
    await renderEditor();
    await user.click(await blockFor('first.png'));
    expect(screen.getByRole('spinbutton', { name: 'Hold (s)' })).toBeInTheDocument();

    await user.keyboard(' ');
    expect(player('Pause')).toBeInTheDocument();
    // A step stops playback, as a seek on the ruler does.
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(player('Play')).toBeInTheDocument();
    expect(dndAnnouncement()).toBe('');
    expect(screen.getByText('Clip 1 of 2')).toBeInTheDocument();
    expect(player('Undo')).toHaveAttribute('aria-disabled', 'true');
    expect(api.saved).toEqual([]);
  });

  it('still picks up, moves and drops a clip reached with Tab, also after a mouse click', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const first = await blockFor('first.png');
    await user.click(first);
    for (let i = 0; i < 40 && document.activeElement !== first; i += 1) await user.tab();
    expect(first).toHaveFocus();

    await user.keyboard(' ');
    expect(dndAnnouncement()).toMatch(/Clip 1 is over position 1 of 2/);
    await user.keyboard('{ArrowRight}');
    await user.keyboard(' ');

    expect(dndAnnouncement()).toMatch(/Dropped clip in position 2 of 2/);
    expect(player('Play')).toBeInTheDocument();
    await waitFor(() => expect(savedOrder()).toEqual([['second.png', 'first.png']]));
  });

  it('plays it after a clip was moved with the mouse in its menu', async () => {
    const user = userEvent.setup();
    await renderEditor();
    await user.click(screen.getByRole('button', { name: 'Move clip 1' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move right' }));

    await user.keyboard(' ');
    expect(player('Pause')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(savedOrder()).toEqual([['second.png', 'first.png']]));
  });

  it('types a space in the name field, and plays with Space after Enter', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const name = screen.getByRole('textbox', { name: 'Project name' });
    await user.click(name);
    await user.keyboard(' two');
    expect(name).toHaveValue('Example Project two');
    expect(player('Play')).toBeInTheDocument();
    await user.keyboard('{Enter} ');
    expect(player('Pause')).toBeInTheDocument();
  });

  it('starts the cut over from its end', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const playhead = screen.getByRole('slider', { name: 'Playhead position' });
    fireEvent.change(playhead, { target: { value: '6' } });
    expect(playhead).toHaveValue('6');

    await user.keyboard(' ');
    expect(player('Pause')).toBeInTheDocument();
    expect(Number(playhead.value)).toBeLessThan(3);
  });
});
