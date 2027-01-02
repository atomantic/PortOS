// The shot-edits API (#28334) must store what the page stores when a person makes the same edits one after the other. Both
// call the same rules in server/lib/film, so this plays random lists through each and compares the script, the shot
// settings, the soundtrack and the 3D blocking after every edit. Runs against a stand-in for the server's stored draft.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, waitFor } from '@testing-library/react';
import { draft as example, open, openPanel, pushWorkChanged, saveScript, saveScriptButton, settleFilm, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { getVideoHistoryByIds } from '../services/apiImageVideo.js';
import { filmScript, filmSpokenLines, splitFilmShot } from '../lib/filmScript.js';
import { splitFraming } from '../../../server/lib/film/filmFrame.js';
import { applyFilmShotEdits } from '../../../server/lib/film/shotEdits.js';
import { cleanShotFinishing } from '../../../server/lib/film/shotFinishing.js';
import { filmShotSplit, splitShotFinishing } from '../../../server/lib/film/shotSplitCarry.js';

const panels = vi.hoisted(() => ({ timeline: null, shots: null, takes: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { panels.timeline = props; return null; } }));
vi.mock('../components/film/FilmShotsPanel.jsx', () => ({ FilmShotsPanel: (props) => { panels.shots = props; return null; } }));
vi.mock('../components/film/FilmShotPrompt.jsx', async (importOriginal) => ({ ...await importOriginal(), FilmTakesPromptPanel: (props) => { panels.takes = props; return null; } }));

const SCRIPT = `Title: A Journey

EXT. HARBOUR - DAY

[[SHOT pier 4s | Long lens.]]
[[TAKE boat.mp4 | Motion]]
[[TAKE pier.png | Frame]]
A boat drifts.

[[SHOT mast 3s]]
[[TAKE mast.mp4]]
Ropes knock.

ANNA
Hold on.

[[SHOT deck 5s | Close.]]
[[TAKE deck.png]]
A door opens.

INT. CABIN - DAY

[[SHOT cabin 6s]]
[[TAKE cabin.mp4]]
[[TAKE lamp.mp4]]
A lamp swings.

BEN
(at +1.5s)
It is time.

ANNA
Go.

[[SHOT hatch 2.5s]]
Dark.`;
const SECONDS = { 'boat.mp4': 9, 'mast.mp4': 3.2, 'cabin.mp4': 30, 'lamp.mp4': 6 };
const camera = (x) => [0, 1].map((at) => ({ at, position: [x + at * 4, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }));
const marks = (x) => [0, 0.3, 0.8].map((at) => ({ at, position: [x + at * 10, 0, 0], facingDegrees: 0, pose: 'walk' }));
const blocked = (x) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'ana', keys: marks(x) }], camera: camera(x) });
const cue = (id, anchorShotId, anchorAtSec, offsetSec) => ({ id, role: 'effects', filename: `${id}.wav`, label: id, offsetSec, gain: 1, muted: false, anchorShotId, anchorAtSec });
// The frame goes on moving from the pier to the mast, as after a split. The deck and the cabin each have a move of their own.
const push = { fit: 'crop', x: 50, y: 50, to: { x: 20, y: 40, zoom: 2 } };
const [pierFraming, mastFraming] = splitFraming(push, 4 / 7);
const FILM = {
  body: SCRIPT,
  shots: {
    pier: { clipStartSec: 1, framing: pierFraming, textEffect: { text: 'Fog', startSec: 1.5, endSec: 3 }, glitches: [{ atSec: 0.5, style: 'film-burn' }, { atSec: 3.2, style: 'vhs-glitch' }], transitionOut: 'film-burn' },
    mast: { clipStartSec: 0.5, framing: mastFraming, reverse: true, clipVolume: 0.4 },
    deck: { framing: { fit: 'crop', x: 0, y: 50, zoom: 1.5, to: { x: 100, y: 50, zoom: 1.5 } }, wipeIn: { style: 'iris', lengthSec: 0.4 }, mirror: true },
    cabin: { speedFps: 24, clipStartSec: 2, framing: push, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.5 }, prompt: 'A lamp' },
  },
  tracks: [
    { role: 'score', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots: { pieces: [
      { shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 1, take: 'boat.mp4' }, { shotId: 'mast', inSec: 4, durationSec: 3, clipStartSec: 0.5, take: 'mast.mp4' },
      { shotId: 'cabin', inSec: 12, durationSec: 6, clipStartSec: 2, take: 'cabin.mp4' },
    ] } },
    // The horn starts after the end of its shot.
    cue('gull', 'mast', 4, 0.2), cue('creak', 'cabin', 12, 1), cue('splash', 'pier', 0, 3.7), cue('horn', 'mast', 4, 4),
  ],
  previz: { cast: [{ id: 'ana', name: 'Ana' }], shots: { pier: blocked(0), mast: blocked(4), cabin: blocked(9) } },
};

let stored;
let revision;
const current = () => structuredClone({ ...example, activeDraftBody: stored.body, activeDraftVersionId: 'one', directorReviews: stored.directorReviews, drafts: [{
  id: 'one', contentHash: stored.hash, finishing: stored.finishing, previz: stored.previz, soundtrack: stored.soundtrack, audioCue: stored.audioCue,
}] });
const next = () => `r${++revision}`;
const keep = (slot, baseRevision, value) => {
  if (baseRevision !== stored[slot].revision) throw Object.assign(new Error(`Stale ${slot}`), { status: 409 });
  stored[slot] = { ...structuredClone(value), revision: next() };
  return structuredClone(stored[slot]);
};
function serve({ body, shots = {}, tracks = [], previz = { cast: [], shots: {} }, audioCue, directorReviews }) {
  revision = 0;
  stored = { body, audioCue, directorReviews, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots }, soundtrack: { revision: 's0', tracks }, previz: { revision: 'p0', ...previz } };
  getWritersRoomWork.mockImplementation(async () => current());
  saveWritersRoomDraft.mockImplementation(async (_id, text) => { stored.body = text; stored.hash = next(); return current(); });
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...value }) => keep('finishing', baseRevision, value));
  saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { baseRevision, ...value }) => keep('soundtrack', baseRevision, value));
  saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { baseRevision, previz: value }) => keep('previz', baseRevision, value));
  buildFilmFollowShots.mockResolvedValue({ tracks: [] });
  getVideoHistoryByIds.mockImplementation(async (ids) => Object.entries(SECONDS).map(([filename, durationSec]) => ({ id: filename.split('.')[0], filename, durationSec })).filter(({ id }) => ids.includes(id)));
}
const openPage = async (film) => {
  serve(film);
  open('/film/example/shot/pier');
  await waitFor(() => expect(panels.timeline).toBeTruthy());
  await settleFilm();
};
const settled = async () => { await slotsSaved(); await settleFilm(); };

// Numbers from a seed, so a failing list can be played again.
function randomFrom(seed) {
  let state = seed;
  const number = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  return { upTo: (max) => Math.round(number() * max * 100) / 100, pick: (items) => items[Math.floor(number() * items.length)] };
}
const OPS = ['length', 'move-cut', 'move-cut', 'split', 'split', 'merge', 'merge', 'remove', 'insert', 'move', 'use-take'];
function randomEdit({ upTo, pick }, { scenes }) {
  const { sceneId: shotId, startSec, endSec, takes } = pick(scenes);
  const op = pick(OPS);
  const after = pick([null, ...scenes.map((shot) => shot.sceneId)]);
  return {
    length: { op, shotId, seconds: 0.2 + upTo(8) },
    'move-cut': { op, shotId, edge: pick(['start', 'end']), atSec: Math.max(0, startSec - 2 + upTo(endSec - startSec + 4)) },
    split: { op, shotId, atSec: 0.05 + upTo(endSec - startSec) },
    merge: { op, shotId, side: pick(['previous', 'next']) },
    remove: { op, shotId },
    insert: { op, afterShotId: shotId, seconds: 5 },
    move: { op, shotId, afterShotId: after },
    'use-take': { op, shotId, filename: pick(takes)?.filename ?? 'none.png' },
  }[op];
}

const shotAction = (id) => panels.timeline.shotActions.find((action) => action.id === id).onSelect();
// Makes `edit` with the page's own control for it, as a person would.
async function makeOnPage(edit) {
  const { scenes } = filmScript(stored.body);
  const place = (id) => scenes.findIndex(({ sceneId }) => sceneId === id);
  const shot = scenes[place(edit.shotId ?? edit.afterShotId)];
  await act(async () => { panels.timeline.onNavigateShot(shot); });
  await act(async () => { openPanel(edit.op === 'insert' ? 'shots' : 'takes'); });
  await act(async () => {
    if (edit.op === 'length') panels.takes.shotLength.onChange(edit.seconds);
    if (edit.op === 'move-cut') panels.timeline.onMoveCut(edit.shotId, edit.edge, edit.atSec);
    if (edit.op === 'split') panels.timeline.onSplitShot(edit.shotId, shot.startSec + edit.atSec);
    if (edit.op === 'merge') shotAction(`merge-${edit.side}`);
    if (edit.op === 'remove') shotAction('remove');
    if (edit.op === 'insert') panels.shots.onAdd(edit.afterShotId);
    if (edit.op === 'move') panels.timeline.onReorder(place(edit.shotId), place(edit.afterShotId) + (place(edit.afterShotId) < place(edit.shotId) ? 1 : 0));
    if (edit.op === 'use-take') panels.takes.onReview(shot.takes.find(({ filename }) => filename === edit.filename), 'approved');
  });
  // The page leaves some edits for Save script.
  if (saveScriptButton()) await act(async () => { saveScript(); });
  await settled();
}
const spokenAt = (body) => filmSpokenLines(filmScript(body).scenes).map(({ speaker, text, atSec }) => [speaker, text, atSec]);
const cleaned = (shots) => Object.fromEntries(Object.entries(shots).map(([id, entry]) => [id, cleanShotFinishing(entry)]).filter(([, entry]) => entry));

describe('Film shot edits on the page and through the API (#28334)', () => {
  beforeEach(() => { Object.assign(panels, { timeline: null, shots: null, takes: null }); });
  afterEach(() => {
    cleanup();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack, getVideoHistoryByIds]) mock.mockReset();
    getVideoHistoryByIds.mockResolvedValue([]);
  });

  it.each([1, 2, 3, 4, 5, 6])('stores the same after each edit of random list %i', async (seed) => {
    await openPage(structuredClone(FILM));
    const random = randomFrom(seed);
    const takeSeconds = new Map(Object.entries(SECONDS));
    let version = structuredClone(FILM);
    const made = [];
    while (made.length < 10) {
      const edit = randomEdit(random, filmScript(version.body));
      const result = applyFilmShotEdits(version, [edit], { takeSeconds });
      if (result.refused) continue;
      made.push(edit);
      if (['split', 'merge', 'move-cut'].includes(edit.op)) expect(spokenAt(result.version.body), JSON.stringify(made)).toEqual(spokenAt(version.body));
      version = result.version;
      await makeOnPage(edit);
      const list = JSON.stringify(made);
      expect(stored.body, list).toBe(version.body);
      await waitFor(() => expect(stored.previz.shots, list).toEqual(version.previz.shots));
      expect(cleaned(stored.finishing.shots), list).toEqual(cleaned(version.shots));
      expect(stored.soundtrack.tracks, list).toEqual(version.tracks);
    }
    // The whole list in one call ends where the single edits did.
    expect(applyFilmShotEdits(structuredClone(FILM), made, { takeSeconds }).version).toEqual(version);
  });

  // server/routes/film/filmShotEdits.test.js expects the same of the API.
  it.each([
    ['a forward clip', { clipStartSec: 2 }],
    ['a reversed clip', { clipStartSec: 2, reverse: true }],
    ['a clip at twice its speed', { speedFps: 24 }],
    ['a shot with text', { textEffect: { text: 'Fog', startSec: 1.5, endSec: 3 } }],
    ['a shot with a moving frame', { framing: push }],
  ])('gives the halves of %s what the shared split rule says', async (_name, entry) => {
    await openPage({ body: SCRIPT, shots: { pier: entry } });
    const [pier] = filmScript(SCRIPT).scenes;
    await makeOnPage({ op: 'split', shotId: 'pier', atSec: 1 });
    expect(cleaned(stored.finishing.shots)).toEqual(splitShotFinishing({ pier: cleanShotFinishing(entry) }, filmShotSplit(pier, splitFilmShot(SCRIPT, 'pier', 1))));
  });

  it('gives a new shot no id that a suggestion or the audio candidate still names', async () => {
    await openPage({
      body: SCRIPT, directorReviews: [{ id: 'one', findings: [{ id: 'f1', edit: { type: 'shot-settings', shotId: 'shot-6', set: { mirror: true } } }] }],
      audioCue: { revision: 'c0', candidate: { id: 'candidate', status: 'ready', picture: [{ shotId: 'pier' }, { shotId: 'shot-6-2' }] } },
    });
    await makeOnPage({ op: 'insert', afterShotId: 'hatch', seconds: 5 });
    expect(filmScript(stored.body).scenes.at(-1).sceneId).toBe('shot-6-3');
  });

  it('shows the edits of the API on an open page without a reload, and edits on from them', async () => {
    await openPage(structuredClone(FILM));
    const { version } = applyFilmShotEdits(structuredClone(FILM), [{ op: 'split', shotId: 'pier', atSec: 1 }, { op: 'remove', shotId: 'deck' }]);
    const { body, shots, tracks, previz } = version;
    Object.assign(stored, { body, hash: 'h1', finishing: { ...stored.finishing, revision: 'f1', shots }, soundtrack: { revision: 's1', tracks }, previz: { revision: 'p1', ...previz } });
    await pushWorkChanged({ draftId: 'one', part: 'all' });
    const shown = () => panels.timeline.project.scenes;
    await waitFor(() => expect(shown().map(({ sceneId }) => sceneId)).toEqual(['pier', 'pier-2', 'mast', 'cabin', 'hatch']));
    expect(shown()[1]).toMatchObject({ clipStartSec: 2, textEffect: { text: 'Fog', startSec: 0.5 } });

    const after = [{ op: 'merge', shotId: 'pier', side: 'next' }];
    await makeOnPage(after[0]);
    const expected = applyFilmShotEdits(version, after).version;
    expect(stored.body).toBe(expected.body);
    await waitFor(() => expect(stored.previz.shots).toEqual(expected.previz.shots));
    expect([cleaned(stored.finishing.shots), stored.soundtrack.tracks]).toEqual([cleaned(expected.shots), expected.tracks]);
  });
});
