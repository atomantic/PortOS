import { describe, expect, it } from 'vitest';
import { FACE, syntheticFaceGlb } from '../../test/helpers/syntheticFaceGlb.js';
import { AVATAR_PRESETS } from './humanoidAvatarSpec.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';
import { compareFaceSurface, MAX_SURFACE_ELEMENTS, SURFACE_LIMITS } from './faceSurfaceQuality.js';

const EDGE = 0.0025; // The sheet's edge length at its default density.
const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.577, 0.577, 0.577]];
const base = syntheticFaceGlb();
const against = options => compareFaceSurface(base, syntheticFaceGlb(options));
const failed = result => result.failures.map(({ pose, check, region }) => `${pose} ${check} ${region}`);
/** A bump of `height` along `way`, `width` wide, on top of the vertex's own place. */
const bump = ([cx, cy], width, height, way) => (x, y, point) => {
  const share = height * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / width ** 2);
  return point.map((value, axis) => value + way[axis] * share);
};
/** Only the vertex nearest `place` moves. */
const pull = ([cx, cy], edges, way) => (_x, _y, point, column, row) =>
  (column === Math.round((cx / 0.16 + 0.5) * 64) && row === Math.round((cy / 0.2 + 0.5) * 80) ? point.map((value, axis) => value + way[axis] * edges * EDGE) : point);
/** Neighbors around `place` pushed opposite ways along z. */
const crumple = ([cx, cy], edges, radius = 0.012) => (x, y, [px, py, pz], column, row) =>
  [px, py, pz + (Math.hypot(x - cx, y - cy) < radius ? ((column + row) % 2 ? 1 : -1) * edges * EDGE : 0)];

describe('face surface quality', () => {
  it('finds no change in an unchanged mesh, and names the regions the file identifies', () => {
    const result = against({});
    expect(result).toMatchObject({ status: 'accepted', geometryChanged: false, failures: [], mesh: { name: 'Face', vertices: 65 * 81, triangles: 64 * 80 * 2 },
      neutral: { whole: { gradientJump: 0, foldChangeDegrees: 0, flippedTriangles: 0, collapsedTriangles: 0 } } });
    expect(Object.fromEntries(Object.entries(result.neutral.regions).map(([id, region]) => [id, region.identifiedBy]))).toEqual({
      eyelids: 'face-controls', 'nasal-bridge': 'facial-joints', 'nasal-wings': 'face-controls', 'lip-rim': 'face-controls', cheeks: 'face-controls', chin: 'facial-joints',
    });
    expect(result.expressions.map(({ id, status }) => [id, status])).toEqual([['jaw-open', 'accepted'], ['blink', 'accepted'], ['smile', 'accepted'], ['pucker', 'accepted']]);
  });

  it('says which regions a file does not identify instead of guessing, and still measures there', () => {
    const plain = syntheticFaceGlb({ joints: false });
    const result = compareFaceSurface(plain, syntheticFaceGlb({ joints: false, move: crumple(FACE.chin, 0.25) }));
    expect(result.neutral.regions.chin).toEqual({ status: 'not-identified' });
    expect(result.neutral.regions['nasal-bridge']).toEqual({ status: 'not-identified' });
    expect(result.status).toBe('rejected');
    expect(result.failures.every(({ region }) => region === null)).toBe(true);
  });

  // The two families the limits were set between. Both margins are held here,
  // so a changed limit or measure has to be justified against them.
  it('keeps bounded smooth edits well inside the limits, in every region and direction', () => {
    for (const place of Object.values(FACE)) for (const width of [0.01, 0.015]) for (const way of AXES) {
      const result = against({ move: bump(place, width, width / 2, way) });
      const poses = [result.neutral.whole, ...Object.values(result.neutral.regions), ...result.expressions];
      expect(result.failures).toEqual([]);
      expect(Math.max(...poses.map(pose => pose.gradientJump))).toBeLessThan(SURFACE_LIMITS.gradientJump * 0.6);
      expect(Math.max(...poses.map(pose => pose.foldChangeDegrees))).toBeLessThan(SURFACE_LIMITS.foldChangeDegrees * 0.7);
    }
  });

  it('accepts a longer nose, a different head shape and another scale, axis and unit', () => {
    expect(against({ move: bump(FACE.noseTip, 0.012, 0.02, [0, 0, 1]) }).status).toBe('accepted');
    expect(against({ move: bump(FACE.chin, 0.02, 0.03, [0, -1, 0]) }).status).toBe('accepted');
    const turned = ([x, y, z]) => [x * 100, z * 100, -y * 100];
    const moved = against({ move: (_x, _y, point) => turned(point), control: (_name, offset) => turned(offset) });
    expect(moved).toMatchObject({ status: 'accepted', neutral: { whole: { gradientJump: 0, flippedTriangles: 0 } } });
    const [first, ...others] = AVATAR_PRESETS.slice(0, 4).map(preset => buildProceduralHumanoidGlb(preset.spec).glb);
    for (const other of others) expect(compareFaceSurface(first, other)).toMatchObject({ status: 'accepted', geometryChanged: true, mesh: { name: 'Head' } });
  });

  it('rejects one vertex pulled out of its surroundings, in any region and direction', () => {
    const regions = { bridge: 'nasal-bridge', wing: 'nasal-wings', eyelid: 'eyelids', lip: 'lip-rim', cheek: 'cheeks', chin: 'chin', noseTip: null };
    for (const [name, place] of Object.entries(FACE)) for (const way of AXES.slice(0, 3)) {
      const result = against({ move: pull(place, 1, way) });
      expect(result.status, name).toBe('rejected');
      expect(failed(result)).toContain(`neutral gradientJump ${regions[name]}`);
      const { value } = result.failures.find(({ check }) => check === 'gradientJump');
      expect(value).toBeGreaterThan(SURFACE_LIMITS.gradientJump * 1.4);
    }
  });

  it('rejects a face that fits its landmarks better but is pinched, and accepts the smooth one that fits worse', () => {
    const landmarks = [FACE.wing, FACE.eyelid, FACE.lip];
    const goal = EDGE;
    const pinched = (x, y, point, column, row) => landmarks.reduce((at, mark) => pull(mark, 1, [1, 0, 0])(x, y, at, column, row), point);
    const smooth = (x, y, point) => landmarks.reduce((at, mark) => bump(mark, 0.01, goal * 0.7, [1, 0, 0])(x, y, at), point);
    const error = move => landmarks.reduce((total, [x, y]) => {
      const [column, row] = [Math.round((x / 0.16 + 0.5) * 64), Math.round((y / 0.2 + 0.5) * 80)];
      const at = [(column / 64 - 0.5) * 0.16, (row / 80 - 0.5) * 0.2];
      return total + Math.abs(goal - (move(...at, [...at, 0], column, row)[0] - at[0]));
    }, 0) / landmarks.length;
    expect(error(pinched)).toBeLessThan(error(smooth) / 2);
    expect(against({ move: smooth })).toMatchObject({ status: 'accepted', geometryChanged: true });
    const result = against({ move: pinched });
    expect(result.status).toBe('rejected');
    for (const region of ['nasal-wings', 'eyelids', 'lip-rim']) expect(result.neutral.regions[region].status).toBe('rejected');
    expect(result.neutral.regions.chin.status).toBe('accepted');
  });

  it('names folds, inverted triangles and collapsed triangles with the region and a vertex to look at', () => {
    const crumpled = against({ move: crumple(FACE.lip, 0.1) });
    expect(failed(crumpled)).toEqual(expect.arrayContaining(['neutral foldChangeDegrees lip-rim']));
    expect(crumpled.failures[0]).toMatchObject({ limit: expect.any(Number), vertex: expect.any(Number) });

    // A fold: the cheek slides over itself.
    const folded = against({ move: (x, y, [px, py, pz]) => [x > 0.044 && x < 0.056 && Math.abs(y + 0.015) < 0.012 ? px - 2.5 * (x - 0.044) : px, py, pz] });
    expect(failed(folded)).toContain('neutral flippedTriangles cheeks');
    const collapsed = against({ move: (x, y, point) => (Math.hypot(x, y - FACE.chin[1]) < 0.006 ? [0, FACE.chin[1], point[2]] : point) });
    expect(failed(collapsed)).toContain('neutral collapsedTriangles chin');
    expect(failed(against({ reverse: true })).filter(entry => entry.includes('flippedTriangles')).length).toBeGreaterThan(0);
    const broken = against({ move: (x, y, point) => (Math.hypot(x, y - FACE.chin[1]) < 0.006 ? [NaN, Infinity, 0] : point) });
    expect(failed(broken)).toContain('neutral collapsedTriangles chin');
  });

  it('measures the face controls as well: a control that tears, and one that no longer moves', () => {
    let vertex = 0;
    const torn = against({ control: (name, offset) => (name === 'eyeBlinkLeft' && offset[1] < -0.002 ? [0, offset[1], (vertex++ % 2 ? 1 : -1) * 0.001] : offset) });
    expect(torn.neutral.whole.gradientJump).toBe(0);
    expect(new Set(torn.failures.map(({ pose, region }) => `${pose} ${region}`))).toEqual(new Set(['blink eyelids']));
    const still = against({ control: (name, offset) => (name === 'jawOpen' ? offset.map(value => value / 10) : offset) });
    expect(still.failures).toEqual([{ pose: 'jaw-open', check: 'minimumControlTravel', region: null, value: 0.1, limit: 0.25 }]);
  });

  it('does not call a change of material or lighting mesh damage', () => {
    const repainted = against({ edit: (doc) => { doc.materials[0] = { pbrMetallicRoughness: { baseColorFactor: [0.2, 0.1, 0.4, 1], roughnessFactor: 0.1 }, emissiveFactor: [1, 1, 1] }; } });
    expect(repainted).toMatchObject({ status: 'accepted', geometryChanged: false, failures: [] });
  });

  it('counts a shape the file leaves switched on as part of the face', () => {
    expect(against({ edit: (doc) => { doc.meshes[0].weights = [1, 0, 0, 0, 0, 0, 0, 0]; } })).toMatchObject({ geometryChanged: true });
    for (const weights of [Array(65).fill(1), ['1'], { 0: 1 }]) {
      expect(against({ edit: (doc) => { doc.meshes[0].weights = weights; } })).toMatchObject({ status: 'not-evaluated', reason: 'changed-topology' });
    }
  });

  it('is not evaluated, never passed, when no fair comparison exists', () => {
    expect(against({ columns: 65 })).toMatchObject({ status: 'not-evaluated', reason: 'changed-topology' });
    expect(compareFaceSurface(new Uint8Array(64), base)).toMatchObject({ status: 'not-evaluated', reason: 'baseline-unavailable' });
    const silent = syntheticFaceGlb({ edit: (doc) => { doc.meshes[0].extras.targetNames = doc.meshes[0].extras.targetNames.map((_, index) => `shape_${index}`); } });
    expect(compareFaceSurface(silent, base)).toMatchObject({ status: 'not-evaluated', reason: 'baseline-unavailable' });
    const points = syntheticFaceGlb({ edit: (doc) => { doc.meshes[0].primitives[0].mode = 0; } });
    expect(compareFaceSurface(points, points)).toMatchObject({ status: 'not-evaluated', reason: 'baseline-unavailable' });
    for (const made of [against({ columns: 65 }), compareFaceSurface(points, points)]) expect(made).not.toHaveProperty('failures');
  });

  it('refuses untrusted geometry that points outside itself, and does not measure a mesh over the size limit', () => {
    const reach = syntheticFaceGlb({ edit: (doc) => { doc.accessors[0].count = 1e9; } });
    expect(() => compareFaceSurface(base, reach)).toThrow(/exceeds its embedded buffer/);
    // The index list is valid, its vertices are not there.
    const outside = syntheticFaceGlb({ edit: (doc) => { doc.accessors[0].count = 10; for (const target of doc.accessors.slice(2)) target.count = 10; } });
    expect(compareFaceSurface(outside, outside)).toMatchObject({ status: 'not-evaluated', reason: 'baseline-unavailable' });
    // Many parts can share one small buffer: their sum is what is limited.
    const shared = syntheticFaceGlb({ edit: (doc) => { doc.meshes[0].primitives = Array.from({ length: Math.ceil(MAX_SURFACE_ELEMENTS / (65 * 81)) + 1 }, () => doc.meshes[0].primitives[0]); } });
    expect(compareFaceSurface(shared, shared)).toMatchObject({ status: 'not-evaluated', reason: 'too-large' });
  });

  it('joins a mesh split into parts where they meet, and reports a seam that opens', () => {
    const still = (_x, _y, point) => point;
    const parts = syntheticFaceGlb({ upper: still });
    const smooth = bump(FACE.lip, 0.03, 0.01, [0, 0, 1]);
    expect(compareFaceSurface(parts, syntheticFaceGlb({ move: smooth, upper: smooth }))).toMatchObject({ status: 'accepted', neutral: { whole: { comparedTriangles: 64 * 80 * 2 } } });
    // Each part alone stays perfectly smooth: only the join shows the gap.
    const open = compareFaceSurface(parts, syntheticFaceGlb({ move: still, upper: (_x, _y, [x, y, z]) => [x, y + EDGE, z] }));
    expect(failed(open)).toContain('neutral gradientJump null');
  });
});
