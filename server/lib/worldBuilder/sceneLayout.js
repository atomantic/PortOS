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
import { TIP_SIDES, placedBox } from './sceneBoxes.js';
import { checkDirection, directionSchema } from './sceneDirection.js';
import { GROUND_TOLERANCE_M, checkPlaces, overlapDepth } from './scenePlaces.js';

export const WORLD_SCENE_SCHEMA = 1;
// The scene film's timeline until its action needs more.
export const WORLD_SCENE_FPS = 24;
export const WORLD_SCENE_SECONDS = 9;
export const DEFAULT_ROOM = Object.freeze({ widthM: 6, depthM: 5, heightM: 2.8 });
// The wide camera when the environment gives none: standing eye height, a normal lens.
export const DEFAULT_CAMERA = Object.freeze({ cameraHeightM: 1.6, fovDeg: 50 });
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
const OPENING_WALLS = Object.freeze(['back', 'left', 'right']);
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
  // `byHand`: a person put it there (`heldByHand`).
  placements: z.array(placementSchema.extend({ byHand: z.boolean().optional() })).max(MAX_SCENE_PLACEMENTS),
  // Where what a person took out of the scene stood last.
  takenOut: z.array(placementSchema).max(MAX_SCENE_PLACEMENTS).optional(),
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

const round = (n) => Number(n.toFixed(3));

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

/**
 * The slugs a person placed by hand or took out of the scene. Arranging it, or bringing new models in, leaves these as
 * they are. Only a person leaves an asset without a place: everything else places them all.
 */
export function heldByHand({ room, assets, placements }) {
  const placed = new Map(placements.map((p) => [p.slug, p]));
  return new Set(assets.map((a) => a.slug).filter((id) => id !== room.shell && (placed.has(id) ? placed.get(id).byHand : true)));
}

/** A placement without the tip of something that stands upright, however it says so. */
export const upright = ({ tip, ...placement }) => (tip?.deg ? { ...placement, tip } : placement);

/** Whether two placements are the same, or no more than `off` apart in each number. */
export const samePlace = (a, b, off = 0) => {
  const near = (m, n) => Math.abs(m - n) <= off;
  return near(a.rotationDeg, b.rotationDeg) && a.position.every((n, i) => near(n, b.position[i]))
    && near(a.tip?.deg || 0, b.tip?.deg || 0) && (!a.tip?.deg || a.tip.toward === b.tip?.toward);
};

/**
 * The `{ placements, anchors }` of world.json once a person gave its assets these places. What they moved is marked
 * `byHand`, and its own anchors keep their place on it, so whoever sits down still meets the chair, also when it was
 * out of the scene in between (`takenOut`). An anchor on the ground stays on the ground.
 */
export function placeByHand({ placements: before, takenOut = [], anchors }, given) {
  const stands = new Map(before.map((p) => [p.slug, p]));
  const placements = given.map((place) => {
    const old = stands.get(place.slug);
    return old && samePlace(old, place) ? old : { ...upright(place), byHand: true };
  });
  const was = new Map([...takenOut, ...before].map((p) => [p.slug, p]));
  const now = new Map(placements.map((p) => [p.slug, p]));
  return {
    placements,
    anchors: anchors.map((anchor) => {
      const [old, place] = [was.get(anchor.slug), now.get(anchor.slug)];
      if (!old || !place || samePlace(old, place)) return anchor;
      const turned = place.rotationDeg - old.rotationDeg;
      const [cos, sin] = [Math.cos((turned * Math.PI) / 180), Math.sin((turned * Math.PI) / 180)];
      const [dx, dy] = [anchor.position[0] - old.position[0], anchor.position[1] - old.position[1]];
      const height = anchor.position[2];
      return {
        ...anchor,
        position: [place.position[0] + dx * cos - dy * sin, place.position[1] + dx * sin + dy * cos,
          height > 0 ? height + place.position[2] - old.position[2] : height].map(round),
        facingDeg: round((anchor.facingDeg + turned) % 360),
      };
    }),
  };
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
 * What is wrong with a layout, as findings `{ severity, code, target, message }` (error or warning): where its assets
 * stand and its doors and windows (scenePlaces.js), its anchors, and whether its beats can be played and its shots
 * filmed there.
 */
export function checkSceneLayout(data) {
  return [
    ...checkPlaces(data),
    ...checkAnchors(data),
    // The beats name assets and anchors, so a layout that moves them away is caught too.
    ...(data.beats?.length ? planBeats(data).findings : []),
    ...checkDirection(data),
  ];
}
