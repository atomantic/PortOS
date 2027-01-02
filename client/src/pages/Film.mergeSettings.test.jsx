// A merge joins the sound that follows shots, the cues and the 3D blocking as well as the finishing, and Undo and Redo move
// them with the script. Runs against a stand-in for the server's stored draft.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { draft, findVoices, openFilm, openPanel, panel, pushWorkChanged, slotsSaved, settleFilm, staleVoiceLines } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { filmScript, filmVoiceSource, followShotsLayout, splitFilmShot, stableFilmShotIds } from '../lib/filmScript.js';
import { downloadBlob } from '../lib/downloadBlob.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

// Shot `pier` runs 0-4 s and `cabin` 4-10 s, in one scene so that they can merge.
const SCRIPT = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '').replace('INT. CABIN - DAY\n\n', '').replace('A door opens.', '[[TAKE cabin.mp4]]\nA door opens.');
const camera = (x) => [0, 1].map((at) => ({ at, position: [x + at * 4, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }));
const blocked = (x) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [], camera: camera(x) });
let stored;
let revision;

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: stored.id,
  drafts: [{ id: stored.id, contentHash: stored.hash, finishing: stored.finishing, previz: stored.previz, soundtrack: stored.soundtrack }] });
const refuse = (message) => Object.assign(new Error(message), { status: 409 });

function serve({ shots = {}, previz, tracks, voices, body: script = SCRIPT } = {}) {
  revision = 0;
  const next = () => `r${++revision}`;
  stored = { id: 'one', body: script, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots }, previz, soundtrack: tracks && { revision: 's0', tracks, voices } };
  getWritersRoomWork.mockImplementation(async () => current());
  saveWritersRoomDraft.mockImplementation(async (_id, body) => { stored.body = body; stored.hash = next(); return current(); });
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...finishing }) => {
    if (baseRevision !== stored.finishing.revision) throw refuse('Stale finishing');
    stored.finishing = { ...structuredClone(finishing), revision: next() };
    return structuredClone(stored.finishing);
  });
  buildFilmFollowShots.mockResolvedValue({ tracks: [] });
  saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks: saved, baseRevision }) => {
    if (baseRevision !== stored.soundtrack.revision) throw refuse('Stale soundtrack');
    stored.soundtrack = { revision: next(), tracks: structuredClone(saved) };
    return structuredClone(stored.soundtrack);
  });
  saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz: saved, baseRevision, baseContentHash }) => {
    if (baseContentHash !== stored.hash || baseRevision !== stored.previz.revision) throw refuse('Stale blocking');
    const ids = stableFilmShotIds(filmScript(stored.body).scenes);
    const kept = (id) => JSON.stringify(saved.shots[id]) === JSON.stringify(stored.previz.shots[id]);
    if (Object.keys(saved.shots).some((id) => !ids.has(id) && !kept(id))) throw refuse('Blocking for a shot that is not saved');
    stored.previz = { ...structuredClone(saved), revision: next() };
    return structuredClone(stored.previz);
  });
}
function holdSave() {
  const answer = saveWritersRoomDraft.getMockImplementation();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  saveWritersRoomDraft.mockImplementationOnce(async (...args) => { await held; return answer(...args); });
  return () => act(async () => { release(); });
}
const open = async (options) => { serve(options); await openFilm(undefined, '/film/example/shot/pier'); };
const select = (id) => act(async () => { timeline.props.onNavigateShot(filmScript(stored.body).scenes.find((scene) => scene.sceneId === id)); });
const split = () => act(async () => { timeline.props.onSplitShot('pier', 2); });
const merge = (side) => act(async () => { timeline.props.shotActions.find((action) => action.id === `merge-${side}`).onSelect(); });
const key = (init) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, ...init })); });
const undo = () => key();
const redo = () => key({ shiftKey: true });
const settled = async () => { await slotsSaved(); await settleFilm(); };
const scriptHas = (text) => waitFor(() => expect(stored.body).toContain(text));

describe('Film merge of sound and 3D blocking (#28487)', () => {
  beforeEach(() => { vi.spyOn(toast, 'error'); });
  afterEach(() => {
    const errors = [...toast.error.mock.calls];
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
    expect(errors).toEqual([]);
  });

  const followShots = { pieces: [{ shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0, take: 'test.mp4' }] };
  const sea = { role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots };
  const pieces = () => stored.soundtrack.tracks[0].followShots.pieces;

  it.each([['pier', 'next'], ['pier-2', 'previous']])('gives the follow-shots piece and blocking back keeping %s, through Undo and Redo', async (kept, side) => {
    const previz = { revision: 'p0', cast: [], shots: { pier: blocked(0) } };
    await open({ tracks: [sea], previz });
    await split();
    await scriptHas('[[SHOT pier-2 2s]]');
    await settled();
    await waitFor(() => expect(Object.keys(stored.previz.shots)).toHaveLength(2));
    const halves = { sound: structuredClone(pieces()), blocking: structuredClone(stored.previz.shots) };
    if (kept === 'pier-2') await select(kept);
    await merge(side);
    await scriptHas(`[[SHOT ${kept} 4s`);
    await settled();
    const whole = [{ ...followShots.pieces[0], shotId: kept }];
    expect(pieces()).toEqual(whole);
    await waitFor(() => expect(stored.previz.shots[kept]).toEqual(previz.shots.pier));

    await undo();
    await scriptHas('[[SHOT pier-2 2s');
    await settled();
    expect(pieces()).toEqual(halves.sound);
    await waitFor(() => expect(stored.previz.shots).toEqual(halves.blocking));

    await redo();
    await scriptHas(`[[SHOT ${kept} 4s`);
    await settled();
    expect(pieces()).toEqual(whole);
    await waitFor(() => expect(stored.previz.shots[kept]).toEqual(previz.shots.pier));
  });

  it('keeps cues of both shots at their film time through Undo and Redo', async () => {
    const cue = (id, anchorShotId, anchorAtSec) => ({ id, role: 'effects', filename: `${id}.wav`, label: id, offsetSec: 1, gain: 1, muted: false, anchorShotId, anchorAtSec });
    const cues = [cue('a', 'pier', 0), cue('b', 'cabin', 4)];
    await open({ tracks: cues });
    await select('cabin');
    await merge('previous');
    await scriptHas('[[SHOT cabin 10s');
    await settled();
    const moved = [{ ...cues[0], anchorShotId: 'cabin' }, { ...cues[1], offsetSec: 5, anchorAtSec: 0 }];
    expect(stored.soundtrack.tracks).toEqual(moved);
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.soundtrack.tracks).toEqual(cues);
    await redo();
    await scriptHas('[[SHOT cabin 10s');
    await settled();
    expect(stored.soundtrack.tracks).toEqual(moved);
  });

  it('brings the other clip its start, speed and volume when the kept shot has no take', async () => {
    const cabin = { clipStartSec: 5, speedFps: 24, clipVolume: 0.5 };
    const bare = SCRIPT.replace('[[TAKE test.mp4 | Motion]]\n', '');
    await open({ shots: { pier: { clipVolume: 0.2 }, cabin }, body: bare });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    // 5 s into the take at 2x, less the 4 s of shot now before it: 8 s of take that is not there.
    expect(stored.finishing.shots.pier).toEqual({ speedFps: 24, clipVolume: 0.5 });
    await undo();
    await waitFor(() => expect(stored.body).toBe(bare));
    await settled();
    expect(stored.finishing.shots).toEqual({ pier: { clipVolume: 0.2 }, cabin });
  });

  it('brings back the second half blocked after a merge made while its split still saved', async () => {
    const previz = { revision: 'p0', cast: [], shots: { pier: blocked(0) } };
    await open({ tracks: [sea], previz });
    const finish = holdSave();
    await split();
    await merge('next');
    await finish();
    await scriptHas('[[SHOT pier 4s');
    await settled();
    expect(stored.previz.shots).toEqual(previz.shots);
    expect(pieces()).toEqual(followShots.pieces);

    await undo();
    await scriptHas('[[SHOT pier-2 2s');
    await settled();
    await waitFor(() => expect(Object.keys(stored.previz.shots)).toHaveLength(2));
    expect(stored.previz.shots['pier-2'].camera.map((item) => item.position[0])).toEqual([2, 4]);
    expect(stored.previz.shots.pier.camera.map((item) => item.position[0])).toEqual([0, 2]);

    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await waitFor(() => expect(stored.previz.shots).toEqual(previz.shots));
    await settled();
    expect(pieces()).toEqual(followShots.pieces);
  });
});

describe('Film merge, Undo and what changed since (#28487)', () => {
  beforeEach(() => { vi.spyOn(toast, 'error'); });
  afterEach(() => {
    const errors = [...toast.error.mock.calls];
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
    expect(errors).toEqual([]);
  });

  const xs = (id) => stored.previz.shots[id].camera.map((item) => item.position[0]);
  const blockedFilm = (shots) => ({ revision: 'p0', cast: [], shots });

  it('brings both halves back blocked after keeping the new half while its split still saved', async () => {
    await open({ previz: blockedFilm({ pier: blocked(0) }) });
    const finish = holdSave();
    await split();
    // The split is on the page but not saved yet.
    const halves = filmScript(splitFilmShot(SCRIPT, 'pier', 2).body).scenes;
    await act(async () => { timeline.props.onNavigateShot(halves.find((shot) => shot.sceneId === 'pier-2')); });
    await merge('previous');
    await finish();
    await scriptHas('[[SHOT pier-2 4s');
    await settled();
    await undo();
    await scriptHas('[[SHOT pier 2s');
    await settled();
    await waitFor(() => expect(xs('pier-2')).toEqual([2, 4]));
    expect(xs('pier')).toEqual([0, 2]);
  });

  it('gives the middle shot of two quick merges the blocking of the first one after Undo of the second', async () => {
    const body = SCRIPT.replace('[[SHOT cabin', '[[SHOT mid 2s]]\nWaves.\n\n[[SHOT cabin');
    await open({ body, previz: blockedFilm({ pier: blocked(0), mid: blocked(10), cabin: blocked(20) }) });
    await select('mid');
    const finish = holdSave();
    await merge('next');
    await select('pier');
    await merge('next');
    await finish();
    await scriptHas('[[SHOT pier 12s');
    await settled();
    await undo();
    await scriptHas('[[SHOT mid 8s');
    await settled();
    await waitFor(() => expect(xs('mid')).toEqual([10, 14, 20, 24]));
    expect(xs('pier')).toEqual([0, 4]);
  });

  it('joins a mark added after the Undo when the merge is made again', async () => {
    await open({ previz: blockedFilm({ pier: blocked(0), cabin: blocked(20) }), body: SCRIPT });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    const marked = { ...blocked(0), camera: [...camera(0), { at: 0.5, position: [7, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }].sort((a, b) => a.at - b.at) };
    stored.previz = { ...stored.previz, revision: 'by-hand', shots: { ...stored.previz.shots, pier: marked } };
    await pushWorkChanged({ draftId: 'one', part: 'previz' });
    await settled();
    await redo();
    await scriptHas('[[SHOT pier 10s');
    await settled();
    await waitFor(() => expect(xs('pier')).toEqual([0, 7, 4, 20, 24]));
  });

  it('keeps a cue nudged after the merge at that film time through Undo and Redo', async () => {
    const cue = { id: 'a', role: 'effects', filename: 'a.wav', label: 'a', offsetSec: 1, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    await open({ tracks: [cue] });
    await select('cabin');
    await merge('previous');
    await scriptHas('[[SHOT cabin 10s');
    await settled();
    // Film 5 s is nudged to 5.5 s.
    stored.soundtrack = { revision: 'by-hand', tracks: [{ ...stored.soundtrack.tracks[0], offsetSec: 5.5 }] };
    await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
    await settled();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.soundtrack.tracks).toEqual([{ ...cue, offsetSec: 1.5 }]);
    await redo();
    await scriptHas('[[SHOT cabin 10s');
    await settled();
    expect(stored.soundtrack.tracks).toEqual([{ ...cue, offsetSec: 5.5, anchorAtSec: 0 }]);
  });

  // Shot `pier` plays test.mp4 and `cabin` its own clip, as right after Follow shots is turned on.
  const pierPiece = { shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0, take: 'test.mp4' };
  const cabinPiece = { shotId: 'cabin', inSec: 4, durationSec: 6, clipStartSec: 0, take: 'cabin.mp4' };
  const following = (role, filename, pieces) => ({ role, filename, label: filename, offsetSec: 0, gain: 1, muted: false, followShots: { pieces } });

  it('joins two shots that run on in one sound without a word about silence', async () => {
    vi.spyOn(toast, 'success');
    await open({ tracks: [following('effects', 'sea.wav', [pierPiece, cabinPiece])] });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    expect(stored.soundtrack.tracks[0].followShots.pieces).toEqual([{ ...pierPiece, durationSec: 10 }]);
    expect(toast.success).toHaveBeenCalledWith('Shot cabin merged into pier.');
  });

  it('does not join parts of two different sounds', async () => {
    await open({ tracks: [following('score', 'sea.wav', [pierPiece]), following('effects', 'wind.wav', [cabinPiece])] });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    const [sea, wind] = stored.soundtrack.tracks.map((track) => track.followShots.pieces);
    expect(sea).toEqual([pierPiece]);
    // The wind keeps its own part of its own file, 4 s into the merged shot.
    expect(wind).toMatchObject([{ shotId: 'pier', inSec: 4, durationSec: 6 }]);
  });

  it('says when a followed sound is left silent', async () => {
    vi.spyOn(toast, 'success');
    const followShots = { pieces: [pierPiece, { ...cabinPiece, inSec: 20 }] };
    await open({ tracks: [following('effects', 'sea.wav', followShots.pieces)] });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    expect(stored.soundtrack.tracks[0].followShots.pieces).toEqual([followShots.pieces[0]]);
    // "One shot's": with no take of its own, the silent sound can be the kept shot's.
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('One shot\'s followed sound could not be joined and is silent in the merged shot.'));
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(stored.soundtrack.tracks[0].followShots).toEqual(followShots);
  });

  it('plays the same sound at the same film time when shots merge after a cut moved', async () => {
    const body = SCRIPT.replace('[[SHOT cabin', '[[SHOT mid 4s]]\n[[TAKE mid.mp4]]\nWaves.\n\n[[SHOT cabin');
    const piece = (shotId, inSec, durationSec, take) => ({ shotId, inSec, durationSec, clipStartSec: 0, take });
    await open({ body, tracks: [following('effects', 'sea.wav', [piece('pier', 0, 4, 'test.mp4'), piece('mid', 4, 4, 'mid.mp4'), piece('cabin', 8, 6, 'cabin.mp4')])] });
    const heard = () => followShotsLayout(filmScript(stored.body), stored.finishing, stored.soundtrack.tracks[0].followShots).parts;
    // The cut into `mid` moves 2 s later, so its clip starts 2 s in.
    await act(async () => { timeline.props.onMoveCut('pier', 'end', 6); });
    await scriptHas('[[SHOT pier 6s');
    await settled();
    const before = heard();
    await select('cabin');
    await merge('previous');
    await scriptHas('[[SHOT cabin 8s');
    await settled();
    expect(heard()).toEqual(before);
  });

  it('does not add the other shot twice on Redo when the merged blocking was edited', async () => {
    await open({ previz: blockedFilm({ pier: blocked(0), cabin: blocked(20) }) });
    await merge('next');
    await scriptHas('[[SHOT pier 10s');
    await settled();
    const joined = stored.previz.shots.pier;
    const mark = { at: 0.2, position: [7, 2, 9], target: [0, 1, 0], focalLengthMm: 50 };
    const marked = { ...joined, camera: [...joined.camera, mark].sort((a, b) => a.at - b.at) };
    stored.previz = { ...stored.previz, revision: 'by-hand', shots: { ...stored.previz.shots, pier: marked } };
    await pushWorkChanged({ draftId: 'one', part: 'previz' });
    await settled();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    await redo();
    await scriptHas('[[SHOT pier 10s');
    await settled();
    expect(stored.previz.shots.pier.camera).toEqual(marked.camera);
  });

  const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
  const stem = (body) => ({ role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false,
    source: filmVoiceSource(filmScript(body).scenes, voices), lines: [] });

  it.each([
    ['a merge', () => merge('next'), '[[SHOT pier 10s', '(at +4s)'],
    ['a moved cut', () => act(async () => { timeline.props.onMoveCut('cabin', 'start', 2.5); }), '[[SHOT pier 2.5s', '(at +1.5s)'],
  ])('keeps the voice lines current over %s, and one Undo gives the script back exactly (#28660)', async (_name, edit, marker, note) => {
    await open({ tracks: [stem(SCRIPT)], voices });
    await edit();
    await scriptHas(marker);
    await settled();
    expect(stored.body).toContain(`CAPTAIN\n${note}\nCome in.`);
    openPanel('soundtrack');
    expect(staleVoiceLines()).toBeNull();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(staleVoiceLines()).toBeNull();
  });

  it('sets and takes away when a line starts under Voice lines, with Undo (#28660)', async () => {
    await open({ tracks: [stem(SCRIPT)], voices });
    openPanel('soundtrack');
    await findVoices();
    fireEvent.click(panel('soundtrack').getByText('Lines', { selector: 'summary' }));
    const starts = await panel('soundtrack').findByLabelText('Starts: CAPTAIN, Come in.');
    const set = (value) => act(async () => { fireEvent.change(starts, { target: { value } }); fireEvent.blur(starts); });
    expect(starts).toHaveValue(0);
    await set('-0.5');
    await scriptHas('CAPTAIN\n(at -0.5s)\nCome in.');
    await settled();
    expect(starts).toHaveValue(-0.5);
    expect(staleVoiceLines()).toBeVisible();
    // The read-through lists it at its own second, and a line without a start under its shot's span.
    openPanel('shots');
    fireEvent.click(panel('shots').getByRole('button', { name: 'Voice cues' }));
    expect(downloadBlob).toHaveBeenLastCalledWith(expect.stringMatching(/0:00 – 0:04 {3}ME[^\n]*\n[^]*0:03\.5 {3}CAPTAIN\nCome in\./), 'Read-through.txt', 'text/plain');
    openPanel('soundtrack');
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(starts).toHaveValue(0);
    // The film starts 4 s before this shot.
    await set('-9');
    await scriptHas('CAPTAIN\n(at -4s)\nCome in.');
    await set('');
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
  });
});
