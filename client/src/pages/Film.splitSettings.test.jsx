// A split changes the script, which can wait for Save, and the shot's saved settings. These suites follow both halves through
// Undo, Redo, a discard and the saved blocking, against a stand-in for the server's stored draft.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { mockApi } from '../test/mockApi.js';
import { allDraftsLink, draft, editShot, openFilm, pushWorkChanged, slotsSaved, saveScript, saveScriptButton, settleFilm } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { checkCoveragePlan, previewCoveragePlan } from '../services/apiPlanCoverage.js';
import { filmScript, stableFilmShotIds } from '../lib/filmScript.js';
import { planCoverage } from '../../../server/lib/video/coveragePlan.js';
import { splitFilmPrevizShot } from '../../../server/lib/film/filmPreviz.js';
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

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: 'one',
  drafts: [{ id: 'one', contentHash: stored.hash, finishing: stored.finishing, previz: stored.previz, soundtrack: stored.soundtrack }] });
const refuse = (message) => Object.assign(new Error(message), { status: 409 });

/** The server's stored draft: it keeps what each save sends, and refuses stale slots and blocking for unsaved shots. */
function serve({ shots = {}, previz, tracks } = {}) {
  revision = 0;
  calls.length = 0;
  const next = () => `r${++revision}`;
  stored = { body: SCRIPT, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots }, previz, soundtrack: tracks && { revision: 's0', tracks } };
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
    if (Object.keys(saved.shots).some((id) => !ids.has(id))) throw refuse('Blocking for a shot that is not saved');
    stored.previz = { ...structuredClone(saved), revision: next() };
    return structuredClone(stored.previz);
  });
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
    expect(toast.error).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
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

  it('keeps a fade set by hand after the split', async () => {
    await openShot({ shots: { pier: EFFECTS } });
    await split();
    await splitSaved();
    await settled();
    await act(async () => { timeline.props.onEditShot('pier', { transitionOut: 'flash' }); });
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
    fireEvent.click(apply.getByRole('button', { name: /^Apply \d+ edit/ }));
    await splitSaved();
    await settled();
    const applied = structuredClone(stored.finishing.shots);
    expect(applied).toEqual({ 'pier-2': { transitionOut: 'fade', clipStartSec: 2 } });
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.finishing.shots).toEqual(shots);
    await redo();
    await splitSaved();
    await settled();
    expect(stored.finishing.shots).toEqual(applied);
  });

  describe('with typed changes waiting', () => {
    const type = () => fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    const openTyped = async (options) => {
      serve(options);
      await openFilm(undefined, '/film/example/script/pier');
      type();
      await split();
      await settleFilm();
      expect(stored.body).toBe(SCRIPT);
      expect(saveScriptButton()).toBeEnabled();
    };

    it('waits with them, and a discard takes the settings back', async () => {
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
      expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    });

    it('keeps the settings of a split the director saved', async () => {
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

    it('leaves the blocking alone when a waiting split is undone', async () => {
      serve({ previz });
      await openFilm(undefined, '/film/example/script/pier');
      fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
      await split();
      await settleFilm();
      await undo();
      saveScript();
      await waitFor(() => expect(stored.body).toContain('A boat sails.'));
      await settled();
      expect(stored.body).not.toContain('pier-2');
      expect(saveWritersRoomPreviz).not.toHaveBeenCalled();
    });
  });
});
