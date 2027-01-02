/**
 * The boxes a world scene's assets take up as they stand, lean or lie. Pure.
 *
 * An asset's own box is its sizeMeters: upright, its front toward -Y and its left toward +X. A placement's `tip`
 * `{ toward, deg }` tips it over toward one of its own sides before `rotationDeg` turns it about Z: 90 toward the back
 * lies on its back, 10 toward the left leans that way, 180 is upside down. It then rests on its lowest point, with the
 * middle of the ground it covers at its position. `tipped` in portos_film/actions.py does the same for the cameras.
 */
export const TIP_SIDES = Object.freeze(['front', 'back', 'left', 'right']);
// Tipped farther than this, a cast member lies and gets up before it does anything else on its feet.
export const LYING_DEG = 45;

const rad = (deg) => (deg * Math.PI) / 180;
const sideways = (tip) => tip.toward === 'left' || tip.toward === 'right';

/** An asset's box once it has tipped over, not yet turned. */
export function tippedSize(size, tip) {
  if (!tip) return size;
  const along = sideways(tip) ? 'x' : 'y';
  const cos = Math.abs(Math.cos(rad(tip.deg)));
  const sin = Math.abs(Math.sin(rad(tip.deg)));
  return { ...size, [along]: size[along] * cos + size.z * sin, z: size[along] * sin + size.z * cos };
}

/** The space an asset takes up where it stands: an axis-aligned box `{ min: [x, y, z], max: [x, y, z] }`. */
export function placedBox(asset, placement) {
  const size = tippedSize(asset.sizeMeters, placement.tip);
  const cos = Math.abs(Math.cos(rad(placement.rotationDeg)));
  const sin = Math.abs(Math.sin(rad(placement.rotationDeg)));
  const halfX = (size.x * cos + size.y * sin) / 2;
  const halfY = (size.x * sin + size.y * cos) / 2;
  const [x, y, z] = placement.position;
  return { min: [x - halfX, y - halfY, z], max: [x + halfX, y + halfY, z + size.z] };
}

/** An asset's own box where it stands: its center, which way each of its edges points, and half their lengths. */
function ownBox(asset, { position: [x, y, z], rotationDeg, tip }) {
  const size = asset.sizeMeters;
  const over = tip ? rad(tip.deg) * (tip.toward === 'front' || tip.toward === 'left' ? 1 : -1) : 0;
  const [c, s] = [Math.cos(over), Math.sin(over)];
  const edges = tip && sideways(tip) ? [[c, 0, -s], [0, 1, 0], [s, 0, c]] : [[1, 0, 0], [0, c, s], [0, -s, c]];
  const [turnC, turnS] = [Math.cos(rad(rotationDeg)), Math.sin(rad(rotationDeg))];
  return {
    center: [x, y, z + tippedSize(size, tip).z / 2],
    half: [size.x / 2, size.y / 2, size.z / 2],
    edges: edges.map(([ex, ey, ez]) => [ex * turnC - ey * turnS, ex * turnS + ey * turnC, ez]),
  };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * How deep two placed assets go into each other: how far one would have to move to be clear of the other, 0 or less
 * when they are apart. Two boxes are apart when some direction shows a gap between them, and it is enough to look
 * along their edges and square to one edge of each.
 */
export function depthInto([assetA, placementA], [assetB, placementB]) {
  const a = ownBox(assetA, placementA);
  const b = ownBox(assetB, placementB);
  const between = b.center.map((n, i) => n - a.center[i]);
  let depth = Infinity;
  for (const way of [...a.edges, ...b.edges, ...a.edges.flatMap((edge) => b.edges.map((other) => cross(edge, other)))]) {
    const length = Math.hypot(...way);
    // Two parallel edges have no one direction square to both.
    if (length < 1e-6) continue;
    const reach = (box) => box.edges.reduce((sum, edge, i) => sum + box.half[i] * Math.abs(dot(edge, way)), 0);
    depth = Math.min(depth, (reach(a) + reach(b) - Math.abs(dot(between, way))) / length);
  }
  return depth;
}
