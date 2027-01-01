/**
 * Measure whether a reshaped face mesh kept a clean surface, against its baseline on the same topology.
 *
 * Every number is a comparison with the baseline, so an eyelid rim or nostril
 * that is tightly folded in the original counts as zero change. Nothing here
 * judges likeness, and nothing is a score: each check has one limit, and a
 * comparison that cannot be made says why instead of passing.
 *
 * What is compared, after removing a uniform scale and rotation of the whole
 * mesh (a DCC can re-export in other units or axes):
 * - gradient jump: how abruptly the movement changes from one triangle to its
 *   neighbor, as movement per unit of length. A large but smooth stretch
 *   changes it little; neighbors pulled in different directions change it a lot.
 * - fold change: how far the angle between two neighboring triangles turned.
 * - flipped and collapsed triangles that were sound in the baseline.
 * Edge strain (movement difference along an edge over its length) is reported
 * too, without a limit: a longer nose strains edges without damaging them.
 *
 * Where the limits come from (faceSurfaceQuality.test.js generates the fixtures
 * and holds both margins), on a face sheet with 2.5 mm edges:
 * - Smooth bumps as high as half their width, at every named region and in
 *   every direction, jump by at most 0.22 and turn a fold by at most 20 degrees.
 *   Bumps higher than they are wide still stay under 0.35 and 27 degrees.
 * - One vertex pulled one edge length jumps by 0.6 and more; half an edge
 *   length in a named region by 0.49 and more. Neighbors pushed opposite ways
 *   by a tenth of an edge turn folds by 40 degrees.
 * The limits, 0.4 and 30 degrees, lie between the two families.
 */
import { Matrix3 } from 'three/src/math/Matrix3.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { blenderCheckExpression } from '../blenderCheckRecipes.js';
import { parseGlb, readAccessor } from './glbContainer.js';
import { detectFaceMorphs, extractMeshTargetNames, sceneMeshTransforms } from './metahumanImport.js';

const FLOAT = 5126;
const INDEX_TYPES = [5121, 5123, 5125];
/** The largest face mesh that is measured; a full-detail native head is well under 100,000 of either. */
export const MAX_SURFACE_ELEMENTS = 250_000;
export const SURFACE_LIMITS = Object.freeze({ gradientJump: 0.4, foldChangeDegrees: 30, flippedTriangles: 0, collapsedTriangles: 0, minimumControlTravel: 0.25 });
// The jump, fold and strain figures are the value left after setting aside the worst
// 1% of edges, but never more than four: one bad vertex spoils at least six.
const SET_ASIDE_SHARE = 0.01;
const SET_ASIDE_MOST = 4;
// Twice the area over the longest edge squared: 0.87 for an equilateral
// triangle. Below `sliver` a baseline triangle has no dependable direction.
const SLIVER = 0.02;
const COLLAPSED = 0.002;
const COLLAPSED_AREA = 0.01;
const MIN_REGION_TRIANGLES = 12;
// Many shapes can share one small buffer, so the number that is read has its own limit.
const MAX_CONTROLS_READ = 64;
const NONE = 0xffffffff;
const EXPRESSIONS = ['jaw-open', 'blink', 'smile', 'pucker'];

// The file's own names are the only source of a region: the facial joints that
// carry a vertex or, without such joints, the face controls that move it.
// Matched on lower-case letters and digits.
const REGIONS = Object.freeze({
  eyelids: { joint: /eyelid/, control: /eyeblink|eyesclosed/ },
  'nasal-bridge': { joint: /nos(?:e|al)bridge/ },
  'nasal-wings': { joint: /nostril|nos(?:e|al)wing/, control: /nosesneer|nostril|nosewrinkle/ },
  'lip-rim': { joint: /lip(?:upper|lower|corner)(?!.*skin)/, control: /mouth(?:pucker|funnel|press|roll)|lip(?:pressor|pucker|funneler|suck)|mouthlips(?:purse|press)/ },
  cheeks: { joint: /cheek/, control: /cheek(?:puff|squint|raise|blow|suck)/ },
  chin: { joint: /chin/, control: /chin(?:raise|compress)/ },
});
export const SURFACE_REGIONS = Object.freeze(Object.keys(REGIONS));

const plain = name => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const notEvaluated = (reason, detail) => ({ status: 'not-evaluated', reason, detail });

const counts = (doc, mesh) => (Array.isArray(mesh?.primitives) ? mesh.primitives : []).map((prim) => {
  const vertices = doc.accessors[prim?.attributes?.POSITION]?.count ?? 0;
  return [vertices, prim?.indices === undefined ? vertices : doc.accessors[prim.indices]?.count ?? 0];
});
const sum = (list, column) => list.reduce((total, row) => total + row[column], 0);

/** Add `weight` times each primitive's VEC3 stream to `out`; false when one is missing or has another length. */
function addPositions({ doc, bytes, mesh }, pick, weight, out) {
  let at = 0;
  for (const prim of mesh.primitives) {
    const count = doc.accessors[prim.attributes.POSITION].count;
    const points = readAccessor(doc, bytes, pick(prim), 'VEC3', [FLOAT]);
    if (points?.count !== count) return false;
    for (let row = 0; row < count; row++) for (let axis = 0; axis < 3; axis++) out[at++] += points.read(row, axis) * weight;
  }
  return true;
}

/** One mesh as a single list of neutral-pose points and triangles, or null when it is not a plain triangle mesh. */
function readSurface(doc, bin, meshIndex, instance) {
  const mesh = doc.meshes[meshIndex];
  const bytes = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const sizes = counts(doc, mesh);
  const source = { doc, bytes, mesh, meshIndex };
  const points = new Float64Array(sum(sizes, 0) * 3);
  const triangles = new Uint32Array(sum(sizes, 1));
  if (!points.length || !triangles.length || triangles.length % 3) return null;
  let first = 0;
  let corner = 0;
  for (const [index, prim] of mesh.primitives.entries()) {
    const [vertices, corners] = sizes[index];
    const list = prim.indices === undefined ? null : readAccessor(doc, bytes, prim.indices, 'SCALAR', INDEX_TYPES);
    if ((prim.mode ?? 4) !== 4 || corners % 3 || (prim.indices !== undefined && !list)) return null;
    for (let row = 0; row < corners; row++) {
      const vertex = list ? list.read(row) : row;
      if (vertex >= vertices) return null;
      triangles[corner++] = first + vertex;
    }
    first += vertices;
  }
  if (!addPositions(source, prim => prim.attributes.POSITION, 1, points)) return null;
  // Shapes the file leaves switched on are part of the face it shows.
  const weights = instance?.weights ?? mesh.weights ?? [];
  const shown = Array.isArray(weights) ? weights.flatMap((weight, slot) => weight === 0 ? [] : [[slot, weight]]) : null;
  if (!shown || shown.length > MAX_CONTROLS_READ) return null;
  for (const [slot, weight] of shown) {
    if (!Number.isFinite(weight) || !addPositions(source, prim => prim.targets?.[slot]?.POSITION, weight, points)) return null;
  }
  return { ...source, points, triangles };
}

/** How far a check expression moves each vertex: null when the mesh lacks one of its controls. */
function expressionTravel(surface, controls) {
  const travel = new Float64Array(surface.points.length);
  for (const { id } of controls) {
    const slot = surface.controls[id];
    if (!Number.isInteger(slot) || !addPositions(surface, prim => prim.targets?.[slot]?.POSITION, 1, travel)) return null;
  }
  return travel;
}

/** The same three vertices per triangle. A reversed order is kept: it turns that triangle inside out. */
function sameTriangles(one, two) {
  for (let at = 0; at < one.length; at += 3) {
    const corners = two.subarray(at, at + 3);
    if (!corners.includes(one[at]) || !corners.includes(one[at + 1]) || !corners.includes(one[at + 2])) return false;
  }
  return true;
}

const length3 = (list, vertex) => Math.hypot(list[vertex * 3], list[vertex * 3 + 1], list[vertex * 3 + 2]);
const furthest = (list) => {
  let most = 0;
  for (let vertex = 0; vertex < list.length / 3; vertex++) most = Math.max(most, length3(list, vertex));
  return most;
};

function jointRegionWeights(surface, skinIndex) {
  const { doc, bytes, mesh } = surface;
  const regionOfJoint = (Array.isArray(doc.skins?.[skinIndex]?.joints) ? doc.skins[skinIndex].joints : [])
    .map(node => SURFACE_REGIONS.findIndex(id => REGIONS[id].joint.test(plain(doc.nodes[node]?.name))));
  const weights = SURFACE_REGIONS.map((_, region) => regionOfJoint.includes(region) ? new Float32Array(surface.points.length / 3) : null);
  if (!weights.some(Boolean)) return weights;
  let first = 0;
  for (const prim of mesh.primitives) {
    const count = doc.accessors[prim.attributes.POSITION].count;
    // Facial skins carry more than four influences, in numbered sets.
    for (let set = 0; set < 4; set++) {
      const joints = readAccessor(doc, bytes, prim.attributes[`JOINTS_${set}`], 'VEC4', [5121, 5123]);
      const shares = readAccessor(doc, bytes, prim.attributes[`WEIGHTS_${set}`], 'VEC4', [5121, 5123, FLOAT]);
      if (joints?.count !== count || shares?.count !== count) break;
      const full = { 5121: 255, 5123: 65535, [FLOAT]: 1 }[doc.accessors[prim.attributes[`WEIGHTS_${set}`]].componentType];
      for (let row = 0; row < count; row++) {
        for (let column = 0; column < 4; column++) {
          const region = weights[regionOfJoint[joints.read(row, column)]];
          if (region) region[first + row] += shares.read(row, column) / full;
        }
      }
    }
    first += count;
  }
  return weights;
}

/** Which triangles belong to each named region: `{ id: { identifiedBy, inside, triangles } | null }`. */
function findRegions(surface, skinIndex) {
  const byJoint = jointRegionWeights(surface, skinIndex);
  const names = extractMeshTargetNames(surface.mesh).map(plain);
  return Object.fromEntries(SURFACE_REGIONS.map((id, region) => {
    let identifiedBy = 'facial-joints';
    let member = byJoint[region] && (vertex => byJoint[region][vertex] >= 0.5);
    if (!member && REGIONS[id].control) {
      identifiedBy = 'face-controls';
      const moved = new Uint8Array(surface.points.length / 3);
      for (const slot of names.flatMap((name, index) => REGIONS[id].control.test(name) ? [index] : []).slice(0, MAX_CONTROLS_READ)) {
        const travel = new Float64Array(surface.points.length);
        if (!addPositions(surface, prim => prim.targets?.[slot]?.POSITION, 1, travel)) continue;
        const most = furthest(travel);
        // A control's faint outer reach covers half the face; its core is the region.
        if (most > 0) for (let vertex = 0; vertex < moved.length; vertex++) if (length3(travel, vertex) >= most / 2) moved[vertex] = 1;
      }
      member = vertex => moved[vertex] === 1;
    }
    if (!member) return [id, null];
    const inside = new Uint8Array(surface.triangles.length / 3);
    let triangles = 0;
    for (let index = 0; index < inside.length; index++) {
      const [a, b, c] = [0, 1, 2].map(corner => member(surface.triangles[index * 3 + corner]) ? 1 : 0);
      if (a + b + c >= 2) { inside[index] = 1; triangles++; }
    }
    return [id, triangles >= MIN_REGION_TRIANGLES ? { identifiedBy, inside, triangles } : null];
  }));
}

/**
 * Edges between neighboring triangles, joined across UV and material seams
 * where the baseline has two vertices in one place. Per edge: triangle and its
 * two corners, then the neighbor's, in the same order. An open edge has no neighbor.
 */
function findEdges({ points, triangles }) {
  const places = new Map();
  const place = new Uint32Array(points.length / 3);
  for (let vertex = 0; vertex < place.length; vertex++) {
    const key = `${points[vertex * 3]},${points[vertex * 3 + 1]},${points[vertex * 3 + 2]}`;
    if (!places.has(key)) places.set(key, vertex);
    place[vertex] = places.get(key);
  }
  const edges = new Uint32Array(triangles.length * 6).fill(NONE);
  const known = new Map();
  for (let index = 0; index < triangles.length; index++) {
    const triangle = Math.floor(index / 3);
    let a = triangles[index];
    let b = triangles[triangle * 3 + (index + 1) % 3];
    if (place[a] > place[b]) [a, b] = [b, a];
    if (place[a] === place[b]) continue;
    const key = place[a] * place.length + place[b];
    const edge = known.get(key);
    if (edge === undefined) {
      edges.set([triangle, a, b], known.size * 6);
      known.set(key, known.size);
    } else if (edges[edge * 6 + 3] === NONE) edges.set([triangle, a, b], edge * 6 + 3);
  }
  return edges.subarray(0, known.size * 6);
}

const vector = (list, from, to, out) => out.set(list[to * 3] - list[from * 3], list[to * 3 + 1] - list[from * 3 + 1], list[to * 3 + 2] - list[from * 3 + 2]);

/** Unit normals and a state per triangle: 0 unusable, 1 sound. `area` is twice the area. */
function faceNormals(points, triangles, minimum) {
  const normals = new Float64Array(triangles.length);
  const area = new Float64Array(triangles.length / 3);
  const sound = new Uint8Array(triangles.length / 3);
  const [u, v, w, n] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  for (let index = 0; index < sound.length; index++) {
    const [a, b, c] = [triangles[index * 3], triangles[index * 3 + 1], triangles[index * 3 + 2]];
    vector(points, a, b, u); vector(points, a, c, v); vector(points, b, c, w);
    n.crossVectors(u, v);
    area[index] = n.length();
    const longest = Math.max(u.lengthSq(), v.lengthSq(), w.lengthSq());
    // Written so that a NaN or infinite coordinate is never sound.
    sound[index] = Number.isFinite(longest) && area[index] > minimum * longest ? 1 : 0;
    if (sound[index]) n.divideScalar(area[index]).toArray(normals, index * 3);
  }
  return { normals, area, sound };
}

/** The matrix that undoes the candidate's overall scale and rotation, fitted to all edges. */
function findAlignment(baseline, candidate, edges) {
  const [b, c] = [new Vector3(), new Vector3()];
  const spread = new Matrix3().multiplyScalar(0);
  const e = spread.elements;
  let before = 0;
  let after = 0;
  for (let at = 0; at < edges.length; at += 6) {
    vector(baseline.points, edges[at + 1], edges[at + 2], b);
    vector(candidate.points, edges[at + 1], edges[at + 2], c);
    if (!Number.isFinite(c.lengthSq())) continue;
    before += b.lengthSq();
    after += c.lengthSq();
    for (let row = 0; row < 3; row++) for (let column = 0; column < 3; column++) e[column * 3 + row] += c.getComponent(row) * b.getComponent(column);
  }
  const scale = before > 0 && after > 0 ? Math.sqrt(before / after) : 1;
  // Newton's iteration to the nearest rotation. A flat or mirrored mesh has
  // none; it keeps its axes, so a mirrored one reads as turned inside out.
  const size = Math.max(...e.map(Math.abs));
  const turn = spread.clone().multiplyScalar(size > 0 ? 1 / size : 0);
  for (let step = 0; step < 60; step++) {
    const determinant = turn.determinant();
    if (!(determinant > 1e-9)) return new Matrix3().multiplyScalar(scale);
    const other = turn.clone().invert().transpose();
    for (let index = 0; index < 9; index++) turn.elements[index] = (turn.elements[index] + other.elements[index]) / 2;
  }
  return turn.transpose().multiplyScalar(scale);
}

function applied(matrix, list) {
  const out = new Float64Array(list.length);
  const point = new Vector3();
  for (let at = 0; at < list.length; at += 3) point.fromArray(list, at).applyMatrix3(matrix).toArray(out, at);
  return out;
}

const finite = value => Number.isFinite(value) ? value : Infinity;
const round = value => Math.round(value * 1000) / 1000;

/** The value left after setting aside the few worst, and the edge that has the very worst. */
function tail(values, edgeIds) {
  if (!values.length) return { value: 0, edge: null };
  let worst = 0;
  for (let index = 1; index < values.length; index++) if (values[index] > values[worst]) worst = index;
  const sorted = Float64Array.from(values).sort();
  return { value: sorted[sorted.length - 1 - Math.min(SET_ASIDE_MOST, Math.floor(sorted.length * SET_ASIDE_SHARE))], edge: edgeIds[worst] };
}

/** Compare one pose of both surfaces. `rest` gives the baseline edge lengths, so an expression is judged at the same scale. */
function comparePose({ baseline, candidate, edges, regions, rest, floor }, before, after) {
  const { triangles } = baseline;
  const was = faceNormals(before, triangles, SLIVER);
  const is = faceNormals(after, candidate.triangles, COLLAPSED);
  const [p, q, x, y, axis] = Array.from({ length: 5 }, () => new Vector3());
  const moved = (from, to) => vector(after, from, to, p).sub(vector(before, from, to, q)).length();
  const bend = ({ normals }, one, two) => {
    x.fromArray(normals, one * 3); y.fromArray(normals, two * 3);
    const across = x.dot(y);
    return Math.atan2(x.cross(y).dot(axis), across);
  };
  // How fast the movement changes going from edge a-b into `triangle`, and the way in.
  const slope = (triangle, a, b, out, way) => {
    const apex = triangles[triangle * 3] + triangles[triangle * 3 + 1] + triangles[triangle * 3 + 2] - a - b;
    vector(baseline.points, a, b, axis); vector(baseline.points, a, apex, way);
    const along = way.dot(axis) / axis.lengthSq();
    const reach = Math.max(way.addScaledVector(axis, -along).length(), axis.length() / 4, floor);
    for (let index = 0; index < 3; index++) {
      const shift = vertex => after[vertex * 3 + index] - before[vertex * 3 + index];
      out.setComponent(index, (shift(apex) - (1 - along) * shift(a) - along * shift(b)) / reach);
    }
    way.normalize();
  };
  const jump = (one, a, b, two, c, d) => {
    slope(one, a, b, p, x); slope(two, c, d, q, y);
    // At a crease even an even stretch runs differently on its two sides.
    const crease = Math.max(p.length(), q.length()) * x.add(y).length();
    return Math.max(0, p.add(q).length() - crease);
  };
  const strain = new Float64Array(edges.length / 6);
  const rough = new Float64Array(edges.length / 6);
  const fold = new Float64Array(edges.length / 6);
  for (let edge = 0; edge < strain.length; edge++) {
    const [one, a, b, two, c, d] = edges.subarray(edge * 6, edge * 6 + 6);
    const size = Math.max(rest[edge], floor);
    strain[edge] = finite(moved(a, b) / size);
    // Two vertices in one place belong together: a seam that opens is a jump too.
    if (two !== NONE) rough[edge] = finite(Math.max(jump(one, a, b, two, c, d), a === c ? 0 : moved(a, c) / size, b === d ? 0 : moved(b, d) / size));
    if (two === NONE || !was.sound[one] || !was.sound[two] || !is.sound[one] || !is.sound[two]) continue;
    vector(before, a, b, axis).normalize();
    const start = bend(was, one, two);
    vector(after, a, b, axis).normalize();
    const turned = Math.abs(bend(is, one, two) - start);
    fold[edge] = Math.min(turned, 2 * Math.PI - turned) * 180 / Math.PI;
  }
  const measure = (inside) => {
    const edgeIds = [];
    for (let edge = 0; edge < strain.length; edge++) {
      const two = edges[edge * 6 + 3];
      if (!inside || inside[edges[edge * 6]] || (two !== NONE && inside[two])) edgeIds.push(edge);
    }
    const pulled = tail(edgeIds.map(edge => strain[edge]), edgeIds);
    const jumped = tail(edgeIds.map(edge => rough[edge]), edgeIds);
    const folded = tail(edgeIds.map(edge => fold[edge]), edgeIds);
    const bad = { flippedTriangles: 0, collapsedTriangles: 0 };
    const at = { gradientJump: edges[jumped.edge * 6 + 1], foldChangeDegrees: edges[folded.edge * 6 + 1] };
    let compared = 0;
    for (let index = 0; index < was.sound.length; index++) {
      if ((inside && !inside[index]) || !was.sound[index]) continue;
      compared++;
      let kind = null;
      if (!is.sound[index] || is.area[index] < was.area[index] * COLLAPSED_AREA) kind = 'collapsedTriangles';
      else if (x.fromArray(was.normals, index * 3).dot(y.fromArray(is.normals, index * 3)) < 0) kind = 'flippedTriangles';
      if (kind && !bad[kind]++) at[kind] = triangles[index * 3];
    }
    const values = { gradientJump: round(jumped.value), foldChangeDegrees: round(folded.value), ...bad };
    const failures = Object.keys(values).filter(check => !(values[check] <= SURFACE_LIMITS[check]))
      .map(check => ({ check, value: Number.isFinite(values[check]) ? values[check] : null, limit: SURFACE_LIMITS[check], vertex: at[check] }));
    const shown = value => Number.isFinite(value) ? round(value) : null;
    return { values: { comparedTriangles: compared, ...values, gradientJump: shown(jumped.value), edgeStrain: shown(pulled.value) }, failures };
  };
  const whole = measure(null);
  const named = {};
  const failures = [];
  for (const id of SURFACE_REGIONS) {
    if (!regions[id]) { named[id] = { status: 'not-identified' }; continue; }
    const { values, failures: found } = measure(regions[id].inside);
    named[id] = { status: found.length ? 'rejected' : 'accepted', identifiedBy: regions[id].identifiedBy, ...values };
    failures.push(...found.map(failure => ({ ...failure, region: id })));
  }
  // Damage that no named region holds is still damage.
  failures.push(...whole.failures.filter(({ check }) => !failures.some(failure => failure.check === check)).map(failure => ({ ...failure, region: null })));
  return { whole: whole.values, regions: named, failures };
}

function readFace(bytes) {
  const { doc, bin } = parseGlb(bytes);
  return { doc, bin, meshes: sceneMeshTransforms(doc)?.meshes ?? new Map() };
}

/** The mesh that carries the face: the largest of the meshes shown that has a known face control. */
function findBaselineFace({ doc, meshes }) {
  return [...meshes.keys()].filter(index => doc.meshes[index]?.primitives?.[0]?.targets?.length)
    .sort((a, b) => sum(counts(doc, doc.meshes[b]), 1) - sum(counts(doc, doc.meshes[a]), 1)).slice(0, 8)
    .find(index => detectFaceMorphs(doc, new Set([index])).matchedCount > 0);
}

const surfaceAt = ({ doc, bin, meshes }, index) => {
  const surface = readSurface(doc, bin, index, meshes.get(index));
  return surface && { ...surface, controls: detectFaceMorphs(doc, new Set([index])).mappedIndices };
};

/**
 * Compare the candidate GLB's face mesh with the baseline's.
 *
 * `{ status: 'not-evaluated', reason, detail }` when no fair comparison exists:
 * `baseline-unavailable`, `too-large` or `changed-topology`. Otherwise
 * `status` is 'accepted' or 'rejected', `neutral` has the figures for the whole
 * mesh and each region, `expressions` the same checks with a face control at
 * full strength, and `failures` each limit that was passed: its pose, check,
 * region (null: in no named region), value, limit and a baseline vertex to look at.
 */
export function compareFaceSurface(baselineBytes, candidateBytes) {
  let original;
  try {
    original = readFace(baselineBytes);
  } catch {
    return notEvaluated('baseline-unavailable', 'The baseline model could not be read.');
  }
  const index = findBaselineFace(original);
  if (index === undefined) return notEvaluated('baseline-unavailable', 'The baseline has no mesh with known face controls.');
  const sizes = counts(original.doc, original.doc.meshes[index]);
  if (sum(sizes, 0) > MAX_SURFACE_ELEMENTS || sum(sizes, 1) > MAX_SURFACE_ELEMENTS * 3) {
    return notEvaluated('too-large', `The baseline face mesh has more than ${MAX_SURFACE_ELEMENTS} vertices or triangles.`);
  }
  const baseline = surfaceAt(original, index);
  if (!baseline) return notEvaluated('baseline-unavailable', 'The baseline face is not a plain triangle mesh.');

  const made = readFace(candidateBytes);
  const shape = JSON.stringify(sizes);
  const { name } = baseline.mesh;
  const candidate = [...made.meshes.keys()].filter(id => JSON.stringify(counts(made.doc, made.doc.meshes[id])) === shape)
    .sort((a, b) => (made.doc.meshes[b].name === name) - (made.doc.meshes[a].name === name)).slice(0, 4)
    .map(id => surfaceAt(made, id)).find(surface => surface && sameTriangles(baseline.triangles, surface.triangles));
  if (!candidate) return notEvaluated('changed-topology', 'No readable candidate mesh has the baseline face\'s vertices and triangles in the same order.');

  const edges = findEdges(baseline);
  const rest = new Float64Array(edges.length / 6);
  const span = new Vector3();
  for (let edge = 0; edge < rest.length; edge++) rest[edge] = vector(baseline.points, edges[edge * 6 + 1], edges[edge * 6 + 2], span).length();
  const compared = { baseline, candidate, edges, rest, regions: findRegions(baseline, original.meshes.get(index).skin),
    // A few edges are far shorter than the mesh around them; dividing by those would report rounding as damage.
    floor: Float64Array.from(rest).sort()[rest.length >> 1] / 10 };
  const align = findAlignment(baseline, candidate, edges);
  const points = applied(align, candidate.points);
  const { failures: neutralFailures, ...neutral } = comparePose(compared, baseline.points, points);
  if (!neutral.whole.comparedTriangles) return notEvaluated('baseline-unavailable', 'The baseline face has no measurable triangles.');

  const failures = neutralFailures.map(failure => ({ pose: 'neutral', ...failure }));
  const expressions = EXPRESSIONS.map((id) => {
    const { controls } = blenderCheckExpression(id);
    const before = expressionTravel(baseline, controls);
    const reach = before ? furthest(before) : 0;
    if (!reach) return { id, status: 'not-evaluated', reason: 'The baseline has no working control for it.' };
    const own = expressionTravel(candidate, controls);
    const after = own && applied(align, own);
    const travel = after ? furthest(after) / reach : 0;
    if (!(travel >= SURFACE_LIMITS.minimumControlTravel)) {
      failures.push({ pose: id, check: 'minimumControlTravel', region: null, value: round(travel) || 0, limit: SURFACE_LIMITS.minimumControlTravel });
      return { id, status: 'rejected', travel: round(travel) || 0 };
    }
    const posed = comparePose(compared, before.map((value, at) => value + baseline.points[at]), after.map((value, at) => value + points[at]));
    // The neutral face already answers for damage that is there in every pose.
    const ownFailures = posed.failures.filter(failure => !neutralFailures.some(known => known.check === failure.check && known.region === failure.region));
    failures.push(...ownFailures.map(failure => ({ pose: id, ...failure })));
    return { id, status: ownFailures.length ? 'rejected' : 'accepted', travel: round(travel), ...posed.whole };
  });
  return {
    status: failures.length ? 'rejected' : 'accepted',
    geometryChanged: candidate.points.some((value, at) => value !== baseline.points[at]),
    mesh: { name: typeof name === 'string' ? name.slice(0, 200) : null, vertices: baseline.points.length / 3, triangles: baseline.triangles.length / 3 },
    limits: SURFACE_LIMITS, neutral, expressions, failures,
  };
}
