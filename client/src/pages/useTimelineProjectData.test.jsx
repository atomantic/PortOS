import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGalleryImages, getTimelineProject, getVideoHistoryByIds, updateTimelineProject } from '../services/apiImageVideo.js';
import { listMusicLibrary } from '../services/apiTracks.js';
import { showBoardUndoToast } from '../components/ui/BoardUndoToast.jsx';
import toast from '../components/ui/Toast';
import socket from '../services/socket';
import { MemoryRouter } from '../lib/router/index.js';
import { useTimelineProjectData } from './useTimelineProjectData';

vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({ videoAudioTrackLimit: 20 })) }));
vi.mock('../services/apiImageVideo.js', () => ({
  getGalleryImages: vi.fn(), getTimelineProject: vi.fn(), getVideoHistoryByIds: vi.fn(), updateTimelineProject: vi.fn(),
  listMediaCollectionSummaries: async () => [],
}));
vi.mock('../services/apiTracks.js', () => ({ listMusicLibrary: vi.fn() }));
vi.mock('../hooks/useGalleryPage', () => {
  const page = { items: [] };
  return { useGalleryPage: () => page };
});
vi.mock('../hooks/useUnsavedChangesGuard', () => ({ default: (dirty) => ({ dirty, proceed: vi.fn() }) }));
vi.mock('../components/ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn() }) }));

const clip = { type: 'clip', placementId: 'shot', clipId: 'clip-1', inSec: 0, outSec: 4 };
const overlay = { type: 'image', placementId: 'title', assetKind: 'images', assetFile: 'title.png', durationSec: 2 };
const bed = { placementId: 'score', assetKind: 'music', assetFile: 'score.mp3', durationSec: 3 };
const project = {
  id: 'timeline-1', name: 'Rough cut', updatedAt: 'revision-1',
  segments: [clip], overlays: [overlay], audio: { clipVolume: 1, tracks: [bed] },
};
const conflict = Object.assign(new Error('Revision changed'), { code: 'CONFLICT' });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const still = { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3, fadeInSec: 0, fadeOutSec: 0 };
const bare = { ...project, overlays: [], audio: { clipVolume: 1, tracks: [] } };

beforeEach(() => {
  vi.resetAllMocks();
  getTimelineProject.mockResolvedValue(project);
  getGalleryImages.mockResolvedValue([{ filename: overlay.assetFile }]);
  getVideoHistoryByIds.mockResolvedValue([{ id: clip.clipId, filename: 'clip.mp4' }]);
  listMusicLibrary.mockResolvedValue({ tracks: [{ filename: bed.assetFile }] });
  updateTimelineProject.mockResolvedValue({ updatedAt: 'revision-2' });
});

afterEach(() => vi.useRealTimers());

// A save the user abandoned mid-flight: the edit is discarded while the PATCH is
// pending, so the eventual 409 finds no local edits to protect and reloads.
// Returns the deferred PATCH so the caller decides when the server answers.
function startAbandonedSave(result) {
  const patch = deferred();
  updateTimelineProject.mockImplementationOnce(() => patch.promise);
  act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, (entry) => ({ outSec: (entry.outSec ?? 4) - 0.5 })));
  let flushed;
  act(() => { flushed = result.current.save.flushForRender(); });
  act(() => result.current.save.discardAndExit());
  return { patch, flushed };
}

async function mountProject() {
  const hook = renderHook(() => useTimelineProjectData(project.id), { wrapper: MemoryRouter });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe('useTimelineProjectData', () => {
  it('debounces a coherent three-lane snapshot and uses the returned revision on the next write', async () => {
    const { result } = await mountProject();
    const originalKey = result.current.lanes.segments[0]._key;
    vi.useFakeTimers();
    act(() => {
      const { lanes, patchLane } = result.current;
      patchLane('segment', originalKey, () => ({ outSec: 3 }));
      patchLane('overlay', lanes.overlays[0]._key, () => ({ durationSec: 1 }));
      patchLane('audio', lanes.audio.tracks[0]._key, () => ({ volume: 0.4 }));
    });
    expect(result.current.save.routeGuard.dirty).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(399));
    expect(updateTimelineProject).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(updateTimelineProject).toHaveBeenCalledExactlyOnceWith(project.id, {
      expectedUpdatedAt: 'revision-1', segments: [{ ...clip, outSec: 3 }],
      overlays: [{ ...overlay, durationSec: 1 }], audio: { clipVolume: 1, tracks: [{ ...bed, volume: 0.4 }] },
      supportsAttachments: true,
    }, { silent: true });
    expect(result.current.lanes.segments[0]._key).toBe(originalKey);
    expect(result.current.save.routeGuard.dirty).toBe(false);

    // Nothing is pending any more, so Render sends no redundant PATCH.
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(true); });
    expect(updateTimelineProject).toHaveBeenCalledOnce();

    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 2 })));
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
      expectedUpdatedAt: 'revision-2',
    }), { silent: true });
  });

  it('flushes the lanes an inspector blur just stored in the ref, not the stale render closure', async () => {
    const { result } = await mountProject();
    const key = result.current.lanes.segments[0]._key;
    // The Render handler captured before the edit still has the pre-edit lanes in its closure.
    const staleFlush = result.current.save.flushForRender;
    act(() => result.current.patchLane('segment', key, () => ({ outSec: 3 })));
    await act(async () => { expect(await staleFlush()).toBe(true); });
    expect(updateTimelineProject).toHaveBeenCalledExactlyOnceWith(project.id, expect.objectContaining({
      segments: [{ ...clip, outSec: 3 }],
    }), { silent: true });
    expect(result.current.save.routeGuard.dirty).toBe(false);
  });

  it('sends no PATCH when Render is clicked with nothing pending', async () => {
    const { result } = await mountProject();
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(true); });
    expect(updateTimelineProject).not.toHaveBeenCalled();
  });

  it('refuses to render over an unresolved conflict', async () => {
    updateTimelineProject.mockRejectedValueOnce(conflict);
    const { result } = await mountProject();
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 3 })));
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(false); });
    expect(result.current.save.hasConflict).toBe(true);
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(false); });
    expect(updateTimelineProject).toHaveBeenCalledOnce();
  });

  it('reloads a conflict without a pending edit and restores selection on the new revision', async () => {
    getTimelineProject.mockResolvedValueOnce(project).mockResolvedValueOnce({
      ...project, updatedAt: 'remote-revision', segments: [{ ...clip, outSec: 2 }],
    });
    const { result } = await mountProject();
    const originalKey = result.current.lanes.segments[0]._key;
    act(() => result.current.setSelection({ lane: 'segment', key: originalKey }));

    const { patch, flushed } = startAbandonedSave(result);
    await act(async () => { patch.reject(conflict); expect(await flushed).toBe(false); });

    expect(getTimelineProject).toHaveBeenCalledTimes(2);
    expect(result.current.selected).toMatchObject({ clipId: clip.clipId, outSec: 2 });
    expect(result.current.selected._key).not.toBe(originalKey);
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 1 })));
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
      expectedUpdatedAt: 'remote-revision',
    }), { silent: true });
  });

  // The editor's Render button is single-flight, so overlapping conflict
  // reloads are driven through the hook: two flushes queue two saves that
  // each 409 and start a same-project refresh.
  it('drops a superseded refresh that was already waiting for its image catalogue', async () => {
    const oldGallery = deferred();
    getTimelineProject.mockResolvedValueOnce(bare)
      .mockResolvedValueOnce({ ...bare, name: 'Obsolete project', updatedAt: 'old', segments: [still] })
      .mockResolvedValueOnce({ ...bare, name: 'Current project', updatedAt: 'current', segments: [{ ...still, assetFile: 'logo.png' }] });
    getGalleryImages.mockResolvedValueOnce([])
      .mockImplementationOnce(() => oldGallery.promise)
      .mockResolvedValueOnce([{ filename: 'logo.png' }]);
    const { result } = await mountProject();

    const first = startAbandonedSave(result);
    const second = startAbandonedSave(result);
    await act(async () => { first.patch.reject(conflict); });
    await waitFor(() => expect(getGalleryImages).toHaveBeenCalledTimes(2));
    await act(async () => { second.patch.reject(conflict); });
    await waitFor(() => expect(result.current.project?.name).toBe('Current project'));
    await act(async () => { oldGallery.resolve([]); });

    expect(result.current.project.name).toBe('Current project');
    expect(result.current.lanes.segments).toEqual([expect.objectContaining({ assetFile: 'logo.png' })]);
    expect(result.current.isSegmentMissing(result.current.lanes.segments[0])).toBe(false);
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ durationSec: 4 })));
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenCalledTimes(3);
    expect(updateTimelineProject.mock.calls[2][1].expectedUpdatedAt).toBe('current');
  });

  it('ignores an obsolete same-project reload error after a newer conflict reload succeeds', async () => {
    const oldReload = deferred();
    const currentReload = deferred();
    getTimelineProject.mockResolvedValueOnce(bare)
      .mockImplementationOnce(() => oldReload.promise)
      .mockImplementationOnce(() => currentReload.promise);
    const { result } = await mountProject();

    const first = startAbandonedSave(result);
    const second = startAbandonedSave(result);
    await act(async () => { first.patch.reject(conflict); });
    await act(async () => { second.patch.reject(conflict); });
    await waitFor(() => expect(getTimelineProject).toHaveBeenCalledTimes(3));
    await act(async () => { currentReload.resolve({ ...bare, name: 'Current project', updatedAt: 'current' }); });
    await act(async () => { oldReload.reject(new Error('Obsolete failure')); });

    expect(result.current.project.name).toBe('Current project');
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 1 })));
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenCalledTimes(3);
    expect(updateTimelineProject.mock.calls[2][1].expectedUpdatedAt).toBe('current');
  });

  it('retains conflicting local edits and keeps the Undo of a removal from reaching behind the other change', async () => {
    const first = { ...clip, placementId: 'first', clipId: 'first' };
    getTimelineProject.mockResolvedValue({ ...project, segments: [first, clip] });
    updateTimelineProject.mockRejectedValueOnce(conflict);
    const { result } = await mountProject();
    const key = result.current.lanes.segments[0]._key;
    act(() => result.current.setSelection({ lane: 'segment', key }));
    act(() => result.current.removeFromLane('segment', key));
    expect(result.current.selected).toBeNull();

    await act(async () => { expect(await result.current.save.flushForRender()).toBe(false); });
    expect(result.current.lanes.segments.map((entry) => entry.clipId)).toEqual([clip.clipId]);
    expect(result.current.save.saveError).toMatch(/edits are retained/);
    expect(result.current.save.routeGuard.dirty).toBe(true);
    expect(getTimelineProject).toHaveBeenCalledTimes(1);

    const [message, undo] = showBoardUndoToast.mock.lastCall;
    expect(message).toBe('Clip removed');
    await act(async () => { expect(await undo()).toBe(false); });
    expect(toast).toHaveBeenCalledWith("This is no longer the last change, so it can't be undone here.");
    // Render stays refused while the conflict is unresolved; Retry resends the local lanes.
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(false); });
    await act(async () => { await result.current.save.retrySave(); });
    expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ segments: [clip] }), { silent: true });
    expect(result.current.save.routeGuard.dirty).toBe(false);
  });

  describe('conflict resolution against a server that refuses every stale revision', () => {
    const SERVER_REVISION = 'remote-revision';
    const remoteClip = { ...clip, outSec: 2 };
    // Unlike a mock that accepts the second save, this one keeps refusing
    // until the caller asserts the revision the server last reported.
    const strictServer = () => {
      let current = SERVER_REVISION;
      updateTimelineProject.mockImplementation(async (_id, patch) => {
        if (patch.expectedUpdatedAt !== current) {
          throw Object.assign(new Error('stale'), { code: 'CONFLICT', context: { current } });
        }
        current = `${current}+`;
        return { updatedAt: current };
      });
    };
    const mountConflicted = async () => {
      getTimelineProject.mockResolvedValue(project);
      strictServer();
      const hook = await mountProject();
      act(() => hook.result.current.patchLane('segment', hook.result.current.lanes.segments[0]._key, () => ({ outSec: 3 })));
      await act(async () => { await hook.result.current.save.retrySave(); });
      await waitFor(() => expect(hook.result.current.save.hasConflict).toBe(true));
      return hook;
    };

    it('Keep my version saves the local edits against the reported revision and clears the guard', async () => {
      const { result } = await mountConflicted();
      await act(async () => { await result.current.save.retrySave(); });
      expect(result.current.save.hasConflict).toBe(true);
      expect(result.current.save.routeGuard.dirty).toBe(true);

      await act(async () => { await result.current.save.keepMyVersion(); });
      expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
        expectedUpdatedAt: SERVER_REVISION, segments: [{ ...clip, outSec: 3 }],
      }), { silent: true });
      expect(result.current.save.hasConflict).toBe(false);
      expect(result.current.save.saveError).toBeNull();
      expect(result.current.save.routeGuard.dirty).toBe(false);
    });

    it('Keep my version keeps the placement ids and the attachments', async () => {
      const link = { parentId: clip.placementId, offsetSec: 1 };
      const attached = { ...project, audio: { clipVolume: 1, tracks: [{ ...bed, startSec: 1, attachment: link }] } };
      strictServer();
      getTimelineProject.mockResolvedValue(attached);
      const { result } = await mountProject();
      act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ volume: 0.5 })));
      await act(async () => { await result.current.save.retrySave(); });
      await act(async () => { await result.current.save.keepMyVersion(); });
      expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, {
        expectedUpdatedAt: SERVER_REVISION, segments: [{ ...clip, volume: 0.5 }], overlays: [overlay], audio: attached.audio, supportsAttachments: true,
      }, { silent: true });
    });

    it('Keep my version offers the same choice again when the revision moved once more', async () => {
      const { result } = await mountConflicted();
      updateTimelineProject.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'CONFLICT', context: { current: 'newer' } }));
      await act(async () => { await result.current.save.keepMyVersion(); });
      expect(result.current.save.hasConflict).toBe(true);
      expect(result.current.save.routeGuard.dirty).toBe(true);
      updateTimelineProject.mockResolvedValueOnce({ updatedAt: 'newer+' });
      await act(async () => { await result.current.save.keepMyVersion(); });
      expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ expectedUpdatedAt: 'newer' }), { silent: true });
      expect(result.current.save.routeGuard.dirty).toBe(false);
    });

    it('Load saved version drops local edits, shows the server lanes and clears the guard', async () => {
      const { result } = await mountConflicted();
      getTimelineProject.mockResolvedValue({ ...project, updatedAt: SERVER_REVISION, segments: [remoteClip] });
      await act(async () => { await result.current.save.loadSavedVersion(); });
      expect(result.current.lanes.segments).toEqual([expect.objectContaining(remoteClip)]);
      expect(result.current.save.hasConflict).toBe(false);
      expect(result.current.save.saveError).toBeNull();
      expect(result.current.save.routeGuard.dirty).toBe(false);
    });

    it('keeps plain Retry for an ordinary save failure', async () => {
      const { result } = await mountProject();
      updateTimelineProject.mockRejectedValueOnce(new Error('offline'));
      act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 3 })));
      await act(async () => { await result.current.save.retrySave(); });
      expect(result.current.save.saveError).toBe('Save failed: offline');
      expect(result.current.save.hasConflict).toBe(false);
    });
  });

  it('preserves asset availability on failed reads and treats successful empty results as missing', async () => {
    getGalleryImages.mockRejectedValueOnce(new Error('Images offline')).mockResolvedValueOnce([]);
    getVideoHistoryByIds.mockRejectedValueOnce(new Error('Videos offline')).mockResolvedValueOnce([]);
    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: bed.assetFile }] })
      .mockRejectedValueOnce(new Error('Music offline')).mockResolvedValueOnce({ tracks: [] });
    const { result } = await mountProject();
    expect(result.current.isSegmentMissing(clip)).toBe(false);
    expect(result.current.isOverlayMissing(overlay)).toBe(false);

    const { patch, flushed } = startAbandonedSave(result);
    await act(async () => { patch.reject(conflict); await flushed; });
    expect(result.current.isSegmentMissing(clip)).toBe(true);
    expect(result.current.isOverlayMissing(overlay)).toBe(true);
    expect(result.current.library.musicStatus.loadFailure).toMatch(/couldn't load/i);
    expect(result.current.library.musicTracks).toEqual([{ filename: bed.assetFile }]);
    expect(result.current.isBedMissing(bed)).toBe(false);

    await act(async () => { await result.current.library.retryMusic(); });
    expect(result.current.library.musicStatus.loadFailure).toBeNull();
    expect(result.current.isBedMissing(bed)).toBe(true);
  });

  it('refuses additions at each lane ceiling without scheduling a save', async () => {
    getTimelineProject.mockResolvedValue({
      ...project, segments: Array(200).fill(clip), overlays: Array(50).fill(overlay),
      audio: { clipVolume: 1, tracks: Array(20).fill(bed) },
    });
    const { result } = await mountProject();

    act(() => {
      result.current.library.addClip({ id: 'new-clip' });
      result.current.library.addOverlay({ filename: 'new.png' }, 0, 4);
      result.current.library.addBed({ filename: 'new.mp3' }, 0, 4);
    });

    expect(toast.error.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('Video lane limit reached (200)'),
      expect.stringContaining('Overlay lane limit reached (50)'),
      expect.stringContaining('Audio track limit reached (20)'),
    ]);
    expect(result.current.lanes.segments).toHaveLength(200);
    expect(result.current.lanes.overlays).toHaveLength(50);
    expect(result.current.lanes.audio.tracks).toHaveLength(20);
    expect(result.current.save.routeGuard.dirty).toBe(false);
    expect(updateTimelineProject).not.toHaveBeenCalled();
  });
});

describe('insert and overwrite from the source monitor', () => {
  const take = { id: 'take-1', filename: 'take.mp4', prompt: 'A ferry leaves', fps: 24, numFrames: 288 };
  const lane = [{ ...clip, outSec: 10 }];
  const source = { clip: take, inSec: 2, outSec: 5, pictureOnly: false };
  const open = () => true;
  let history;

  beforeEach(() => {
    history = [{ id: clip.clipId, filename: 'clip.mp4', fps: 24, numFrames: 240 }, take];
    getTimelineProject.mockResolvedValue({ ...project, segments: lane });
    getVideoHistoryByIds.mockImplementation(async (ids) => history.filter(({ id }) => ids.includes(id)));
  });
  const spans = (result) => result.current.lanes.segments.map(({ clipId, inSec, outSec }) => [clipId, inSec, outSec]);
  const unchanged = async (result) => {
    expect(spans(result)).toEqual([['clip-1', 0, 10]]);
    expect(result.current.undoList.count).toBe(0);
    expect(result.current.save.unsaved).toBe(false);
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).not.toHaveBeenCalled();
  };

  it('inserts 3 s of a take inside a clip as one edit, saves it once and undoes it whole', async () => {
    const { result } = await mountProject();
    const { overlays, audio } = result.current.lanes;
    const plan = result.current.sourceEdit.plan('insert', source, 4);
    // The bed ends at 3 s and the overlay at 2 s, so nothing plays on past the insert.
    expect(plan).toMatchObject({ durationChange: 3, sync: { overlays: 0, tracks: 0 } });
    expect(spans(result)).toEqual([['clip-1', 0, 10]]);

    let refusal;
    await act(async () => { refusal = await result.current.sourceEdit.apply(plan, 4, open); });
    expect(refusal).toBeNull();
    expect(spans(result)).toEqual([['clip-1', 0, 4], ['take-1', 2, 5], ['clip-1', 4, 10]]);
    expect(result.current.lanes).toMatchObject({ overlays, audio });
    expect(result.current.selected.clipId).toBe('take-1');
    expect(result.current.metaFor('take-1')).toEqual(take);
    expect(result.current.undoList).toMatchObject({ count: 1, label: 'insert of A ferry leaves' });
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenCalledOnce();

    act(() => result.current.undoList.undo());
    expect(spans(result)).toEqual([['clip-1', 0, 10]]);
    expect(result.current.undoList.count).toBe(0);
    expect(result.current.selected.clipId).toBe('clip-1');
  });

  it('overwrites without changing the length, the overlays or the audio', async () => {
    const { result } = await mountProject();
    const { overlays, audio } = result.current.lanes;
    const plan = result.current.sourceEdit.plan('overwrite', { ...source, pictureOnly: true }, 4);
    expect(plan).toMatchObject({ durationChange: 0, sync: null, replaced: [{ name: 'clip', sec: 3 }] });
    await act(async () => { await result.current.sourceEdit.apply(plan, 4, open); });
    expect(spans(result)).toEqual([['clip-1', 0, 4], ['take-1', 2, 5], ['clip-1', 7, 10]]);
    expect(result.current.lanes.segments[1].volume).toBe(0);
    expect(result.current.lanes.overlays).toBe(overlays);
    expect(result.current.lanes.audio).toBe(audio);
    expect(result.current.undoList.label).toBe('overwrite with A ferry leaves');
  });

  it('neither edits nor saves for a refused plan, a canceled one, or a playhead that moved', async () => {
    const { result } = await mountProject();
    const { plan, apply } = result.current.sourceEdit;
    expect(plan('overwrite', source, 8).reason).toMatch(/the cut has 2\.00s after/);
    expect(plan('insert', { ...source, clip: { id: 'x', filename: 'x.mp4' } }, 4).reason).toMatch(/not known/);
    const planned = plan('insert', source, 4);
    expect(await apply(planned, 4, () => false)).toEqual({ canceled: true });
    expect((await apply(planned, 6, open)).reason).toMatch(/changed after this preview/);
    await unchanged(result);
  });

  it('refuses a plan made before another edit of the cut or before a reload', async () => {
    const { result } = await mountProject();
    const edited = result.current.sourceEdit.plan('insert', source, 4);
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ volume: 0.5 })));
    expect((await result.current.sourceEdit.apply(edited, 4, open)).reason).toMatch(/changed after this preview/);
    expect(spans(result)).toEqual([['clip-1', 0, 10]]);

    const reloaded = result.current.sourceEdit.plan('insert', source, 4);
    await act(async () => { await result.current.save.loadSavedVersion(); });
    expect((await result.current.sourceEdit.apply(reloaded, 4, open)).reason).toMatch(/changed after this preview/);
    await unchanged(result);
  });

  it('refuses a take that is gone, that cannot be checked, or whose record got shorter', async () => {
    const { result } = await mountProject();
    const planned = result.current.sourceEdit.plan('insert', source, 4);
    getVideoHistoryByIds.mockRejectedValueOnce(new Error('offline'));
    expect((await result.current.sourceEdit.apply(planned, 4, open)).reason).toMatch(/Could not check the source take/);
    history = [history[0], { ...take, numFrames: 72 }];
    expect((await result.current.sourceEdit.apply(planned, 4, open)).reason).toMatch(/Out is past the end of the take/);
    history = [history[0]];
    expect((await result.current.sourceEdit.apply(planned, 4, open)).reason).toMatch(/no longer in Media History/);
    await unchanged(result);
  });

  it('refuses while a save conflict is open, and adds nothing to the edits kept for it', async () => {
    const { result } = await mountProject();
    updateTimelineProject.mockRejectedValueOnce(conflict);
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ volume: 0.5 })));
    await act(async () => { await result.current.save.flushForRender(); });
    expect(result.current.save.hasConflict).toBe(true);
    const planned = result.current.sourceEdit.plan('insert', source, 4);
    expect(await result.current.sourceEdit.apply(planned, 4, open)).toMatchObject({ outdated: true });
    expect(spans(result)).toEqual([['clip-1', 0, 10]]);
    expect(updateTimelineProject).toHaveBeenCalledOnce();
  });

  it('refuses while the saved cut is newer than this page, and works after loading it', async () => {
    const { result } = await mountProject();
    const planned = result.current.sourceEdit.plan('insert', source, 4);
    await act(async () => { socket.listeners('video-timeline:changed').forEach((notify) => notify({ id: project.id, updatedAt: 'revision-9' })); });
    expect(await result.current.sourceEdit.apply(planned, 4, open)).toMatchObject({ outdated: true, reason: expect.stringMatching(/Load the saved version/) });
    await unchanged(result);

    await act(async () => { await result.current.save.loadSavedVersion(); });
    const again = result.current.sourceEdit.plan('insert', source, 4);
    await act(async () => { expect(await result.current.sourceEdit.apply(again, 4, open)).toBeNull(); });
    expect(result.current.lanes.segments).toHaveLength(3);
  });
});

describe('accepted suggested edits', () => {
  const suggested = { ...clip, inSec: 1, outSec: 3 };
  // The server moves what is attached to an edited clip.
  const movedOverlay = { ...overlay, startSec: 1 };
  const accepted = { ...project, updatedAt: 'revision-2', segments: [suggested], overlays: [movedOverlay] };

  it('shows them as one edit on the saved revision, and one undo saves the old lanes back', async () => {
    const { result } = await mountProject();
    const before = result.current.lanes;
    const accept = vi.fn(async () => accepted);
    await act(async () => { expect(await result.current.save.applySuggestedEdits(accept)).toBe(true); });
    expect(accept).toHaveBeenCalledExactlyOnceWith('revision-1');
    expect(result.current.lanes.segments).toEqual([{ ...suggested, _key: expect.any(String) }]);
    expect(result.current.lanes.overlays).toEqual([{ ...movedOverlay, _key: expect.any(String) }]);
    expect(result.current.project).toMatchObject({ updatedAt: 'revision-2', cutEditedAt: 'revision-2' });
    expect(result.current.undoList).toMatchObject({ count: 1, label: 'suggested edits' });
    expect(updateTimelineProject).not.toHaveBeenCalled();

    updateTimelineProject.mockResolvedValue({ updatedAt: 'revision-3' });
    act(() => { result.current.undoList.undo(); });
    expect(result.current.lanes).toBe(before);
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenCalledExactlyOnceWith(project.id, {
      expectedUpdatedAt: 'revision-2', segments: [clip], overlays: [overlay], audio: { clipVolume: 1, tracks: [bed] }, supportsAttachments: true,
    }, { silent: true });

    act(() => { result.current.undoList.redo(); });
    await act(async () => { await result.current.save.flushForRender(); });
    expect(updateTimelineProject).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
      expectedUpdatedAt: 'revision-3', segments: [suggested], overlays: [movedOverlay],
    }), { silent: true });
  });

  it('never asks the server while this page holds an edit that is not saved', async () => {
    const { result } = await mountProject();
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 2 })));
    const edited = result.current.lanes;
    const accept = vi.fn(async () => accepted);
    await act(async () => { expect(await result.current.save.applySuggestedEdits(accept)).toBe(false); });
    expect(accept).not.toHaveBeenCalled();
    expect(result.current.lanes).toBe(edited);

    updateTimelineProject.mockRejectedValue(new Error('offline'));
    await act(async () => { expect(await result.current.save.savedRevision()).toBeNull(); });
    updateTimelineProject.mockResolvedValue({ updatedAt: 'revision-2' });
    await act(async () => { expect(await result.current.save.savedRevision()).toBe('revision-2'); });
  });

  it('keeps an edit made while the server applies them, and reports it as a conflict', async () => {
    const { result } = await mountProject();
    const answer = deferred();
    let applying;
    const accept = vi.fn(() => answer.promise);
    act(() => { applying = result.current.save.applySuggestedEdits(accept); });
    await waitFor(() => expect(accept).toHaveBeenCalledOnce());
    act(() => result.current.patchLane('segment', result.current.lanes.segments[0]._key, () => ({ outSec: 2 })));
    updateTimelineProject.mockRejectedValue(Object.assign(new Error('Changed'), { code: 'CONFLICT', context: { current: 'revision-2' } }));
    await act(async () => { answer.resolve(accepted); await applying; });
    await act(async () => { expect(await result.current.save.flushForRender()).toBe(false); });
    expect(updateTimelineProject).toHaveBeenCalledExactlyOnceWith(project.id, expect.objectContaining({ expectedUpdatedAt: 'revision-1' }), { silent: true });
    expect(result.current.lanes.segments[0].outSec).toBe(2);
    expect(result.current.save.hasConflict).toBe(true);
  });
});
