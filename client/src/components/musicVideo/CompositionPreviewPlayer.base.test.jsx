import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getMusicVideoCompositionPreview: vi.fn(),
  getMusicVideoLyricPlaythroughPreview: vi.fn(),
  fetchMusicVideoPreviewAsset: vi.fn(),
  upgradeMusicVideoCompositionEngine: vi.fn(),
}));
const socket = vi.hoisted(() => {
  const handlers = new Map();
  let sessions = 0;
  const reply = (event, payload) => {
    if (event !== 'generated-preview:open') return;
    sessions += 1;
    const opened = {
      requestId: payload.requestId,
      sessionId: `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`,
      durationSec: 10,
      fps: 24,
      width: 1920,
      height: 1080,
      revision: payload.revision,
      audio: 'none',
    };
    for (const fn of handlers.get('generated-preview:opened') || []) fn(opened);
    for (const fn of handlers.get('generated-preview:frame') || []) {
      fn({ ...opened, generation: 0, mime: 'image/jpeg', data: btoa('frame') });
    }
  };
  return {
    emit: vi.fn(reply),
    reply,
    on: vi.fn((event, cb) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(cb);
    }),
    off: vi.fn((event, cb) => { handlers.get(event)?.delete(cb); }),
    connected: true,
    __handlers: handlers,
  };
});
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/socket', () => ({ default: socket }));
const uploadGalleryImage = vi.hoisted(() => vi.fn(async () => ({ filename: 'upload-1234abcd.png' })));
vi.mock('../../services/apiImageVideo.js', () => ({ uploadGalleryImage }));

import CompositionPreviewPlayer, { documentPreviewRevision, playthroughVersion } from './CompositionPreviewPlayer.jsx';
import { CanvasLensReportProvider, CanvasLensReports } from './CanvasLensReports.jsx';
import { PREVIEW_FILM_LOOK_KEY } from './PreviewFilmLook.jsx';
import toast from '../ui/Toast.jsx';

const DOCUMENT = { directory: 'music-video/mv-1/composition/doc-a', entry: 'index.html' };
const project = {
  id: 'mv-1', name: 'Example', updatedAt: '2026-01-01T00:00:00.000Z', composition: { mode: 'document', document: DOCUMENT },
  lyricCues: [{ id: 'l1', text: 'first line', startSec: 1, endSec: 3 }, { id: 'l2', text: 'second line', startSec: 3, endSec: 6 }],
};

// happy-dom does not load blob images. Drive the actual element's load/decode
// boundary explicitly, rather than treating a src assignment as presentation.
const loadImage = async (image, decoding = Promise.resolve()) => {
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1920 });
  image.decode = vi.fn(() => decoding);
  await act(async () => fireEvent.load(image));
};

const opens = () => socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:open');

// The player decodes each frame off screen before the visible element takes
// it. happy-dom loads no blob images, so these tests drive the visible
// element's own boundary; the off-screen step has its own test below.
beforeEach(() => {
  vi.stubGlobal('Image', undefined);
  for (const fn of Object.values(api)) fn.mockReset();
  socket.emit.mockReset();
  socket.emit.mockImplementation(socket.reply);
  socket.__handlers.clear();
  socket.connected = true;
});

afterEach(() => vi.unstubAllGlobals());

describe('playthroughVersion', () => {
  // Uniquely catches the lyric overlay keeping a stale layout when the title card starts or stops showing.
  it('rebuilds the lyric page when the title card gains or loses its text', () => {
    const card = { enabled: true, title: '', artist: '', year: '', extra: '', position: 'lower-left', startSec: 2, endSec: 8, outro: false };
    const blank = playthroughVersion({ titleCard: card });
    expect(playthroughVersion({ titleCard: { ...card, title: 'Example Song' } })).not.toBe(blank);
    expect(playthroughVersion({ titleCard: null })).toBe(blank);
  });

  // Uniquely catches a whole song's word times overflowing the preview socket's 500-character revision.
  it('stays within the preview revision limit for a full song and still changes with one word time', () => {
    const cues = Array.from({ length: 60 }, (_, line) => ({ id: `l${line}`, text: 'one two three four five six', startSec: line * 3, endSec: line * 3 + 3,
      words: Array.from({ length: 6 }, (__, i) => ({ w: 'x', startSec: line * 3 + i * 0.5, endSec: line * 3 + i * 0.5 + 0.4 })) }));
    const version = playthroughVersion({ lyricCues: cues });
    expect(version.length).toBeLessThanOrEqual(500);
    const nudged = cues.map((cue, line) => (line === 30 ? { ...cue, words: cue.words.map((w, i) => (i === 2 ? { ...w, endSec: w.endSec + 0.01 } : w)) } : cue));
    expect(playthroughVersion({ lyricCues: nudged })).not.toBe(version);
  });
});

describe('documentPreviewRevision', () => {
  it('reopens the preview when a shot selects another clip or returns to another take', () => {
    const base = { composition: { document: { directory: 'doc-1' } }, scenes: [{ sceneId: 's1', startSec: 0, endSec: 2, videoHistoryId: 'clip-a' }] };
    const withShot = (patch) => documentPreviewRevision({ ...base, scenes: [{ ...base.scenes[0], ...patch }] });
    expect(withShot({ videoHistoryId: 'clip-b' })).not.toBe(withShot({}));
    expect(withShot({ sourceTake: { sceneId: 's0' } })).not.toBe(withShot({}));
    expect(withShot({ prompt: 'unrelated' })).toBe(withShot({}));
  });
});

describe('CompositionPreviewPlayer', () => {
  it('shows settings from rendered sections of the current document only', async () => {
    const document = { ...DOCUMENT, source: { kind: 'generated' } };
    const candidate = { ...document, directory: 'music-video/mv-1/composition/doc-b' };
    const draw = active => <CanvasLensReportProvider>
      <CompositionPreviewPlayer project={{ ...project, composition: { mode: 'document', document: active } }} />
      <CanvasLensReports document={active} />
    </CanvasLensReportProvider>;
    const view = render(draw(document));
    const requestId = opens().at(-1)[1].requestId;
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const event = (canvasLens, overrides = {}) => {
      for (const fn of socket.__handlers.get('generated-preview:event')) fn({ requestId, sessionId, type: 'portos-mv:canvas-lens', canvasLens, ...overrides });
    };
    await act(async () => {
      event({ sectionId: 'stale', label: 'Old section', frame: 1, settings: { rgbSplit: 10 } },
        { sessionId: '00000000-0000-4000-8000-000000000002' });
      event({ sectionId: 'intro', label: 'Introduction', frame: 6, settings: { bloom: 1, bloomThreshold: 0.7 } });
      event({ sectionId: 'hook', label: 'Hook', frame: 24, settings: { blockShift: { amount: 16, bands: 8, seed: 7 } } });
    });
    expect(screen.getByText('Introduction · frame 6 · Bloom 1 (threshold 0.7)')).toBeTruthy();
    expect(screen.getByText('Hook · frame 24 · Block shift 16 px (8 bands, seed 7)')).toBeTruthy();
    expect(screen.queryByText(/Old section/)).toBeNull();
    view.rerender(draw(candidate));
    expect(screen.queryByText(/Introduction · frame/)).toBeNull();
  });

  it.each([false, true])('starts the %s composition preview without film look and toggles it live', async (draft) => {
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const withLook = { ...project, filmLook: look, composition: { ...project.composition, documentDraft: DOCUMENT } };
    globalThis.localStorage.setItem('portos-mv-animatic-look', 'on');
    const { rerender } = render(<CompositionPreviewPlayer project={withLook} audioUrl={null} draft={draft} />);
    expect(opens()[0][1].look).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Film look' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const updatedLook = { ...look, grain: 0.7 };
    rerender(<CompositionPreviewPlayer project={{ ...withLook, filmLook: updatedLook }} audioUrl={null} draft={draft} />);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(0);
    fireEvent.click(toggle);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({ action: 'film-look', look: updatedLook })));
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(globalThis.localStorage.getItem(PREVIEW_FILM_LOOK_KEY)).toBe('on');
    fireEvent.click(toggle);
    await waitFor(() => expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:command', expect.objectContaining({ action: 'film-look', look: null })));
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(opens()).toHaveLength(1);
  });

  it('names what broke in the document while the preview keeps playing, and reloads it on request', async () => {
    render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    const { requestId } = opens()[0][1];
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:event')) fn({ requestId, type: 'error', message: 'A Three.js shader did not compile' });
    });
    expect(screen.getByRole('alert')).toHaveTextContent('A Three.js shader did not compile');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }));
    expect(opens()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps simultaneous active and candidate previews in sync', async () => {
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const both = { ...project, filmLook: look, composition: { ...project.composition,
      documentDraft: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-candidate' } } };
    render(<><CompositionPreviewPlayer project={both} audioUrl={null} /><CompositionPreviewPlayer project={both} audioUrl={null} draft /></>);
    const toggles = screen.getAllByRole('button', { name: 'Film look' });
    expect(opens()).toHaveLength(2);
    expect(opens().map(([, payload]) => payload.look)).toEqual([null, null]);
    fireEvent.click(toggles[0]);
    await waitFor(() => expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(2));
    expect(toggles.map((toggle) => toggle.getAttribute('aria-pressed'))).toEqual(['true', 'true']);
    const enabled = socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command').map(([, payload]) => payload);
    expect(enabled.map(({ action, look: value }) => ({ action, look: value }))).toEqual([{ action: 'film-look', look }, { action: 'film-look', look }]);
    expect(new Set(enabled.map(({ sessionId }) => sessionId)).size).toBe(2);
    fireEvent.click(toggles[1]);
    await waitFor(() => expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(4));
    expect(toggles.map((toggle) => toggle.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command').slice(2).map(([, payload]) => payload.look)).toEqual([null, null]);
  });

  it('resumes an expired preview only on request and restores its controls and playhead', async () => {
    globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look }} audioUrl='/song.mp3' />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Scrub the composition preview'), { target: { value: '2' } });
    const oldOpen = opens()[0][1];
    const oldSessionId = socket.emit.mock.calls.find(([event]) => event === 'generated-preview:seek')[1].sessionId;
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:closed') || []) fn({ sessionId: oldSessionId, reason: 'idle' });
    });
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(opens()).toHaveLength(1);
    const nextLook = { ...look, grain: 0.9 };
    rerender(<CompositionPreviewPlayer project={{ ...project, filmLook: nextLook }} audioUrl='/song.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume preview' }));
    expect(opens()).toHaveLength(2);
    const nextOpen = opens()[1][1];
    expect(nextOpen.requestId).not.toBe(oldOpen.requestId);
    expect(nextOpen.look).toEqual(nextLook);
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ requestId: nextOpen.requestId, t: 2 }));
    const nextSessionId = socket.emit.mock.calls.at(-1)[1].sessionId;
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:closed') || []) fn({ sessionId: oldSessionId, reason: 'idle' });
    });
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:closed') || []) fn({ sessionId: nextSessionId, reason: 'replaced' });
    });
    expect(opens()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Resume preview' })).toBeEnabled();
    act(() => {
      socket.connected = false;
      for (const fn of socket.__handlers.get('disconnect') || []) fn();
      socket.connected = true;
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    expect(opens()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Resume preview' })).toBeEnabled();
  });

  it('waits for a connection before opening and never reopens after unmount', async () => {
    socket.connected = false;
    const { unmount } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    expect(opens()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    act(() => {
      socket.connected = true;
      for (const fn of socket.__handlers.get('connect') || []) fn();
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    expect(opens()).toHaveLength(1);
    act(() => {
      socket.connected = false;
      for (const fn of socket.__handlers.get('disconnect') || []) fn();
    });
    const sent = socket.emit.mock.calls.length;
    unmount();
    act(() => {
      socket.connected = true;
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    expect(socket.emit.mock.calls).toHaveLength(sent);
  });

  it.each([false, true])('reopens a disconnected preview after a session error (frame recovered: %s) with current controls', async (frameRecovered) => {
    globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look }} audioUrl='/song.mp3' />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Scrub the composition preview'), { target: { value: '2' } });
    const oldOpen = opens()[0][1];
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:error') || []) fn({ requestId: oldOpen.requestId, message: 'Synthetic seek failure' });
    });
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    if (frameRecovered) {
      act(() => {
        for (const fn of socket.__handlers.get('generated-preview:frame') || []) {
          fn({ requestId: oldOpen.requestId, generation: 1, mime: 'image/jpeg', data: btoa('recovered frame') });
        }
      });
      expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    }
    act(() => {
      socket.connected = false;
      for (const fn of socket.__handlers.get('disconnect') || []) fn();
    });
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(screen.getByLabelText('Scrub the composition preview')).toBeDisabled();
    const sent = socket.emit.mock.calls.length;
    const nextLook = { ...look, grain: 0.9 };
    rerender(<CompositionPreviewPlayer project={{ ...project, filmLook: nextLook }} audioUrl='/song.mp3' />);
    expect(socket.emit.mock.calls).toHaveLength(sent);
    socket.emit.mockImplementation(() => {});
    act(() => {
      socket.connected = true;
      for (const fn of socket.__handlers.get('connect') || []) fn();
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    expect(opens()).toHaveLength(2);
    const nextOpen = opens()[1][1];
    expect(nextOpen.requestId).not.toBe(oldOpen.requestId);
    expect(nextOpen.look).toEqual(nextLook);
    act(() => socket.reply('generated-preview:open', oldOpen));
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    act(() => socket.reply('generated-preview:open', nextOpen));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ requestId: nextOpen.requestId, t: 2 }));
    fireEvent.change(screen.getByLabelText('Scrub the composition preview'), { target: { value: '3' } });
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ requestId: nextOpen.requestId, t: 3 }));
  });

  it('preserves a one-frame step while pausing playback with audio present', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' shotNav />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      container.querySelector('audio').currentTime = 48.5 / 24;
      act(() => raf.mock.calls.at(-1)[0]());
      fireEvent.click(screen.getByRole('button', { name: 'Forward 1 frame' }));
      const next = 49.5 / 24;
      expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
      expect(container.querySelector('audio').currentTime).toBeCloseTo(next);
      expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: next, playing: false }));
    } finally { play.mockRestore(); pause.mockRestore(); raf.mockRestore(); cancel.mockRestore(); }
  });

  it('sends motion mode during playback and exact mode on pause and scrub without reopening', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      const tick = raf.mock.calls.at(-1)[0];
      container.querySelector('audio').currentTime = 2;
      act(() => tick());
      expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: 2, playing: true }));
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
      await waitFor(() => expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: 2, playing: false })));
      fireEvent.change(screen.getByLabelText('Scrub the composition preview'), { target: { value: '3' } });
      expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: 3, playing: false }));
      expect(opens()).toHaveLength(1);
    } finally { play.mockRestore(); pause.mockRestore(); raf.mockRestore(); cancel.mockRestore(); }
  });

  it('opens an isolated preview and never fetches media or mounts generated HTML', async () => {
    render(<CompositionPreviewPlayer project={project} audioUrl={null} />);
    await screen.findByTitle('Composition document preview');
    await waitFor(() => expect(opens()).toHaveLength(1));
    expect(opens()[0][1]).toEqual(expect.objectContaining({
      kind: 'music-video', projectId: 'mv-1', revision: expect.stringContaining(`${DOCUMENT.directory}||fx-`),
    }));
    expect(api.getMusicVideoCompositionPreview).not.toHaveBeenCalled();
    expect(api.fetchMusicVideoPreviewAsset).not.toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it.each(['unavailable', 'error'])('reports a terminal opening %s without retrying on reconnect or mounting an iframe', async (terminalEvent) => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      for (const fn of socket.__handlers.get(`generated-preview:${terminalEvent}`) || []) {
        fn({ requestId: payload.requestId, code: 'PREVIEW_ISOLATION_UNAVAILABLE', message: 'Isolated preview is unavailable on this host.' });
      }
    });
    render(<CompositionPreviewPlayer project={project} audioUrl={null} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Isolated preview is unavailable on this host.');
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();
    act(() => {
      socket.connected = false;
      for (const fn of socket.__handlers.get('disconnect') || []) fn();
      socket.connected = true;
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    expect(opens()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument();
  });

  // Uniquely catches an older engine blocking playback instead of naming the shots it skips and offering the update.
  // Uniquely catches an open session keeping a stale effects warning (and stale effects) after a shot effect edit.
  it('reopens the document preview when a shot effect changes', async () => {
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 2 }];
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, scenes }} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(1));
    rerender(<CompositionPreviewPlayer project={{ ...project, scenes, name: 'Renamed' }} audioUrl={null} />);
    expect(opens()).toHaveLength(1);
    rerender(<CompositionPreviewPlayer project={{ ...project, scenes: [{ ...scenes[0], glitches: [{ atSec: 0.5, style: 'light-leak' }] }] }} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(2));
    // Adding a still's starting reference can make its end-frame effect eligible.
    const still = { sceneId: 'a', startSec: 0, endSec: 2, visualLayer: 'still', imageEffect: { type: 'end-frame' }, endImageId: 'end.png', glitches: [{ atSec: 0.5, style: 'light-leak' }] };
    rerender(<CompositionPreviewPlayer project={{ ...project, scenes: [still] }} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(3));
    rerender(<CompositionPreviewPlayer project={{ ...project, scenes: [{ ...still, referenceImageId: 'start.png' }] }} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(4));
    // A generated code-first document takes the shot's medium from the treatment first.
    const withStart = [{ ...still, referenceImageId: 'start.png' }];
    rerender(<CompositionPreviewPlayer project={{ ...project, scenes: withStart, treatment: { shotDirections: [{ sceneId: 'a', medium: 'procedural' }] } }} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(5));
  });

  it('plays without effects an older engine cannot draw, names those shots, and updates the engine in one tap', async () => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      socket.reply(event, payload);
      for (const fn of socket.__handlers.get('generated-preview:opened') || []) fn({ requestId: payload.requestId,
        sessionId: '00000000-0000-4000-8000-0000000000aa', durationSec: 10, fps: 24, width: 1920, height: 1080, audio: 'none',
        unsupportedEffects: [{ sceneId: 'c', effects: ['transition', 'end'] }, { sceneId: 'a', effects: ['transition'] }] });
    });
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 2 }, { sceneId: 'b', startSec: 2, endSec: 4 }, { sceneId: 'c', startSec: 4, endSec: 6 }];
    const upgraded = { ...project, scenes, composition: { ...project.composition, document: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-b' } } };
    api.upgradeMusicVideoCompositionEngine.mockResolvedValue({ project: upgraded, changed: true });
    const onProject = vi.fn();
    render(<CompositionPreviewPlayer project={{ ...project, scenes }} audioUrl="/data/music/song.mp3" onProject={onProject} />);
    expect(await screen.findByText(/glitch transitions \(shots 1, 3\), end-frame effects \(shot 3\)/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update layered engine' }));
    await waitFor(() => expect(onProject).toHaveBeenCalledWith(upgraded));
    expect(api.upgradeMusicVideoCompositionEngine).toHaveBeenCalledWith('mv-1', DOCUMENT.directory, { silent: true });
  });

  it('names wipes when they are the only effect an older engine cannot draw', async () => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      socket.reply(event, payload);
      for (const fn of socket.__handlers.get('generated-preview:opened') || []) fn({ requestId: payload.requestId,
        sessionId: '00000000-0000-4000-8000-0000000000ac', durationSec: 10, fps: 24, width: 1920, height: 1080, audio: 'none',
        unsupportedEffects: [{ sceneId: 'a', effects: ['wipe'] }] });
    });
    render(<CompositionPreviewPlayer project={{ ...project, scenes: [{ sceneId: 'a', startSec: 0, endSec: 2 }] }} audioUrl="/data/music/song.mp3" />);
    expect(await screen.findByText("Playing without effects this engine can't draw: wipes (shot 1).")).toBeInTheDocument();
  });

  // Uniquely catches an older shipped engine silently falling back to choppy per-frame playback with no way out.
  it('names frame-by-frame playback and offers the engine update when only the engine is older', async () => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      socket.reply(event, payload);
      for (const fn of socket.__handlers.get('generated-preview:opened') || []) fn({ requestId: payload.requestId,
        sessionId: '00000000-0000-4000-8000-0000000000ab', durationSec: 10, fps: 24, width: 1920, height: 1080, audio: 'none',
        playbackFallback: { reason: 'unrecognized-engine', upgradable: true } });
    });
    const upgraded = { ...project, composition: { ...project.composition, document: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-c' } } };
    api.upgradeMusicVideoCompositionEngine.mockResolvedValue({ project: upgraded, changed: true });
    const onProject = vi.fn();
    render(<CompositionPreviewPlayer project={project} audioUrl="/data/music/song.mp3" onProject={onProject} />);
    expect(await screen.findByText(/Playing frame by frame.*older layered engine/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update layered engine' }));
    await waitFor(() => expect(onProject).toHaveBeenCalledWith(upgraded));
  });

  // Uniquely catches the preview dock hiding which helper file keeps a stock document off native playback.
  it('names the differing helper file in the frame-by-frame note', async () => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      socket.reply(event, payload);
      for (const fn of socket.__handlers.get('generated-preview:opened') || []) fn({ requestId: payload.requestId,
        sessionId: '00000000-0000-4000-8000-0000000000ad', durationSec: 10, fps: 24, width: 1920, height: 1080, audio: 'none',
        playbackFallback: { reason: 'custom-helper', upgradable: false, file: 'cameraRig.js' } });
    });
    render(<CompositionPreviewPlayer project={project} audioUrl="/data/music/song.mp3" onProject={vi.fn()} />);
    expect(await screen.findByText(/Playing frame by frame.*helper file differs.*\(cameraRig\.js\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update layered engine' })).toBeNull();
  });

  it('names a customized document without offering an update', async () => {
    socket.emit.mockImplementation((event, payload) => {
      if (event !== 'generated-preview:open') return;
      socket.reply(event, payload);
      for (const fn of socket.__handlers.get('generated-preview:opened') || []) fn({ requestId: payload.requestId,
        sessionId: '00000000-0000-4000-8000-0000000000ac', durationSec: 10, fps: 24, width: 1920, height: 1080, audio: 'none',
        playbackFallback: { reason: 'unsupported-video-fps', upgradable: false } });
    });
    render(<CompositionPreviewPlayer project={project} audioUrl="/data/music/song.mp3" onProject={vi.fn()} />);
    expect(await screen.findByText(/Playing frame by frame.*a clip has an unknown or very low frame rate/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update layered engine' })).not.toBeInTheDocument();
  });

  it('applies film look and title-card edits made while the isolated worker is opening', async () => {
    globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
    socket.emit.mockImplementation(() => {});
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const card = { enabled: true, title: 'Opening title', startSec: 2, endSec: 8 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look, titleCard: card }} audioUrl={null} />);
    const open = opens()[0][1];
    const nextLook = { ...look, grain: 0.9 };
    const nextCard = { ...card, title: 'Edited title' };
    rerender(<CompositionPreviewPlayer project={{ ...project, filmLook: nextLook, titleCard: nextCard }} audioUrl={null} />);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(0);

    act(() => socket.reply('generated-preview:open', open));
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({
      requestId: open.requestId, action: 'film-look', look: nextLook,
    })));
    expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({
      requestId: open.requestId, action: 'title-card', card: expect.objectContaining({ title: 'Edited title' }),
    }));
    expect(opens()).toHaveLength(1);
  });

  it('reconciles controls only for the new session after reopening and ignores the old reply', async () => {
    globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look }} audioUrl={null} />);
    const oldOpen = opens()[0][1];
    socket.emit.mockImplementation(() => {});
    const nextProject = { ...project, filmLook: { ...look, grain: 0.6 }, composition: { ...project.composition,
      document: { ...DOCUMENT, updatedAt: '2026-02-02T00:00:00.000Z' } } };
    rerender(<CompositionPreviewPlayer project={nextProject} audioUrl={null} />);
    const nextOpen = opens()[1][1];
    const latestLook = { ...look, grain: 0.9 };
    rerender(<CompositionPreviewPlayer project={{ ...nextProject, filmLook: latestLook }} audioUrl={null} />);
    act(() => socket.reply('generated-preview:open', oldOpen));
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(0);
    act(() => socket.reply('generated-preview:open', nextOpen));
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({
      requestId: nextOpen.requestId, action: 'film-look', look: latestLook,
    })));
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(1);
  });

  it('sends the film look with the open and again when it changes, without reopening', async () => {
    globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look }} audioUrl={null} />);
    await waitFor(() => expect(opens()[0][1].look).toEqual(look));
    expect(socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:command')).toHaveLength(0);
    const next = { ...look, grain: 0.9 };
    rerender(<CompositionPreviewPlayer project={{ ...project, filmLook: next }} audioUrl={null} />);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({ action: 'film-look', look: next })));
    rerender(<CompositionPreviewPlayer project={{ ...project, filmLook: null }} audioUrl={null} />);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({ action: 'film-look', look: null })));
    expect(opens()).toHaveLength(1);
  });

  it('sends the normalized title card with the open and again on each edit, without reopening', async () => {
    const card = { enabled: true, title: 'Example Song', startSec: 2, endSec: 8 };
    const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, titleCard: card }} audioUrl={null} />);
    await waitFor(() => expect(opens()[0][1].card).toEqual(expect.objectContaining({ title: 'Example Song', position: 'lower-left' })));
    rerender(<CompositionPreviewPlayer project={{ ...project, titleCard: { ...card, position: 'upper-right', marginXPct: 12, marginYPct: 5 } }} audioUrl={null} />);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({
      action: 'title-card', card: expect.objectContaining({ position: 'upper-right', marginXPct: 12, marginYPct: 5 }),
    })));
    rerender(<CompositionPreviewPlayer project={{ ...project, titleCard: null }} audioUrl={null} />);
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('generated-preview:command', expect.objectContaining({ action: 'title-card', card: null })));
    expect(opens()).toHaveLength(1);
  });

  it('keeps the loaded preview through an unrelated project save and reopens when the document version changes', async () => {
    const { rerender } = render(<CompositionPreviewPlayer project={project} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(1));
    rerender(<CompositionPreviewPlayer project={{ ...project, updatedAt: '2026-02-02T00:00:00.000Z', name: 'Renamed' }} audioUrl={null} />);
    await act(async () => {});
    expect(opens()).toHaveLength(1);
    const next = { ...project, composition: { mode: 'document', document: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-b' } } };
    rerender(<CompositionPreviewPlayer project={next} audioUrl={null} />);
    await waitFor(() => expect(opens()).toHaveLength(2));
  });

  it('does not open the preview behind a collapsed phone mini-player until it is expanded', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: false }));
    try {
      const { rerender } = render(<CompositionPreviewPlayer project={project} audioUrl={null} collapsed />);
      await act(async () => {});
      expect(opens()).toHaveLength(0);
      expect(screen.getByText('Expand to load preview')).toBeInTheDocument();
      expect(screen.getByLabelText('Scrub the composition preview')).toBeDisabled();
      expect(screen.queryByText('0.00s / 0.0s')).not.toBeInTheDocument();
      rerender(<CompositionPreviewPlayer project={project} audioUrl={null} collapsed={false} />);
      await waitFor(() => expect(opens()).toHaveLength(1));
      expect(screen.getByTitle('Composition document preview')).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });

  it('loads a deferred preview when resizing to desktop without expanding the mobile dock', async () => {
    const original = window.matchMedia;
    const desktop = Object.assign(new EventTarget(), { matches: false });
    window.matchMedia = vi.fn(() => desktop);
    try {
      render(<CompositionPreviewPlayer project={project} audioUrl="/data/music/song.mp3" collapsed />);
      await act(async () => {});
      expect(opens()).toHaveLength(0);
      await act(async () => {
        desktop.matches = true;
        desktop.dispatchEvent(new Event('change'));
      });
      await screen.findByTitle('Composition document preview');
      expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
      expect(opens()).toHaveLength(1);
      await act(async () => {
        desktop.matches = false;
        desktop.dispatchEvent(new Event('change'));
      });
      expect(screen.getByTitle('Composition document preview')).toBeInTheDocument();
      expect(opens()).toHaveLength(1);
    } finally {
      window.matchMedia = original;
    }
  });

  it('renders nothing without a document and never mounts an iframe when one exists', async () => {
    const { container, rerender } = render(<CompositionPreviewPlayer project={{ ...project, composition: { mode: 'document' } }} audioUrl={null} />);
    expect(container).toBeEmptyDOMElement();
    expect(opens()).toHaveLength(0);

    rerender(<CompositionPreviewPlayer project={project} audioUrl={null} />);
    await screen.findByTitle('Composition document preview');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('seeks to each outside request once the preview knows its length, and follows the lyric line', async () => {
    const { rerender } = render(<CompositionPreviewPlayer project={project} audioUrl={null} seekRequest={{ t: 2, n: 1 }} />);
    await waitFor(() => expect(screen.getByText('2.00s / 10.0s')).toBeTruthy());
    expect(screen.getByTestId('preview-lyric')).toHaveTextContent('first line');
    const seekAt = socket.emit.mock.calls.findIndex(([event, payload]) => event === 'generated-preview:seek' && payload.t === 2);
    expect(seekAt).toBeGreaterThan(socket.emit.mock.calls.findIndex(([event]) => event === 'generated-preview:open'));

    rerender(<CompositionPreviewPlayer project={project} audioUrl={null} seekRequest={{ t: 4.5, n: 2 }} />);
    await waitFor(() => expect(screen.getByText('4.50s / 10.0s')).toBeTruthy());
    expect(screen.getByTestId('preview-lyric')).toHaveTextContent('second line');

    rerender(<CompositionPreviewPlayer project={project} audioUrl={null} seekRequest={{ t: 99, n: 3 }} />);
    await waitFor(() => expect(screen.getByText(/^9\.9\ds \/ 10\.0s$/)).toBeTruthy());
  });

  it('gives simultaneous active and candidate previews distinct scrubbers', async () => {
    const both = { ...project, composition: { ...project.composition,
      documentDraft: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-candidate' } } };
    render(<><CompositionPreviewPlayer project={both} audioUrl={null} /><CompositionPreviewPlayer project={both} audioUrl={null} draft /></>);
    await screen.findByTitle('Composition candidate preview');
    expect(screen.getByLabelText('Scrub the composition preview').id).toBe('mv-doc-scrub');
    expect(screen.getByLabelText('Scrub the composition candidate').id).toBe('mv-doc-draft-scrub');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('keeps DOM-selected URLs live through StrictMode effect replay and releases them after unmount', async () => {
    const create = vi.spyOn(URL, 'createObjectURL');
    const release = URL.revokeObjectURL;
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      for (const image of document.querySelectorAll('img')) {
        expect(image.getAttribute('src')).not.toBe(url);
        expect(image.currentSrc).not.toBe(url);
      }
      release(url);
    });
    const { container, unmount } = render(<StrictMode><CompositionPreviewPlayer project={project} audioUrl='/song.mp3' /></StrictMode>);
    await loadImage(container.querySelector('img'));
    const visible = container.querySelector('img').src;
    expect(revoke).not.toHaveBeenCalledWith(visible);
    unmount();
    for (const { value: url } of create.mock.results) expect(revoke.mock.calls.filter(([value]) => value === url)).toHaveLength(1);
    create.mockRestore();
    revoke.mockRestore();
  });

  // Uniquely catches the visible element taking a frame before it is decoded, which WebKit paints as a blank flash (#15616).
  it('shows a frame only after it has decoded off screen, and never a superseded one', async () => {
    const loaders = [];
    vi.stubGlobal('Image', function OffscreenImage() {
      const loader = { src: '' };
      loader.decode = () => new Promise((resolve, reject) => { loader.resolve = resolve; loader.reject = reject; });
      loaders.push(loader);
      return loader;
    });
    const { container } = render(<CompositionPreviewPlayer project={project} audioUrl={null} />);
    expect(container.querySelector('img')).toBeNull();
    await act(async () => loaders[0].resolve());
    const image = container.querySelector('img');
    const first = image.src;
    expect(first).toBe(loaders[0].src);
    const session = { requestId: opens()[0][1].requestId, generation: 0 };
    const frame = (data) => act(() => { for (const fn of socket.__handlers.get('generated-preview:frame')) fn({ ...session, data: btoa(data) }); });
    frame('second');
    frame('third');
    expect(image.src).toBe(first);
    await act(async () => loaders[2].reject(new Error('undecodable')));
    expect(image.src).toBe(loaders[2].src);
    await act(async () => loaders[1].resolve());
    expect(image.src).toBe(loaders[2].src);
  });

  it('saves the docked preview frame on screen to the gallery', async () => {
    const blob = new Blob(['jpeg'], { type: 'image/jpeg' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ blob: async () => blob });
    const success = vi.spyOn(toast, 'success');
    const { container } = render(<CompositionPreviewPlayer project={{ ...project, scenes: [{ sceneId: 'c', startSec: 0, label: 'Shot 3' }] }} audioUrl="/song.mp3" shotNav />);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBeTruthy());
    const frameSrc = container.querySelector('img').getAttribute('src');
    await loadImage(container.querySelector('img'));
    await act(async () => { screen.getByRole('button', { name: /Save frame/ }).click(); });
    expect(fetchSpy).toHaveBeenCalledWith(frameSrc);
    expect(uploadGalleryImage).toHaveBeenCalledWith(blob, { silent: true });
    expect(success).toHaveBeenCalledWith('Saved Example · Shot 3 · frame 0 to the image gallery');
    fetchSpy.mockRestore();
    success.mockRestore();
  });

  it('saves the displayed frame while a film-look redraw is pending and the new frame after it arrives', async () => {
    const look = { version: 1, preset: 'custom', grain: 0.4 };
    const blob = new Blob(['jpeg'], { type: 'image/jpeg' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ blob: async () => blob });
    const { container } = render(<CompositionPreviewPlayer project={{ ...project, filmLook: look, scenes: [{ sceneId: 'a', startSec: 0 }] }} audioUrl="/song.mp3" shotNav />);
    const image = container.querySelector('img');
    await loadImage(image);
    const oldSrc = image.getAttribute('src');
    fireEvent.click(screen.getByRole('button', { name: 'Film look' }));
    const command = socket.emit.mock.calls.find(([event]) => event === 'generated-preview:command')[1];
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Save frame/ })));
    expect(fetchSpy).toHaveBeenLastCalledWith(oldSrc);
    act(() => {
      for (const fn of socket.__handlers.get('generated-preview:frame') || []) {
        fn({ ...command, mime: 'image/jpeg', data: btoa('updated frame') });
      }
    });
    const newSrc = image.getAttribute('src');
    expect(newSrc).not.toBe(oldSrc);
    await loadImage(image);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Save frame/ })));
    expect(fetchSpy).toHaveBeenLastCalledWith(newSrc);
    fetchSpy.mockRestore();
  });
});

it('keeps shot-only film looks available and reloads the document when a shot look changes', async () => {
  globalThis.localStorage.setItem(PREVIEW_FILM_LOOK_KEY, 'on');
  const scene = { sceneId: 's1', startSec: 0, endSec: 5, filmLook: { preset: 'vhs', grain: 0.3 } };
  const { rerender } = render(<CompositionPreviewPlayer project={{ ...project, scenes: [scene] }} />);
  expect(screen.getByRole('button', { name: 'Film look' })).toHaveAttribute('aria-pressed', 'true');
  await waitFor(() => expect(opens().at(-1)[1].look).toEqual({ preset: 'none' }));
  const firstRevision = opens().at(-1)[1].revision;
  rerender(<CompositionPreviewPlayer project={{ ...project, scenes: [{ ...scene, filmLook: { preset: 'super8', grain: 0.4 } }] }} />);
  await waitFor(() => expect(opens().at(-1)[1].revision).not.toBe(firstRevision));
  expect(opens().at(-1)[1].look).toEqual({ preset: 'none' });
});
