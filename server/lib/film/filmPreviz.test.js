import { describe, expect, it } from 'vitest';
import {
  buildFilmPreviz, filmPrevizFrameAt, filmPrevizProblems, filmPrevizProject, keyFilmBlocking, keyFilmCamera,
  pruneFilmPrevizShots, sampleFilmBlocking, sampleFilmCamera,
} from './filmPreviz.js';
import { filmPrevizStoredSchema, writersRoomPrevizSchema } from './filmPrevizValidation.js';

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
    const withNew = [...scenes.filter((scene) => scene.sceneId !== 'reverse'), { sceneId: 'auto-6', startSec: 16, endSec: 24, action: 'Bo waits.', dialogue: [], estimated: true }];
    const { previz: built, added } = buildFilmPreviz(previz, withNew, catalog);
    expect(added).toEqual(['auto-6']);
    for (const id of SHOTS) expect(built.shots[id]).toEqual(previz.shots[id]);
    expect(built.shots['auto-6'].blocking.map((track) => track.instanceId)).toEqual(['i-bo']);
    const problems = filmPrevizProblems(built, withNew, catalog);
    expect(problems.removedShotIds).toEqual(['reverse']);
    expect(problems.provisionalShotIds).toEqual(['auto-6']);
    expect(Object.keys(pruneFilmPrevizShots(built, withNew).shots)).not.toContain('reverse');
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
