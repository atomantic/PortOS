// A split changes the script, whose save can fail, and the shot's saved settings. These suites follow both halves through
// Undo, Redo, a discard and the saved blocking, against a stand-in for the server's stored draft.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { mockApi } from '../test/mockApi.js';
import { allDraftsLink, draft, editShot, openFilm, pushWorkChanged, slotsSaved, saveScript, saveScriptButton, settleFilm } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { getVideoHistoryByIds } from '../services/apiImageVideo.js';
import { checkCoveragePlan, previewCoveragePlan } from '../services/apiPlanCoverage.js';
import { filmScript, filmSubtitles, followShotsLayout, resolveSoundtrackCues, stableFilmShotIds } from '../lib/filmScript.js';
import { planCoverage } from '../../../server/lib/video/coveragePlan.js';
import { moveCoverageCut, setCoverageTake } from '../../../server/lib/video/coveragePlanCheck.js';
import { framingAt, splitFraming } from '../../../server/lib/film/filmFrame.js';
import { sampleFilmBlocking, sampleFilmCamera, splitFilmPrevizShot } from '../../../server/lib/film/filmPreviz.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('../services/apiPlanCoverage.js', (importOriginal) => mockApi(importOriginal));

const PASSED = { errors: [], warnings: [], exceptions: [] };
const SCRIPT = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '').replace('A door opens.', '[[TAKE cabin.mp4]]\nA door opens.');
const text = { text: 'Harbour', font: 'serif', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70, startSec: 2.5 };
const EFFECTS = {
  clipVolume: 0.5, transitionIn: 'glitch', transitionOut: 'fade', wipeOut: 'left', endFrame: 'end.png', endFramePrompt: 'Dark water.',
  cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 }, glitches: [{ atSec: 1, style: 'glitch' }, { atSec: 3, style: 'glitch' }], textEffect: text,
};
const calls = [];
let stored;
let revision;

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: stored.id,
  drafts: [{ id: stored.id, contentHash: stored.hash, finishing: stored.finishing, previz: stored.previz, soundtrack: stored.soundtrack }] });
const refuse = (message) => Object.assign(new Error(message), { status: 409 });

/** The server's stored draft: it keeps what each save sends, and refuses stale slots and blocking for unsaved shots. */
function serve({ shots = {}, previz, tracks } = {}) {
  revision = 0;
  calls.length = 0;
  const next = () => `r${++revision}`;
  stored = { id: 'one', body: SCRIPT, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots }, previz, soundtrack: tracks && { revision: 's0', tracks } };
  getWritersRoomWork.mockImplementation(async () => current());
  saveWritersRoomDraft.mockImplementation(async (_id, body) => {
    calls.push('script');
    stored.body = body;
    stored.hash = next();
    return current();
  });
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...finishing }) => {
    calls.push('finishing');
    if (baseRevision !== stored.finishing.revision) throw refuse('Stale finishing');
    stored.finishing = { ...structuredClone(finishing), revision: next() };
    return structuredClone(stored.finishing);
  });
  buildFilmFollowShots.mockResolvedValue({ tracks: [] });
  saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks: saved }) => {
    stored.soundtrack = { revision: next(), tracks: structuredClone(saved) };
    return structuredClone(stored.soundtrack);
  });
  saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz: saved, baseRevision, baseContentHash }) => {
    calls.push('blocking');
    if (baseContentHash !== stored.hash || baseRevision !== stored.previz.revision) throw refuse('Stale blocking');
    const ids = stableFilmShotIds(filmScript(stored.body).scenes);
    // Blocking of a shot that left the script may stay as it is stored.
    const kept = (id) => JSON.stringify(saved.shots[id]) === JSON.stringify(stored.previz.shots[id]);
    if (Object.keys(saved.shots).some((id) => !ids.has(id) && !kept(id))) throw refuse('Blocking for a shot that is not saved');
    stored.previz = { ...structuredClone(saved), revision: next() };
    return structuredClone(stored.previz);
  });
}
/** Keeps the next script save open until the returned function is called, which answers it as the server does. */
function holdSave() {
  const answer = saveWritersRoomDraft.getMockImplementation();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  saveWritersRoomDraft.mockImplementationOnce(async (...args) => { await held; return answer(...args); });
  return () => act(async () => { release(); });
}
/** Makes `edit` while the server cannot be reached, so that the script stays unsaved. */
async function whileOffline(edit) {
  saveWritersRoomDraft.mockRejectedValueOnce(new Error('Offline'));
  await edit();
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save failed: Offline'));
  toast.error.mockClear();
  await settleFilm();
}
const openShot = async (options) => {
  serve(options);
  await openFilm(undefined, '/film/example/shot/pier');
};
const split = (id = 'pier', atSec = 2) => act(async () => { timeline.props.onSplitShot(id, atSec); });
const key = (init) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, ...init })); });
const undo = () => key();
const redo = () => key({ shiftKey: true });
const splitSaved = () => waitFor(() => expect(stored.body).toContain('[[SHOT pier-2 2s]]'));
const settled = async () => { await slotsSaved(); await settleFilm(); };

describe('Film split and its settings (#28318)', () => {
  beforeEach(() => { vi.spyOn(toast, 'error'); });
  afterEach(() => {
    const errors = [...toast.error.mock.calls];
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
    // Last, so that a failure here leaves nothing behind for the next test.
    expect(errors).toEqual([]);
  });

  it('saves a split by itself, and Undo and Redo move every effect with the script', async () => {
    await openShot({ shots: { pier: EFFECTS } });
    await split();
    await splitSaved();
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    const halves = structuredClone(stored.finishing.shots);
    expect(halves.pier).toEqual({ clipVolume: 0.5, transitionIn: 'glitch', glitches: [EFFECTS.glitches[0]] });
    expect(halves['pier-2']).toMatchObject({ transitionOut: 'fade', wipeOut: 'left', endFrame: 'end.png', cutEffect: EFFECTS.cutEffect, textEffect: { startSec: 0.5 }, clipStartSec: 2 });

    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: EFFECTS });

    await redo();
    await splitSaved();
    await settled();
    expect(stored.finishing.shots).toEqual(halves);
  });

  it('puts back the part of its take a reversed clip plays', async () => {
    const reversed = { reverse: true, clipStartSec: 1, speedFps: 24 };
    await openShot({ shots: { pier: reversed } });
    await split();
    await splitSaved();
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { ...reversed, clipStartSec: 5 }, 'pier-2': reversed });
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: reversed });
  });

  it('keeps a fade that another page set after the split', async () => {
    await openShot({ shots: { pier: EFFECTS } });
    await split();
    await splitSaved();
    await settled();
    const { shots } = stored.finishing;
    stored.finishing = { ...stored.finishing, revision: 'elsewhere', shots: { ...shots, pier: { ...shots.pier, transitionOut: 'flash' } } };
    await pushWorkChanged({ draftId: 'one', part: 'finishing' });
    await settled();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { ...EFFECTS, transitionOut: 'flash' } });
  });

  it('puts back the sound of a track that follows shots', async () => {
    const followShots = { pieces: [{ shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0 }] };
    await openShot({ tracks: [{ role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots }] });
    await split();
    await splitSaved();
    await settled();
    expect(stored.soundtrack.tracks[0].followShots.pieces.map((piece) => piece.shotId)).toEqual(['pier', 'pier-2']);
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.soundtrack.tracks[0].followShots).toEqual(followShots);
  });

  it('undoes a whole coverage plan with the clip start, speed and reverse of each shot', async () => {
    const shots = { pier: { speedFps: 12, reverse: true, clipStartSec: 1, transitionOut: 'fade' } };
    await openShot({ shots });
    // The plan leaves a retimed take out, so it gives the shot the clip of the other one.
    previewCoveragePlan.mockImplementation(async (input) => {
      const plan = planCoverage(input);
      const segments = plan.segments.map((segment) => (segment.startSec < 4 ? { ...segment, takeId: 'cabin:cabin.mp4', sourceInFrame: segment.startFrame } : segment));
      return { plan: { ...plan, segments }, check: PASSED };
    });
    checkCoveragePlan.mockResolvedValue(PASSED);
    fireEvent.click(screen.getByRole('tab', { name: /Plan coverage/ }));
    fireEvent.change(screen.getByLabelText('At (s)'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to timeline…' }));
    const apply = within(await screen.findByRole('group', { name: 'Apply plan' }));
    // A setting changed while the list of edits is open is the one the plan carries.
    await act(async () => { timeline.props.onEditShot('pier', { transitionOut: 'flash' }); });
    await settled();
    fireEvent.click(apply.getByRole('button', { name: /^Apply \d+ edit/ }));
    await splitSaved();
    await settled();
    const applied = structuredClone(stored.finishing.shots);
    expect(applied).toEqual({ 'pier-2': { transitionOut: 'flash', clipStartSec: 2 } });
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { ...shots.pier, transitionOut: 'flash' } });
    await redo();
    await splitSaved();
    await settled();
    expect(stored.finishing.shots).toEqual(applied);
  });

  describe('when its save failed, with what was typed before it', () => {
    const type = () => fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    const openTyped = async (options) => {
      serve(options);
      await openFilm(undefined, '/film/example/script/pier');
      type();
      await whileOffline(split);
      expect(stored.body).toBe(SCRIPT);
      expect(saveScriptButton()).toBeEnabled();
    };

    it('takes the settings back when the script is discarded', async () => {
      await openTyped({ shots: { pier: EFFECTS } });
      await waitFor(() => expect(stored.finishing.shots).toHaveProperty('pier-2'));
      await act(async () => { fireEvent.click(allDraftsLink()); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      await waitFor(() => expect(stored.finishing.shots).toEqual({ pier: EFFECTS }));
      expect(stored.body).toBe(SCRIPT);
    });

    it('takes the settings back when the saved text from elsewhere is loaded instead', async () => {
      await openTyped({ shots: { pier: EFFECTS } });
      await waitFor(() => expect(stored.finishing.shots).toHaveProperty('pier-2'));
      stored.body = SCRIPT.replace('A boat drifts.', 'A boat sinks.');
      stored.hash = 'elsewhere';
      await pushWorkChanged({ draftId: 'one', part: 'body' });
      const reload = await screen.findByRole('button', { name: 'Reload (discard mine)' });
      await waitFor(() => expect(reload).toBeEnabled());
      await act(async () => { fireEvent.click(reload); });
      await waitFor(() => expect(stored.finishing.shots).toEqual({ pier: EFFECTS }));
      await settled();
      expect(stored.body).toContain('A boat sinks.');
      expect(calls).not.toContain('script');
    });

    it('keeps the settings of a split once Save script saved it', async () => {
      await openTyped({ shots: { pier: EFFECTS } });
      saveScript();
      await splitSaved();
      await settled();
      fireEvent.change(await waitFor(() => editShot()), { target: { value: 'A boat turns.' } });
      const saves = calls.filter((call) => call === 'finishing').length;
      await act(async () => { fireEvent.click(allDraftsLink()); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(calls.filter((call) => call === 'finishing')).toHaveLength(saves);
      expect(stored.finishing.shots).toHaveProperty('pier-2');
    });
  });

  describe('3D blocking', () => {
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [], camera: [
      { at: 0, position: [0, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }, { at: 1, position: [8, 2, 9], target: [0, 1, 0], focalLengthMm: 50 },
    ] };
    const previz = { revision: 'p0', cast: [], shots: { pier: shot } };
    const halves = splitFilmPrevizShot(previz, 'pier', 'pier-2', 0.5).shots;

    it('splits after the script is saved, and Undo and Redo follow the script', async () => {
      await openShot({ previz });
      await split();
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
      expect(calls.filter((call) => call !== 'finishing')).toEqual(['script', 'blocking']);

      await undo();
      await waitFor(() => expect(stored.previz.shots).toEqual({ pier: shot }));
      await settled();
      expect(stored.body).toBe(SCRIPT);

      await redo();
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
    });

    it('leaves the blocking alone when a split whose save failed is undone', async () => {
      serve({ previz });
      await openFilm(undefined, '/film/example/script/pier');
      fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
      await whileOffline(split);
      await undo();
      await waitFor(() => expect(stored.body).toContain('A boat sails.'));
      await settled();
      expect(stored.body).not.toContain('pier-2');
      expect(saveWritersRoomPreviz).not.toHaveBeenCalled();
    });

    it('waits for the script saves of both splits when the second half is split during the first save', async () => {
      await openShot({ previz });
      const finish = holdSave();
      await split();
      await split('pier-2', 3);
      await finish();
      const thirds = splitFilmPrevizShot({ shots: halves }, 'pier-2', 'pier-2-2', 0.5).shots;
      await waitFor(() => expect(Object.keys(stored.previz.shots)).toHaveLength(3));
      await settled();
      expect(Object.values(stored.previz.shots)).toEqual(expect.arrayContaining(Object.values(thirds)));
      expect(calls.filter((call) => call !== 'finishing')).toEqual(['script', 'script', 'blocking']);
    });

    it('splits the blocking of a split undone and made again during an earlier save', async () => {
      await openShot({ previz });
      const finish = holdSave();
      await split();
      await split('pier-2', 3);
      await undo();
      await redo();
      await finish();
      await waitFor(() => expect(stored.body).toContain('pier-2-2'));
      await settled();
      expect(stored.previz.shots).toEqual(splitFilmPrevizShot({ shots: halves }, 'pier-2', 'pier-2-2', 0.5).shots);
    });

    it('puts the blocking back when another choice is made while the undo of its split saves', async () => {
      await openShot({ previz });
      await split();
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
      const finish = holdSave();
      await undo();
      await split('cabin', 6);
      await finish();
      await waitFor(() => expect(stored.previz.shots).toEqual({ pier: shot }));
      await settled();
      expect(stored.body).toContain('cabin-2');
    });

    it('cuts at the time of the split that replaced an undone one', async () => {
      await openShot({ previz });
      const finish = holdSave();
      await split('pier', 2);
      await undo();
      await split('pier', 1);
      await finish();
      await waitFor(() => expect(stored.previz.shots).toEqual(splitFilmPrevizShot(previz, 'pier', 'pier-2', 0.25).shots));
      await settled();
      await undo();
      await waitFor(() => expect(stored.previz.shots).toEqual({ pier: shot }));
      await settled();
    });

    it('shortens the first half again on Redo when the second half was blocked by hand', async () => {
      await openShot({ previz });
      await split();
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
      const byHand = { ...halves['pier-2'], camera: [shot.camera[0]] };
      stored.previz = { ...stored.previz, revision: 'by-hand', shots: { ...halves, 'pier-2': byHand } };
      await pushWorkChanged({ draftId: 'one', part: 'previz' });
      await settled();
      await undo();
      await waitFor(() => expect(stored.body).toBe(SCRIPT));
      await settled();
      await redo();
      await splitSaved();
      await settled();
      expect(stored.previz.shots).toEqual({ pier: halves.pier, 'pier-2': byHand });
    });

    it('keeps the blocking whole when the split fails to save, and splits it with the next save', async () => {
      await openShot({ previz });
      saveWritersRoomDraft.mockRejectedValueOnce(new Error('Disk full'));
      await split();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save failed: Disk full'));
      toast.error.mockClear();
      await settleFilm();
      expect(saveWritersRoomPreviz).not.toHaveBeenCalled();
      saveScript();
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
    });

    it('follows the text into the new version that keeps it', async () => {
      serve({ previz });
      await openFilm(undefined, '/film/example/script/pier');
      fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
      await whileOffline(split);
      stored.body = SCRIPT.replace('A boat drifts.', 'A boat sinks.');
      stored.hash = 'elsewhere';
      await pushWorkChanged({ draftId: 'one', part: 'body' });
      snapshotWritersRoomDraft.mockImplementation(async () => { stored.id = 'two'; return current(); });
      const compare = await screen.findByRole('button', { name: 'Compare' });
      await waitFor(() => expect(compare).toBeEnabled());
      await act(async () => { fireEvent.click(compare); });
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Keep both: save mine as a new version' })); });
      await waitFor(() => expect(stored.previz.shots).toEqual(halves));
      await settled();
      expect(saveWritersRoomPreviz.mock.calls.map(([, draftId]) => draftId)).toEqual(['two']);
      expect(stored.body).toContain('A boat sails.');
    });
  });

  it('keeps the settings of a split the server saved although its answer was lost', async () => {
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [] };
    const previz = { revision: 'p0', cast: [], shots: { pier: shot } };
    serve({ shots: { pier: EFFECTS }, previz });
    await openFilm(undefined, '/film/example/script/pier');
    saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => {
      stored.body = body;
      stored.hash = 'lost';
      throw new Error('Connection lost');
    });
    getWritersRoomWork.mockRejectedValueOnce(new Error('Connection lost')); // The page cannot check what was stored.
    await split();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save failed: Connection lost'));
    toast.error.mockClear();
    await settleFilm();
    const halves = structuredClone(stored.finishing.shots);
    expect(halves).toHaveProperty('pier-2');
    fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    const reload = await screen.findByRole('button', { name: 'Reload (discard mine)' });
    await waitFor(() => expect(reload).toBeEnabled());
    await act(async () => { fireEvent.click(reload); });
    await waitFor(() => expect(stored.previz.shots).toHaveProperty('pier-2'));
    await settled();
    expect(stored.finishing.shots).toEqual(halves);
    expect(stored.body).toContain('A boat drifts.');
  });
});

// A merge joins what a split divided, so the two halves merged again give the shot it was.
describe('Film merge and its settings (#28322)', () => {
  beforeEach(() => { vi.spyOn(toast, 'error'); });
  afterEach(() => {
    const errors = [...toast.error.mock.calls];
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing]) mock.mockReset();
    expect(errors).toEqual([]);
  });

  const ORIGINAL = { ...EFFECTS, clipStartSec: 1 };
  const merge = (side) => act(async () => { timeline.props.shotActions.find((action) => action.id === `merge-${side}`).onSelect(); });
  const openSecondShot = (id) => act(async () => {
    timeline.props.onNavigateShot(filmScript(stored.body).scenes.find((scene) => scene.sceneId === id));
  });
  const merged = (id) => waitFor(() => expect(stored.body).toContain(`[[SHOT ${id} 4s`));

  it.each([
    ['first', 'pier', 'next', {}], ['second', 'pier-2', 'previous', {}],
    ['first of a reversed clip', 'pier', 'next', { reverse: true, speedFps: 24 }], ['second of a reversed clip', 'pier-2', 'previous', { reverse: true }],
    ['second of a fast clip', 'pier-2', 'previous', { speedFps: 24, keptStart: 'seen' }],
  ])('gives the old shot back when a split is merged keeping the %s half', async (_name, kept, side, extra) => {
    const original = { ...ORIGINAL, ...extra };
    await openShot({ shots: { pier: original } });
    await split();
    await splitSaved();
    await settled();
    if (kept === 'pier-2') await openSecondShot(kept);
    const halves = structuredClone(stored.finishing.shots);
    await merge(side);
    await merged(kept);
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    expect(stored.finishing.shots[kept]).toEqual(original);

    await undo();
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier-2 2s'));
    await settled();
    expect(stored.finishing.shots).toEqual(halves);

    await redo();
    await merged(kept);
    await settled();
    expect(stored.finishing.shots[kept]).toEqual(original);
  });

  it('moves the kept text and glitches past the other shot, and takes the way out of the later one', async () => {
    const pier = { transitionIn: 'glitch', transitionOut: 'flash' };
    const cabin = { transitionOut: 'fade', clipStartSec: 5, glitches: [{ atSec: 1, style: 'glitch' }], textEffect: { ...text, startSec: 1.5 } };
    // Only shots of one scene merge.
    const oneScene = SCRIPT.replace('INT. CABIN - DAY\n\n', '');
    serve({ shots: { pier, cabin } });
    stored.body = oneScene;
    await openFilm(undefined, '/film/example/shot/pier');
    await openSecondShot('cabin');
    await merge('previous');
    await waitFor(() => expect(stored.body).toContain('[[SHOT cabin 10s'));
    await settled();
    expect(stored.finishing.shots.cabin).toEqual({
      transitionIn: 'glitch', transitionOut: 'fade', clipStartSec: 1, glitches: [{ atSec: 5, style: 'glitch' }], textEffect: { ...text, startSec: 5.5 },
    });
    await undo();
    await waitFor(() => expect(stored.body).toBe(oneScene));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier, cabin });
  });

  it('says how far an untrimmed clip moves and how many glitches went', async () => {
    vi.spyOn(toast, 'success');
    const oneScene = SCRIPT.replace('INT. CABIN - DAY\n\n', '');
    const glitches = (count) => Array.from({ length: count }, (_item, atSec) => ({ atSec: atSec / 4, style: 'glitch' }));
    serve({ shots: { pier: { glitches: glitches(3) }, cabin: { glitches: glitches(8) } } });
    stored.body = oneScene;
    await openFilm(undefined, '/film/example/shot/pier');
    await openSecondShot('cabin');
    await merge('previous');
    await waitFor(() => expect(stored.body).toContain('[[SHOT cabin 10s'));
    await settled();
    expect(toast.success).toHaveBeenCalledWith('Shot pier merged into cabin. Its clip has no more footage, so it now plays 4 s earlier. Glitches left out: 3, because a shot holds 8.');
  });

  it('gives the old shot back when the merge is made while the split still saves', async () => {
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [] };
    await openShot({ shots: { pier: ORIGINAL }, previz: { revision: 'p0', cast: [], shots: { pier: shot } } });
    const finish = holdSave();
    await split();
    await merge('next');
    await finish();
    await merged('pier');
    await settled();
    expect(stored.body).not.toContain('pier-2');
    expect(stored.finishing.shots.pier).toEqual(ORIGINAL);
    expect(stored.previz.shots).toEqual({ pier: shot });
  });
});

describe('Film cut move and its settings (#28326)', () => {
  // Shot `cabin` runs from 4 s with a clip start of 2 s, a caption 1.5 s in and a glitch 2 s in.
  const LATER = { clipStartSec: 2, textEffect: { ...text, startSec: 1.5 }, glitches: [{ atSec: 2, style: 'glitch' }] };
  const moved = (clipStartSec, textAt, glitchAt) => ({ clipStartSec, textEffect: { ...LATER.textEffect, startSec: textAt }, glitches: [{ atSec: glitchAt, style: 'glitch' }] });
  const moveCut = (t) => act(async () => { timeline.props.onMoveCut('pier', 'end', t); });

  beforeEach(() => { vi.spyOn(toast, 'error'); vi.spyOn(toast, 'warning'); });
  afterEach(() => {
    const errors = [...toast.error.mock.calls];
    cleanup();
    vi.restoreAllMocks();
    getVideoHistoryByIds.mockImplementation(async () => []);
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
    expect(errors).toEqual([]);
  });

  it('saves a moved cut by itself and keeps the later picture, caption and glitch in film time through Undo and Redo', async () => {
    await openShot({ shots: { cabin: LATER } });
    await moveCut(3);
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    expect(stored.body).toContain('[[SHOT cabin 7s');
    expect(stored.finishing.shots).toEqual({ cabin: moved(1, 2.5, 3) });

    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ cabin: LATER });

    await redo();
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
    await settled();
    expect(stored.finishing.shots).toEqual({ cabin: moved(1, 2.5, 3) });
  });

  it('undoes one move at a time when the cut moves again during the first save', async () => {
    await openShot({ shots: { cabin: LATER } });
    const finish = holdSave();
    await moveCut(5);
    await moveCut(5.5);
    await finish();
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier 5.5s'));
    await settled();
    // The caption was due when the shot now starts, so it keeps no start time of its own.
    const { startSec: _startSec, ...untimed } = LATER.textEffect;
    expect(stored.finishing.shots).toEqual({ cabin: { clipStartSec: 3.5, textEffect: untimed, glitches: [{ atSec: 0.5, style: 'glitch' }] } });

    await undo();
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier 5s'));
    await settled();
    expect(stored.finishing.shots).toEqual({ cabin: moved(3, 0.5, 1) });
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ cabin: LATER });
  });

  it('takes the clip start back when a move whose save failed is discarded', async () => {
    serve({ shots: { cabin: LATER } });
    await openFilm(undefined, '/film/example/script/pier');
    fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    await whileOffline(() => moveCut(3));
    await waitFor(() => expect(stored.finishing.shots).toEqual({ cabin: moved(1, 2.5, 3) }));
    expect(stored.body).toBe(SCRIPT);
    await act(async () => { fireEvent.click(allDraftsLink()); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    await waitFor(() => expect(stored.finishing.shots).toEqual({ cabin: LATER }));
  });

  it('keeps the halves of a split zoom one move, and Undo puts both back (#28325)', async () => {
    const push = { fit: 'crop', x: 50, y: 50, to: { x: 30, y: 50, zoom: 1.5 } };
    const [pier, cabin] = splitFraming(push, 0.4);
    await openShot({ shots: { pier: { framing: pier }, cabin: { framing: cabin } } });
    await moveCut(2);
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier 2s'));
    await settled();
    const { shots } = stored.finishing;
    for (const sec of [0, 1, 2]) expect(framingAt(shots.pier.framing, sec / 2).zoom).toBeCloseTo(framingAt(push, sec / 10).zoom, 5);
    for (const sec of [2, 5, 10]) expect(framingAt(shots.cabin.framing, (sec - 2) / 8).zoom).toBeCloseTo(framingAt(push, sec / 10).zoom, 5);

    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { framing: pier }, cabin: { framing: cabin } });
  });

  it('moves a reversed clip before the cut with its end, and Undo takes it back', async () => {
    const reversed = { reverse: true, clipStartSec: 2 };
    await openShot({ shots: { pier: reversed, cabin: LATER } });
    await moveCut(3);
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { ...reversed, clipStartSec: 3 }, cabin: moved(1, 2.5, 3) });
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: reversed, cabin: LATER });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each([
    ['a clip with nothing earlier to show', {}, 3, "Shot cabin's clip could not keep its place, so its picture moved with the cut."],
    ['text that ends before the cut', { clipStartSec: 2, textEffect: { ...text, startSec: 0.5, endSec: 0.8 } }, 5, "Shot cabin's text ended before the cut and is now hidden."],
    ['a glitch that falls before the cut', { clipStartSec: 2, glitches: [{ atSec: 0.2, style: 'glitch' }] }, 5, 'Shot cabin lost a glitch that fell before the cut.'],
  ])('says what a moved cut could not keep: %s', async (_name, cabin, t, message) => {
    await openShot({ shots: { cabin } });
    await moveCut(t);
    await settled();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(`${message} Undo brings it back.`);
  });

  describe('with a sound cue placed at the later shot (#28563)', () => {
    // Shot `cabin` starts at 4 s, so the bell is heard at 4.5 s.
    const bell = { id: 'bell', role: 'effects', filename: 'bell.wav', label: 'Bell', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    const PIER = (offsetSec) => ({ anchorShotId: 'pier', offsetSec, anchorAtSec: 0 });
    const CABIN = (offsetSec, anchorAtSec) => ({ anchorShotId: 'cabin', offsetSec, anchorAtSec });
    const placed = (anchorShotId, offsetSec, anchorAtSec) => ({ ...bell, anchorShotId, offsetSec, anchorAtSec });
    const heard = () => resolveSoundtrackCues(filmScript(stored.body), stored.soundtrack.tracks).map((track) => track.startSec);
    const changeSound = async (edit) => {
      stored.soundtrack = { revision: 'by-hand', tracks: edit(stored.soundtrack.tracks) };
      await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
      await settled();
    };
    const nudge = (offsetSec) => changeSound((tracks) => tracks.map((track) => ({ ...track, offsetSec })));
    const moveTo = async (t) => {
      await moveCut(t);
      await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${t}s`));
      await settled();
    };
    const undone = async () => { await undo(); await waitFor(() => expect(stored.body).toBe(SCRIPT)); await settled(); };
    const redone = async (t) => { await redo(); await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${t}s`)); await settled(); };

    it.each([
      ['earlier', 3, placed('cabin', 1.5, 3)],
      ['later, past the cue', 5, placed('pier', 4.5, 0)],
    ])('keeps its film second when the cut moves %s, through Undo and Redo', async (_name, t, moved) => {
      await openShot({ shots: { cabin: LATER }, tracks: [bell] });
      await moveTo(t);
      expect(stored.soundtrack.tracks).toEqual([moved]);
      await undone();
      expect(stored.soundtrack.tracks).toEqual([bell]);
      await redone(t);
      expect(stored.soundtrack.tracks).toEqual([moved]);
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it.each([
      ['in the later shot', 3, 2.5, placed('cabin', 1.5, 4)],
      // The later shot starts at 4 s again, so the shot before it holds a cue at 3.25 s.
      ['before the start that Undo gives the later shot', 3, 0.25, placed('pier', 3.25, 0)],
      ['in the shot that took it over', 5, 5.5, placed('cabin', 1.5, 4)],
      ['early in the shot that took it over', 5, 2, placed('pier', 2, 0)],
    ])('keeps the film second it was nudged to %s, and Redo gives the same sound back', async (_name, t, offsetSec, after) => {
      await openShot({ tracks: [bell] });
      await moveTo(t);
      await nudge(offsetSec);
      const before = structuredClone(stored.soundtrack.tracks);
      const at = heard();
      await undone();
      expect(stored.soundtrack.tracks).toEqual([after]);
      expect(heard()).toEqual(at);
      await redone(t);
      expect(stored.soundtrack.tracks).toEqual(before);
    });

    it.each([
      // The cut before `cabin` moves, or all of `cabin` does.
      ['Keep film length', 1.5],
      ['Change film length', 0.5],
    ])('follows Shot length with %s', async (scope, offsetSec) => {
      await openShot({ tracks: [bell] });
      fireEvent.click(screen.getByRole('button', { name: scope }));
      const length = screen.getByLabelText('Shot length', { selector: 'input' });
      fireEvent.change(length, { target: { value: '3' } });
      await act(async () => { fireEvent.keyDown(length, { key: 'Enter' }); fireEvent.blur(length); });
      await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
      await settled();
      expect(stored.soundtrack.tracks[0]).toMatchObject({ anchorShotId: 'cabin', offsetSec });
      await undone();
      expect(stored.soundtrack.tracks[0]).toMatchObject({ anchorShotId: 'cabin', offsetSec: 0.5 });
      expect(heard()).toEqual([4.5]);
    });

    it('keeps a cue added after the move at its film second, and one nudged between Undo and Redo', async () => {
      await openShot({ tracks: [bell] });
      await moveTo(3);
      await changeSound((tracks) => [...tracks, { ...bell, id: 'gull', offsetSec: 2, anchorAtSec: 3 }]);
      expect(heard()).toEqual([4.5, 5]);
      await undone();
      expect(heard()).toEqual([4.5, 5]);
      await changeSound((tracks) => tracks.map((track) => (track.id === 'gull' ? { ...track, offsetSec: 2.2 } : track)));
      await redone(3);
      expect(heard()).toEqual([4.5, 6.2]);
      await undone();
      expect(heard()).toEqual([4.5, 6.2]);
    });

    it('puts a recording back under its shot, with the same subtitles, when the cut moves past it and back by hand (#28737)', async () => {
      const read = (id, place) => ({ ...bell, id, role: 'voiceover', durationSec: 1, ...place });
      const tracks = [read('me', PIER(1)), read('captain', {})];
      const subtitles = () => filmSubtitles(filmScript(stored.body).scenes, { tracks: stored.soundtrack.tracks, voices: {} }).text;
      await openShot({ tracks });
      const before = subtitles();
      expect(before).toMatch(/00:00:01,000 --> 00:00:02,000\nMy return\.\n\n2\n00:00:04,500 --> 00:00:05,500\nCome in\./);
      await moveTo(5);
      expect(stored.soundtrack.tracks).toEqual([tracks[0], { ...tracks[1], ...PIER(4.5) }]);
      await moveTo(4);
      expect([stored.body, stored.soundtrack.tracks, subtitles()]).toEqual([SCRIPT, tracks, before]);
    });

    it.each([
      ['in the shot before the cut', 3.25, 3, CABIN(0.25, 3)],
      // Shot `pier` ends at 4 s. A cue placed at it for later keeps it, also when the cut moves past the cue and Undo moves the cut back.
      ['after the end of its shot', 6, 3, PIER(6)],
      ['just after the end of its shot, with the cut moved past it', 4.6, 5, PIER(4.6)],
    ])('gives the exact shot and offset back with one Undo, and the move again with Redo, for a cue %s (#28737)', async (_name, offsetSec, t, after) => {
      const gull = { ...bell, ...PIER(offsetSec) };
      await openShot({ tracks: [gull] });
      await moveTo(t);
      expect(stored.soundtrack.tracks).toEqual([{ ...bell, ...after }]);
      await undone();
      expect(stored.soundtrack.tracks).toEqual([gull]);
      await redone(t);
      expect(stored.soundtrack.tracks).toEqual([{ ...bell, ...after }]);
      await undone();
      expect(stored.soundtrack.tracks).toEqual([gull]);
    });

    it.each([
      // The cue went to `cabin` with the cut at 3 s. At 6 s it is in `cabin` before and after Undo.
      ['the cut passed', 3.25, 3, CABIN(3, 3), CABIN(2, 4)],
      // At 4.5 s it is in `pier` while the cut is at 5 s, and in `cabin` after Undo.
      ['the cut did not pass', 1, 5, PIER(4.5), CABIN(0.5, 4)],
    ])('lists a cue that %s, and that was given another time since, under the shot that plays then after Undo (#28737)', async (_name, offsetSec, t, since, after) => {
      await openShot({ tracks: [{ ...bell, ...PIER(offsetSec) }] });
      await moveTo(t);
      await nudge(since.offsetSec);
      const before = structuredClone(stored.soundtrack.tracks);
      expect(before).toEqual([{ ...bell, ...since }]);
      await undone();
      expect(stored.soundtrack.tracks).toEqual([{ ...bell, ...after }]);
      await redone(t);
      expect(stored.soundtrack.tracks).toEqual(before);
    });

    it('keeps the shot of a cue added after the end of that shot when Undo moves the cut past it and Redo moves it back (#28737)', async () => {
      await openShot({ tracks: [bell] });
      await moveTo(3);
      await changeSound((tracks) => [...tracks, { ...bell, id: 'gull', ...PIER(3.5) }]);
      const before = structuredClone(stored.soundtrack.tracks);
      await undone();
      expect(stored.soundtrack.tracks).toEqual([bell, before[1]]);
      await redone(3);
      expect(stored.soundtrack.tracks).toEqual(before);
    });
  });

  describe('with a caption or glitch changed after the move (#28565)', () => {
    const changeShots = async (edit) => {
      stored.finishing = { ...stored.finishing, shots: edit(structuredClone(stored.finishing.shots)), revision: 'by-hand' };
      await pushWorkChanged({ draftId: 'one', part: 'finishing' });
      await settled();
    };
    const changeCabin = (edit) => changeShots((shots) => ({ ...shots, cabin: edit(shots.cabin) }));
    const moveTo = async (t) => {
      await moveCut(t);
      await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${t}s`));
      await settled();
    };
    const undone = async () => { await undo(); await waitFor(() => expect(stored.body).toBe(SCRIPT)); await settled(); };
    const redone = async (t) => { await redo(); await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${t}s`)); await settled(); };
    const flash = { atSec: 4, style: 'flash' };

    // LATER is caption and glitch at the cut of 4 s; `moved` is the same with the cut at 3 s.
    it.each([
      ['new words', (shot) => ({ ...shot, textEffect: { ...shot.textEffect, text: 'Inside' } }), { ...LATER, textEffect: { ...LATER.textEffect, text: 'Inside' } }],
      ['another start', (shot) => ({ ...shot, textEffect: { ...shot.textEffect, startSec: 4 } }), { ...LATER, textEffect: { ...LATER.textEffect, startSec: 3 } }],
      ['a stronger glitch', (shot) => ({ ...shot, glitches: shot.glitches.map((glitch) => ({ ...glitch, strength: 2 })) }), { ...LATER, glitches: LATER.glitches.map((glitch) => ({ ...glitch, strength: 2 })) }],
      ['an added glitch', (shot) => ({ ...shot, glitches: [...shot.glitches, flash] }), { ...LATER, glitches: [...LATER.glitches, { ...flash, atSec: 3 }] }],
      ['a removed glitch', ({ glitches: _glitches, ...shot }) => shot, { ...LATER, glitches: undefined }],
    ])('gives back the times but keeps %s, and Redo gives the same settings', async (_name, change, after) => {
      await openShot({ shots: { cabin: LATER } });
      await moveTo(3);
      await changeCabin(change);
      const before = structuredClone(stored.finishing.shots);
      await undone();
      expect(stored.finishing.shots).toEqual({ cabin: JSON.parse(JSON.stringify(after)) });
      await redone(3);
      expect(stored.finishing.shots).toEqual(before);
      await undone();
      expect(stored.finishing.shots).toEqual({ cabin: JSON.parse(JSON.stringify(after)) });
    });

    it('keeps a change made between Undo and Redo at its film time', async () => {
      await openShot({ shots: { cabin: LATER } });
      await moveTo(3);
      await undone();
      await changeCabin((shot) => ({ ...shot, textEffect: { ...shot.textEffect, text: 'Inside' } }));
      await redone(3);
      expect(stored.finishing.shots).toEqual({ cabin: { ...moved(1, 2.5, 3), textEffect: { ...moved(1, 2.5, 3).textEffect, text: 'Inside' } } });
    });
  });

  describe('with 3D blocking (#28669)', () => {
    const key = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'walk' });
    const lens = (at, x) => ({ at, position: [x, 2, 9], target: [0, 1, 0], focalLengthMm: 50 });
    const blocked = (keys, camera) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'ana', keys }], camera });
    // Shot `cabin` runs from 4 s to 10 s. Ana and the camera reach x = 2 at 6 s and x = 6 at 10 s.
    const shots = {
      pier: blocked([key(0, 0), key(1, 4)], [lens(0, 0)]),
      cabin: blocked([key(0, 0), key(0.333, 2), key(1, 6)], [lens(0, 0), lens(0.333, 2), lens(1, 6)]),
    };
    const previz = { revision: 'p0', cast: [{ id: 'ana', name: 'Ana' }], shots };
    const scene = (id) => filmScript(stored.body).scenes.find(({ sceneId }) => sceneId === id);
    /** Where Ana and the camera of the saved blocking are at film second `sec`. */
    const at = (id, sec) => {
      const { startSec, endSec } = scene(id);
      const fraction = (sec - startSec) / (endSec - startSec);
      return [sampleFilmBlocking(stored.previz.shots[id].blocking[0], fraction), sampleFilmCamera(stored.previz.shots[id], fraction)].map(({ position }) => position[0]);
    };
    const close = (...values) => values.map((value) => expect.closeTo(value, 1));
    const undone = async () => { await undo(); await waitFor(() => expect(stored.body).toBe(SCRIPT)); await settled(); };
    const changeLength = async (scope, seconds) => {
      fireEvent.click(screen.getByRole('button', { name: scope }));
      const length = screen.getByLabelText('Shot length', { selector: 'input' });
      fireEvent.change(length, { target: { value: String(seconds) } });
      await act(async () => { fireEvent.keyDown(length, { key: 'Enter' }); fireEvent.blur(length); });
      await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${seconds}s`));
      await settled();
    };

    it.each([['earlier', 3], ['later', 5]])('keeps every mark at its film time when the cut moves %s, through Undo and Redo', async (_name, t) => {
      await openShot({ previz });
      await moveCut(t);
      await waitFor(() => expect(stored.previz.shots).not.toEqual(shots));
      await settled();
      expect(at('cabin', 6)).toEqual(close(2, 2));
      expect(at('cabin', 8)).toEqual(close(4, 4));
      expect(at('pier', Math.min(t, 4))[0]).toBeCloseTo(Math.min(t, 4), 1);
      const moved = structuredClone(stored.previz.shots);

      await undone();
      expect(stored.previz.shots).toEqual(shots);
      await redo();
      await waitFor(() => expect(stored.previz.shots).toEqual(moved));
      await settled();
      await undone();
      expect(stored.previz.shots).toEqual(shots);
    });

    it('keeps the marks when the cut moves twice during one save, and undoes one move at a time', async () => {
      await openShot({ previz });
      const finish = holdSave();
      await moveCut(3);
      await moveCut(5);
      await finish();
      await waitFor(() => expect(stored.body).toContain('[[SHOT pier 5s'));
      await settled();
      expect(at('cabin', 6)).toEqual(close(2, 2));
      await undo();
      await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
      await settled();
      expect(at('cabin', 6)).toEqual(close(2, 2));
      await undone();
      expect(stored.previz.shots).toEqual(shots);
    });

    it.each(['Keep film length', 'Change film length'])('follows Shot length with %s', async (scope) => {
      await openShot({ previz });
      await changeLength(scope, 3);
      // Ana was at x = 3 at 3 s, where the shot now ends.
      expect(at('pier', 3)[0]).toBe(3);
      if (scope === 'Keep film length') expect(at('cabin', 6)).toEqual(close(2, 2));
      else expect(stored.previz.shots.cabin).toEqual(shots.cabin);
      await undone();
      expect(stored.previz.shots).toEqual(shots);
    });
  });

  describe('by Apply coverage plan (#28564)', () => {
    const bell = { id: 'bell', role: 'effects', filename: 'bell.wav', label: 'Bell', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    /** Plans and applies what `change(plan, input)` makes of the suggested plan. */
    const apply = async (change, { glanceAt, saved = '[[SHOT pier 3s' } = {}) => {
      previewCoveragePlan.mockImplementation(async (input) => ({ plan: change(planCoverage(input), input), check: PASSED }));
      checkCoveragePlan.mockResolvedValue(PASSED);
      fireEvent.click(screen.getByRole('tab', { name: /Plan coverage/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Whole film' }));
      if (glanceAt) {
        fireEvent.change(screen.getByLabelText('At (s)'), { target: { value: String(glanceAt) } });
        fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Apply to timeline…' }));
      fireEvent.click(within(await screen.findByRole('group', { name: 'Apply plan' })).getByRole('button', { name: /^Apply \d+ edit/ }));
      await waitFor(() => expect(stored.body).toContain(saved));
      await settled();
    };
    // The cut at 4 s goes to 3 s, and `cabin` plays the clip `takeId`, or none for missing coverage.
    const cutEarlier = (takeId) => (plan, input) => setCoverageTake(moveCoverageCut(plan, input, 1, -24), input, 1, takeId);
    const undone = async () => { await undo(); await waitFor(() => expect(stored.body).toBe(SCRIPT)); await settled(); };

    it.each([
      ['the clip, when the plan has none for the shot', null, LATER, moved(1, 2.5, 3)],
      ['the clip start of the plan, when it gives one', 'pier:test.mp4', LATER, moved(3, 2.5, 3)],
      ['the clip start of the plan, for a clip with nothing earlier to show', 'pier:test.mp4', {}, { clipStartSec: 3 }],
    ])('keeps the caption, glitch and cue in film time and %s, in one undo step', async (_name, takeId, cabin, after) => {
      await openShot({ shots: { cabin }, tracks: [bell] });
      await apply(cutEarlier(takeId));
      expect(stored.finishing.shots).toEqual({ cabin: after });
      expect(stored.soundtrack.tracks).toEqual([{ ...bell, offsetSec: 1.5, anchorAtSec: 3 }]);
      expect(toast.warning).not.toHaveBeenCalled();

      await undone();
      expect(stored.finishing.shots).toEqual(cabin.clipStartSec ? { cabin } : {});
      expect(stored.soundtrack.tracks).toEqual([bell]);

      await redo();
      await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
      await settled();
      expect(stored.finishing.shots).toEqual({ cabin: after });
      expect(stored.soundtrack.tracks).toEqual([{ ...bell, offsetSec: 1.5, anchorAtSec: 3 }]);
    });

    it('plays a followed sound at its film time when the plan also splits the shot after the moved cut', async () => {
      const piece = (shotId, inSec, durationSec, clipStartSec, take) => ({ shotId, inSec, durationSec, clipStartSec, take });
      const sea = { role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots: { pieces: [piece('pier', 0, 4, 0, 'test.mp4'), piece('cabin', 4, 6, 2, 'cabin.mp4')] } };
      await openShot({ shots: { cabin: LATER }, tracks: [sea, bell] });
      const heard = () => followShotsLayout(filmScript(stored.body), stored.finishing, stored.soundtrack.tracks[0].followShots).parts;
      await apply((plan, input) => moveCoverageCut(plan, input, 1, 24), { glanceAt: 7, saved: '[[SHOT cabin-2 3s' });
      expect(filmScript(stored.body).scenes.map((shot) => [shot.sceneId, shot.startSec])).toEqual([['pier', 0], ['cabin', 5], ['cabin-2', 7]]);
      // `pier` has no more of this sound after 4 s, and everything from the cut on plays where it did.
      expect(heard()).toEqual([{ atSec: 0, inSec: 0, durationSec: 4 }, { atSec: 5, inSec: 5, durationSec: 5 }]);
      expect(stored.finishing.shots).toMatchObject({ cabin: { clipStartSec: 3, glitches: [{ atSec: 1 }] }, 'cabin-2': { clipStartSec: 5 } });
      expect(stored.soundtrack.tracks[1]).toEqual({ ...bell, anchorShotId: 'pier', offsetSec: 4.5, anchorAtSec: 0 });
      await undone();
      expect(stored.soundtrack.tracks).toEqual([sea, bell]);
      expect(stored.finishing.shots).toEqual({ cabin: LATER });
    });

    it('moves the 3D camera keys with the cut before it splits them, in one undo step (#28669)', async () => {
      // The camera of `cabin` is at x = 0 at 4 s and at x = 6 at 10 s.
      const camera = [0, 1].map((at) => ({ at, position: [at * 6, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }));
      const shots = { cabin: { set: { kind: 'builtin', id: 'floor' }, blocking: [], camera } };
      await openShot({ shots: { cabin: LATER }, previz: { revision: 'p0', cast: [], shots } });
      await apply((plan, input) => moveCoverageCut(plan, input, 1, 24), { glanceAt: 7, saved: '[[SHOT cabin-2 3s' });
      await waitFor(() => expect(stored.previz.shots).toHaveProperty('cabin-2'));
      const keys = Object.fromEntries(Object.entries(stored.previz.shots).map(([id, shot]) => [id, shot.camera.map(({ at, position }) => [at, position[0]])]));
      // `cabin` now runs from 5 s to 7 s, and `cabin-2` from 7 s.
      expect(keys).toEqual({ cabin: [[0, 1], [1, expect.closeTo(3, 2)]], 'cabin-2': [[0, expect.closeTo(3, 2)], [1, 6]] });
      await undone();
      await waitFor(() => expect(stored.previz.shots).toEqual(shots));
    });
  });

  it('starts a held clip early enough to leave a frame to hold', async () => {
    getVideoHistoryByIds.mockImplementation(async (ids) => ids.map((id) => ({ id, filename: `${id}.mp4`, durationSec: 3 })));
    await openShot({ shots: { cabin: { holdLastFrame: true } } });
    await waitFor(() => expect(getVideoHistoryByIds).toHaveBeenCalled());
    await settleFilm();
    await moveCut(7);
    await settled();
    expect(stored.finishing.shots.cabin).toEqual({ holdLastFrame: true, clipStartSec: 2.949 });
  });
});
