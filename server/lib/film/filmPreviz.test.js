import { describe, expect, it } from 'vitest';
import {
  buildFilmPreviz, filmPrevizFrameAt, filmPrevizProblems, filmPrevizProject, joinFilmPrevizShot, keyFilmBlocking, keyFilmCamera, removeFilmBlockingKey, removeFilmCameraKey,
  copyFilmPrevizShot, filmPrevizCopyRefusal, pruneFilmPrevizShots, relinkFilmPrevizShot, retimeFilmPreviz, retimeFilmPrevizShot, sampleFilmBlocking, sampleFilmCamera, splitFilmPrevizShot,
} from './filmPreviz.js';
import { filmScript, moveFilmShotCut, setFilmShotLength } from './filmScript.js';
import { filmPrevizStoredSchema, writersRoomPrevizSchema } from './filmPrevizValidation.js';
import { blockingRetimes } from './retime/rolledCutPatch.js';

// A song-free draft: five timed shots as client/src/lib/filmScript.js projects them.
const timed = (ids, lengths) => {
  let start = 0;
  return ids.map((sceneId, i) => {
    const shot = { sceneId, startSec: start, endSec: start + lengths[i], action: '', dialogue: [], estimated: false };
    start += lengths[i];
    return shot;
  });
};
const SHOTS = ['approach', 'pov', 'reverse', 'glance', 'two-shot'];
const scenes = timed(SHOTS, [4, 3, 3, 4, 2]);
const duration = 16;
const catalog = {
  characters: [{ id: 'cat-ana', name: 'Ana' }, { id: 'cat-bo', name: 'Bo' }],
  placeIds: ['cat-cafe'],
  places: {
    'cat-cafe': { ingredient: { id: 'cat-cafe', type: 'place', name: 'Example Cafe', payload: { greybox: {
      parts: [], anchors: [],
      shots: [{ id: 'side', label: 'Side', position: [6, 1.4, 0], target: [0, 1.2, 0], focalLengthMm: 40, aspect: '16:9', figures: [] }],
    } } }, media: [] },
  },
};

const near = (a, b, digits = 2) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

function blockedDraft() {
  let { previz } = buildFilmPreviz(null, scenes, catalog);
  // A background extra: a second instance of Ana, small (a child-sized companion).
  previz = { ...previz, cast: [...previz.cast, { id: 'i-ana-2', name: 'Ana', ingredientId: 'cat-ana', scale: 0.5 }] };
  const shots = { ...previz.shots };
  // 1. Ana approaches the camera from 8 m to 2 m.
  shots.approach = keyFilmBlocking(keyFilmBlocking({ ...shots.approach, blocking: [] }, 'i-ana', 0, { position: [0, 0, -8], facingDegrees: 0 }), 'i-ana', 1, { position: [0, 0, -2] });
  // 2. Seated POV from Ana looking at Bo.
  shots.pov = { set: { kind: 'builtin', id: 'room' }, holderId: 'i-ana', blocking: [
    { instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'sit' }] },
    { instanceId: 'i-bo', keys: [{ at: 0, position: [0, 0, 3], facingDegrees: 180, pose: 'stand' }] },
  ] };
  // 3. The standing reverse: Bo's POV back at seated Ana.
  shots.reverse = { set: { kind: 'builtin', id: 'room' }, holderId: 'i-bo', blocking: [
    { instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'sit' }] },
    { instanceId: 'i-bo', keys: [{ at: 0, position: [0, 0, 3], facingDegrees: 180, pose: 'stand' }] },
  ] };
  // 4. Torso held, head-only glance mid-shot, with the eyeline drawn; the extra crouches beside her.
  let glance = { set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'i-ana', gaze: true, keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'stand' }] }] };
  glance = keyFilmBlocking(glance, 'i-ana', 0.25, { head: { yaw: 0, pitch: 0, roll: 0 } });
  glance = keyFilmBlocking(glance, 'i-ana', 0.75, { head: { yaw: 70, pitch: -10, roll: 5 } });
  glance = keyFilmBlocking(glance, 'i-ana-2', 0, { position: [1, 0, 0], facingDegrees: 90, pose: 'crouch' });
  shots.glance = glance;
  // 5. Side two-shot from the Catalog cafe's saved camera.
  shots['two-shot'] = { set: { kind: 'catalog', ingredientId: 'cat-cafe' }, viewShotId: 'side', blocking: [
    { instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, -0.6], facingDegrees: 0 }] },
    { instanceId: 'i-bo', keys: [{ at: 0, position: [0, 0, 0.6], facingDegrees: 180 }] },
  ] };
  return { ...previz, shots };
}

describe('Film previz playback on the Film clock', () => {
  const previz = blockedDraft();
  const model = filmPrevizProject(previz, scenes, catalog);
  const frame = (t) => filmPrevizFrameAt(model, t, duration);
  const actor = (f, id) => f.actors.find((entry) => entry.subjectId === id);

  // Catches a build that drops the linked cast or leaves a shot without a cut.
  it('builds one cut per shot from the linked cast with no song, analysis or generated asset', () => {
    const { previz: built, added } = buildFilmPreviz(null, scenes, catalog);
    expect(added).toEqual(SHOTS);
    expect(built.cast.map((instance) => instance.ingredientId)).toEqual(['cat-ana', 'cat-bo']);
    expect(filmPrevizStoredSchema.safeParse({ revision: 'r1', ...previz }).success).toBe(true);
    expect(model.project.previz.cuts.map((cut) => cut.sceneId)).toEqual(SHOTS);
  });

  // Catches time zero or the parked end of the film reading as "no cut".
  it('draws the first frame at zero and holds the last cut at the end of the film', () => {
    expect(frame(0).cut.sceneId).toBe('approach');
    near(actor(frame(0), 'i-ana').position, [0, 0, -8]);
    expect(frame(duration).cut.sceneId).toBe('two-shot');
    expect(frame(duration + 5).cut.sceneId).toBe('two-shot');
  });

  // Catches shot-relative keys being read as absolute seconds.
  it('moves the approach across its own shot span', () => {
    near(actor(frame(2), 'i-ana').position, [0, 0, -5]);
    near(actor(frame(3.999), 'i-ana').position, [0, 0, -2], 1);
  });

  // Catches a POV that keeps the saved camera's height or shows its holder.
  it('rides the holder at seated and standing eye height and hides them', () => {
    const pov = frame(5);
    expect(actor(pov, 'i-ana')).toMatchObject({ holder: true, visible: false, pose: 'sit' });
    expect(pov.camera.position[1]).toBeCloseTo(1.2);
    expect(pov.camera.target[2]).toBeGreaterThan(pov.camera.position[2]);
    const reverse = frame(8);
    expect(actor(reverse, 'i-bo')).toMatchObject({ holder: true, visible: false });
    expect(actor(reverse, 'i-ana').visible).toBe(true);
    expect(reverse.camera.position[1]).toBeCloseTo(1.6);
    expect(reverse.camera.target[2]).toBeLessThan(reverse.camera.position[2]);
  });

  // Catches a glance that turns the whole body, or a head that snaps instead of turning by the short arc.
  it('turns the head mid-shot while the torso and position hold', () => {
    const start = actor(frame(10.5), 'i-ana');
    const mid = actor(frame(12), 'i-ana');
    const end = actor(frame(13.5), 'i-ana');
    expect(start.head.yaw).toBeCloseTo(0);
    expect(mid.head.yaw).toBeCloseTo(35);
    expect(end.head).toMatchObject({ yaw: 70, pitch: -10, roll: 5 });
    for (const pose of [start, mid, end]) {
      expect(pose.facingDegrees).toBe(0);
      near(pose.position, [0, 0, 0]);
    }
    expect(mid.gaze).toBe(true);
  });

  // Catches two instances of one character collapsing into one figure or sharing a pose and scale.
  it('poses the hero and a small second instance independently', () => {
    const f = frame(11);
    const hero = actor(f, 'i-ana');
    const extra = actor(f, 'i-ana-2');
    expect(extra).toMatchObject({ pose: 'crouch', scale: 0.5, facingDegrees: 90, visible: true });
    expect(hero).toMatchObject({ pose: 'stand', scale: 1 });
    expect(extra.eyeHeight).toBeCloseTo(0.5);
    expect(hero.eyeHeight).toBeCloseTo(1.6);
    expect(extra.name).not.toBe(hero.name);
  });

  // Catches a Catalog place camera being ignored.
  it('frames the two-shot through the place’s saved side camera', () => {
    const f = frame(15);
    expect(f.camera).toMatchObject({ position: [6, 1.4, 0], focalLengthMm: 40 });
    expect(f.actors.filter((entry) => entry.visible).map((entry) => entry.subjectId).sort()).toEqual(['i-ana', 'i-bo']);
  });

  // Catches a keyed camera losing to the set's saved camera, or keys read as absolute time.
  it('moves a keyed camera across the shot', () => {
    let shot = keyFilmCamera(previz.shots.approach, 0, { position: [0, 1.6, 6], target: [0, 1.2, 0], focalLengthMm: 35 });
    shot = keyFilmCamera(shot, 1, { position: [4, 1.6, 6], target: [0, 1.2, 0], focalLengthMm: 85 });
    expect(sampleFilmCamera(shot, 0.5)).toMatchObject({ position: [2, 1.6, 6], focalLengthMm: 60 });
    const keyed = filmPrevizProject({ ...previz, shots: { ...previz.shots, approach: shot } }, scenes, catalog);
    const mid = filmPrevizFrameAt(keyed, 2, duration).camera;
    near(mid.position, [2, 1.6, 6]);
    expect(mid.focalLengthMm).toBeCloseTo(60);
  });

  // Catches the shape stored with a set camera, or 16:9, framing a film of another shape.
  it.each(['16:9', '2.39:1', '1.85:1', '4:3', '1:1', '9:16'])('frames a built-in set, a saved set camera and keyed cameras in a %s film', (aspect) => {
    const keyed = { ...previz.shots.approach, camera: keyFilmCamera(previz.shots.approach, 0, { position: [0, 1.6, 6], target: [0, 1.2, 0], focalLengthMm: 35 }).camera };
    const shaped = filmPrevizProject({ ...previz, shots: { ...previz.shots, approach: keyed } }, scenes, catalog);
    // The keyed camera, a built-in room and a Catalog place's saved 16:9 camera.
    for (const t of [1, 5, 15]) expect(filmPrevizFrameAt(shaped, t, duration, aspect).camera.aspect).toBe(aspect);
  });

  it('frames 16:9 when the film has no shape, and keeps the lens', () => {
    expect(frame(15).camera).toMatchObject({ aspect: '16:9', focalLengthMm: 40 });
    expect(filmPrevizFrameAt(model, 15, duration, '9:16').camera.focalLengthMm).toBe(40);
  });

  // Catches a missing place stopping rehearsal or being reported as fine.
  it('stands in the neutral floor for a missing place and reports it', () => {
    const missing = { ...catalog, places: { 'cat-cafe': null } };
    const f = filmPrevizFrameAt(filmPrevizProject(previz, scenes, missing), 15, duration);
    expect(f.greybox.parts[0].id).toBe('floor');
    expect(filmPrevizProblems(previz, scenes, missing).missingSets).toEqual([{ shotId: 'two-shot', name: 'Catalog place', status: 'missing' }]);
    const unlinked = filmPrevizProblems(previz, scenes, { ...catalog, placeIds: [] });
    expect(unlinked.missingSets[0]).toMatchObject({ shotId: 'two-shot', status: 'unlinked' });
  });
});

describe('Film previz survives script edits', () => {
  const previz = blockedDraft();

  // Catches retiming dropping or stretching keyed movement to absolute seconds.
  it('carries movement across a retimed shot', () => {
    const retimed = timed(SHOTS, [8, 3, 3, 4, 2]);
    const f = filmPrevizFrameAt(filmPrevizProject(previz, retimed, catalog), 4, 20);
    near(f.actors.find((entry) => entry.subjectId === 'i-ana').position, [0, 0, -5]);
  });

  // Catches blocking following shot position instead of shot ID.
  it('keeps each shot’s framing and poses when shots are reordered', () => {
    const reordered = timed(['glance', 'approach', 'pov', 'reverse', 'two-shot'], [4, 4, 3, 3, 2]);
    const f = filmPrevizFrameAt(filmPrevizProject(previz, reordered, catalog), 3, 16);
    expect(f.cut.sceneId).toBe('glance');
    expect(f.actors.find((entry) => entry.subjectId === 'i-ana').head.yaw).toBeCloseTo(70);
  });

  // Catches a rebuild overwriting manual blocking when a new shot is filled.
  it('fills a new shot without touching blocked ones, and surfaces removed and provisional IDs', () => {
    const withNew = [...scenes.filter((scene) => scene.sceneId !== 'reverse'), { sceneId: 'auto-6', startSec: 16, endSec: 24, action: 'Bo waits.', dialogue: [], estimated: true }, ...timed(['new-cut'], [2])];
    const { previz: built, added } = buildFilmPreviz(previz, withNew, catalog);
    expect(added).toEqual(['new-cut']);
    for (const id of SHOTS) expect(built.shots[id]).toEqual(previz.shots[id]);
    expect(built.shots).not.toHaveProperty('auto-6');
    const problems = filmPrevizProblems(built, withNew, catalog);
    expect(problems.removedShotIds).toEqual(['reverse']);
    expect(problems.provisionalShotIds).toEqual(['auto-6']);
    expect(Object.keys(pruneFilmPrevizShots(built, withNew).shots)).not.toContain('reverse');
  });

  it('keeps old provisional blocking off a newly inserted scene until deliberately relinked', () => {
    const sidewalk = 'EXT. SIDEWALK\n\nAna waits.\n\n';
    const dock = 'EXT. DOCK\n[[SHOT dock 8s]]\n\nBo arrives.';
    const stairs = 'EXT. STAIRS\n\nAna climbs.\n\n';
    const original = filmScript(sidewalk + dock).scenes;
    const { previz: built } = buildFilmPreviz(null, original, catalog);
    const legacy = { ...previz.glance, camera: [{ at: 0, position: [10, 2, 3], target: [4, 1, 0], focalLengthMm: 57 }] };
    const stored = { ...built, cast: previz.cast, shots: { ...built.shots, 'auto-1': legacy } };
    const inserted = filmScript(stairs + sidewalk + dock).scenes;
    expect(inserted[0]).toMatchObject({ sceneId: 'auto-1', heading: 'EXT. STAIRS' });
    const model = filmPrevizProject(stored, inserted, catalog);
    expect(filmPrevizFrameAt(model, 1, 24)).toBeNull();
    expect(model.project.previz.cuts.map((cut) => cut.sceneId)).toEqual(['dock']);
    expect(filmPrevizProblems(stored, inserted, catalog).unresolvedShotIds).toEqual(['auto-1']);
    expect(buildFilmPreviz(stored, inserted, catalog).previz.shots['auto-1']).toEqual(legacy);

    const withId = filmScript(stairs + sidewalk.replace('Ana waits.', '[[SHOT sidewalk 8s]]\nAna waits.') + dock).scenes;
    expect(relinkFilmPrevizShot(stored, withId, 'auto-1', 'dock')).toBe(stored);
    expect(relinkFilmPrevizShot(stored, withId, 'auto-1', 'auto-1')).toBe(stored);
    const relinked = relinkFilmPrevizShot(stored, withId, 'auto-1', 'sidewalk');
    expect(relinked.shots.sidewalk).toEqual(legacy);
    expect(relinked.shots).not.toHaveProperty('auto-1');
    expect(stored.shots['auto-1']).toEqual(legacy);
    expect(filmPrevizFrameAt(filmPrevizProject(relinked, withId, catalog), 9, 24).camera.focalLengthMm).toBe(57);
  });

  it('does not bind duplicate explicit IDs or an explicit note using a legacy auto ID', () => {
    const plan = filmScript('[[SHOT A 8s]]\nAna waits.\n[[SHOT A 8s]]\nBo waits.\n[[SHOT auto-1 8s]]\nThey leave.');
    const stored = { cast: previz.cast, shots: { A: previz.glance, 'auto-1': previz.reverse } };
    expect(plan.issues).toHaveLength(1);
    expect(buildFilmPreviz(null, plan.scenes, catalog).added).toEqual([]);
    expect(filmPrevizProject(stored, plan.scenes, catalog).project.previz.cuts).toEqual([]);
    expect(filmPrevizProblems(stored, plan.scenes, catalog).unresolvedShotIds).toEqual(['A', 'auto-1']);
  });

  // Catches an unlinked Catalog character silently drawing as a resolved cast member.
  it('reports cast whose Catalog character is no longer linked', () => {
    expect(filmPrevizProblems(previz, scenes, { ...catalog, characters: [{ id: 'cat-ana', name: 'Ana' }] }).unresolvedCast).toEqual([{ id: 'i-bo', name: 'Bo' }]);
  });

  // Catches a new key snapping the figure back to the origin instead of holding where it is.
  it('adds a key that holds the sampled position', () => {
    const shot = keyFilmBlocking(previz.shots.approach, 'i-ana', 0.5, { head: { yaw: 20, pitch: 0, roll: 0 } });
    const track = shot.blocking.find((entry) => entry.instanceId === 'i-ana');
    expect(track.keys).toHaveLength(3);
    expect(track.keys[1]).toMatchObject({ at: 0.5, position: [0, 0, -5], head: { yaw: 20 } });
    expect(sampleFilmBlocking(track, 0.75).position).toEqual([0, 0, -3.5]);
  });
});

describe('Film previz validation', () => {
  const body = (previz) => writersRoomPrevizSchema.safeParse({ baseRevision: null, baseContentHash: 'a'.repeat(64), previz });
  const cast = [{ id: 'i-ana', name: 'Ana' }];

  // Catches unbounded or inconsistent blocking reaching storage.
  it('rejects unknown instances, non-increasing keys, out-of-range values and bad shot IDs', () => {
    expect(body({ cast, shots: { s1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0 }] }] } } }).success).toBe(true);
    expect(body({ cast, shots: { s1: { holderId: 'i-bo' } } }).success).toBe(false);
    expect(body({ cast, shots: { s1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0.5, position: [0, 0, 0], facingDegrees: 0 }, { at: 0.5, position: [0, 0, 0], facingDegrees: 0 }] }] } } }).success).toBe(false);
    expect(body({ cast, shots: { s1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 1.5, position: [0, 0, 0], facingDegrees: 0 }] }] } } }).success).toBe(false);
    expect(body({ cast, shots: { s1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, Number.NaN, 0], facingDegrees: 0 }] }] } } }).success).toBe(false);
    expect(body({ cast, shots: { s1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, head: { yaw: 0, pitch: 120, roll: 0 } }] }] } } }).success).toBe(false);
    expect(body({ cast, shots: { 'bad id!': {} } }).success).toBe(false);
    expect(body({ cast: [...cast, ...cast], shots: {} }).success).toBe(false);
    expect(body({ cast: [{ id: 'i-ana', name: 'Ana', scale: 9 }], shots: {} }).success).toBe(false);
    expect(body({ cast, shots: { s1: { set: { kind: 'builtin', id: 'castle' } } } }).success).toBe(false);
    expect(body({ cast, shots: { s1: { camera: [{ at: 0, position: [0, 1, 0], target: [0, 1, 0], focalLengthMm: 35 }] } } }).success).toBe(false);
  });
});

describe('removing single keyframes (#24900)', () => {
  const cam = { position: [0, 1, 5], target: [0, 1, 0], focalLengthMm: 35 };
  const track = (ats) => ({ instanceId: 'ann', keys: ats.map((at) => ({ at, position: [at, 0, 0], facingDegrees: 0, pose: 'stand' })) });

  it('removes one actor key but never the last', () => {
    const shot = { blocking: [track([0, 0.5, 1])] };
    const next = removeFilmBlockingKey(shot, 'ann', 0.5);
    expect(next.blocking[0].keys.map((key) => key.at)).toEqual([0, 1]);
    const one = { blocking: [track([0])] };
    expect(removeFilmBlockingKey(one, 'ann', 0)).toBe(one);
    expect(removeFilmBlockingKey(shot, 'ann', 0.25)).toBe(shot);
    expect(removeFilmBlockingKey(shot, 'bob', 0)).toBe(shot);
    const close = { blocking: [track([0, 0.5, 0.501])] };
    expect(removeFilmBlockingKey(close, 'ann', 0.5).blocking[0].keys.map((key) => key.at)).toEqual([0, 0.501]);
  });

  it('removes one camera key and clears the track when none remain', () => {
    let shot = keyFilmCamera({ camera: [] }, 0, cam);
    shot = keyFilmCamera(shot, 1, cam);
    shot = removeFilmCameraKey(shot, 1);
    expect(shot.camera.map((key) => key.at)).toEqual([0]);
    expect(removeFilmCameraKey(shot, 0).camera).toEqual([]);
    expect(removeFilmCameraKey(shot, 0.7)).toBe(shot);
  });
});

describe('splitFilmPrevizShot (#24977)', () => {
  const key = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'stand' });
  const previz = { cast: [], shots: { a: {
    set: { kind: 'builtin', id: 'floor' }, viewShotId: null, holderId: null, visibleIds: null, aimId: null,
    blocking: [{ instanceId: 'i-ana', keys: [key(0, 0), key(0.25, 2), key(1, 10)] }],
    camera: [{ at: 0, position: [0, 1, 5], target: [0, 1, 0], focalLengthMm: 30 }, { at: 1, position: [0, 1, 9], target: [0, 1, 0], focalLengthMm: 50 }],
  } } };
  it('keeps every key at its film time across the two halves', () => {
    const next = splitFilmPrevizShot(previz, 'a', 'a-2', 0.5);
    const xAt = (id, film) => sampleFilmBlocking(next.shots[id].blocking[0], film)?.position[0];
    // The shot runs 8 s from 0: the first half is 0..4 s, the second 4..8 s.
    expect(xAt('a', 0.25 / 0.5)).toBeCloseTo(2, 2);
    expect(xAt('a', 1)).toBeCloseTo(sampleFilmBlocking(previz.shots.a.blocking[0], 0.5).position[0], 2);
    expect(xAt('a-2', 0)).toBeCloseTo(xAt('a', 1), 2);
    expect(xAt('a-2', 1)).toBeCloseTo(10, 2);
    expect(next.shots['a-2'].camera[0].focalLengthMm).toBeCloseTo(40, 2);
    expect(next.shots['a-2'].set).toEqual(previz.shots.a.set);
  });
  it('leaves previz alone for an unblocked shot, a used id or a bad fraction', () => {
    expect(splitFilmPrevizShot(previz, 'zz', 'zz-2', 0.5)).toBe(previz);
    expect(splitFilmPrevizShot(previz, 'a', 'a', 0.5)).toBe(previz);
    expect(splitFilmPrevizShot(previz, 'a', 'a-2', 1)).toBe(previz);
  });
});

describe('side-lying poses and hand gestures', () => {
  const sleeper = (hands) => ({
    set: { kind: 'builtin', id: 'floor' },
    blocking: [{ instanceId: 'i-ana', keys: [
      { at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'lie-left' },
      { at: 0.4, position: [0, 0, 0], facingDegrees: 0, pose: 'lie-left', hands: { right: hands } },
      { at: 0.8, position: [0, 0, 0], facingDegrees: 0, pose: 'lie-left' },
    ] }],
  });
  const doc = (shot, cast = [{ id: 'i-ana', name: 'Ana' }]) => ({ cast, shots: { glance: shot } });

  it('validates both sleeping sides and wrist targets, and rejects malformed hands', () => {
    const base = { revision: 'r1' };
    for (const pose of ['lie-left', 'lie-right']) {
      const shot = { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, pose, hands: { left: [0, 1, 0.2], right: [0, 1, 0.2] } }] }] };
      expect(filmPrevizStoredSchema.safeParse({ ...base, ...doc(shot) }).success).toBe(true);
    }
    const bad = (hands) => filmPrevizStoredSchema.safeParse({ ...base, ...doc({ blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, hands }] }] }) }).success;
    expect(bad({ left: [0, 1] })).toBe(false);
    expect(bad({ left: [0, 1, 99] })).toBe(false);
    expect(bad({ left: [0, 1, 0], middle: [0, 1, 0] })).toBe(false);
    expect(bad({ left: [0, Number.NaN, 0] })).toBe(false);
    expect(bad({})).toBe(true);
  });

  it('plays a five-pose draft unchanged: no hands on any sample', () => {
    const { previz } = buildFilmPreviz(null, scenes, catalog);
    const model = filmPrevizProject(previz, scenes, catalog);
    const frame = filmPrevizFrameAt(model, 1, duration);
    expect(frame.actors.length).toBeGreaterThan(0);
    for (const actor of frame.actors) expect(actor.hands).toBeUndefined();
  });

  it('raises, sweeps and rests a hand while the trunk holds, and reverse scrubbing matches forward playback', () => {
    const { previz } = buildFilmPreviz(null, scenes, catalog);
    const shot = sleeper([0.2, 1.1, 0.3]);
    const model = filmPrevizProject({ ...previz, shots: { ...previz.shots, approach: shot } }, scenes, catalog);
    const at = (fraction) => filmPrevizFrameAt(model, 4 * fraction, duration).actors.find((actor) => actor.name === 'Ana');
    const times = [0, 0.1, 0.2, 0.4, 0.6, 0.8, 0.95];
    const forward = times.map(at);
    const backward = [...times].reverse().map(at).reverse();
    expect(backward).toEqual(forward);
    for (const actor of forward) {
      expect(actor.pose).toBe('lie-left');
      expect(actor.position).toEqual([0, 0, 0]);
      expect(actor.head).toEqual({ yaw: 0, pitch: 0, roll: 0 });
    }
    expect(forward[0].hands).toBeUndefined();
    expect(forward[3].hands.right).toEqual({ target: [0.2, 1.1, 0.3], weight: 1 });
    expect(forward[1].hands.right.weight).toBeCloseTo(0.25, 2);
    expect(forward[6].hands).toBeUndefined();
  });

  it('keys hands through keyFilmBlocking and carries a raised hand into an inserted key', () => {
    const shot = sleeper([0.2, 1.1, 0.3]);
    const track = shot.blocking[0];
    expect(sampleFilmBlocking(track, 0.4).hands).toEqual({ right: [0.2, 1.1, 0.3] });
    expect(sampleFilmBlocking(track, 0.1).hands).toBeUndefined();
    const keyed = keyFilmBlocking(shot, 'i-ana', 0.45, { facingDegrees: 10 });
    expect(keyed.blocking[0].keys.find((key) => key.at === 0.45).hands).toEqual({ right: [0.2, 1.1, 0.3] });
    const cleared = keyFilmBlocking(shot, 'i-ana', 0.4, { hands: {} });
    expect(cleared.blocking[0].keys[1].hands).toEqual({});
  });
});

describe('joinFilmPrevizShot (#28487)', () => {
  const key = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'stand' });
  const shot = (keys, extra = {}) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'i-ana', keys }], ...extra });
  const joined = (a, b, fraction = 0.5, side = 'next') => joinFilmPrevizShot(
    { cast: [], shots: { a, b } }, { keptId: 'a', removedId: 'b', side, fraction },
  ).shots.a;

  it('gives a split shot its old marks back', () => {
    const original = shot([key(0, 0), key(0.25, 2), key(0.7, 3), key(1, 10)]);
    for (const fraction of [0.1, 0.4, 0.55, 0.9]) {
      const { a, 'a-2': b } = splitFilmPrevizShot({ cast: [], shots: { a: original } }, 'a', 'a-2', fraction).shots;
      expect(joined(a, b, fraction)).toEqual(original);
    }
  });

  it('keeps each shot\'s marks at their film time, jumping at the cut as the two shots did', () => {
    const track = joined(shot([key(0, 0), key(1, 2)]), shot([key(0, 8), key(1, 10)]), 0.4).blocking[0];
    const xAt = (at) => sampleFilmBlocking(track, at).position[0];
    expect([xAt(0), xAt(0.2), xAt(0.397), xAt(0.4), xAt(0.7), xAt(1)]).toEqual([0, expect.closeTo(1, 1), expect.closeTo(2, 1), 8, 9, 10]);
    // Keeping the later shot lays the same film out in the same order.
    expect(joined(shot([key(0, 8), key(1, 10)]), shot([key(0, 0), key(1, 2)]), 0.4, 'previous').blocking[0]).toEqual(track);
  });

  it('gives both shots their own marks back when it is split where they met', () => {
    const places = ({ blocking: [{ keys }] }) => keys.map(({ at, position }) => [at, position[0]]);
    for (const fraction of [0.4, 4 / 11, 7 / 11]) {
      const merged = joined(shot([key(0, 0), key(1, 2)]), shot([key(0, 8), key(1, 10)]), fraction);
      const { a, b } = splitFilmPrevizShot({ cast: [], shots: { a: merged } }, 'a', 'b', fraction).shots;
      expect([places(a), places(b)], `${fraction}`).toEqual([[[0, 0], [1, 2]], [[0, 8], [1, 10]]]);
    }
  });

  it('holds the kept marks over a shot that was blocked on another set or not at all', () => {
    const kept = shot([key(0, 0), key(1, 4)]);
    const squeezed = [key(0, 0), key(0.5, 4)];
    expect(joined(kept, shot([key(0, 9)], { set: { kind: 'builtin', id: 'room' } })).blocking[0].keys).toEqual(squeezed);
    expect(joined(kept, undefined).blocking[0].keys).toEqual(squeezed);
  });
});

describe('joinFilmPrevizShot saves what the server accepts (#28487)', () => {
  // A seeded generator, so a failing run repeats.
  let seed = 28487;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const times = (count) => Array.from({ length: count }, (_key, i) => (i === count - 1 ? 1 : Math.round((i / (count - 1)) * 1000) / 1000));
  const camera = (x, ats) => ats.map((at) => ({ at, position: [x + at, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }));
  const shot = (x, ats = [0, 1]) => ({ set: { kind: 'builtin', id: 'floor' }, camera: camera(x, ats),
    blocking: [{ instanceId: 'i-ana', keys: ats.map((at) => ({ at, position: [x + at, 0, 0], facingDegrees: 0, pose: 'stand' })) }] });
  // Merges the shots of these lengths into the first (or, `backwards`, the last), one at a time, checking every result as
  // the save route does.
  const mergeAll = (lengths, { backwards = false, keys = () => [0, 1] } = {}) => {
    let previz = { cast: [{ id: 'i-ana', name: 'Ana' }], shots: Object.fromEntries(lengths.map((_sec, i) => [`s${i}`, shot(i * 3, keys())])) };
    const order = lengths.map((_sec, i) => i);
    const [kept, ...rest] = backwards ? order.reverse() : order;
    let total = lengths[kept];
    for (const i of rest) {
      const fraction = (backwards ? lengths[i] : total) / (total + lengths[i]);
      previz = joinFilmPrevizShot(previz, { keptId: `s${kept}`, removedId: `s${i}`, side: backwards ? 'previous' : 'next', fraction });
      total += lengths[i];
      const saved = writersRoomPrevizSchema.safeParse({ baseRevision: null, baseContentHash: 'a'.repeat(64), previz });
      expect(saved.error?.issues, lengths.join('/')).toBeUndefined();
    }
    return previz.shots[`s${kept}`];
  };

  it('keeps the cut of an earlier merge when a long third shot shrinks it', () => {
    const joined = mergeAll([1, 1, 6]);
    // The first shot's camera still plays its whole move inside its own eighth of the shot.
    expect(sampleFilmCamera(joined, 0.123).position[0]).toBeGreaterThan(0.9);
    expect(sampleFilmCamera(joined, 0.125).position[0]).toBe(3);
  });

  it('stays valid over random runs of up to six shots', () => {
    for (let run = 0; run < 400; run += 1) {
      const lengths = Array.from({ length: 3 + Math.floor(random() * 4) }, () => Math.round((1 + random() * (run % 2 ? 7 : 40)) * 10) / 10);
      mergeAll(lengths, { backwards: run % 4 < 2, keys: () => times(2 + Math.floor(random() * 6)) });
    }
  });

  it('keeps the saved view of a kept shot when the other one has camera keys', () => {
    const { camera: _keys, ...viewed } = { ...shot(0), viewShotId: 'floor-wide' };
    const previz = { cast: [], shots: { a: viewed, b: shot(5) } };
    const joined = joinFilmPrevizShot(previz, { keptId: 'a', removedId: 'b', side: 'next', fraction: 0.5 }).shots.a;
    expect(joined.viewShotId).toBe('floor-wide');
    expect(joined.camera).toBeUndefined();
    expect(joined.blocking[0].keys.at(-1).position[0]).toBe(6);
  });
});

describe('retimeFilmPreviz keeps marks and camera keys at their film time (#28669)', () => {
  const key = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'stand' });
  const lens = (at, x) => ({ at, position: [x, 2, 9], target: [0, 1, 0], focalLengthMm: 50 });
  const shot = (keys, camera) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'i-ana', keys }], ...(camera && { camera }) });
  // Shot `b` runs from 4 s to 8 s. Ana and the camera reach x = 4 at 6 s, and x = 6 at 8 s.
  const SCRIPT = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 4s]]\nTwo.\n\n[[SHOT c 4s]]\nThree.';
  const previz = { cast: [{ id: 'i-ana', name: 'Ana' }], shots: {
    a: shot([key(0, 0), key(1, 8)]), b: shot([key(0, 0), key(0.5, 4), key(1, 6)], [lens(0, 0), lens(0.5, 4), lens(1, 6)]), c: shot([key(0.5, 1)]),
  } };
  const scenesOf = (script) => filmScript(script).scenes;
  const moved = (script) => retimeFilmPreviz(previz, blockingRetimes(scenesOf(SCRIPT), scenesOf(script)));
  const place = (script) => (id) => scenesOf(script).find(({ sceneId }) => sceneId === id);
  // Where Ana and the camera are at film second `sec`, in the shot `id` of `script`.
  const at = (state, script, id, sec) => {
    const { startSec, endSec } = place(script)(id);
    const fraction = (sec - startSec) / (endSec - startSec);
    return [sampleFilmBlocking(state.shots[id].blocking[0], fraction), sampleFilmCamera(state.shots[id], fraction)].map((sample) => sample?.position[0]);
  };
  const timesOf = (state, id) => [state.shots[id].blocking[0].keys, state.shots[id].camera ?? []].map((keys) => keys.map((item) => item.at));

  it.each([
    ['earlier', 3, [[0.2, 0.6, 1], [0.2, 0.6, 1]]],
    ['later', 5, [[0, 0.333, 1], [0, 0.333, 1]]],
  ])('with the start moved %s', (_name, cut, times) => {
    const script = moveFilmShotCut(SCRIPT, 'b', 'start', cut);
    const next = moved(script);
    expect(timesOf(next, 'b')).toEqual(times);
    for (const sec of [5, 5.5, 6, 7, 8]) near(at(next, script, 'b', sec), at(previz, SCRIPT, 'b', sec));
    expect(at(next, script, 'b', 6)).toEqual([expect.closeTo(4, 2), expect.closeTo(4, 2)]);
    // The shot before the cut keeps its walk too, and the one after the pair did not move.
    expect(at(next, script, 'a', Math.min(cut, 4))[0]).toBeCloseTo(Math.min(cut, 4) * 2, 2);
    expect(next.shots.c).toBe(previz.shots.c);
  });

  it('with the end moved, and a shortened shot holds where they were at that moment', () => {
    const shorter = setFilmShotLength(SCRIPT, 'b', 3);
    const cut = moved(shorter);
    expect(timesOf(cut, 'b')).toEqual([[0, 0.667, 1], [0, 0.667, 1]]);
    expect(at(cut, shorter, 'b', 7)).toEqual([5, 5]);
    near(at(cut, shorter, 'b', 6), [4, 4]);
    const longer = setFilmShotLength(SCRIPT, 'b', 8);
    const grown = moved(longer);
    expect(timesOf(grown, 'b')).toEqual([[0, 0.25, 0.5], [0, 0.25, 0.5]]);
    expect(at(grown, longer, 'b', 12)).toEqual([6, 6]);
    // The shots after it moved whole.
    expect([cut.shots.c, grown.shots.c, cut.shots.a]).toEqual([previz.shots.c, previz.shots.c, previz.shots.a]);
  });

  it('with both ends moved by the same second', () => {
    const script = moveFilmShotCut(moveFilmShotCut(SCRIPT, 'b', 'start', 5), 'c', 'start', 9);
    near(at(moved(script), script, 'b', 6), [4, 4]);
  });

  it.each([
    ['one shot got longer and a cut after it moved', moveFilmShotCut(setFilmShotLength(SCRIPT, 'a', 7), 'c', 'start', 10), { a: [0, 4, 7], b: [0, 4, 3], c: [-1, 4, 5] }],
    ['a cut moved and a shot after it got longer', setFilmShotLength(moveFilmShotCut(SCRIPT, 'b', 'start', 5), 'c', 7), { a: [0, 4, 5], b: [1, 4, 3], c: [0, 4, 7] }],
    ['two shots got longer', setFilmShotLength(setFilmShotLength(SCRIPT, 'a', 6), 'b', 5), { a: [0, 4, 6], b: [0, 4, 5] }],
    ['the shots before it left the script', '[[SHOT c 4s]]\nThree.', {}],
    ['a shot was added before it', SCRIPT.replace('[[SHOT b', '[[SHOT new 2s]]\nNew.\n\n[[SHOT b'), {}],
    ['two shots changed places', '[[SHOT b 4s]]\nTwo.\n\n[[SHOT a 4s]]\nOne.\n\n[[SHOT c 4s]]\nThree.', {}],
  ])('knows a cut that moved from a shot that moved whole when %s', (_name, script, expected) => {
    expect(Object.fromEntries(blockingRetimes(scenesOf(SCRIPT), scenesOf(script))
      .map(({ shotId, startDelta, oldLengthSec, newLengthSec }) => [shotId, [startDelta, oldLengthSec, newLengthSec]]))).toEqual(expected);
  });

  it('leaves one key that holds when all marks fall outside, and a track with a single key alone', () => {
    const early = { ...previz, shots: { b: shot([key(0, 0), key(0.2, 3)], [lens(0.5, 4)]) } };
    const next = retimeFilmPrevizShot(early, 'b', { startDelta: 2, oldLengthSec: 4, newLengthSec: 2 });
    expect(next.shots.b.blocking[0].keys).toEqual([expect.objectContaining(key(0, 3))]);
    expect(next.shots.b.camera).toBe(early.shots.b.camera);
    const late = retimeFilmPrevizShot({ ...previz, shots: { b: shot([key(0.7, 5), key(1, 9)]) } }, 'b', { startDelta: 0, oldLengthSec: 4, newLengthSec: 2 });
    expect(late.shots.b.blocking[0].keys).toEqual([expect.objectContaining(key(0, 5))]);
    expect(retimeFilmPrevizShot(previz, 'c', { startDelta: 1, oldLengthSec: 4, newLengthSec: 3 })).toBe(previz);
    expect(retimeFilmPrevizShot(previz, 'none', { startDelta: 1, oldLengthSec: 4, newLengthSec: 3 })).toBe(previz);
  });

  it('stays what the server accepts when many marks fall close together', () => {
    const many = (count, make) => Array.from({ length: count }, (_item, i) => make(Math.round((i / (count - 1)) * 1000) / 1000, i % 7));
    const full = { cast: previz.cast, shots: { b: shot(many(120, key), many(60, lens)) } };
    for (const startDelta of [-3000, -1, 0, 0.5, 0.9999]) {
      for (const newLengthSec of [0.1, 0.7, 1.3, 40, 3600]) {
        const next = retimeFilmPrevizShot(full, 'b', { startDelta, oldLengthSec: 1, newLengthSec });
        expect(writersRoomPrevizSchema.shape.previz.safeParse(next).error?.issues, `${startDelta}/${newLengthSec}`).toBeUndefined();
      }
    }
  });
});

describe('Film blocking copied to other shots', () => {
  const previz = blockedDraft();
  const ana = (position) => ({ instanceId: 'i-ana', keys: [{ at: 0, position, facingDegrees: 0, pose: 'stand' }] });
  const copy = (doc, from, to, options) => copyFilmPrevizShot(doc, from, to, options).shots;

  it('gives people and set to the chosen shots, which keep their own camera, and blocks an unblocked one', () => {
    const camera = keyFilmCamera({}, 0, { position: [1, 2, 3], target: [0, 1, 0], focalLengthMm: 50 }).camera;
    const doc = { ...previz, shots: { pov: previz.shots.pov, reverse: { ...previz.shots.reverse, holderId: null, camera } } };
    const shots = copy(doc, 'pov', ['reverse', 'glance', 'pov'], { people: true });
    for (const id of ['reverse', 'glance']) {
      expect(shots[id].set).toEqual(previz.shots.pov.set);
      expect(shots[id].blocking).toEqual(previz.shots.pov.blocking);
    }
    expect(shots.reverse.camera).toEqual(camera);
    expect(shots.glance).toMatchObject({ holderId: null, viewShotId: null });
    expect(shots.pov).toBe(previz.shots.pov);
    expect(writersRoomPrevizSchema.shape.previz.safeParse({ ...doc, shots }).success).toBe(true);
  });

  it('places people where a walk ended, one mark each', () => {
    const track = copy(previz, 'approach', ['pov'], { people: true, hold: true }).pov.blocking[0];
    expect(track.keys).toEqual([expect.objectContaining({ at: 0, position: [0, 0, -2] })]);
    expect(writersRoomPrevizSchema.shape.previz.safeParse(copyFilmPrevizShot(previz, 'approach', ['pov'], { people: true, hold: true })).success).toBe(true);
  });

  // Catches a camera that rides or aims at someone who left, or a saved view of another set.
  it('drops a saved view of another set and a point of view or aim on someone who is not copied', () => {
    const doc = { ...previz, shots: { approach: previz.shots.approach, 'two-shot': { ...previz.shots['two-shot'], holderId: 'i-bo', aimId: 'i-bo' } } };
    expect(copy(doc, 'approach', ['two-shot'], { people: true })['two-shot']).toMatchObject({ viewShotId: null, holderId: null, aimId: null, set: previz.shots.approach.set });
  });

  it('shows whoever held the source camera where they no longer hold it', () => {
    const doc = { ...previz, shots: { pov: { ...previz.shots.pov, visibleIds: ['i-bo'] } } };
    expect(copy(doc, 'pov', ['glance'], { people: true }).glance.visibleIds).toEqual(['i-bo', 'i-ana']);
  });

  it('copies the camera alone to blocked shots, without a view of another set or a person who is not there', () => {
    const doc = { ...previz, shots: {
      'two-shot': { ...previz.shots['two-shot'], aimId: 'i-bo', holderId: null },
      reverse: { set: { kind: 'builtin', id: 'room' }, blocking: [ana([0, 0, 0])] },
    } };
    const shots = copy(doc, 'two-shot', ['reverse', 'glance'], { camera: true });
    expect(shots.reverse).toMatchObject({ viewShotId: null, aimId: null, set: doc.shots.reverse.set, blocking: doc.shots.reverse.blocking });
    expect(shots).not.toHaveProperty('glance');
    const both = copy(doc, 'two-shot', ['reverse'], { people: true, camera: true }).reverse;
    expect(both).toMatchObject({ viewShotId: 'side', aimId: 'i-bo', set: doc.shots['two-shot'].set });
  });

  it('refuses a copy over the key limit in words and changes nothing', () => {
    const keys = Array.from({ length: 120 }, (_, i) => ({ at: i / 120, position: [0, 0, 0], facingDegrees: 0 }));
    const big = { set: { kind: 'builtin', id: 'floor' }, blocking: Array.from({ length: 40 }, (_, i) => ({ instanceId: `i-${i}`, keys })) };
    const doc = { cast: [], shots: { a: big } };
    const to = ['b', 'c', 'd', 'e'];
    expect(filmPrevizCopyRefusal(doc, 'a', to, { people: true })).toMatch(/at most 20,000 marks and camera keys.*24,000/);
    expect(copyFilmPrevizShot(doc, 'a', to, { people: true })).toBe(doc);
    expect(filmPrevizCopyRefusal(doc, 'a', to, { people: true, hold: true })).toBeNull();
  });
});
