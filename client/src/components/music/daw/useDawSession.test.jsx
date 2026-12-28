import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import useDawSession from './useDawSession.js';
import DawWorkspace from './DawWorkspace.jsx';
import { getDawSession, patchDawSession } from '../../../services/apiDaw.js';
import { repointSessionTrack } from '../../../../../server/lib/daw/dawRepoint.js';

const socketListeners = new Map();

vi.mock('../../../hooks/useSocketEvent', () => ({
  useSocketEvent: (event, handler, { enabled = true } = {}) => {
    if (!enabled) {
      socketListeners.delete(event);
      return;
    }
    socketListeners.set(event, handler);
  },
}));

vi.mock('../../../services/apiDaw.js', () => ({
  getDawSession: vi.fn(),
  patchDawSession: vi.fn(),
  importDawTrack: vi.fn(),
  listDawSessions: vi.fn(async () => []),
  listDawProjects: vi.fn(async () => ({ sessions: [], library: [] })),
}));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  mergeTrack: vi.fn(),
  getTrack: vi.fn(async () => null),
  listMusicLibrary: vi.fn(async () => ({ tracks: [] })),
  trackAudioUrl: (name) => `/data/music/${name}`,
}));
vi.mock('../../../services/apiTrackMidi.js', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchTrackMidiBytes: vi.fn(),
  getTrackMidi: vi.fn(async () => ({ midiTranscription: null, jobId: null })),
}));
vi.mock('../../../hooks/useMediaAnnotations', () => ({
  useAnnotationMap: () => ({ annotations: {}, updateAnnotation: vi.fn() }),
}));
vi.mock('./useDawSynthCompiler', () => ({
  default: () => ({ frameProps: { title: 'Synth compiler' }, compile: null }),
}));
vi.mock('./dawAudioEngine.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createDawEngine: () => ({
    setSession: vi.fn(), setBuffer: vi.fn(), decode: vi.fn(async () => ({ duration: 4, length: 4, numberOfChannels: 1, getChannelData: () => new Float32Array(4) })),
    start: vi.fn(async () => {}), resume: vi.fn(async () => {}), pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
    position: vi.fn(() => 0), loops: () => 0, analyser: () => null, setTrackLevel: vi.fn(), trackPeaks: () => [0],
    lanePeak: () => 0, synthTrackPeak: () => 0, dispose: vi.fn(), setLiveSynth: vi.fn(async () => true), liveSynth: vi.fn(() => null),
  }),
}));

const SESSION_ID = 'daw-11111111-2222-4333-8444-555555555555';
const makeSession = (overrides = {}) => ({
  id: SESSION_ID,
  revision: 1,
  title: 'Collab session',
  trackId: null,
  bpm: 120,
  timeSignature: [4, 4],
  key: null,
  bars: 8,
  sampleRate: 48000,
  loopRange: null,
  sections: [],
  groups: [],
  ingredients: [],
  bounces: [],
  master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  lanes: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  deleted: false,
  ...overrides,
});

const emitDawChanged = (payload) => {
  const handler = socketListeners.get('daw:changed');
  if (handler) handler(payload);
};

describe('useDawSession live sync, optimistic revisions, and conflict recovery', () => {
  beforeEach(() => {
    socketListeners.clear();
    window.localStorage.clear();
    getDawSession.mockReset();
    patchDawSession.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('sends expectedRevision on autosave and adopts non-conflicting remote edits onto undo history', async () => {
    const rev1 = makeSession({ revision: 1, bpm: 120 });
    const rev2 = makeSession({
      revision: 2,
      bpm: 132,
      updatedAt: '2026-12-01T00:01:00.000Z',
      lastExternalEdit: { client: 'claude-code', op: 'mix-lane', at: '2026-12-01T00:01:00.000Z' },
    });
    getDawSession.mockResolvedValueOnce(rev1).mockResolvedValueOnce(rev2);
    patchDawSession.mockImplementation(async (_id, body) => makeSession({
      ...body,
      revision: (body.expectedRevision ?? 1) + 1,
      updatedAt: '2026-12-01T00:02:00.000Z',
    }));

    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session?.revision).toBe(1));

    // Remote agent updates session to revision 2 while tab has no unsaved edits.
    await act(async () => {
      emitDawChanged({ id: SESSION_ID, revision: 2, lastExternalEdit: rev2.lastExternalEdit });
    });

    await waitFor(() => expect(result.current.session?.bpm).toBe(132));
    expect(result.current.lastExternalEdit).toEqual(rev2.lastExternalEdit);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.conflict).toBeNull();
    // Adopting a remote edit must not fire a redundant PATCH.
    expect(patchDawSession).not.toHaveBeenCalled();

    // Producer hits Undo (⌘Z): reverts to 120 BPM and saves against the server's latest revision (2).
    act(() => { result.current.undo(); });
    expect(result.current.session?.bpm).toBe(120);
    await act(async () => { await result.current.flush(); });

    expect(patchDawSession).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ bpm: 120, expectedRevision: 2 }),
      { silent: true },
    );
    expect(result.current.lastExternalEdit).toBeNull();
    expect(result.current.save.status).toBe('saved');
  });

  it('ignores own-save daw:changed broadcast arriving before the PATCH HTTP response settles', async () => {
    const rev1 = makeSession({ revision: 1, bpm: 120 });
    getDawSession.mockResolvedValueOnce(rev1);

    let resolvePatch;
    patchDawSession.mockImplementationOnce(() => new Promise((resolve) => { resolvePatch = resolve; }));

    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session?.revision).toBe(1));

    act(() => { result.current.edit({ bpm: 128 }); });
    let flushPromise;
    act(() => { flushPromise = result.current.flush(); });

    // Server broadcasts daw:changed for revision 2 BEFORE the HTTP PATCH response returns.
    act(() => { emitDawChanged({ id: SESSION_ID, revision: 2 }); });
    expect(result.current.conflict).toBeNull();

    await act(async () => {
      resolvePatch(makeSession({ revision: 2, bpm: 128, updatedAt: '2026-12-01T00:01:00.000Z' }));
      await flushPromise;
    });

    expect(result.current.conflict).toBeNull();
    expect(result.current.save.status).toBe('saved');
    // Only the initial mount GET ran; no redundant refetch or false conflict.
    expect(getDawSession).toHaveBeenCalledTimes(1);
  });

  it('surfaces conflict when a remote update arrives during dirty local edits and supports Load latest', async () => {
    const rev1 = makeSession({ revision: 1, bpm: 120 });
    const rev2 = makeSession({
      revision: 2,
      bpm: 140,
      updatedAt: '2026-12-01T00:01:00.000Z',
      lastExternalEdit: { client: 'mix-bot', op: 'update-master', at: '2026-12-01T00:01:00.000Z' },
    });
    getDawSession.mockResolvedValueOnce(rev1).mockResolvedValueOnce(rev2);

    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session?.revision).toBe(1));

    // Local unsaved edit.
    act(() => { result.current.edit({ bpm: 98 }); });
    expect(result.current.save.status).toBe('dirty');

    // External update arrives before autosave fires.
    act(() => { emitDawChanged({ id: SESSION_ID, revision: 2, lastExternalEdit: rev2.lastExternalEdit }); });

    expect(result.current.save.status).toBe('conflict');
    expect(result.current.conflict).toMatchObject({ revision: 2, lastExternalEdit: rev2.lastExternalEdit });
    // Local draft is preserved untouched until user chooses.
    expect(result.current.session?.bpm).toBe(98);
    expect(patchDawSession).not.toHaveBeenCalled();

    // Choosing "Load latest" adopts revision 2 non-destructively (old draft remains one Undo away).
    await act(async () => { await result.current.loadLatest(); });
    expect(result.current.conflict).toBeNull();
    expect(result.current.save.status).toBe('saved');
    expect(result.current.session?.bpm).toBe(140);
    expect(result.current.lastExternalEdit).toEqual(rev2.lastExternalEdit);
    expect(result.current.canUndo).toBe(true);
  });

  it('handles 409 REVISION_CONFLICT on PATCH and recovers with Overwrite with mine', async () => {
    const rev1 = makeSession({ revision: 1, bpm: 120 });
    getDawSession.mockResolvedValueOnce(rev1);

    const conflictErr = Object.assign(new Error('DAW session changed since revision 1'), {
      status: 409,
      code: 'REVISION_CONFLICT',
      context: { revision: 3, expectedRevision: 1 },
    });
    patchDawSession
      .mockRejectedValueOnce(conflictErr)
      .mockResolvedValueOnce(makeSession({ revision: 4, bpm: 115, updatedAt: '2026-12-01T00:03:00.000Z' }));

    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session?.revision).toBe(1));

    act(() => { result.current.edit({ bpm: 115 }); });
    await act(async () => {
      await expect(result.current.flush()).rejects.toThrow(/revision 1/);
    });

    expect(result.current.save.status).toBe('conflict');
    expect(result.current.conflict).toMatchObject({ revision: 3 });

    // "Overwrite with mine" saves the local state using the server's reported revision (3).
    await act(async () => { await result.current.overwriteWithMine(); });
    expect(patchDawSession).toHaveBeenLastCalledWith(
      SESSION_ID,
      expect.objectContaining({ bpm: 115, expectedRevision: 3 }),
      { silent: true },
    );
    expect(result.current.conflict).toBeNull();
    expect(result.current.save.status).toBe('saved');
  });

  it.each([
    ['bounce to track', { trackId: 'saved-track', bounces: [{ audioFilename: 'mix.wav' }] }, false],
    ['ingredient prepare', { ingredients: [{ id: 'ingredient' }], bounces: [{ audioFilename: 'mix.wav' }] }, true],
    ['browser upload', { ingredients: [{ id: 'ingredient', songIds: ['draft'] }] }, false],
  ])('quietly adopts the server revision for %s', async (_action, mutation, socketFirst) => {
    const saved = makeSession({ ...mutation, revision: 3, updatedAt: '2026-12-01T00:02:00.000Z' });
    getDawSession.mockResolvedValueOnce(makeSession()).mockResolvedValue(saved);
    patchDawSession.mockResolvedValue(makeSession({ revision: 4 }));

    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session?.revision).toBe(1));

    if (socketFirst) await act(async () => emitDawChanged({ id: SESSION_ID, revision: 2 }));
    await act(async () => { await result.current.syncFromServer(); });
    act(() => emitDawChanged({ id: SESSION_ID, revision: 3 }));
    expect(result.current.session).toMatchObject({ ...mutation, revision: 3 });
    expect(result.current.conflict).toBeNull();
    await act(async () => { await result.current.flush(); });
    expect(patchDawSession).not.toHaveBeenCalled();

    act(() => result.current.edit({ bpm: 125 }));
    await act(async () => { await result.current.flush(); });
    expect(patchDawSession).toHaveBeenCalledWith(
      SESSION_ID, expect.objectContaining({ bpm: 125, expectedRevision: 3 }), { silent: true },
    );
  });

  it.each([
    ['merge response first', false, null],
    ['merge socket first', true, null],
    ['merge socket includes a separate edit', true, 'Another title'],
  ])('repoints undo history when the %s', async (_case, socketFirst, remoteTitle) => {
    const original = makeSession({ trackId: 'removed' });
    const edited = { ...original, bpm: 125, revision: 2 };
    const merged = {
      ...edited, trackId: 'kept', revision: 3, updatedAt: '2026-12-01T00:02:00.000Z',
      ...(remoteTitle ? { title: remoteTitle } : {}),
    };
    getDawSession.mockResolvedValueOnce(original).mockResolvedValue(merged);
    patchDawSession.mockResolvedValueOnce(edited).mockResolvedValue({ ...merged, revision: 4 });
    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session).toBe(original));
    act(() => result.current.edit({ bpm: 125 }));
    await act(async () => { await result.current.flush(); });
    patchDawSession.mockClear();

    const rewrite = (current) => {
      const patch = repointSessionTrack(current, 'removed', 'kept');
      return patch ? { ...current, ...patch } : current;
    };
    if (socketFirst) await act(async () => emitDawChanged({ id: SESSION_ID, revision: 3 }));
    await act(async () => { await result.current.syncFromServer({ rewrite }); });
    act(() => emitDawChanged({ id: SESSION_ID, revision: 3 }));
    await act(async () => { await result.current.flush(); });
    expect(result.current.session).toBe(merged);
    expect(result.current.conflict).toBeNull();
    expect(patchDawSession).not.toHaveBeenCalled();

    if (remoteTitle) {
      act(() => result.current.undo());
      expect(result.current.session).toMatchObject({ trackId: 'kept', title: original.title, bpm: 125 });
    }
    act(() => result.current.undo());
    expect(result.current.session).toMatchObject({ trackId: 'kept', bpm: 120 });
    expect(result.current.canUndo).toBe(false);
    await act(async () => { await result.current.flush(); });
    expect(patchDawSession).toHaveBeenCalledWith(
      SESSION_ID, expect.objectContaining({ trackId: 'kept', bpm: 120, expectedRevision: 3 }), { silent: true },
    );
  });

  it('preserves edits made while a mutation refresh is in flight', async () => {
    const original = makeSession();
    const bounced = makeSession({ trackId: 'output', revision: 2 });
    const response = Promise.withResolvers();
    getDawSession.mockResolvedValueOnce(original).mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useDawSession(SESSION_ID));
    await waitFor(() => expect(result.current.session).toBe(original));

    const refresh = result.current.syncFromServer();
    await act(async () => {
      result.current.edit({ bpm: 142 });
      response.resolve(bounced);
      await refresh;
    });

    expect(result.current.session.bpm).toBe(142);
    expect(result.current.conflict).toMatchObject({ revision: 2 });
    expect(patchDawSession).not.toHaveBeenCalled();
  });

  it('discards a mutation refresh from a previous visit to the same session', async () => {
    const original = makeSession();
    const refreshed = makeSession({ bpm: 125, revision: 2 });
    const secondId = 'daw-22222222-2222-4222-8222-222222222222';
    const response = Promise.withResolvers();
    getDawSession.mockResolvedValueOnce(original).mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(makeSession({ id: secondId })).mockResolvedValueOnce(refreshed);
    const { result, rerender } = renderHook(({ id }) => useDawSession(id), { initialProps: { id: SESSION_ID } });
    await waitFor(() => expect(result.current.session).toBe(original));
    const previousSync = result.current.syncFromServer;
    const pending = previousSync();

    rerender({ id: secondId });
    await waitFor(() => expect(result.current.session?.id).toBe(secondId));
    rerender({ id: SESSION_ID });
    await waitFor(() => expect(result.current.session).toBe(refreshed));
    await act(async () => {
      response.resolve(makeSession({ trackId: 'old output', revision: 3 }));
      expect(await pending).toBe(false);
      expect(await previousSync()).toBe(false);
    });

    expect(result.current.session).toBe(refreshed);
    expect(getDawSession).toHaveBeenCalledTimes(4);
    expect(patchDawSession).not.toHaveBeenCalled();
  });

  it('renders the header attribution badge and conflict actions in DawWorkspace', async () => {
    const rev1 = makeSession({
      revision: 2,
      bpm: 120,
      lastExternalEdit: { client: 'claude-code', op: 'mix-lane', at: '2026-12-01T00:01:00.000Z' },
    });
    const rev3 = makeSession({
      revision: 3,
      bpm: 136,
      updatedAt: '2026-12-01T00:02:00.000Z',
      lastExternalEdit: { client: 'codex-agent', op: 'move-clip', at: '2026-12-01T00:02:00.000Z' },
    });
    getDawSession.mockResolvedValueOnce(rev1).mockResolvedValueOnce(rev3);
    patchDawSession.mockResolvedValueOnce(makeSession({ revision: 4, bpm: 105, updatedAt: '2026-12-01T00:03:00.000Z' }));

    render(
      <MemoryRouter>
        <DawWorkspace sessionId={SESSION_ID} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Edited by claude-code')).toBeInTheDocument();

    // Dirty local edit followed by external socket update shows non-destructive conflict bar.
    const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
    fireEvent.change(bpm, { target: { value: '105' } });
    fireEvent.blur(bpm);

    act(() => { emitDawChanged({ id: SESSION_ID, revision: 3, lastExternalEdit: rev3.lastExternalEdit }); });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Updated by codex-agent while you had unsaved edits.');
    expect(screen.getByRole('button', { name: 'Load latest' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Overwrite with mine' })).toBeInTheDocument();

    // Clicking "Overwrite with mine" saves local BPM and clears both the conflict banner and external badge.
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite with mine' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.queryByText(/^Edited by /)).not.toBeInTheDocument();
    expect(patchDawSession).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ bpm: 105, expectedRevision: 3 }),
      { silent: true },
    );
  });
});
