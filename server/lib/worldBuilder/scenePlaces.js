/**
 * What is wrong with where a world scene's assets stand: outside the room, in the floor or the air, through each other, in
 * front of a door. Pure and without the schemas (sceneLayout.js), so the Scene page says it while a person moves things.
 */
import { depthInto, placedBox } from './sceneBoxes.js';

// How far an asset may sit off the floor or the asset under it before it reads as floating or buried.
export const GROUND_TOLERANCE_M = 0.02;
// Overlap below this depth is contact, not a collision.
const OVERLAP_TOLERANCE_M = 0.02;
// The clear floor kept in front of a door.
const DOOR_CLEARANCE_M = 0.8;

export const overlapDepth = (a, b, axis) => Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]);

/**
 * The findings `{ severity, code, target, message }` of world.json's placements, doors and windows: every asset placed
 * once, on the floor or on another asset, inside the room and not through another asset. `target` is the asset's
 * slug, or two joined by "+". The open air has no edge, and there things may be partly in the ground or water, and cast
 * members in the air.
 */
export function checkPlaces({ room, assets: all, placements }) {
  const findings = [];
  const add = (severity, code, target, message) => findings.push({ severity, code, target, message });
  const assets = new Map(all.map((a) => [a.slug, a]));
  const seen = new Set();
  const boxes = [];
  for (const placement of placements) {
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
  for (const asset of all) {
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
  // Doors and windows shape the plain walls only; an environment model brings its own.
  if (!room.shell && !room.outdoors) checkOpenings(room, boxes, add);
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
