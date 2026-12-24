/**
 * World scene layout (#25621): what src/world.json in a world's scene film
 * holds, how new assets are placed, and the checks a layout must pass. Pure.
 *
 * world.json is data, not code: the room, each asset with its real-world size,
 * where each asset stands, and the named anchors later stages aim at. The
 * scene film's kit reads it in Blender; PortOS, the Assembler agent and a
 * person edit it. Coordinates are meters, centered on X = Y = 0, with the open
 * front toward -Y (where the wide camera stands). Z is the height above the
 * floor or ground right there: an environment model's floor or land can rise,
 * and the kit stands everything on it (py/world/kit/land.py).
 * `rotationDeg` turns an asset about Z; 0 keeps the model's own front at -Y. A `tip` leans it or lays it down first
 * (sceneBoxes.js).
 */
import { z } from '../schema/index.js';
import { beatsSchema, planBeats, sceneAnchorId, sceneSlug } from './sceneBeats.js';
import { TIP_SIDES, depthInto, placedBox } from './sceneBoxes.js';
import { checkDirection, directionSchema } from './sceneDirection.js';

export const WORLD_SCENE_SCHEMA = 1;
// The scene film's timeline: three shots (Wide, Plan, Hero) of three seconds each.
export const WORLD_SCENE_FPS = 24;
export const WORLD_SCENE_SECONDS = 9;
export const DEFAULT_ROOM = Object.freeze({ widthM: 6, depthM: 5, heightM: 2.8 });
// The wide camera when the environment gives none: standing eye height, a normal lens.
export const DEFAULT_CAMERA = Object.freeze({ cameraHeightM: 1.6, fovDeg: 50 });
// How far an asset may sit off the floor or the asset under it before it reads as floating or buried.
export const GROUND_TOLERANCE_M = 0.02;
// Overlap below this depth is contact, not a collision.
export const OVERLAP_TOLERANCE_M = 0.02;
const GAP_M = 0.3;
// In the open air new assets stand together within this many meters of the middle, not at a far edge of the place.
const TOGETHER_M = 12;

const meters = z.number().finite().positive().max(1000);
const coordinate = z.number().finite().min(-1000).max(1000);
const slug = sceneSlug;
const anchorId = sceneAnchorId;
const size = z.object({ x: meters, y: meters, z: meters });

export const placementSchema = z.object({
  slug, position: z.tuple([coordinate, coordinate, coordinate]), rotationDeg: z.number().finite().min(-360).max(360),
  // How it leans or lies; none stands upright.
  tip: z.object({ toward: z.enum(TIP_SIDES), deg: z.number().finite().min(0).max(180) }).nullish(),
});
export const anchorSchema = z.object({
  id: anchorId, label: z.string().max(120),
  position: z.tuple([coordinate, coordinate, coordinate]),
  // The way a figure standing here faces, about Z; 0 faces -Y.
  facingDeg: z.number().finite().min(-360).max(360),
  // The asset the anchor belongs to, when it is one's interaction point.
  slug: slug.nullable(),
});
// A door or window cut into a plain room's back, left or right wall (the front stays open for the camera).
// `offsetM` is its center along the wall from the wall's center: toward +X on the back wall, toward +Y on the sides.
export const OPENING_WALLS = Object.freeze(['back', 'left', 'right']);
export const openingSchema = z.object({
  wall: z.enum(OPENING_WALLS),
  kind: z.enum(['door', 'window']),
  offsetM: coordinate,
  widthM: meters,
  heightM: meters,
  // Its bottom edge above the floor: 0 for a door.
  sillM: z.number().finite().min(0).max(1000),
});
export const MAX_ROOM_OPENINGS = 24;
// The clear floor kept in front of a door.
const DOOR_CLEARANCE_M = 0.8;
export const MAX_SCENE_PLACEMENTS = 200;
export const MAX_SCENE_ANCHORS = 400;
export const anchorsSchema = z.array(anchorSchema).max(MAX_SCENE_ANCHORS);

export const worldSceneSchema = z.object({
  schema: z.literal(WORLD_SCENE_SCHEMA),
  title: z.string().max(200),
  room: z.object({
    widthM: meters, depthM: meters, heightM: meters,
    cameraHeightM: z.number().finite().min(0).max(1000),
    fovDeg: z.number().finite().min(1).max(179),
    // An environment concept's own model standing in for the procedural walls, when it has one.
    shell: slug.nullable(),
    // In the open air: sky, and land out to the horizon, in place of walls and a ceiling. Absent until someone decides.
    outdoors: z.boolean().optional(),
    // The plain room's doors and windows, and whether it has a ceiling (left out of the Plan shot).
    openings: z.array(openingSchema).max(MAX_ROOM_OPENINGS).optional(),
    ceiling: z.boolean().optional(),
  }),
  assets: z.array(z.object({
    slug, catalogId: z.string().max(128), name: z.string().max(200),
    type: z.enum(['character', 'object', 'place']), sizeMeters: size,
    // The actions its rig can play (#25622), for the beats; none until it is rigged.
    actions: z.array(z.string().max(48)).max(32).optional(),
  })).max(200),
  placements: z.array(placementSchema).max(MAX_SCENE_PLACEMENTS),
  anchors: anchorsSchema,
  // What the cast and props do over the timeline (#25622).
  beats: beatsSchema.optional(),
  // How the scene is shot and lit (#25623).
  direction: directionSchema.optional(),
});

/** A catalog item's measured size as the model's box (width X, depth Y, height Z), or null. */
export function catalogSize(dimensions) {
  if (!dimensions?.widthM || !dimensions?.depthM || !dimensions?.heightM) return null;
  return { x: dimensions.widthM, y: dimensions.depthM, z: dimensions.heightM };
}

const overlapDepth = (a, b, axis) => Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]);

/**
 * Where a new asset of footprint `w` by `d` can stand clear of `taken` boxes:
 * the first free spot scanning rows from the back wall forward, left to right.
 * Candidate edges are the walls and the edges of what already stands. Null when
 * nothing fits inside the room.
 */
function freeSpot(room, taken, w, d) {
  const left = -room.widthM / 2 + GAP_M;
  const right = room.widthM / 2 - GAP_M;
  const back = room.depthM / 2 - GAP_M;
  const front = -room.depthM / 2 + GAP_M;
  const xs = [left, ...taken.map((b) => b.max[0] + GAP_M)].filter((x) => x >= left - 1e-9 && x + w <= right + 1e-9).sort((a, b) => a - b);
  const ys = [back, ...taken.map((b) => b.min[1] - GAP_M)].filter((y) => y <= back + 1e-9 && y - d >= front - 1e-9).sort((a, b) => b - a);
  for (const y of ys) {
    for (const x of xs) {
      const box = { min: [x, y - d], max: [x + w, y] };
      const clear = taken.every((t) => overlapDepth(box, t, 0) <= 1e-9 || overlapDepth(box, t, 1) <= 1e-9);
      if (clear) return [x + w / 2, y - d / 2];
    }
  }
  return null;
}

/**
 * Place every asset that has no placement yet, keeping the placements already
 * made. A new asset stands on the floor at the first free spot from the back
 * wall forward, left to right, clear of everything already placed (by its
 * turned footprint); in the open air, near the middle when there is room. The
 * environment's shell, when it has one, stands at the center. An asset with no
 * room left goes in front of the room, where the layout checks report it.
 * Returns the placements in asset order.
 */
export function autoPlace(room, assets, placements = []) {
  const bySlug = new Map(assets.map((a) => [a.slug, a]));
  const kept = new Map(placements.filter((p) => bySlug.has(p.slug)).map((p) => [p.slug, p]));
  const taken = [...kept.values()].filter((p) => p.slug !== room.shell).map((p) => placedBox(bySlug.get(p.slug), p));
  const round = (n) => Number(n.toFixed(3));
  const near = room.outdoors ? { widthM: Math.min(room.widthM, TOGETHER_M), depthM: Math.min(room.depthM, TOGETHER_M) } : room;
  return assets.map((asset) => {
    if (kept.has(asset.slug)) return kept.get(asset.slug);
    if (asset.slug === room.shell) return { slug: asset.slug, position: [0, 0, 0], rotationDeg: 0 };
    const { x, y } = asset.sizeMeters;
    const spot = freeSpot(near, taken, x, y) || freeSpot(room, taken, x, y)
      || [0, Math.min(-room.depthM / 2, ...taken.map((b) => b.min[1])) - GAP_M - y / 2];
    const placement = { slug: asset.slug, position: [round(spot[0]), round(spot[1]), 0], rotationDeg: 0 };
    taken.push(placedBox(asset, placement));
    return placement;
  });
}

/** What is wrong with a scene's anchors, as findings: two of one name, one outside the room or of an asset that is not placed. */
export function checkAnchors({ room, placements, anchors }) {
  const findings = [];
  const add = (severity, code, id, message) => findings.push({ severity, code, target: id, message });
  const ids = new Set();
  for (const { id, position: [x, y, up], slug: owner } of anchors) {
    if (ids.has(id)) add('error', 'ANCHOR_TWICE', id, `There are two anchors named ${id}. Give one of them another id.`);
    ids.add(id);
    if (!room.outdoors && (Math.abs(x) > room.widthM / 2 || Math.abs(y) > room.depthM / 2 || up < -GROUND_TOLERANCE_M || up > room.heightM)) {
      add('error', 'ANCHOR_OUT_OF_ROOM', id, `The anchor ${id} is outside the room.`);
    }
    if (owner && !placements.some((p) => p.slug === owner)) add('warning', 'ANCHOR_ASSET_MISSING', id, `The anchor ${id} belongs to ${owner}, which is not placed.`);
  }
  return findings;
}

/**
 * What is wrong with a layout, as findings `{ severity, code, target, message }`
 * (error or warning). Checks every asset is placed once, stands on the floor or
 * on another asset, stays inside the room and does not pass through another
 * asset, that anchors are inside the room and name placed assets, and that
 * the beats (sceneBeats.js) can be played. The open air has no edge, and there
 * things may be partly in the ground or water, and cast members in the air.
 */
export function checkSceneLayout(data) {
  const findings = [];
  const add = (severity, code, target, message) => findings.push({ severity, code, target, message });
  const { room } = data;
  const assets = new Map(data.assets.map((a) => [a.slug, a]));
  const seen = new Set();
  const boxes = [];
  for (const placement of data.placements) {
    const asset = assets.get(placement.slug);
    if (!asset) { add('error', 'UNKNOWN_ASSET', placement.slug, `A placement names ${placement.slug}, which is not in the scene.`); continue; }
    if (seen.has(placement.slug)) { add('error', 'PLACED_TWICE', placement.slug, `${asset.name} is placed more than once.`); continue; }
    seen.add(placement.slug);
    if (placement.slug !== room.shell) boxes.push({ asset, placement, box: placedBox(asset, placement) });
    // The environment model is the room: it stands where the walls would, unturned.
    else if (placement.position.some((n) => Math.abs(n) > GROUND_TOLERANCE_M) || placement.rotationDeg % 360 !== 0 || placement.tip) {
      add('error', 'SHELL_MOVED', placement.slug, `${asset.name} is the ${room.outdoors ? 'place' : 'room'} itself and must stand at the center, unturned.`);
    }
  }
  for (const asset of data.assets) {
    if (!seen.has(asset.slug)) add('error', 'NOT_PLACED', asset.slug, `${asset.name} is in the scene but not placed.`);
  }
  const halfW = room.widthM / 2;
  const halfD = room.depthM / 2;
  for (const { asset, box } of boxes) {
    const bottom = box.min[2];
    // Resting on another asset is fine: something under its footprint must end where it begins.
    const resting = () => boxes.some((other) => other.box !== box && Math.abs(other.box.max[2] - bottom) <= GROUND_TOLERANCE_M
      && overlapDepth(box, other.box, 0) > 0 && overlapDepth(box, other.box, 1) > 0);
    if (room.outdoors) {
      if (box.max[2] <= GROUND_TOLERANCE_M && bottom < -GROUND_TOLERANCE_M) add('error', 'BURIED', asset.slug, `${asset.name} is all under the ground.`);
      else if (bottom > GROUND_TOLERANCE_M && asset.type !== 'character' && !resting()) {
        add('warning', 'FLOATING', asset.slug, `${asset.name} is ${bottom.toFixed(2)} m above the ground with nothing under it. That is right only if it flies or hangs.`);
      }
      continue;
    }
    const outside = box.min[0] < -halfW - OVERLAP_TOLERANCE_M || box.max[0] > halfW + OVERLAP_TOLERANCE_M
      || box.min[1] < -halfD - OVERLAP_TOLERANCE_M || box.max[1] > halfD + OVERLAP_TOLERANCE_M || box.max[2] > room.heightM + OVERLAP_TOLERANCE_M;
    if (outside) add('error', 'OUT_OF_ROOM', asset.slug, `${asset.name} reaches outside the room.`);
    if (bottom < -GROUND_TOLERANCE_M) add('error', 'BURIED', asset.slug, `${asset.name} sinks ${(-bottom).toFixed(2)} m into the floor.`);
    else if (bottom > GROUND_TOLERANCE_M && !resting()) {
      add('error', 'FLOATING', asset.slug, `${asset.name} floats ${bottom.toFixed(2)} m above the floor with nothing under it.`);
    }
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (depthInto([a.asset, a.placement], [b.asset, b.placement]) > OVERLAP_TOLERANCE_M) {
        add('error', 'OVERLAP', `${a.asset.slug}+${b.asset.slug}`, `${a.asset.name} and ${b.asset.name} pass through each other.`);
      }
    }
  }
  findings.push(...checkAnchors(data));
  // Doors and windows shape the plain walls only; an environment model brings its own.
  if (!room.shell && !room.outdoors) checkOpenings(room, boxes, add);
  // The beats name assets and anchors, so a layout that moves them away is caught too.
  if (data.beats?.length) findings.push(...planBeats(data).findings);
  findings.push(...checkDirection(data));
  return findings;
}

/** The floor patch just inside a door, which furniture must leave clear: `{ min, max }` on X and Y. */
function doorClearance(room, opening) {
  const a0 = opening.offsetM - opening.widthM / 2;
  const a1 = opening.offsetM + opening.widthM / 2;
  const halfW = room.widthM / 2;
  const halfD = room.depthM / 2;
  if (opening.wall === 'back') return { min: [a0, halfD - DOOR_CLEARANCE_M], max: [a1, halfD] };
  if (opening.wall === 'left') return { min: [-halfW, a0], max: [-halfW + DOOR_CLEARANCE_M, a1] };
  return { min: [halfW - DOOR_CLEARANCE_M, a0], max: [halfW, a1] };
}

function checkOpenings(room, boxes, add) {
  const openings = room.openings || [];
  const label = (o, i) => `${o.kind} ${i + 1} on the ${o.wall} wall`;
  for (const [i, o] of openings.entries()) {
    const length = o.wall === 'back' ? room.widthM : room.depthM;
    if (Math.abs(o.offsetM) + o.widthM / 2 > length / 2 + OVERLAP_TOLERANCE_M || o.sillM + o.heightM > room.heightM + OVERLAP_TOLERANCE_M) {
      add('error', 'OPENING_OUTSIDE_WALL', `opening-${i + 1}`, `The ${label(o, i)} does not fit in the wall.`);
    }
    if (o.kind === 'door' && o.sillM > GROUND_TOLERANCE_M) add('error', 'DOOR_RAISED', `opening-${i + 1}`, `The ${label(o, i)} starts above the floor; a door starts at it.`);
    for (const [j, other] of openings.entries()) {
      if (j <= i || other.wall !== o.wall) continue;
      const along = Math.min(o.offsetM + o.widthM / 2, other.offsetM + other.widthM / 2) - Math.max(o.offsetM - o.widthM / 2, other.offsetM - other.widthM / 2);
      const up = Math.min(o.sillM + o.heightM, other.sillM + other.heightM) - Math.max(o.sillM, other.sillM);
      if (along > OVERLAP_TOLERANCE_M && up > OVERLAP_TOLERANCE_M) {
        add('error', 'OPENINGS_OVERLAP', `opening-${i + 1}+opening-${j + 1}`, `The ${label(o, i)} and the ${label(other, j)} overlap.`);
      }
    }
    if (o.kind !== 'door') continue;
    const clear = doorClearance(room, o);
    for (const { asset, box } of boxes) {
      if (asset.type === 'character') continue;
      if (overlapDepth(box, clear, 0) > OVERLAP_TOLERANCE_M && overlapDepth(box, clear, 1) > OVERLAP_TOLERANCE_M) {
        add('warning', 'DOOR_BLOCKED', asset.slug, `${asset.name} stands in front of the ${label(o, i)}.`);
      }
    }
  }
}
