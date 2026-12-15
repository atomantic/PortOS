import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import DawStudio from './DawStudio';
import { createDawSession, getDawSession, importDawTrack, listDawSessions, patchDawSession } from '../../../services/apiDaw.js';
import { getTrack } from '../../../services/apiTracks.js';

vi.mock('../../../services/apiDaw.js', () => ({
  listDawSessions: vi.fn(), getDawSession: vi.fn(), createDawSession: vi.fn(), patchDawSession: vi.fn(),
  deleteDawSession: vi.fn(), importDawTrack: vi.fn(),
}));
vi.mock('../../../services/apiTracks.js', () => ({
  getTrack: vi.fn(), listTracks: vi.fn(async () => []), trackAudioUrl: (name) => `/data/music/${name}`,
}));

const engine = vi.hoisted(() => ({ current: null }));
vi.mock('./dawAudioEngine.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createDawEngine: () => {
      engine.current = {
        setSession: vi.fn(), setBuffer: vi.fn(), decode: vi.fn(async () => ({ duration: 8, length: 8, numberOfChannels: 1, getChannelData: () => new Float32Array(8) })),
        start: vi.fn(async () => {}), resume: vi.fn(async () => {}), pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
        position: vi.fn(() => 3), loops: () => 0, analyser: () => null, setTrackLevel: vi.fn(), trackPeaks: () => [0],
        lanePeak: () => 0, dispose: vi.fn(),
      };
      return engine.current;
    },
  };
});

const SESSION_ID = 'daw-11111111-2222-4333-8444-555555555555';
const blankStrip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false };
const session = () => ({
  id: SESSION_ID, title: 'Night drive', trackId: null, bpm: 120, timeSignature: [4, 4], key: null, bars: 8, sampleRate: 48000,
  loopRange: null, sections: [], groups: [], ingredients: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', deleted: false,
  master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  lanes: [{
    id: 'lane-vox', name: 'Vocal', kind: 'audio', gainDb: 0, duckAmount: 0, ...blankStrip,
    clips: [{ id: 'clip-1', label: 'Verse', audioFilename: 'verse.wav', startSec: 2, durationSec: 4, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false }],
  }],
});

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Suspense fallback={<p>loading</p>}>
      <Routes>
        <Route path="/music/:tab" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/:tab/:id" element={<><LocationDisplay /><DawStudio /></>} />
      </Routes>
    </Suspense>
  </MemoryRouter>,
);

describe('<DawStudio>', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
    patchDawSession.mockImplementation(async (_id, body) => ({ ...session(), ...body }));
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lists sessions and opens a newly created one', async () => {
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' }]);
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-99999999-2222-4333-8444-555555555555' });
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    expect(await screen.findByRole('link', { name: /Night drive/ })).toHaveAttribute('href', `/music/daw/${SESSION_ID}`);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Sketch' } });
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-99999999'));
    expect(createDawSession).toHaveBeenCalledWith({ title: 'Sketch', bpm: 120 }, { silent: true });
  });

  it('loads the session onto the engine, autosaves an edit, and undoes it', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);

    expect(await screen.findByRole('button', { name: 'Clip Verse' })).toBeInTheDocument();
    await waitFor(() => expect(engine.current.setSession).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION_ID })));
    await waitFor(() => expect(engine.current.setBuffer).toHaveBeenCalledWith('verse.wav', expect.anything()));
    expect(globalThis.fetch).toHaveBeenCalledWith('/data/music/verse.wav');

    const bpm = screen.getByLabelText('BPM');
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    await waitFor(() => expect(patchDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({ bpm: 96 }), { silent: true }), { timeout: 2000 });
    expect(patchDawSession.mock.calls[0][1]).not.toHaveProperty('id');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({ bpm: 120 }), { silent: true }), { timeout: 2000 });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('splits and duplicates the selected clip from the keyboard', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    const clip = await screen.findByRole('button', { name: 'Clip Verse' });
    fireEvent.pointerDown(clip, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(clip, { clientX: 100, pointerId: 1 });
    expect(await screen.findByRole('region', { name: 'Clip inspector' })).toBeInTheDocument();

    // The fake playhead sits at 3 s, one second into the clip.
    act(() => { fireEvent.keyDown(window, { key: 's' }); });
    await waitFor(() => {
      const lanes = patchDawSession.mock.calls.at(-1)?.[1].lanes;
      expect(lanes?.[0].clips.map(({ startSec, durationSec, inSec }) => [startSec, durationSec, inSec])).toEqual([[2, 1, 0], [3, 3, 1]]);
    }, { timeout: 2000 });

    act(() => { fireEvent.keyDown(window, { key: 'd' }); });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[0].clips).toHaveLength(3), { timeout: 2000 });
  });

  it('hands a track take to an existing session as a new lane', async () => {
    getTrack.mockResolvedValue({ id: 'track-1', title: 'Hook demo' });
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' }]);
    importDawTrack.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw/new?trackId=track-1&renderId=render-2');

    expect(await screen.findByRole('heading', { name: /Hook demo/ })).toBeInTheDocument();
    const row = (await screen.findByText('Night drive')).closest('li');
    fireEvent.click(within(row).getByRole('button', { name: /Add lane/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
    expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-1', renderId: 'render-2' }, { silent: true });
  });
});
