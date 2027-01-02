import { StrictMode, useLayoutEffect } from 'react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { awaitPageLoaded } from '../test/pageLoadBarrier';
import { MockEventSource, lastEventSource } from '../test/mockEventSource';
import { BedAudio } from '../components/videoTimeline/VideoTimelineLanes';
import socket from '../services/socket';

const undoToastState = vi.hoisted(() => ({ message: null, onUndo: null }));
// The test DOM loads no media, so a file without a stored length reads as unreadable at once.
vi.mock('../lib/readAudioDuration', () => ({ default: vi.fn(async () => null) }));
vi.mock('../components/ui/BoardUndoToast.jsx', () => ({
  showBoardUndoToast: (message, onUndo) => { undoToastState.message = message; undoToastState.onUndo = onUndo; },
}));

// The editor's pure rules live in lib/videoTimelineModel.js and its blocks in
// components/videoTimeline/VideoTimelineLanes.jsx, both tested there. What only exists
// here is the page's own wiring: which lanes render, what counts as a missing
// source, and the lane caps.

// Each clip on the timeline calls it once when it renders.
const clipRender = vi.hoisted(() => vi.fn());
vi.mock('../lib/dnd/index.js', async () => {
  const actual = await vi.importActual('../lib/dnd/index.js');
  return {
    ...actual,
    useSortable: ({ id }) => {
      clipRender(id);
      return { attributes: {}, listeners: {}, setNodeRef: () => {}, transform: null, transition: null, isDragging: false };
    },
  };
});

const libraryRender = vi.hoisted(() => vi.fn());
vi.mock('../components/ui/TabPills', async (importOriginal) => {
  const actual = await importOriginal();
  const TabPills = actual.default;
  return {
    ...actual,
    default: function ObservedTabPills(props) {
      if (props.ariaLabel === 'Clip library') libraryRender();
      return <TabPills {...props} />;
    },
  };
});

const toastError = vi.hoisted(() => vi.fn());
vi.mock('../components/ui/Toast', () => ({
  default: Object.assign(vi.fn(), { error: toastError, success: vi.fn() }),
}));
vi.mock('../components/settings/MediaSettingsDrawer', () => ({
  default: ({ open, onClose }) => (open ? (
    <div role="dialog" aria-label="Media Generation Settings">
      <button type="button" onClick={onClose}>Close drawer</button>
    </div>
  ) : null),
}));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));

vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/apiWritersRoom.js', () => ({ getWritersRoomWork: vi.fn(async () => ({ title: 'Example Film', timelineImport: { projectId: 'p1' } })) }));

const api = vi.hoisted(() => ({
  project: null,
  previewTimelineFilmAdoption: vi.fn(),
  adoptTimelineAsFilm: vi.fn(),
  getTimelineProject: vi.fn(),
  getGalleryImages: vi.fn(),
  getVideoHistoryByIds: vi.fn(),
  catalog: null,
  history: [],
  gallery: [],
  music: { tracks: [] },
  galleryThrows: false,
  updateTimelineProject: vi.fn(async () => ({ updatedAt: 'u2' })),
  duplicateTimelineProject: vi.fn(),
  renderTimelineProject: vi.fn(),
  cancelTimelineRender: vi.fn(),
  listClips: vi.fn(),
  listHistory: vi.fn(),
  listMusic: vi.fn(),
  listImages: vi.fn(),
  collections: [],
}));

vi.mock('../services/apiTracks.js', () => ({
  listMusicLibrary: (...args) => api.listMusic(...args),
}));

vi.mock('../services/apiImageVideo', () => ({
  previewTimelineFilmAdoption: (...args) => api.previewTimelineFilmAdoption(...args),
  adoptTimelineAsFilm: (...args) => api.adoptTimelineAsFilm(...args),
  listImageGalleryPage: (...args) => api.listImages(...args),
  listMediaCollectionSummaries: async () => api.collections,
  listMediaGalleryPage: (...args) => api.listClips(...args),
  getVideoHistoryByIds: (...args) => api.getVideoHistoryByIds(...args),
  getTimelineProject: (...args) => api.getTimelineProject(...args),
  listVideoHistory: (...args) => api.listHistory(...args),
  getGalleryImages: (...args) => api.getGalleryImages(...args),
  updateTimelineProject: (...args) => api.updateTimelineProject(...args),
  duplicateTimelineProject: (...args) => api.duplicateTimelineProject(...args),
  renderTimelineProject: (...args) => api.renderTimelineProject(...args),
  cancelTimelineRender: (...args) => api.cancelTimelineRender(...args),
}));

const VideoTimelineEditor = (await import('./VideoTimelineEditor')).default;
const { getWritersRoomWork } = await import('../services/apiWritersRoom.js');

const CLIP_A = '11111111-1111-4111-8111-111111111111';

const project = (over = {}) => ({
  id: 'p1', name: 'Example Project', updatedAt: 'u1', schemaVersion: 2,
  segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [], ...over,
});

const clipSegment = { type: 'clip', placementId: 'sunrise', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1 };
const stillSegment = { type: 'still', placementId: 'plate', assetKind: 'images', assetFile: 'plate.png', durationSec: 3, fadeInSec: 0, fadeOutSec: 0 };
const overlayEntry = { type: 'image', placementId: 'logo', assetKind: 'images', assetFile: 'logo.png', startSec: 0, durationSec: 2, x: 0, y: 0, width: 0.25, opacity: 1, fadeInSec: 0, fadeOutSec: 0 };
const bedEntry = { placementId: 'bed', assetKind: 'music', assetFile: 'bed.mp3', startSec: 0, offsetSec: 0, durationSec: 4, volume: 1, fadeInSec: 0, fadeOutSec: 0 };

let prefersReducedMotion;

beforeEach(() => {
  prefersReducedMotion = false;
  undoToastState.onUndo = null;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  window.matchMedia = vi.fn((query) => ({
    matches: (query === '(min-width: 64rem)' && window.innerWidth >= 1024)
      || (query === '(prefers-reduced-motion: reduce)' && prefersReducedMotion),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  toastError.mockClear();
  api.project = project();
  api.history = [{ id: CLIP_A, prompt: 'A dramatic sunrise', filename: 'a.mp4', thumbnail: 'a.jpg', width: 1920, height: 1080, fps: 24, numFrames: 96 }];
  api.catalog = null;
  api.gallery = [{ filename: 'plate.png' }, { filename: 'logo.png' }];
  api.music = { tracks: [{ filename: 'bed.mp3', label: 'Bed' }] };
  api.galleryThrows = false;
  api.listHistory.mockReset();
  api.listClips.mockReset().mockImplementation(async ({ limit, offset, q }) => {
    const matches = (api.catalog ?? api.history).filter(clip => clip.prompt.toLowerCase().includes(q.toLowerCase()));
    return { items: matches.slice(offset, offset + limit).map(data => ({ kind: 'video', data })), total: matches.length, offset, limit };
  });
  api.getVideoHistoryByIds.mockReset().mockImplementation(async ids => api.history.filter(clip => ids.includes(clip.id)));
  api.collections = [];
  api.listImages.mockReset().mockImplementation(async ({ limit, offset }) => ({ items: api.gallery.slice(offset, offset + limit), total: api.gallery.length, offset, limit }));
  api.listMusic.mockReset().mockImplementation(async () => api.music);
  api.getTimelineProject.mockReset().mockImplementation(async () => api.project);
  api.getGalleryImages.mockReset().mockImplementation(async (filenames) => {
    if (api.galleryThrows) throw new Error('network');
    return api.gallery.filter(row => filenames.includes(row.filename));
  });
  api.updateTimelineProject.mockReset().mockResolvedValue({ updatedAt: 'u2' });
  api.renderTimelineProject.mockReset().mockResolvedValue({ jobId: 'j1' });
  api.cancelTimelineRender.mockReset().mockResolvedValue({ ok: true });
});

const renderEditorRoute = ({ strict = false, search = '', path } = {}) => {
  const router = createMemoryRouter([
    { path: '/media/timeline/:projectId', element: <VideoTimelineEditor /> },
    { path: '/film/:workId/cut/:projectId', element: <VideoTimelineEditor /> },
    { path: '/media/timeline', element: <div>Project index</div> },
    { path: '/media/history', element: <div>Media History</div> },
  ], { initialEntries: [path || `/media/timeline/p1${search}`] });
  const provider = <RouterProvider router={router} />;
  return { ...render(strict ? <StrictMode>{provider}</StrictMode> : provider), router };
};

const renderEditor = async () => {
  renderEditorRoute();
  await awaitPageLoaded('Loading timeline project');
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('edit-first Film adoption', () => {
  it('previews without saving, then adopts and opens the same timeline in Film', async () => {
    api.project = project({ segments: [clipSegment], overlays: [overlayEntry] });
    api.previewTimelineFilmAdoption.mockResolvedValue({ revision: 'test-revision', segments: 1, overlays: 1, audioTracks: 0, renders: 2 });
    api.adoptTimelineAsFilm.mockImplementation(async () => {
      api.project = { ...api.project, source: { kind: 'film', workId: 'example-work', adoptedTimeline: true, independent: true } };
      return { filmId: 'example-work', projectId: 'p1' };
    });
    const { router } = renderEditorRoute();
    expect(screen.getByRole('heading', { level: 1, name: 'Video timeline editor' })).toBeInTheDocument();
    const move = await screen.findByRole('button', { name: 'Move to Film' });
    await waitFor(() => expect(move).toBeEnabled());
    fireEvent.click(move);
    expect(await screen.findByRole('region', { name: 'Film migration preview' })).toHaveTextContent('2 existing renders');
    expect(api.adoptTimelineAsFilm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Adopt in Film' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/film/example-work/cut/p1'));
    expect(api.adoptTimelineAsFilm).toHaveBeenCalledWith('p1', 'test-revision');
    expect(await screen.findByRole('heading', { level: 1, name: 'Film cut editor' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example Project'));
  });

  it('redirects a legacy bookmark but rejects a Film cut route with the wrong owner', async () => {
    api.project = project({ source: { kind: 'film', workId: 'example-work', adoptedTimeline: true, independent: true } });
    const { router, unmount } = renderEditorRoute();
    await waitFor(() => expect(router.state.location.pathname).toBe('/film/example-work/cut/p1'));
    unmount();
    renderEditorRoute({ path: '/film/other-work/cut/p1' });
    expect(await screen.findByText('This cut does not belong to this Film.')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Project name' })).toBeNull();
  });

  it('offers Retry when the owner check fails, but not when the Film is gone', async () => {
    api.project = project({ source: { kind: 'film', workId: 'example-work', adoptedTimeline: true, independent: true } });
    vi.mocked(getWritersRoomWork).mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 503 }));
    const { unmount } = renderEditorRoute({ path: '/film/example-work/cut/p1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example Project'));
    unmount();

    vi.mocked(getWritersRoomWork).mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    renderEditorRoute({ path: '/film/example-work/cut/p1' });
    expect(await screen.findByText('The Film owner is unavailable.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('timeline block removal undo', () => {
  it('restores the removed block at its former position and selects it', async () => {
    api.project = project({ segments: [clipSegment, stillSegment] });
    renderEditorRoute();
    await screen.findByRole('button', { name: 'Remove plate.png from timeline' });
    // The theme's scan lines stay off a page whose pictures are judged.
    expect(document.querySelector('[data-port-media-review]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove plate.png from timeline' }));
    expect(screen.queryByRole('button', { name: 'Remove plate.png from timeline' })).not.toBeInTheDocument();
    expect(undoToastState.onUndo).toBeTypeOf('function');
    await act(async () => undoToastState.onUndo());
    expect(await screen.findByRole('button', { name: 'Remove plate.png from timeline' })).toBeInTheDocument();
    expect(screen.getByText('Clip 2 of 2')).toBeInTheDocument();
  });
});

describe('undo of timeline edits (#26090)', () => {
  const undoButton = () => screen.getByRole('button', { name: /^Undo/ });
  const pressUndo = () => fireEvent.click(undoButton());
  const setField = (name, value) => {
    const field = screen.getByRole('spinbutton', { name });
    fireEvent.change(field, { target: { value: String(value) } });
    fireEvent.blur(field);
  };
  const select = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const CLIP = /^A dramatic sunrise/;
  const saved = () => api.updateTimelineProject.mock.lastCall[1];
  const lanesOf = ({ segments, overlays, audio }) => ({ segments, overlays, audio });
  const announce = (payload) => act(async () => {
    for (const handler of socket.listeners('video-timeline:changed')) handler(payload);
  });

  it('takes back every kind of edit in reverse order, names each one, and saves the first state', async () => {
    api.project = project({ segments: [clipSegment, stillSegment], overlays: [overlayEntry], audio: { clipVolume: 1, tracks: [bedEntry] } });
    await renderEditor();
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');

    select(CLIP);
    setField('Out (s)', 3);
    setField('Fade in (s)', 0.5);
    setField('Volume (×)', 2);
    select('Move later');
    setField('Clip audio (×)', 0.5);
    select('logo.png');
    setField('X (0–1)', 0.4);
    setField('Duration (s)', 1);
    select('Bed');
    setField('Start (s)', 1);
    select('Remove Bed from timeline');
    select('Add to timeline');

    for (const label of [
      'adding A dramatic sunrise', 'removal of Bed', 'start change of Bed', 'length change of logo.png', 'position change of logo.png',
      'clip audio change', 'move of A dramatic sunrise', 'volume change of A dramatic sunrise', 'fade change of A dramatic sunrise', 'trim of A dramatic sunrise',
    ]) {
      expect(undoButton()).toHaveAccessibleName(`Undo ${label}`);
      pressUndo();
    }
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    expect(lanesOf(saved())).toEqual(lanesOf(api.project));
  });

  it('splits and trims at the picture on screen, saves it, and one Undo takes each back (#26653)', async () => {
    api.project = project({ segments: [clipSegment, stillSegment] });
    await renderEditor();
    const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });

    for (const [button, label, seconds] of [
      ['Split', 'split', [[0, 1], [1, 4]]],
      ['End here', 'end change', [[0, 1 + 1 / 24]]],
      ['Start here', 'start change', [[1, 4]]],
    ]) {
      api.updateTimelineProject.mockClear();
      seekTo(1);
      select(button);
      expect(undoButton()).toHaveAccessibleName(`Undo ${label} of A dramatic sunrise`);
      await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
      expect(saved().segments.slice(0, -1).map((segment) => [segment.inSec, segment.outSec])).toEqual(seconds);
      pressUndo();
      expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
      await waitFor(() => expect(lanesOf(saved())).toEqual(lanesOf(api.project)));
    }
  });

  it('makes no step and no save of an edit that ends where it began', async () => {
    const { volume: _default, ...plainClip } = clipSegment;
    api.project = project({ segments: [plainClip] });
    const view = renderEditorRoute();
    fireEvent.click(await screen.findByRole('button', { name: CLIP }));
    setField('Volume (×)', '1.0');
    setField('Out (s)', 99); // the clip is 4 s long
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
    view.unmount();
    expect(api.updateTimelineProject).not.toHaveBeenCalled();
  });

  it('takes the moves of a held Enter back in one step, and separate presses one by one', async () => {
    api.project = project({ segments: [clipSegment, stillSegment, { ...stillSegment, assetFile: 'logo.png' }] });
    await renderEditor();
    select(CLIP);
    const position = () => screen.getByText(/^Clip \d of \d$/).textContent;
    const later = screen.getByRole('button', { name: 'Move later' });
    for (const repeat of [false, true]) {
      fireEvent.keyDown(later, { key: 'Enter', repeat });
      fireEvent.click(later);
    }
    fireEvent.keyUp(later, { key: 'Enter' });
    expect(position()).toBe('Clip 3 of 3');
    pressUndo();
    expect(position()).toBe('Clip 1 of 3');
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(later);
    fireEvent.click(later);
    undoButton().focus();
    pressUndo();
    expect(position()).toBe('Clip 2 of 3');
    pressUndo();
    expect(position()).toBe('Clip 1 of 3');
    // Nothing is left to undo, and the keyboard is still on the button.
    expect(undoButton()).toHaveFocus();
  });

  it('leaves Cmd/Ctrl+Z to a text field and undoes the cut outside one', async () => {
    api.project = project({ segments: [clipSegment] });
    await renderEditor();
    select(CLIP);
    setField('Out (s)', 3);
    const out = screen.getByRole('spinbutton', { name: 'Out (s)' });
    expect(fireEvent.keyDown(out, { key: 'z', metaKey: true })).toBe(true);
    expect(out).toHaveValue(3);
    // The playhead slider has the focus after a scrub.
    const slider = screen.getByRole('slider', { name: 'Playhead position' });
    slider.focus();
    fireEvent.keyDown(slider, { key: 'z', ctrlKey: true });
    expect(out).toHaveValue(4);
    expect(screen.getByRole('status', { name: 'Timeline undo status' })).toHaveTextContent('Undid trim of A dramatic sunrise');
    expect(slider).toHaveFocus();
  });

  it('mounts a polite role="status" live region before undo and announces button undos without moving focus', async () => {
    api.project = project({ segments: [clipSegment, stillSegment, { ...stillSegment, assetFile: 'logo.png' }] });
    await renderEditor();
    const liveRegion = screen.getByRole('status', { name: 'Timeline undo status' });
    expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    expect(liveRegion).toHaveAttribute('aria-atomic', 'true');
    expect(liveRegion).toBeEmptyDOMElement();

    select(CLIP);
    const later = screen.getByRole('button', { name: 'Move later' });
    fireEvent.click(later);
    fireEvent.click(later);

    undoButton().focus();
    pressUndo();
    expect(liveRegion).toHaveTextContent('Undid move of A dramatic sunrise');
    expect(undoButton()).toHaveFocus();

    const firstSpan = liveRegion.querySelector('span');
    pressUndo();
    expect(liveRegion).toHaveTextContent('Undid move of A dramatic sunrise');
    expect(liveRegion.querySelector('span')).not.toBe(firstSpan);
    expect(undoButton()).toHaveFocus();
  });

  it('keeps the selected clip selected, and clears the selection when the undo takes its clip away', async () => {
    api.project = project({ segments: [clipSegment, stillSegment] });
    await renderEditor();
    select('Add to timeline');
    expect(screen.getByText('Clip 3 of 3')).toBeInTheDocument();
    pressUndo();
    expect(screen.getByText(/^Select a clip, overlay or audio track/)).toBeInTheDocument();

    select(CLIP);
    setField('Out (s)', 3);
    select(/^plate\.png/);
    pressUndo();
    expect(screen.getByText('Clip 2 of 2')).toBeInTheDocument();
  });

  it('empties the list for a save from outside the page and keeps it for the page’s own', async () => {
    api.project = project({ segments: [clipSegment] });
    const save = deferred();
    api.updateTimelineProject.mockReturnValueOnce(save.promise);
    await renderEditor();
    select(CLIP);
    setField('Out (s)', 3);
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    // The announcement of the page's own save overtakes the answer to it.
    await announce({ id: 'p1', updatedAt: 'u2' });
    await act(async () => { save.resolve({ updatedAt: 'u2' }); });
    await announce({ id: 'p1', updatedAt: 'u2' });
    await announce({ id: 'other', updatedAt: 'u9' });
    expect(undoButton()).not.toHaveAttribute('aria-disabled');

    await announce({ id: 'p1', updatedAt: 'u3' });
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    expect(screen.getByRole('spinbutton', { name: 'Out (s)' })).toHaveValue(3);
    expect(api.updateTimelineProject).toHaveBeenCalledOnce();
  });

  it('empties the list when the server refuses a save because the cut changed elsewhere', async () => {
    api.project = project({ segments: [clipSegment] });
    api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'CONFLICT', context: { current: 'u9' } }));
    await renderEditor();
    select(CLIP);
    setField('Out (s)', 3);
    expect(await screen.findByRole('button', { name: 'Keep my version' })).toBeInTheDocument();
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('saves an undo made while a save runs after it, on the new revision', async () => {
    api.project = project({ segments: [clipSegment] });
    const save = deferred();
    api.updateTimelineProject.mockReturnValueOnce(save.promise).mockResolvedValue({ updatedAt: 'u3' });
    const view = renderEditorRoute();
    fireEvent.click(await screen.findByRole('button', { name: CLIP }));
    setField('Out (s)', 3);
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    pressUndo();
    view.unmount();
    expect(api.updateTimelineProject).toHaveBeenCalledOnce();
    await act(async () => { save.resolve({ updatedAt: 'u2' }); });
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2));
    expect(saved()).toEqual({ ...lanesOf(api.project), supportsAttachments: true, expectedUpdatedAt: 'u2' });
  });

  it('renders one clip when one is selected, also with steps in the list', async () => {
    api.project = project({ segments: [clipSegment, stillSegment, { ...stillSegment, assetFile: 'logo.png' }] });
    await renderEditor();
    setField('Clip audio (×)', 0.5);
    clipRender.mockClear();
    select(CLIP);
    expect(clipRender).toHaveBeenCalledOnce();
  });
});

describe('redo of timeline edits (#27857)', () => {
  const undoButton = () => screen.getByRole('button', { name: /^Undo/ });
  const redoButton = () => screen.getByRole('button', { name: /^Redo/ });
  const disabled = (button) => button.getAttribute('aria-disabled') === 'true';
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const setField = (name, value) => {
    const field = screen.getByRole('spinbutton', { name });
    fireEvent.change(field, { target: { value: String(value) } });
    fireEvent.blur(field);
  };
  const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });
  const lanesOf = ({ segments, overlays, audio }) => ({ segments, overlays, audio });
  const savedNow = async () => {
    press('Save now');
    await act(async () => {});
    return lanesOf(api.updateTimelineProject.mock.lastCall[1]);
  };
  // What the inspector says about the selection, and which lane block is selected.
  const selectionShown = () => [
    screen.queryByText(/^Clip \d of \d$/)?.textContent,
    screen.queryByRole('spinbutton', { name: 'Out (s)' })?.value,
  ];
  const CLIP = /^A dramatic sunrise/;

  it('makes add, split, reorder and trim again in order, with the saved lanes and selection of each step', async () => {
    api.project = project({ segments: [clipSegment, stillSegment] });
    await renderEditor();
    expect(disabled(redoButton())).toBe(true);
    press(CLIP);
    const steps = [];
    for (const edit of [
      () => press('Add to timeline'),
      () => { seekTo(5); press('Split'); },
      () => press('Move later'),
      () => setField('Out (s)', 3),
    ]) {
      edit();
      steps.push({ saved: await savedNow(), selection: selectionShown() });
    }

    for (let i = 0; i < steps.length; i += 1) fireEvent.click(undoButton());
    expect(disabled(undoButton())).toBe(true);
    expect(await savedNow()).toEqual(lanesOf(api.project));

    for (const [index, step] of steps.entries()) {
      // The shortcut and the button take the same step.
      if (index % 2) fireEvent.click(redoButton());
      else fireEvent.keyDown(document.body, { key: 'Z', metaKey: true, shiftKey: true });
      expect(selectionShown()).toEqual(step.selection);
      expect(await savedNow()).toEqual(step.saved);
    }
    expect(disabled(redoButton())).toBe(true);
    expect(screen.getByRole('status', { name: 'Timeline undo status' })).toHaveTextContent('Redid trim of A dramatic sunrise');
  });

  it('keeps Redo after an edit that changes nothing and drops it on a new edit', async () => {
    api.project = project({ segments: [clipSegment] });
    await renderEditor();
    press(CLIP);
    setField('Out (s)', 3);
    fireEvent.click(undoButton());
    setField('Out (s)', 99); // the clip is 4 s long
    expect(redoButton()).toHaveAccessibleName('Redo trim of A dramatic sunrise');
    setField('Volume (×)', 2);
    expect(disabled(redoButton())).toBe(true);
  });

  it('drops Redo when a held key moves a clip without a new step', async () => {
    api.project = project({ segments: [clipSegment, stillSegment, { ...stillSegment, assetFile: 'logo.png' }] });
    await renderEditor();
    press(CLIP);
    const later = screen.getByRole('button', { name: 'Move later' });
    fireEvent.keyDown(later, { key: 'Enter' });
    fireEvent.click(later);
    setField('Clip audio (×)', 0.5);
    fireEvent.click(undoButton());
    expect(disabled(redoButton())).toBe(false);
    fireEvent.keyDown(later, { key: 'Enter', repeat: true });
    fireEvent.click(later);
    expect(disabled(redoButton())).toBe(true);
    fireEvent.click(undoButton());
    expect(screen.getByText('Clip 1 of 3')).toBeInTheDocument();
  });

  it.each(['a save from elsewhere', 'a refused save'])('clears Redo after %s', async (how) => {
    api.project = project({ segments: [clipSegment] });
    await renderEditor();
    press(CLIP);
    setField('Out (s)', 3);
    await savedNow();
    if (how === 'a refused save') api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'CONFLICT' }));
    fireEvent.click(undoButton());
    if (how === 'a refused save') await savedNow();
    else {
      expect(disabled(redoButton())).toBe(false);
      await act(async () => {
        for (const handler of socket.listeners('video-timeline:changed')) handler({ id: 'p1', updatedAt: 'u9' });
      });
    }
    expect(disabled(redoButton())).toBe(true);
    expect(disabled(undoButton())).toBe(true);
  });
});

describe('where an added clip goes (#26296)', () => {
  const position = () => screen.getByText(/^Clip \d of \d$/).textContent;
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const add = (index) => fireEvent.click(screen.getAllByRole('button', { name: 'Add to timeline' })[index]);
  const savedOrder = async () => {
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    return api.updateTimelineProject.mock.lastCall[1].segments.map((segment) => segment.clipId ?? segment.assetFile);
  };
  const logo = { ...stillSegment, assetFile: 'logo.png' };

  beforeEach(() => {
    api.catalog = ['b', 'c'].map((id) => ({ ...api.history[0], id, prompt: `Shot ${id}`, filename: `${id}.mp4` }));
  });

  it('goes after the selected clip and is shown, several keep their order, and undo takes them out one by one', async () => {
    api.project = project({ segments: [clipSegment, stillSegment, logo] });
    await renderEditor();
    press(/^A dramatic sunrise/);
    add(0);
    expect(position()).toBe('Clip 2 of 4');
    // The preview stands at the start of the new clip, behind the first one of 4 s.
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('4');
    add(1);
    expect(position()).toBe('Clip 3 of 5');
    expect(await savedOrder()).toEqual([CLIP_A, 'b', 'c', 'plate.png', 'logo.png']);

    press(/^Undo/);
    expect(position()).toBe('Clip 2 of 4');
    press(/^Undo/);
    expect(position()).toBe('Clip 1 of 3');
    await waitFor(async () => expect(await savedOrder()).toEqual([CLIP_A, 'plate.png', 'logo.png']));
  });

  it('goes to the end when no clip is selected, also with an overlay selected', async () => {
    api.project = project({ segments: [clipSegment, stillSegment], overlays: [overlayEntry] });
    await renderEditor();
    press('logo.png');
    add(0);
    expect(position()).toBe('Clip 3 of 3');
    press('Remove Shot b from timeline');
    add(1);
    expect(position()).toBe('Clip 3 of 3');
    expect(await savedOrder()).toEqual([CLIP_A, 'plate.png', 'c']);
  });
});

describe('loading a timeline that cannot be read', () => {
  it('offers Retry after a failed load, which opens the timeline', async () => {
    api.project = project({ segments: [clipSegment] });
    api.getTimelineProject.mockRejectedValueOnce(Object.assign(new Error('Example failure'), { status: 500 }));
    await renderEditor();
    expect(screen.getByRole('alert')).toHaveTextContent('Example failure');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('Example Project')).toBeInTheDocument();
  });

  it('offers no Retry for a timeline that was deleted', async () => {
    api.getTimelineProject.mockRejectedValue(Object.assign(new Error('Project not found'), { status: 404 }));
    await renderEditor();
    expect(screen.getByRole('alert')).toHaveTextContent('This timeline no longer exists.');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});

describe('Enter in a field', () => {
  it('saves a number and the name once each', async () => {
    api.project = project({ segments: [clipSegment] });
    api.updateTimelineProject.mockImplementation(async (_id, patch) => ({ updatedAt: 'u2', ...patch }));
    await renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    const out = screen.getByRole('spinbutton', { name: 'Out (s)' });
    await user.clear(out);
    await user.type(out, '3{Enter}');
    expect(screen.getByRole('button', { name: 'Undo trim of A dramatic sunrise' })).toBeInTheDocument();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());

    await user.type(screen.getByRole('textbox', { name: 'Project name' }), ' 2{Enter}');
    await user.tab();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2));
    expect(api.updateTimelineProject.mock.lastCall[1]).toEqual({ name: 'Example Project 2', expectedUpdatedAt: 'u2' });
  });

  it('keeps a name that failed to save, apart from a later save, and asks before leaving', async () => {
    api.project = project({ segments: [clipSegment] });
    api.updateTimelineProject.mockRejectedValueOnce(new Error('offline'));
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    const user = userEvent.setup();
    const name = screen.getByRole('textbox', { name: 'Project name' });
    await user.type(name, ' 2{Enter}');
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Rename failed: offline'));
    expect(name).toHaveValue('Example Project 2');

    await user.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    const out = screen.getByRole('spinbutton', { name: 'Out (s)' });
    await user.clear(out);
    await user.type(out, '3{Enter}');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(api.updateTimelineProject.mock.lastCall[1]).not.toHaveProperty('name');
    expect(name).toHaveValue('Example Project 2');

    await act(async () => { view.router.navigate('/media/timeline/p2'); });
    expect(screen.getByRole('button', { name: /discard/i })).toBeInTheDocument();
    expect(view.router.state.location.pathname).toBe('/media/timeline/p1');

    api.updateTimelineProject.mockResolvedValueOnce({ name: 'Example Project 2', updatedAt: 'u3' });
    await user.type(name, '{Enter}');
    await waitFor(() => expect(view.router.state.location.pathname).toBe('/media/timeline/p2'));
    expect(api.updateTimelineProject.mock.calls[2][1]).toMatchObject({ name: 'Example Project 2' });
  });

  it('renders only after the new name is saved', async () => {
    api.project = project({ segments: [clipSegment] });
    const rename = deferred();
    api.updateTimelineProject.mockReturnValueOnce(rename.promise);
    api.renderTimelineProject.mockResolvedValue(undefined);
    await renderEditor();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), ' 2');
    await user.click(screen.getByRole('button', { name: 'Render' }));
    expect(api.updateTimelineProject).toHaveBeenCalledOnce();
    expect(api.renderTimelineProject).not.toHaveBeenCalled();
    await act(async () => rename.resolve({ name: 'Example Project 2', updatedAt: 'u2' }));
    await waitFor(() => expect(api.renderTimelineProject).toHaveBeenCalledOnce());
  });
});

describe('the length of an added song', () => {
  const addSong = async (name) => {
    fireEvent.click(await screen.findByRole('tab', { name: /Audio/ }));
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[name === 'Song' ? 0 : 1]); });
    return screen.getByRole('spinbutton', { name: 'Duration (s)' }).value;
  };

  it('is the song, cut to what is left of the timeline, and 10 s when it is unknown', async () => {
    api.project = project({ segments: [{ ...stillSegment, durationSec: 148 }] });
    api.music = { tracks: [{ filename: 'song.mp3', label: 'Song', durationSec: 180 }, { filename: 'bed.mp3', label: 'Bed', durationSec: null }] };
    await renderEditor();
    expect(await addSong('Song')).toBe('148.00');
    expect(await addSong('Bed')).toBe('10.00');
    fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: '120' } });
    expect(await addSong('Song')).toBe('28.00');
  });

  it('is the whole song on an empty timeline, also past ten minutes', async () => {
    api.music = { tracks: [{ filename: 'song.mp3', label: 'Song', durationSec: 180 }, { filename: 'mix.mp3', label: 'Mix', durationSec: 900 }] };
    await renderEditor();
    expect(await addSong('Song')).toBe('180.00');
    expect(await addSong('Mix')).toBe('900.00');
  });
});

describe('where an added entry starts (playhead at the end of the cut)', () => {
  const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });
  const addSong = async (name) => {
    fireEvent.click(await screen.findByRole('tab', { name: /Audio/ }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[name === 'Song' ? 0 : 1]);
  };
  const addOverlay = async () => {
    fireEvent.click(await screen.findByRole('tab', { name: /Stills/ }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Overlay' }))[0]);
  };
  const savedEntries = async () => {
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    return api.updateTimelineProject.mock.lastCall[1];
  };
  const cutOf = (seconds) => project({ segments: [{ ...stillSegment, durationSec: seconds }] });

  beforeEach(() => {
    api.music = { tracks: [{ filename: 'song.mp3', label: 'Song', durationSec: 180 }] };
  });

  it('a 3:00 song added after the cut has played to its end starts at 0 and fills the cut', async () => {
    api.project = cutOf(148.63);
    await renderEditor();
    seekTo(148.63);
    await addSong('Song');
    expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(0);
    expect(screen.getByRole('spinbutton', { name: 'Duration (s)' })).toHaveValue(148.63);
  });

  it('a playhead exactly 0.1 s before the end, or closer, still counts as the end', async () => {
    api.project = cutOf(148.63);
    await renderEditor();
    seekTo(148.53);
    await addSong('Song');
    expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(0);
  });

  it('just before the end, the song starts at the playhead', async () => {
    api.project = cutOf(148.63);
    await renderEditor();
    seekTo(148.52);
    await addSong('Song');
    expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(148.52);
  });

  it('an overlay added after the cut has played to its end starts at 0 and shows for 3 s', async () => {
    api.project = cutOf(3);
    await renderEditor();
    seekTo(3);
    await addOverlay();
    // The playhead moves to the new block, so the lanes and the preview show it.
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('0');
    const { overlays } = await savedEntries();
    expect(overlays).toHaveLength(1);
    expect(overlays[0]).toMatchObject({ startSec: 0, durationSec: 3 });
  });

  it('with the playhead elsewhere, a song and an overlay start at the playhead', async () => {
    api.project = cutOf(148.63);
    await renderEditor();
    seekTo(120);
    await addSong('Song');
    expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(120);
    expect(screen.getByRole('spinbutton', { name: 'Duration (s)' })).toHaveValue(28.63);

    await addOverlay();
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('120');
    const { overlays } = await savedEntries();
    expect(overlays[0]).toMatchObject({ startSec: 120, durationSec: 3 });
  });

  it('a song in an empty cut starts at 0', async () => {
    await renderEditor();
    await addSong('Song');
    expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(0);
    expect(screen.getByRole('spinbutton', { name: 'Duration (s)' })).toHaveValue(180);
  });
});

describe('picture names', () => {
  it('names a still and an overlay by the prompt on the block, in the inspector and on the remove button', async () => {
    api.gallery = [
      { filename: 'plate.png', prompt: 'A lighthouse on a cliff in a storm, painted in heavy oil' },
      { filename: 'logo.png', prompt: 'A small gold compass' },
    ];
    api.project = project({ segments: [stillSegment], overlays: [overlayEntry] });
    await renderEditor();

    const overlay = screen.getByRole('button', { name: 'A small gold compass' });
    expect(overlay).toHaveAttribute('title', 'A small gold compass · logo.png');
    fireEvent.click(overlay);
    expect(within(screen.getByRole('region', { name: 'Inspector' })).getByText('A small gold compass'))
      .toHaveAttribute('title', 'A small gold compass · logo.png');
    expect(screen.getByRole('button', { name: 'Remove A small gold compass from timeline' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove A lighthouse on a cliff in a storm,… from timeline' })).toBeInTheDocument();
    expect(screen.queryByText('plate.png')).toBeNull();
    expect(screen.queryByText('logo.png')).toBeNull();
  });
});

describe('audio track names', () => {
  it('shows a track by its own name, then its library title, then its file, and names an added track', async () => {
    const track = (over) => ({ ...bedEntry, ...over });
    api.music = { tracks: [{ filename: 'bed.mp3', title: 'Slow tide' }, { filename: 'plain.mp3' }] };
    api.project = project({ segments: [stillSegment], audio: { clipVolume: 1, tracks: [
      track({ label: 'Dialogue' }), track(), track({ assetFile: 'plain.mp3' }),
    ] } });
    await renderEditor();
    for (const [name, file] of [['Dialogue', 'bed.mp3'], ['Slow tide', 'bed.mp3'], ['plain.mp3', 'plain.mp3']]) {
      const block = screen.getByRole('button', { name });
      expect(block).toHaveAttribute('title', file);
      fireEvent.click(block);
      expect(within(screen.getByRole('region', { name: 'Inspector' })).getByText(name)).toHaveAttribute('title', file);
    }
    fireEvent.click(screen.getByRole('tab', { name: /Audio/ }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    const { tracks } = api.updateTimelineProject.mock.lastCall[1].audio;
    expect(tracks.map((entry) => entry.label)).toEqual(['Dialogue', undefined, undefined, 'Slow tide']);
  });

  it('shows when an unnamed file arrived, not its generated name, and saves neither as its label', async () => {
    api.music = { tracks: [{ filename: 'music-0.mp3', label: 'music-0', updatedAt: '2026-01-02T03:04:00.000Z' }] };
    api.project = project({ segments: [stillSegment] });
    await renderEditor();
    fireEvent.click(await screen.findByRole('tab', { name: /Audio/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('button', { name: /^Audio from / })).toHaveAttribute('title', 'music-0.mp3');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    expect(api.updateTimelineProject.mock.lastCall[1].audio.tracks[0].label).toBeUndefined();
  });
});

describe('a clip too short for controls on it', () => {
  it('is stepped to, moved and removed from the inspector', async () => {
    api.project = project({ segments: [{ ...clipSegment, outSec: 0.1 }, stillSegment, { ...stillSegment, assetFile: 'logo.png' }] });
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    const position = (text) => expect(screen.getByText(/^Clip \d of \d$/)).toHaveTextContent(text);
    position('Clip 1 of 3');
    fireEvent.click(screen.getByRole('button', { name: 'Previous clip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move earlier' }));
    position('Clip 1 of 3');
    fireEvent.click(screen.getByRole('button', { name: 'Move later' }));
    position('Clip 2 of 3');
    fireEvent.click(screen.getByRole('button', { name: 'Next clip' }));
    position('Clip 3 of 3');
    expect(screen.getByRole('spinbutton', { name: 'Hold (s)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous clip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove from timeline' }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    const { segments } = api.updateTimelineProject.mock.lastCall[1];
    expect(segments.map((segment) => segment.assetFile)).toEqual(['plate.png', 'logo.png']);
  });
});

describe('what the preview leaves out', () => {
  it('names a beat toggle that stays a cut, and every effect only the render shows once the player draws none', async () => {
    api.project = project({
      segments: [{ ...clipSegment, cutEffect: { enabled: true, style: 'beat-toggle' } },
        { ...stillSegment, transitionIn: 'vhs-glitch', cutEffect: { enabled: true, style: 'dissolve' } }, { ...stillSegment, placementId: 'end plate' }],
      finishing: { filmLook: { version: 2, preset: 'custom', vignette: 0.5 } },
    });
    await renderEditor();
    expect(screen.getByText('Clip 1: the beat toggle into the next clip needs a beat grid, so it plays as a cut.')).toBeInTheDocument();
    expect(screen.queryByText(/Only the render shows/)).toBeNull();

    const effects = screen.getByRole('checkbox', { name: 'Effects' });
    fireEvent.click(effects);
    expect(screen.getByText('Only the render shows the transitions, glitches, and film look.')).toBeInTheDocument();
    expect(screen.queryByText(/plays as a cut/)).toBeNull();
    fireEvent.click(effects);
  });

  it('says nothing for a cut without them', async () => {
    api.project = project({ segments: [clipSegment, stillSegment] });
    await renderEditor();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Effects' }));
    expect(screen.queryByText(/Only the render shows|plays? as a cut/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Effects' }));
  });

  it('explains the clip preview cap and the Web Audio requirement for boosted beds', async () => {
    api.project = project({ segments: [{ ...clipSegment, volume: 0.8 }], audio: { clipVolume: 1.5, tracks: [{ ...bedEntry, volume: 2 }] } });
    await renderEditor();
    const note = 'The preview plays at most 100%. The render is louder.';
    expect(screen.getByRole('spinbutton', { name: 'Clip audio (×)' })).toHaveAccessibleDescription(expect.stringContaining(note));
    fireEvent.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    // 0.8 on the clip, 1.5 on all clips.
    expect(screen.getByRole('spinbutton', { name: 'Volume (×)' })).toHaveAccessibleDescription(note);
    fireEvent.click(screen.getByRole('button', { name: /^Bed/ }));
    expect(screen.getByRole('spinbutton', { name: 'Volume (×)' })).toHaveAccessibleDescription('Previewing a boost requires Web Audio.');
  });
});

describe('Film Look from a prepared Film cut', () => {
  const finishing = { filmLook: { version: 2, preset: 'custom', vignette: 0.5 }, scenes: [] };

  it('removes the look as an edit that Undo and Redo cover, with no message of its own', async () => {
    api.project = project({ segments: [stillSegment], finishing });
    api.updateTimelineProject.mockResolvedValueOnce({ updatedAt: 'u2' }).mockResolvedValueOnce({ updatedAt: 'u3' }).mockResolvedValueOnce({ updatedAt: 'u4' });
    await renderEditor();
    expect(screen.getByText('Film Look from Film')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Film Look from this timeline' }));
    expect(screen.queryByText('Film Look from Film')).not.toBeInTheDocument();
    expect(undoToastState.onUndo).toBeNull();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce(), { timeout: 1500 });
    expect(api.updateTimelineProject.mock.lastCall[1]).toMatchObject({ finishing: null, expectedUpdatedAt: 'u1' });
    fireEvent.click(screen.getByRole('button', { name: 'Undo removal of the Film Look' }));
    expect(screen.getByText('Film Look from Film')).toBeInTheDocument();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(api.updateTimelineProject.mock.lastCall[1]).toMatchObject({ finishing, expectedUpdatedAt: 'u2' });
    fireEvent.click(screen.getByRole('button', { name: /^Redo/ }));
    expect(screen.queryByText('Film Look from Film')).not.toBeInTheDocument();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(3), { timeout: 1500 });
    expect(api.updateTimelineProject.mock.lastCall[1]).toMatchObject({ finishing: null, expectedUpdatedAt: 'u3' });
  });

  it('does not send the look with an edit that leaves it alone', async () => {
    api.project = project({ segments: [stillSegment, { ...stillSegment, placementId: 'end' }], finishing });
    await renderEditor();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove plate.png from timeline' })[0]);
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce(), { timeout: 1500 });
    expect(api.updateTimelineProject.mock.lastCall[1]).not.toHaveProperty('finishing');
  });

  it('links a cut back to the film it was prepared from', async () => {
    api.project = project({ segments: [stillSegment], source: { kind: 'film', workId: 'wr-work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null } });
    await renderEditor();
    const link = await screen.findByRole('link', { name: 'From film: Example Film' });
    expect(link).toHaveAttribute('href', '/film/wr-work-1');
  });

  it('shows no film link for a timeline created any other way', async () => {
    api.project = project({ segments: [stillSegment] });
    await renderEditor();
    expect(screen.queryByText(/From film/)).not.toBeInTheDocument();
  });

  it('keeps the removal through a conflict, and Keep my version sends it', async () => {
    api.project = project({ segments: [stillSegment], finishing });
    api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('Project was modified by another writer'), { code: 'CONFLICT', context: { current: 'u9' } }));
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Film Look from this timeline' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep my version' }, { timeout: 1500 }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2));
    expect(api.updateTimelineProject.mock.lastCall[1]).toMatchObject({ finishing: null, expectedUpdatedAt: 'u9' });
  });

  it('shows no chip for a timeline without one', async () => {
    api.project = project({ segments: [stillSegment] });
    await renderEditor();
    expect(screen.queryByText('Film Look from Film')).not.toBeInTheDocument();
  });
});

describe('the size and frame rate of a cut (#28368)', () => {
  const WIDE = { canvas: { width: 1920, height: 1080 }, fps: 24 };
  const button = () => screen.getByRole('button', { name: /^Frame / });
  const field = (name) => screen.getByRole('combobox', { name });
  const choose = (name, value) => fireEvent.change(field(name), { target: { value } });
  // What the `count`th save sent.
  const saves = async (count) => {
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(count), { timeout: 1500 });
    await act(async () => {});
    return api.updateTimelineProject.mock.lastCall[1];
  };
  const preview = () => Number.parseFloat(document.querySelector('.always-dark').style.aspectRatio);

  // As the server answers: the whole saved project.
  beforeEach(() => {
    let revision = 1;
    api.updateTimelineProject.mockReset().mockImplementation(async (_id, { expectedUpdatedAt: _revision, ...patch }) => {
      api.project = { ...api.project, ...patch, updatedAt: `u${++revision}` };
      return api.project;
    });
  });

  it('follows the stored ones in the preview, the frame steps, a trim at the playhead and a slip', async () => {
    // A portrait take at 24 fps comes first in a wide cut at 50 fps.
    api.history = [{ ...api.history[0], width: 1080, height: 1920 }];
    api.project = project({ segments: [clipSegment], canvas: WIDE.canvas, fps: 50 });
    await renderEditor();
    expect(button()).toHaveTextContent('1920×1080 · 50 fps');
    expect(preview()).toBeCloseTo(1920 / 1080);
    const playhead = screen.getByRole('slider', { name: 'Playhead position' });
    expect(playhead).toHaveAttribute('step', '0.02');
    fireEvent.change(playhead, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'End here' }));
    expect((await saves(1)).segments[0].outSec).toBeCloseTo(1.02, 6);
    fireEvent.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Slip source' }));
    expect(screen.getByText(/^Frames of source footage at 50 fps/)).toBeInTheDocument();
  });

  it('shows what the clips give before the first save, then what that save stored', async () => {
    api.project = project();
    await renderEditor();
    expect(button()).toHaveTextContent('1280×720 · 24 fps');
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    expect(button()).toHaveTextContent('1920×1080 · 24 fps');
    api.project = { ...api.project, ...WIDE };
    expect(await saves(1)).not.toHaveProperty('canvas');
    expect(button()).toHaveTextContent('1920×1080 · 24 fps');
  });

  it('gives up those of the clips when none is left, also when the next clip comes before the save', async () => {
    api.project = project();
    await renderEditor();
    const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    add();
    api.project = { ...api.project, ...WIDE };
    await saves(1);
    fireEvent.click(screen.getByRole('button', { name: 'Undo adding A dramatic sunrise' }));
    expect(await saves(2)).toMatchObject({ segments: [], canvas: null, fps: null });
    expect(button()).toHaveTextContent('1280×720 · 24 fps');

    add();
    api.project = { ...api.project, ...WIDE };
    expect(await saves(3)).not.toHaveProperty('canvas');
    fireEvent.click(screen.getByRole('button', { name: 'Undo adding A dramatic sunrise' }));
    add();
    const last = await saves(4);
    expect(last).toMatchObject({ canvas: null, fps: null });
    expect(last.segments).toHaveLength(1);

    // A chosen one stays, whether it was chosen here or before.
    fireEvent.click(button());
    choose('Aspect', '9:16');
    await saves(5);
    fireEvent.click(screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' }));
    expect(await saves(6)).not.toHaveProperty('canvas');
    expect(button()).toHaveTextContent('1080×1920 · 24 fps');
    cleanup();
    api.updateTimelineProject.mockClear();
    api.project = project({ segments: [clipSegment], canvas: { width: 1080, height: 1920 }, fps: 24 });
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' }));
    const emptied = await saves(1);
    expect(emptied).toMatchObject({ fps: null });
    expect(emptied).not.toHaveProperty('canvas');
  });

  it('changes them as edits that Undo and Redo cover', async () => {
    api.project = project({ segments: [clipSegment], ...WIDE });
    await renderEditor();
    expect(button()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button());
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('group', { name: 'Frame' })).toHaveAttribute('id', button().getAttribute('aria-controls'));
    expect([...field('Frame rate').options].map((option) => option.text)).toEqual(['24 fps', '25 fps', '30 fps', '50 fps', '60 fps']);

    choose('Aspect', '9:16');
    expect(button()).toHaveTextContent('1080×1920 · 24 fps');
    expect(preview()).toBeCloseTo(1080 / 1920);
    const first = await saves(1);
    expect(first).toMatchObject({ canvas: { width: 1080, height: 1920 } });
    expect(first).not.toHaveProperty('fps');
    choose('Height', '1280');
    choose('Frame rate', '30');
    expect(await saves(2)).toMatchObject({ canvas: { width: 720, height: 1280 }, fps: 30 });

    fireEvent.click(screen.getByRole('button', { name: 'Undo frame change' }));
    expect(button()).toHaveTextContent('720×1280 · 24 fps');
    fireEvent.click(screen.getByRole('button', { name: 'Undo frame change' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo frame change' }));
    expect(button()).toHaveTextContent('1920×1080 · 24 fps');
    expect(await saves(3)).toMatchObject(WIDE);
    fireEvent.click(screen.getByRole('button', { name: /^Redo/ }));
    expect(await saves(4)).toMatchObject({ canvas: { width: 1080, height: 1920 } });
    // An edit that leaves them alone does not send them.
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    expect(await saves(5)).not.toHaveProperty('canvas');
  });

  it('goes back to the stored ones when Undo passes the change and an edit before it in one save', async () => {
    api.project = project({ segments: [clipSegment], ...WIDE });
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    expect(await saves(1)).not.toHaveProperty('fps');
    fireEvent.click(button());
    choose('Frame rate', '60');
    expect(await saves(2)).toMatchObject({ fps: 60 });
    fireEvent.click(screen.getByRole('button', { name: 'Undo frame change' }));
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }));
    expect(button()).toHaveTextContent('1920×1080 · 24 fps');
    const last = await saves(3);
    expect(last).toMatchObject({ fps: 24 });
    expect(last.segments).toHaveLength(1);
  });

  it('lets the first clip give them again after Undo in a cut that stored none', async () => {
    api.project = project();
    await renderEditor();
    fireEvent.click(button());
    choose('Height', '1080');
    // Only the size was chosen: the first clip can still give the rate.
    const chosen = await saves(1);
    expect(chosen).toMatchObject({ canvas: { width: 1920, height: 1080 } });
    expect(chosen).not.toHaveProperty('fps');
    fireEvent.click(screen.getByRole('button', { name: 'Undo frame change' }));
    expect(await saves(2)).toMatchObject({ canvas: null });
    expect(button()).toHaveTextContent('1280×720 · 24 fps');
  });

  it('does not send the rate of a clip above the limit with a chosen size', async () => {
    api.history = [{ ...api.history[0], fps: 300 }];
    api.project = project({ segments: [clipSegment], canvas: WIDE.canvas });
    await renderEditor();
    expect(button()).toHaveTextContent('1920×1080 · 300 fps');
    fireEvent.click(button());
    choose('Aspect', '1:1');
    const sent = await saves(1);
    expect(sent).toMatchObject({ canvas: { width: 1080, height: 1080 } });
    expect(sent).not.toHaveProperty('fps');
  });

  it('keeps a size and rate that are not in the lists as a choice, and Keep my version sends the chosen ones again', async () => {
    api.project = project({ segments: [clipSegment], canvas: { width: 1504, height: 1040 }, fps: 30000 / 1001 });
    await renderEditor();
    expect(button()).toHaveTextContent('1504×1040 · 29.97 fps');
    fireEvent.click(button());
    expect(field('Aspect')).toHaveDisplayValue('Other (1.45:1)');
    expect(field('Height')).toHaveDisplayValue('1040p');
    expect(field('Frame rate')).toHaveDisplayValue('29.97 fps');
    choose('Height', '720');
    const chosen = { canvas: { width: 1042, height: 720 } };
    expect(await saves(1)).toMatchObject(chosen);
    api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('Project was modified by another writer'), { code: 'CONFLICT', context: { current: 'u9' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep my version' }, { timeout: 1500 }));
    expect(await saves(3)).toMatchObject({ ...chosen, segments: [] });
  });

  it('only says where they come from while Film manages the cut, and Escape goes back to the button', async () => {
    const source = { kind: 'film', workId: 'wr-work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null, managed: true };
    api.project = project({ segments: [clipSegment], ...WIDE, source });
    await renderEditor();
    fireEvent.click(button());
    const panel = screen.getByRole('group', { name: 'Frame' });
    expect(panel).toHaveTextContent('This cut still follows its film.');
    expect(panel).not.toHaveTextContent('Update cut in Film');
    expect(within(panel).queryByRole('combobox')).not.toBeInTheDocument();
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Frame' })).not.toBeInTheDocument();
    expect(button()).toHaveFocus();

    // The server makes an edited cut independent.
    api.updateTimelineProject.mockResolvedValueOnce({ ...api.project, source: { ...source, managed: false }, updatedAt: 'u2' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' }));
    // A film keeps its size and rate without a clip.
    expect(await saves(1)).not.toHaveProperty('canvas');
    fireEvent.click(button());
    expect(field('Frame rate')).toHaveDisplayValue('24 fps');
    expect(screen.getByRole('group', { name: 'Frame' })).toHaveTextContent('Update cut in Film refreshes this timeline from the film and replaces them.');
  });
});

describe('route and refresh ownership', () => {
  it('keeps B lanes and its save token after a late A read completes', async () => {
    const oldRead = deferred();
    api.getTimelineProject.mockImplementation((id) => id === 'p1' ? oldRead.promise : Promise.resolve(project({
      id: 'p2', name: 'Example B', updatedAt: 'b1', segments: [{ ...stillSegment, assetFile: 'logo.png' }],
    })));
    const view = renderEditorRoute();

    await act(async () => { await view.router.navigate('/media/timeline/p2'); });
    expect(await screen.findByRole('textbox', { name: 'Project name' })).toHaveValue('Example B');
    await act(async () => { oldRead.resolve(project({ name: 'Example A', segments: [stillSegment] })); });

    expect(api.getTimelineProject).toHaveBeenCalledWith('p1', { silent: true });
    expect(api.getTimelineProject).toHaveBeenCalledWith('p2', { silent: true });
    expect(view.router.state.location.pathname).toBe('/media/timeline/p2');
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example B');
    expect(screen.getByRole('button', { name: 'Remove logo.png from timeline' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove plate.png from timeline' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    view.unmount();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(api.updateTimelineProject).toHaveBeenCalledWith('p2', expect.objectContaining({
      expectedUpdatedAt: 'b1',
      segments: [expect.objectContaining({ assetFile: 'logo.png' }), expect.objectContaining({ clipId: CLIP_A })],
    }), { silent: true });
  });

  it('holds navigation until all A edits save through their tail, then gives B its own token', async () => {
    const firstSave = deferred();
    api.getTimelineProject.mockImplementation(async (id) => project({
      id, name: id === 'p1' ? 'Example A' : 'Example B', updatedAt: id === 'p1' ? 'a1' : 'b1',
    }));
    api.updateTimelineProject.mockImplementationOnce(() => firstSave.promise).mockResolvedValue({ updatedAt: 'a3' });
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce(), { timeout: 1500 });
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    await act(async () => { await view.router.navigate('/media/timeline/p2'); });
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example A');
    await act(async () => { firstSave.resolve({ updatedAt: 'a2' }); });
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example B'));
    expect(screen.getByText(/Add clips, stills, overlays and audio/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    expect(api.updateTimelineProject.mock.calls[1]).toEqual(['p1', expect.objectContaining({
      expectedUpdatedAt: 'a2', segments: [expect.objectContaining({ clipId: CLIP_A }), expect.objectContaining({ clipId: CLIP_A })],
    }), { silent: true }]);
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example B');
    const pendingUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(pendingUnload);
    expect(pendingUnload.defaultPrevented).toBe(true);

    view.unmount();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(3));
    expect(api.updateTimelineProject.mock.calls[2]).toEqual(['p2', expect.objectContaining({
      expectedUpdatedAt: 'b1', segments: [expect.objectContaining({ clipId: CLIP_A })],
    }), { silent: true }]);
  });

  it('keeps the current StrictMode load pending when the disposed setup completes', async () => {
    const disposedRead = deferred();
    const currentRead = deferred();
    api.getTimelineProject.mockImplementationOnce(() => disposedRead.promise).mockImplementationOnce(() => currentRead.promise);
    const view = renderEditorRoute({ strict: true });
    expect(api.getTimelineProject).toHaveBeenCalledTimes(2);

    await act(async () => { disposedRead.resolve(project({ name: 'Obsolete project', updatedAt: 'old' })); });
    expect(screen.getByLabelText('Loading timeline project')).toBeInTheDocument();
    await act(async () => { currentRead.resolve(project({ name: 'Current project', updatedAt: 'current' })); });
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Current project');
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    view.unmount();
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(api.updateTimelineProject.mock.calls[0][1].expectedUpdatedAt).toBe('current');
  });
});

describe('timeline render jobs', () => {
  beforeEach(() => {
    MockEventSource.reset();
    vi.stubGlobal('EventSource', MockEventSource);
  });
  afterEach(() => {
    // Unmount first: a mounted editor can still open a stream when a render request settles.
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows progress, returns to Render after cancellation, and stays in the editor when a render finishes', async () => {
    api.project = project({ segments: [clipSegment] });
    api.renderTimelineProject.mockResolvedValueOnce({ jobId: 'j1' }).mockResolvedValueOnce({ jobId: 'j2' });
    const { router } = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');

    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    await waitFor(() => expect(lastEventSource()?.url).toBe('/api/video-timeline/j1/events'));
    act(() => lastEventSource().emit({ type: 'progress', progress: 0.42 }));
    expect(screen.getByRole('button', { name: 'Rendering 42%' })).toBeDisabled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel render' })); });
    expect(api.cancelTimelineRender).toHaveBeenCalledWith('j1', expect.objectContaining({ silent: true }));
    expect(screen.getByRole('button', { name: 'Canceling…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rendering 42%' })).toBeDisabled();

    act(() => lastEventSource().emit({ type: 'canceled' }));
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    await waitFor(() => expect(lastEventSource()?.url).toBe('/api/video-timeline/j2/events'));
    expect(screen.getByRole('button', { name: 'Rendering 0%' })).toBeDisabled();

    api.cancelTimelineRender.mockRejectedValueOnce(Object.assign(new Error('Already finishing'), { code: 'ALREADY_TERMINAL' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel render' })); });
    await waitFor(() => expect(api.cancelTimelineRender).toHaveBeenLastCalledWith('j2', expect.anything()));

    const name = screen.getByRole('textbox', { name: 'Project name' });
    name.focus();
    fireEvent.change(name, { target: { value: 'Half a na' } });
    act(() => lastEventSource().emit({ type: 'complete', result: { id: 'rendered-clip', filename: 'timeline-final.mp4' } }));
    expect(router.state.location.pathname).toBe('/media/timeline/p1');
    expect(name).toHaveFocus();
    expect(name).toHaveValue('Half a na');
    // A press on Render takes the focus from the field, which saves the name first.
    await act(async () => name.blur());
    expect(screen.getByRole('link', { name: 'Open last render (just now)' }))
      .toHaveAttribute('href', '/media/history?preview=' + encodeURIComponent('video:rendered-clip'));
    expect(screen.getByRole('link', { name: /^Download MP4/ })).toHaveAttribute('href', '/data/videos/timeline-final.mp4?download=1');

    const lastRender = { historyId: 'rendered-clip', filename: 'timeline-final.mp4', at: new Date().toISOString() };
    const refused = Object.assign(new Error('Unchanged'), { code: 'RENDER_UNCHANGED', context: { lastRender } });
    api.renderTimelineProject.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused)
      .mockResolvedValueOnce({ jobId: 'j3' });
    const question = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Render' }));
      return screen.findByRole('group', { name: 'This cut has not changed since its last render.' });
    };
    expect(await question()).toHaveFocus();
    expect(screen.getByRole('link', { name: /^Download MP4/ })).toHaveAttribute('href', '/data/videos/timeline-final.mp4?download=1');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render' })).toHaveFocus());
    await question();
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    await waitFor(() => expect(api.renderTimelineProject).toHaveBeenLastCalledWith('p1', { again: true }, { silent: true }));
    await waitFor(() => expect(lastEventSource()?.url).toBe('/api/video-timeline/j3/events'));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('returns the keyboard to Render when a render is cancelled or ends', async () => {
    api.project = project({ segments: [clipSegment], activeRenderJobId: 'j1' });
    const user = userEvent.setup();
    await renderEditor();
    const button = (name) => screen.getByRole('button', { name });

    const cancel = await screen.findByRole('button', { name: 'Cancel render' });
    act(() => cancel.focus());
    await user.keyboard('{Enter}');
    expect(api.cancelTimelineRender).toHaveBeenCalledWith('j1', expect.anything());
    act(() => lastEventSource().emit({ type: 'canceled' }));
    expect(button('Render')).toHaveFocus();

    await user.keyboard('{Enter}');
    act(() => button('Cancel render').focus());
    act(() => lastEventSource().emit({ type: 'complete', result: { id: 'rendered-clip' } }));
    expect(button('Render')).toHaveFocus();
  });
});

describe('pending lane saves', () => {
  it('saves an open edit before Duplicate opens the copy, and copies nothing when the save fails', async () => {
    api.project = project({ segments: [clipSegment] });
    api.updateTimelineProject.mockRejectedValueOnce(new Error('offline'));
    api.duplicateTimelineProject.mockReset().mockResolvedValue({ id: 'p2' });
    const { router } = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Duplicate' })); });
    expect(api.duplicateTimelineProject).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Save failed: offline');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Duplicate' })); });
    expect(api.updateTimelineProject).toHaveBeenCalledTimes(2);
    expect(api.duplicateTimelineProject).toHaveBeenCalledExactlyOnceWith('p1', { silent: true });
    expect(router.state.location.pathname).toBe('/media/timeline/p2');
  });

  it('offers the stored file on reopen and saves an edit immediately without offering the old cut as current', async () => {
    const pending = deferred();
    api.project = project({ segments: [clipSegment], lastRender: {
      historyId: 'render', filename: 'timeline-name.mp4', at: '2026-01-01T00:00:00.000Z',
    } });
    api.updateTimelineProject.mockReturnValueOnce(pending.promise);
    await renderEditor();
    expect(await screen.findByRole('link', { name: /^Download MP4/ })).toHaveAttribute('href', '/data/videos/timeline-name.mp4?download=1');
    expect(screen.getByRole('link', { name: /^Publish / })).toHaveAttribute('href', '/media/publish/mp-render');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => pending.resolve({ updatedAt: '2026-01-02T00:00:00.000Z' }));
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
    expect(screen.getByRole('link', { name: /^Download older MP4/ })).toHaveAttribute('href', '/data/videos/timeline-name.mp4?download=1');
    expect(screen.queryByRole('link', { name: /^Publish / })).not.toBeInTheDocument();
    expect(api.renderTimelineProject).not.toHaveBeenCalled();
  });

  it('flushes the latest edit exactly once when unmounted before the debounce', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');

    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    view.unmount();

    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(1));
    expect(api.updateTimelineProject.mock.calls[0][1].segments).toHaveLength(1);
    expect(api.updateTimelineProject.mock.calls[0][1].segments[0].clipId).toBe(CLIP_A);
  });

  it('does not save on unmount when no lane edit is pending', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');

    view.unmount();

    expect(api.updateTimelineProject).not.toHaveBeenCalled();
  });

  it('prevents unload only while a debounced save is pending', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));

    const pendingUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(pendingUnload);
    expect(pendingUnload.defaultPrevented).toBe(true);

    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(1), { timeout: 1500 });
    await waitFor(() => {
      const savedUnload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(savedUnload);
      expect(savedUnload.defaultPrevented).toBe(false);
    });
    view.unmount();
  });

  it('keeps the leave warning after a save fails', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    api.updateTimelineProject.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));

    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce(), { timeout: 1500 });
    const failedSaveUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(failedSaveUnload);
    expect(failedSaveUnload.defaultPrevented).toBe(true);
    expect(toastError).toHaveBeenCalledWith('Save failed: offline');
    view.unmount();
  });
});

describe('lane visibility', () => {
  it('shows the empty-timeline hint only when EVERY lane is empty', async () => {
    await renderEditor();
    expect(screen.getByText(/Add clips, stills, overlays and audio/)).toBeInTheDocument();
  });

  it('renders the free lanes for a project whose video lane is empty', async () => {
    // Overlays and beds added to an empty project would otherwise be
    // unselectable and unremovable on reload.
    api.project = project({ overlays: [overlayEntry], audio: { clipVolume: 1, tracks: [bedEntry] } });
    await renderEditor();

    expect(screen.queryByText(/Add clips, stills, overlays and audio/)).not.toBeInTheDocument();
    expect(screen.getByText('Add a clip or a still from the library')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Remove logo.png from timeline' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Remove Bed from timeline' })).toBeInTheDocument();
  });

  it('summarises every lane in the header, not just the video lane', async () => {
    api.project = project({ segments: [clipSegment, stillSegment], overlays: [overlayEntry], audio: { clipVolume: 1, tracks: [bedEntry] } });
    await renderEditor();
    expect(screen.getByText(/2 clips · 1 overlay · 1 audio track/)).toBeInTheDocument();
  });
});

describe('missing-source detection', () => {
  it('flags a still whose gallery file is gone', async () => {
    api.gallery = [{ filename: 'logo.png' }];
    api.project = project({ segments: [stillSegment] });
    await renderEditor();
    expect(screen.getByText('(missing)')).toBeInTheDocument();
  });

  it('says nothing when the gallery fetch FAILED — an unloaded catalogue is not evidence of absence', async () => {
    // Collapsing a failed fetch into "empty" would mark every still and
    // overlay missing even though the server can still render them.
    api.galleryThrows = true;
    api.project = project({ segments: [stillSegment], overlays: [overlayEntry] });
    await renderEditor();
    expect(screen.queryByText('(missing)')).not.toBeInTheDocument();
  });

  it('does not flag an asset kind it has no catalogue for', async () => {
    api.project = project({ audio: { clipVolume: 1, tracks: [{ ...bedEntry, assetKind: 'audio', assetFile: 'vo.wav' }] } });
    await renderEditor();
    expect(screen.queryByText('(missing)')).not.toBeInTheDocument();
  });
});

describe('header layout — mobile overflow regression (#5425)', () => {
  it('header container carries flex-wrap so it can reflow on narrow viewports', async () => {
    await renderEditor();
    // The header must be able to reflow the right-side buttons at narrow widths
    // without allowing the project-name input to preserve its min-content width.
    const titleField = screen.getByRole('group', { name: 'Project name' });
    const titleRow = titleField.parentElement;
    const headerDiv = titleRow?.parentElement;
    expect(headerDiv).toHaveClass('flex', 'flex-wrap');
    expect(headerDiv).toContainElement(screen.getByRole('button', { name: 'Hide library' }));
    expect(headerDiv).toContainElement(screen.getByRole('button', { name: 'Render' }));
    expect(titleRow).toHaveClass('flex-1', 'min-w-[120px]');
    expect(titleField).toHaveClass('flex-1', 'min-w-0');
  });

  it('summary span is hidden on small screens (carries hidden sm:inline)', async () => {
    api.project = project({ segments: [clipSegment], overlays: [overlayEntry], audio: { clipVolume: 1, tracks: [bedEntry] } });
    await renderEditor();
    const summarySpan = screen.getByText(/1 clip · 1 overlay · 1 audio track/);
    expect(summarySpan).toHaveClass('hidden', 'sm:inline');
  });
});

describe('workspace layout', () => {
  it('preserves a square canvas while limiting preview width by the viewport height', async () => {
    api.project = project({ segments: [clipSegment] });
    api.history = [{ ...api.history[0], width: 1080, height: 1080 }];
    const { container } = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');

    const preview = container.querySelector('video').closest('.always-dark');
    expect(preview.style.aspectRatio).toBe('1 / 1');
    expect(preview.style.getPropertyValue('--timeline-preview-width')).toBe('min(100%, calc(max(180px, 40dvh) * 1))');
    expect(preview).toHaveClass('mx-auto', 'w-(--timeline-preview-width)');
  });

  it('reveals a stacked inspector on selection without animating for reduced motion', async () => {
    prefersReducedMotion = true;
    api.project = project({ segments: [clipSegment, stillSegment] });
    await renderEditor();

    const inspector = screen.getByRole('region', { name: 'Inspector' });
    vi.spyOn(inspector.parentElement, 'getBoundingClientRect').mockReturnValue({ top: 250 });
    const inspectorRect = vi.spyOn(inspector, 'getBoundingClientRect').mockReturnValue({ top: 900 });
    const reveal = vi.spyOn(inspector, 'scrollIntoView');
    const clip = screen.getByRole('button', { name: /^A dramatic sunrise/ });

    fireEvent.click(clip);
    expect(screen.getByRole('spinbutton', { name: 'In (s)' })).toBeInTheDocument();
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });

    // Its own buttons do not move it, so a second tap hits the same one.
    reveal.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Next clip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move earlier' }));
    expect(screen.getByText('Clip 1 of 2')).toBeInTheDocument();
    expect(reveal).not.toHaveBeenCalled();
    inspectorRect.mockReturnValue({ top: 250 });
    fireEvent.click(clip);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('keeps the page on the library after an add on a phone, confirms it, and still reveals the inspector on a lane tap', async () => {
    api.project = project({ segments: [clipSegment] });
    await renderEditor();

    const inspector = screen.getByRole('region', { name: 'Inspector' });
    vi.spyOn(inspector.parentElement, 'getBoundingClientRect').mockReturnValue({ top: 250 });
    vi.spyOn(inspector, 'getBoundingClientRect').mockReturnValue({ top: 900 });
    const reveal = vi.spyOn(inspector, 'scrollIntoView');

    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalled());
    expect(undoToastState.message).toBe('Clip added');
    expect(reveal).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: /^A dramatic sunrise/ })[0]);
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
  });

  it('starts with the library hidden and keeps the workspace before it when opened', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    await renderEditor();

    const showLibrary = screen.getByRole('button', { name: 'Show library' });
    const workspace = screen.getByRole('button', { name: 'Play' }).parentElement?.parentElement;
    const inspector = screen.getByRole('region', { name: 'Inspector' });
    expect(screen.queryByRole('tablist', { name: 'Clip library' })).not.toBeInTheDocument();
    expect(showLibrary).toHaveAttribute('aria-expanded', 'false');
    expect(showLibrary).toHaveAttribute('aria-controls', 'timeline-library');
    expect(workspace?.parentElement).toHaveClass('@[732px]/timeline:grid-cols-[minmax(0,1fr)_240px]');
    expect(workspace?.compareDocumentPosition(inspector) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(showLibrary);

    // The scroll bar sits between the tablist and the panel the page sizes.
    const library = screen.getByRole('tablist', { name: 'Clip library' }).closest('#timeline-library');
    expect(screen.getByRole('button', { name: 'Hide library' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide library' })).toHaveAttribute('aria-expanded', 'true');
    expect(workspace?.parentElement).toHaveClass('@[1004px]/timeline:grid-cols-[260px_minmax(0,1fr)_240px]');
    expect(library).toHaveAttribute('id', 'timeline-library');
    expect(library).toHaveClass('@[1004px]/timeline:-order-1');
    expect(inspector.compareDocumentPosition(library) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
    await waitFor(() => expect(
      screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' }),
    ).toBeInTheDocument());

    const mountedLibrary = library;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    fireEvent(window, new Event('resize'));
    expect(screen.getByRole('tablist', { name: 'Clip library' }).closest('#timeline-library')).toBe(mountedLibrary);
  });

  it('keeps the desktop library visible in the original left-rail grid position', async () => {
    await renderEditor();

    const library = screen.getByRole('tablist', { name: 'Clip library' }).closest('#timeline-library');
    const workspace = screen.getByRole('button', { name: 'Play' }).parentElement?.parentElement;
    expect(screen.getByRole('button', { name: 'Hide library' })).toBeInTheDocument();
    expect(workspace?.parentElement).toHaveClass('@[1004px]/timeline:grid-cols-[260px_minmax(0,1fr)_240px]');
    expect(library).toHaveClass('@[1004px]/timeline:-order-1');
    expect(workspace?.compareDocumentPosition(library) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Hide library' }));
    expect(workspace?.parentElement).toHaveClass('@[732px]/timeline:grid-cols-[minmax(0,1fr)_240px]');
  });

  it('keeps one tab stop on the Clip library bar and switches it with arrow keys (#7244)', async () => {
    await renderEditor();

    const tablist = screen.getByRole('tablist', { name: 'Clip library' });
    const [clips, stills, audio] = within(tablist).getAllByRole('tab');
    expect(clips).toHaveAttribute('tabindex', '0');
    expect(stills).toHaveAttribute('tabindex', '-1');
    expect(audio).toHaveAttribute('tabindex', '-1');

    clips.focus();
    fireEvent.keyDown(clips, { key: 'ArrowRight' });
    // The arrow key moves the tab stop and switches the library pane together.
    expect(stills).toHaveAttribute('aria-selected', 'true');
    expect(stills).toHaveAttribute('tabindex', '0');
    expect(document.activeElement).toBe(stills);
    expect(screen.getByPlaceholderText('Search images…')).toBeInTheDocument();
    // The stills pane fires its gallery fetch on selection — settle it so the
    // update doesn't land outside act.
    await act(async () => {});
  });
});

// The Stills tab arrives with the GALLERY, which `renderEditor` does not wait
// for — it only waits out the "Loading project…" text. A synchronous getByRole
// therefore races the gallery render, and the heavier the fixture the likelier
// it loses: the cap test below mounts 51 gallery entries and flaked on CI's
// shared runners while passing locally every time. findByRole waits.
describe('lane caps', () => {
  it('refuses an add past the overlay cap with a message naming the lane', async () => {
    // One entry over the cap 400s every later debounced save, with nothing
    // telling the user which lane to trim.
    api.project = project({
      segments: [clipSegment],
      overlays: Array.from({ length: 50 }, (_, i) => ({ ...overlayEntry, assetFile: `logo${i}.png` })),
    });
    api.catalog = null;
  api.gallery = [{ filename: 'plate.png' }, ...Array.from({ length: 50 }, (_, i) => ({ filename: `logo${i}.png` }))];
    await renderEditor();

    fireEvent.click(await screen.findByRole('tab', { name: /Stills/ }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Overlay' }))[0]);

    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('Overlay lane limit reached (50)'));
  });

  it('allows the add when the lane is under the cap', async () => {
    api.project = project({ segments: [clipSegment] });
    await renderEditor();

    fireEvent.click(await screen.findByRole('tab', { name: /Stills/ }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Overlay' }))[0]);

    expect(toastError).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove plate.png from timeline' })).toBeInTheDocument());
  });
});

// The saved lanes hold what the author ASKED for; the export resolves them
// against the real sources (a shortened history clip, a short music file). The
// preview must play that resolved timeline, or its cuts, fades and overlays run
// on a different clock than the render (#10866).
describe('source-aware playback', () => {
  const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });

  it('advances past a clip whose source is shorter than its authored trim, matching the export', async () => {
    // Authored 0-8s with 3s+3s fades, but the history entry is 1s long: the
    // export renders 1s with the fades refit to 0.5s+0.5s.
    api.history = [{ ...api.history[0], numFrames: 24, fps: 24 }];
    api.project = project({
      segments: [{ ...clipSegment, outSec: 8, fadeInSec: 3, fadeOutSec: 3 }, stillSegment],
      overlays: [{ ...overlayEntry, startSec: 0, durationSec: 10, fadeOutSec: 2 }],
    });
    await renderEditor();

    // Total is 1s clip + 3s still, not 8 + 3.
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveAttribute('max', '4');

    // Half a second in, the refit fade is already at full level: no scrim.
    seekTo(0.5);
    expect(screen.queryByTestId('fade-scrim')).not.toBeInTheDocument();

    // The next cut lands at 1s, so the still is up at 1.5s. Before that it waits hidden.
    const previewStill = () => document.querySelector('img.object-contain[src="/data/images/plate.png"]:not([aria-hidden])');
    expect(previewStill()).toBeNull();
    seekTo(1.5);
    expect(previewStill()).not.toBeNull();

    // The overlay's 10s window is clamped to the 4s timeline, so its fade-out
    // starts at 2s and is half spent at 3s.
    seekTo(3);
    expect(Number(screen.getByTestId('overlay-preview').style.opacity)).toBeCloseTo(0.5);
  });

  it('keeps the authored spans when the history clip has no frame metadata', async () => {
    api.history = [{ ...api.history[0], numFrames: undefined }];
    api.project = project({ segments: [{ ...clipSegment, outSec: 8, fadeInSec: 3 }] });
    await renderEditor();
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveAttribute('max', '8');
  });

  it('advances the playhead without rerendering the library and places a bed at the live position', async () => {
    api.project = project({ segments: [stillSegment] });
    await renderEditor();
    fireEvent.click(screen.getByRole('tab', { name: /Audio/ }));
    const addBed = screen.getByRole('button', { name: 'Add' });
    const playhead = screen.getByRole('slider', { name: 'Playhead position' });
    expect(libraryRender).toHaveBeenCalled();
    libraryRender.mockClear();

    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      const tick = frame.mock.calls.at(-1)?.[0];
      expect(tick).toBeTypeOf('function');
      act(() => tick(1750));
      expect(playhead).toHaveValue('0.75');
      expect(libraryRender).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(addBed); });
      expect(screen.getByRole('spinbutton', { name: 'Start (s)' })).toHaveValue(0.75);
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    } finally {
      clock.mockRestore();
      frame.mockRestore();
    }
  });

  describe('bed audio', () => {
    const shortBed = { ...bedEntry, durationSec: 10, fadeInSec: 4, fadeOutSec: 4 };
    // The lane block is the one carrying an inline width.
    const bedBlock = () => screen.getByRole('button', { name: 'Bed' }).parentElement;
    const reportBedLength = (el, seconds) => {
      Object.defineProperty(el, 'duration', { configurable: true, value: seconds });
      // No act here: the early-metadata fixture calls this inside render's act; test-side callers use reportBedLengthInAct.
      // Real loadedmetadata leaves HAVE_METADATA available to a late listener.
      Object.defineProperty(el, 'readyState', { configurable: true, value: 1 });
      el.dispatchEvent(new Event('loadedmetadata'));
    };
    const reportBedLengthInAct = (el, seconds) => { act(() => reportBedLength(el, seconds)); };

    it('recovers metadata reported before the bed listener is installed', async () => {
      const onDuration = vi.fn();
      const registry = new Map();
      function EarlyMetadata() {
        useLayoutEffect(() => {
          reportBedLength(document.querySelector('audio'), 2);
        }, []);
        return <BedAudio trackKey="bed-1" assetId="music/bed.mp3" src="/data/music/bed.mp3" registry={registry} onDuration={onDuration} />;
      }
      await act(async () => { render(<EarlyMetadata />); });
      expect(onDuration).toHaveBeenCalledWith('music/bed.mp3', 2);
    });

    it('plays a short file on the fade envelope the export builds once its length loads', async () => {
      api.project = project({ segments: [clipSegment], audio: { clipVolume: 1, tracks: [shortBed] } });
      const { container } = renderEditorRoute();
      await awaitPageLoaded('Loading timeline project');
      const el = container.querySelector('audio');

      // Until the length is known the authored placement stands.
      expect(bedBlock().style.width).toBe('600px');

      reportBedLengthInAct(el, 2);
      // Metadata updates React state; wait for the measured span to render.
      await waitFor(() => expect(bedBlock().style.width).toBe('120px'));

      // 2s file, 4s+4s authored fades refit to 1s+1s: gain is 0.5 at 0.5s.
      seekTo(0.5);
      await waitFor(() => expect(el.volume).toBeCloseTo(0.5));

      // Past the end of the file the bed is inactive.
      seekTo(3);
      await waitFor(() => expect(el.volume).toBe(0));
    });

    it('ignores a length that is not finite and never persists a measured one', async () => {
      api.project = project({ segments: [clipSegment], audio: { clipVolume: 1, tracks: [shortBed] } });
      const { container, unmount } = renderEditorRoute();
      await awaitPageLoaded('Loading timeline project');
      const el = container.querySelector('audio');

      reportBedLengthInAct(el, Infinity);
      expect(bedBlock().style.width).toBe('600px');

      reportBedLengthInAct(el, 2);
      unmount();
      // Nothing was edited, so nothing is saved; the measured span is a view.
      expect(api.updateTimelineProject).not.toHaveBeenCalled();
    });

    it('forgets a removed bed so a later placement of the file starts from its own span', async () => {
      api.project = project({ segments: [clipSegment], audio: { clipVolume: 1, tracks: [shortBed] } });
      const { container } = renderEditorRoute();
      await awaitPageLoaded('Loading timeline project');
      reportBedLengthInAct(container.querySelector('audio'), 2);
      // Metadata updates React state; wait for the measured span to render.
      await waitFor(() => expect(bedBlock().style.width).toBe('120px'));

      fireEvent.click(screen.getByRole('button', { name: 'Remove Bed from timeline' }));
      expect(container.querySelector('audio')).toBeNull();

      fireEvent.click(screen.getByRole('tab', { name: /Audio/ }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
      // The fresh placement is the 4s default (the timeline is 4s) until ITS
      // element reports a length — the earlier measurement must not leak in.
      expect(bedBlock().style.width).toBe('240px');
    });
  });
});


describe('timeline navigation after save failure', () => {
  it('retains failed edits, guards internal navigation, and retries the latest snapshot before proceeding', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    vi.useFakeTimers();
    try {
      api.updateTimelineProject.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(screen.getByRole('status', { name: 'Timeline save status' })).toHaveTextContent('Save failed: offline');
      fireEvent.click(screen.getByRole('link', { name: 'Back to projects' }));
      expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
      expect(view.router.state.location.pathname).toBe('/media/timeline/p1');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
      fireEvent.click(screen.getByRole('link', { name: 'Back to projects' }));
      const retry = deferred();
      api.updateTimelineProject.mockReturnValueOnce(retry.promise);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry save' })); });
      expect(api.updateTimelineProject.mock.calls[1][1]).toMatchObject({ expectedUpdatedAt: 'u1', segments: [expect.any(Object), expect.any(Object)] });
      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);
      expect(view.router.state.location.pathname).toBe('/media/timeline/p1');
      await act(async () => { retry.resolve({ updatedAt: 'u2' }); });
      expect(screen.getByText('Project index')).toBeInTheDocument();
      expect(api.updateTimelineProject).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('keeps conflicting edits and requires explicit discard to leave without another write', async () => {
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    vi.useFakeTimers();
    try {
      api.updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'CONFLICT', context: { current: 'u9' } }));
      fireEvent.click(screen.getByRole('button', { name: 'Add to timeline' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(screen.getByRole('status', { name: 'Timeline save status' })).toHaveTextContent('Your edits are retained');
      expect(screen.getByRole('button', { name: 'Keep my version' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Load saved version' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry save' })).not.toBeInTheDocument();
      expect(api.getTimelineProject).toHaveBeenCalledOnce();
      await act(async () => { await view.router.navigate('/media/timeline'); });
      expect(view.router.state.location.pathname).toBe('/media/timeline/p1');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(screen.getByText('Project index')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(api.updateTimelineProject).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

describe('paged Clips library', () => {
  it('loads one bounded page, retries a failed next page, and resets to page one for search', async () => {
    api.catalog = Array.from({ length: 61 }, (_, index) => ({
      ...api.history[0], id: `page-clip-${index}`, prompt: index === 60 ? 'Ocean horizon' : `Sky ${index}`,
    }));
    await renderEditor();
    const library = within(document.getElementById('timeline-library'));
    const filters = { limit: 60, offset: 0, kind: 'video', hidden: false, compact: true, excludeTimelineRenders: true, q: '' };

    expect(api.listClips).toHaveBeenCalledExactlyOnceWith(filters, { silent: true });
    expect(api.listHistory).not.toHaveBeenCalled();
    expect(library.getAllByRole('button', { name: 'Add to timeline' })).toHaveLength(60);
    const showMore = library.getByRole('button', { name: 'Show more (1 remaining)' });
    const lastTile = library.getAllByRole('button', { name: 'Add to timeline' }).at(-1);
    expect(lastTile.compareDocumentPosition(showMore) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    api.listClips.mockRejectedValueOnce(new Error('network'));
    fireEvent.click(showMore);
    const retry = await library.findByRole('button', { name: 'Retry' });
    expect(library.getAllByRole('button', { name: 'Add to timeline' })).toHaveLength(60);
    fireEvent.click(retry);
    expect(await library.findByText('Ocean horizon')).toBeInTheDocument();
    expect(api.listClips).toHaveBeenLastCalledWith({ ...filters, offset: 60 }, { silent: true });
    expect(library.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument();

    fireEvent.change(library.getByRole('textbox', { name: 'Search clips' }), { target: { value: 'Ocean' } });
    await waitFor(() => expect(api.listClips).toHaveBeenLastCalledWith({ ...filters, q: 'Ocean' }, { silent: true }));
    expect(await library.findByText('Ocean horizon')).toBeInTheDocument();
    expect(library.getAllByRole('button', { name: 'Add to timeline' })).toHaveLength(1);
  });

  it('narrows clips and stills to one collection, keeps the choice in the address, and offers all media when it is empty', async () => {
    api.collections = [
      { id: 'col-b', name: 'Second film', counts: { image: 4, video: 2 } },
      { id: 'col-a', name: 'First film', counts: { image: 0, video: 3 } },
      { id: 'col-c', name: 'Drawings', counts: { image: 5, video: 0 } },
    ];
    const view = renderEditorRoute();
    await awaitPageLoaded('Loading timeline project');
    const library = within(document.getElementById('timeline-library'));
    const select = await library.findByRole('combobox', { name: 'Filter by collection' });
    expect([...select.options].map((option) => option.text)).toEqual(['All media', 'Unsorted', 'First film', 'Second film']);
    expect(api.listClips.mock.lastCall[0].collectionId).toBeUndefined();

    fireEvent.change(select, { target: { value: 'col-a' } });
    await waitFor(() => expect(api.listClips).toHaveBeenLastCalledWith(expect.objectContaining({ collectionId: 'col-a', excludeTimelineRenders: true }), { silent: true }));
    expect(view.router.state.location.search).toBe('?collection=col-a');
    expect(view.router.state.historyAction).toBe('REPLACE');

    fireEvent.click(library.getByRole('tab', { name: 'Stills' }));
    await waitFor(() => expect(api.listImages).toHaveBeenLastCalledWith(expect.objectContaining({ collectionId: 'col-a', hidden: false }), { silent: true }));
    // Collections without a still are left out; the chosen one stays.
    expect([...library.getByRole('combobox', { name: 'Filter by collection' }).options].map((option) => option.text))
      .toEqual(['All media', 'Unsorted', 'Drawings', 'First film', 'Second film']);
    fireEvent.click(library.getByRole('tab', { name: 'Audio' }));
    expect(library.queryByRole('combobox', { name: 'Filter by collection' })).toBeNull();

    api.catalog = [];
    fireEvent.click(library.getByRole('tab', { name: 'Clips' }));
    expect(await library.findByText(/“First film” holds only finished cuts or hidden videos/)).toBeInTheDocument();
    fireEvent.change(library.getByRole('textbox', { name: 'Search clips' }), { target: { value: 'Ocean' } });
    expect(await library.findByText('No clips match your search in “First film”.')).toBeInTheDocument();
    api.catalog = null;
    fireEvent.change(library.getByRole('textbox', { name: 'Search clips' }), { target: { value: '' } });
    fireEvent.click(library.getByRole('button', { name: 'All media' }));
    expect(view.router.state.location.search).toBe('');
    expect(library.getByRole('combobox', { name: 'Filter by collection' })).toHaveFocus();
    expect(await library.findByText('A dramatic sunrise')).toBeInTheDocument();
  });

  it('opens on the collection in the address, and on all media when that one was deleted', async () => {
    api.collections = [{ id: 'col-a', name: 'First film', counts: { image: 0, video: 0 } }];
    const { unmount } = renderEditorRoute({ search: '?collection=col-a' });
    await awaitPageLoaded('Loading timeline project');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Filter by collection' })).toHaveValue('col-a'));
    expect(api.listClips.mock.calls.map(([filters]) => filters.collectionId)).toEqual(['col-a']);
    unmount();

    renderEditorRoute({ search: '?collection=gone' });
    await awaitPageLoaded('Loading timeline project');
    await waitFor(() => expect(api.listClips.mock.lastCall[0].collectionId).toBeUndefined());
    expect(await screen.findByRole('combobox', { name: 'Filter by collection' })).toHaveValue('');
  });

  it('hydrates clip metadata and playback duration independently of the visible page', async () => {
    api.catalog = [{ id: 'search-result', prompt: 'Ocean horizon' }];
    api.history = [{ ...api.history[0], hidden: true, timelineProjectId: 'example-project', numFrames: 24 }];
    api.project = project({ segments: [{ ...clipSegment, outSec: 8 }, stillSegment] });

    await renderEditor();

    expect(api.getVideoHistoryByIds).toHaveBeenCalledExactlyOnceWith([CLIP_A], { silent: true });
    expect(screen.queryByText('(missing)')).not.toBeInTheDocument();
    const clipBlock = screen.getByRole('button', { name: /^A dramatic sunrise/ });
    expect(clipBlock.querySelector('img')).toHaveAttribute('src', '/data/video-poster-thumbnails/a.webp');
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveAttribute('max', '4');
    expect(within(document.getElementById('timeline-library')).queryByText('A dramatic sunrise')).not.toBeInTheDocument();
  });
});

describe('clip and audio library load failures', () => {
  it('shows a failed clip load with Retry instead of the empty copy, and recovers on retry', async () => {
    // Two rejections: the initial load and the first Retry both fail, so the
    // error must stay visible and actionable until a retry actually succeeds.
    const failure = new Error('network');
    api.listClips.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    await renderEditor();
    const library = within(document.getElementById('timeline-library'));

    const notice = await library.findByRole('status');
    expect(notice).toHaveTextContent("Couldn't load your clips.");
    expect(screen.queryByText(/No clips/)).not.toBeInTheDocument();

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.listClips).toHaveBeenCalledTimes(2));
    expect(await library.findByRole('status')).toHaveTextContent("Couldn't load your clips.");

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Add to timeline' })).toBeInTheDocument();
    expect(library.queryByRole('status')).not.toBeInTheDocument();
  });

  it('tells a successful empty audio library apart from a failed one', async () => {
    api.music = { tracks: [] };
    await renderEditor();
    const library = within(document.getElementById('timeline-library'));
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Clip library' })).getAllByRole('tab')[2]);
    expect(screen.getByText('No audio in the shared music library.')).toBeInTheDocument();
    expect(library.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a failed audio load with Retry, then lists the tracks once the retry succeeds', async () => {
    api.listMusic.mockRejectedValueOnce(new Error('network'));
    await renderEditor();
    const library = within(document.getElementById('timeline-library'));
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Clip library' })).getAllByRole('tab')[2]);

    const notice = await library.findByRole('status');
    expect(notice).toHaveTextContent("Couldn't load the shared music library.");
    expect(screen.queryByText('No audio in the shared music library.')).not.toBeInTheDocument();

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Bed')).toBeInTheDocument();
    expect(library.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('media settings trigger', () => {
  it('opens MediaSettingsDrawer from the editor toolbar Settings button', async () => {
    await renderEditor();
    expect(screen.queryByRole('dialog', { name: 'Media Generation Settings' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('dialog', { name: 'Media Generation Settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(screen.queryByRole('dialog', { name: 'Media Generation Settings' })).toBeNull();
  });
});

describe('library and cut playback (#26655)', () => {
  it('lets only one of them play, and leaves Space to a clip whose controls have the focus', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    api.project = project({ segments: [clipSegment] });
    await renderEditor();
    const cut = (name) => screen.queryByRole('button', { name });
    const clip = () => screen.queryByLabelText('A dramatic sunrise', { selector: 'video' });

    fireEvent.click(cut('Play'));
    expect(cut('Pause')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Play A dramatic sunrise/ }));
    expect(cut('Play')).toBeInTheDocument();
    expect(clip()).toBeInTheDocument();

    fireEvent.keyDown(clip(), { code: 'Space', key: ' ' });
    expect(cut('Play')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
    expect(cut('Pause')).toBeInTheDocument();
    expect(clip()).toBeNull();
    vi.restoreAllMocks();
  });
});

describe('source monitor (#27854)', () => {
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const monitor = () => screen.queryByRole('region', { name: 'Source monitor' });
  const saved = () => api.updateTimelineProject.mock.lastCall[1].segments.map(({ clipId, inSec, outSec }) => [clipId, inSec, outSec]);
  const TAKE = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    api.updateTimelineProject.mockClear();
    api.history = [
      { id: CLIP_A, prompt: 'A dramatic sunrise', filename: 'a.mp4', fps: 24, numFrames: 240 },
      { id: TAKE, prompt: 'A ferry leaves', filename: 'ferry.mp4', fps: 24, numFrames: 288 },
    ];
    api.project = project({ segments: [{ ...clipSegment, outSec: 10 }], overlays: [overlayEntry], audio: { clipVolume: 1, tracks: [bedEntry] } });
  });
  afterEach(() => vi.restoreAllMocks());

  it('cuts 2 s to 5 s of a library take into the clip at the playhead, as one undoable edit', async () => {
    await renderEditor();
    fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: '4' } });
    press(/^Mark a range of A ferry leaves/);
    for (const [name, sec] of [['Source In (s)', '2'], ['Source Out (s)', '5']]) {
      const field = screen.getByRole('spinbutton', { name });
      fireEvent.change(field, { target: { value: sec } });
      fireEvent.blur(field);
    }
    press('Insert…');
    press('Cancel');
    expect(api.updateTimelineProject).not.toHaveBeenCalled();
    press('Insert…');
    press('Insert picture');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledOnce());
    expect(saved()).toEqual([[CLIP_A, 0, 4], [TAKE, 2, 5], [CLIP_A, 4, 10]]);
    expect(screen.getByText('Inserted 3.00s at 0:04.00. Undo takes it back.')).toBeInTheDocument();
    // The new clip is selected and the preview stands at its first picture.
    expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('4');
    press('Undo insert of A ferry leaves');
    await waitFor(() => expect(api.updateTimelineProject).toHaveBeenCalledTimes(2));
    expect(saved()).toEqual([[CLIP_A, 0, 10]]);
  });

  it('opens the take of the picture on screen with Match Frame, also with the library hidden', async () => {
    await renderEditor();
    press('Hide library');
    fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: '3' } });
    press('Match Frame');
    expect(monitor()).toHaveTextContent('Source: A dramatic sunrise');
    expect(screen.getByLabelText('Source picture of A dramatic sunrise').currentTime).toBeCloseTo(3 + 0.5 / 24, 9);
    expect(screen.getByRole('button', { name: 'Hide library' })).toBeInTheDocument();
    press('Close the source monitor');
    expect(monitor()).toBeNull();
  });

  it('plays only one of the source and the cut, and keeps Space and Delete from the cut inside the monitor', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    await renderEditor();
    press(/^Mark a range of A ferry leaves/);
    press('Play');
    press('Play source');
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause source' })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: ' ', code: 'Space' });
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play source' })).toBeInTheDocument();
    press(/^Play A ferry leaves/);
    press('Play source');
    expect(screen.queryByLabelText('A ferry leaves', { selector: 'video' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^A dramatic sunrise/ }));
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Source position' }), { key: 'Delete' });
    expect(screen.getByRole('button', { name: /^A dramatic sunrise/ })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(screen.queryByRole('button', { name: /^A dramatic sunrise/ })).toBeNull();
  });
});

it('says that the clip records did not load, and Retry reads them without dropping an edit', async () => {
  api.project = project({ segments: [clipSegment, stillSegment] });
  api.getVideoHistoryByIds.mockRejectedValueOnce(new Error('offline'));
  await renderEditor();
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load the clips of this timeline — offline');
  fireEvent.click(screen.getByRole('button', { name: 'Remove plate.png from timeline' }));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: /^A dramatic sunrise/ })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove plate.png from timeline' })).toBeNull();
});
