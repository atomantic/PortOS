/**
 * Positioning for the Universe Builder graph canvas: a 2D force simulation
 * plus the two anchored layouts (radial rings by kind, timeline lanes by first
 * appearance) and the viewport fit they share.
 *
 * 2D positioning for the Universe Builder graph canvas: `seedPositions` (deterministic phyllotaxis),
 * `stepLayout`/`settleLayout` (force sim with per-kind collision radius), `applyAnchors` (radial rings
 * by kind, timeline lanes by first appearance), `computeFit`, `toScreen`/`toWorld`, `hitTest`,
 * `radiusFor`, `GRAPH_LAYOUTS`. Distinct from `graphSimulation.js`, which settles the Brain/CoS graphs
 * in 3D with no anchors, collision or screen fit.
 *
 * Separate from `client/src/lib/graphSimulation.js`, which settles the Brain /
 * CoS graphs in 3D for a three.js scene with no anchors, no per-kind collision
 * radius and no screen fit — the two solve different problems and share no
 * parameters. Mutates the node objects in place (`x/y/vx/vy/tx/ty`), the way a
 * force simulation has to; callers own the array.
 */

import { GRAPH_KIND_ORDER, edgeDef, kindDef } from './universeGraphModel.js';

export const GRAPH_LAYOUTS = Object.freeze([
  { id: 'force', label: 'Force' },
  { id: 'radial', label: 'Radial' },
  { id: 'timeline', label: 'Timeline' },
]);

// Timeline lane geometry, in world units.
const TIMELINE_WIDTH = 1300;
const TIMELINE_LANE_HEIGHT = 62;
const TIMELINE_TOP = -310;
// Radial ring radii, indexed by `kindDef(kind).ring`.
const RADIAL_RINGS = [0, 230, 380, 520];

const REPULSION_FORCE = 2600;
const REPULSION_ANCHORED = 500;
// Characters carry a drawn label; give their collision radius room for it so
// two names never sit on top of each other at rest.
const COLLIDE_PAD = 14;
const COLLIDE_PAD_LABELLED = 46;
const DAMPING = 0.85;
const ALPHA_DECAY = 0.982;
const SETTLE_ITERATIONS = 320;
const SETTLE_ALPHA_MIN = 0.008;
// Keep exact pairwise forces for small graphs so small layouts stay identical.
const BARNES_HUT_THRESHOLD = 64;
const BARNES_HUT_THETA2 = 0.7 * 0.7;
const MAX_QUADTREE_DEPTH = 24;
const SETTLE_EPSILON_SQ = 0.15 * 0.15;
const MIN_SETTLE_ITERATIONS = 20;
const SETTLE_STABLE_STEPS = 3;

export const radiusFor = (node, degree = 0) => kindDef(node.kind).radius + Math.min(9, degree * 0.45);

/**
 * Synchronous settling iteration budget for initial paint / layout switches.
 * Anchored layouts and larger graphs do a bounded synchronous pass and let the
 * animation loop finish cooling so the main thread stays responsive.
 */
export function syncSettleBudget(nodeCount, layout = 'force') {
  if (nodeCount <= 0) return 0;
  if (layout !== 'force') return nodeCount > 250 ? 60 : 120;
  if (nodeCount > 500) return 60;
  if (nodeCount > 200) return 120;
  return SETTLE_ITERATIONS;
}

/**
 * Seed every node onto a phyllotaxis spiral — deterministic, so a reload puts
 * the same universe in the same starting shape instead of a new random one.
 */
export function seedPositions(nodes) {
  nodes.forEach((node, i) => {
    const angle = i * 2.39996;
    const radius = 40 + Math.sqrt(i) * 34;
    node.x = Math.cos(angle) * radius;
    node.y = Math.sin(angle) * radius;
    node.vx = 0;
    node.vy = 0;
    node.tx = null;
    node.ty = null;
  });
  return nodes;
}

/**
 * Assign anchor targets (`tx`/`ty`) for the two non-force layouts. No-op for
 * `force`, which clears them so the springs take over again.
 */
export function applyAnchors(nodes, layout, { totalIssues = 0 } = {}) {
  if (layout === 'force') {
    for (const node of nodes) { node.tx = null; node.ty = null; }
    return nodes;
  }
  if (layout === 'radial') {
    const rings = RADIAL_RINGS.map(() => []);
    for (const node of nodes) rings[kindDef(node.kind).ring].push(node);
    rings.forEach((ring, ri) => {
      ring.sort((a, b) => a.kind.localeCompare(b.kind) || (b.degree || 0) - (a.degree || 0));
      ring.forEach((node, i) => {
        if (ri === 0) {
          // The innermost ring is a disc, not a circle — a cast of 40 on one
          // circle of radius 0 would all land on the same point.
          const r = Math.sqrt(i / Math.max(1, ring.length)) * 130;
          const a = i * 2.39996;
          node.tx = Math.cos(a) * r;
          node.ty = Math.sin(a) * r;
        } else {
          const a = (i / ring.length) * Math.PI * 2 - Math.PI / 2;
          node.tx = Math.cos(a) * RADIAL_RINGS[ri];
          node.ty = Math.sin(a) * RADIAL_RINGS[ri];
        }
      });
    });
    return nodes;
  }
  // timeline: x by first appearance, y by kind lane, with a small fan-out so
  // entries introduced in the same issue don't stack into one dot.
  const span = Math.max(1, totalIssues);
  const perLane = new Map();
  for (const node of nodes) {
    const lane = GRAPH_KIND_ORDER.indexOf(node.kind);
    const key = `${lane}:${node.firstIssue || 0}`;
    const seen = perLane.get(key) || 0;
    perLane.set(key, seen + 1);
    node.tx = ((node.firstIssue || 0) / span) * TIMELINE_WIDTH - TIMELINE_WIDTH / 2
      + (node.kind === 'issue' ? 0 : (seen % 3) * 10);
    node.ty = lane * TIMELINE_LANE_HEIGHT + TIMELINE_TOP + (seen % 4) * 12 - 18;
  }
  return nodes;
}

export const timelineGeometry = Object.freeze({
  width: TIMELINE_WIDTH,
  laneHeight: TIMELINE_LANE_HEIGHT,
  top: TIMELINE_TOP,
});

function createQuadtreeScratch(nodeCount) {
  const capacity = Math.max(16, nodeCount * 4);
  const child = new Int32Array(capacity * 4);
  child.fill(-1);
  return {
    capacity,
    count: 0,
    cx: new Float64Array(capacity),
    cy: new Float64Array(capacity),
    size: new Float64Array(capacity),
    mass: new Int32Array(capacity),
    comX: new Float64Array(capacity),
    comY: new Float64Array(capacity),
    body: new Int32Array(capacity),
    child,
    nextBody: new Int32Array(nodeCount),
    stack: new Int32Array(MAX_QUADTREE_DEPTH * 4 + 16),
  };
}

function growQuadtree(tree) {
  const nextCap = tree.capacity * 2;
  const growF64 = (arr) => { const out = new Float64Array(nextCap); out.set(arr); return out; };
  const growI32 = (arr, fill) => {
    const out = new Int32Array(nextCap);
    if (fill !== undefined) out.fill(fill, arr.length);
    out.set(arr);
    return out;
  };
  tree.cx = growF64(tree.cx);
  tree.cy = growF64(tree.cy);
  tree.size = growF64(tree.size);
  tree.mass = growI32(tree.mass);
  tree.comX = growF64(tree.comX);
  tree.comY = growF64(tree.comY);
  tree.body = growI32(tree.body);
  const nextChild = new Int32Array(nextCap * 4);
  nextChild.fill(-1, tree.child.length);
  nextChild.set(tree.child);
  tree.child = nextChild;
  tree.capacity = nextCap;
}

function allocQuadCell(tree, cx, cy, size) {
  if (tree.count >= tree.capacity) growQuadtree(tree);
  const idx = tree.count++;
  tree.cx[idx] = cx;
  tree.cy[idx] = cy;
  tree.size[idx] = size;
  tree.mass[idx] = 0;
  tree.comX[idx] = 0;
  tree.comY[idx] = 0;
  tree.body[idx] = -1;
  const base = idx * 4;
  tree.child[base] = -1;
  tree.child[base + 1] = -1;
  tree.child[base + 2] = -1;
  tree.child[base + 3] = -1;
  return idx;
}

function ensureQuadChild(tree, parentIdx, quad) {
  const slot = parentIdx * 4 + quad;
  const existing = tree.child[slot];
  if (existing !== -1) return existing;
  const half = tree.size[parentIdx] * 0.5;
  const quarter = half * 0.5;
  const cx = tree.cx[parentIdx] + (quad & 1 ? quarter : -quarter);
  const cy = tree.cy[parentIdx] + (quad & 2 ? quarter : -quarter);
  const childIdx = allocQuadCell(tree, cx, cy, half);
  tree.child[parentIdx * 4 + quad] = childIdx;
  return childIdx;
}

function insertQuadBody(tree, nodes, bodyIdx) {
  const bx = nodes[bodyIdx].x;
  const by = nodes[bodyIdx].y;
  tree.nextBody[bodyIdx] = -1;
  let q = 0;
  let depth = 0;
  for (;;) {
    if (tree.mass[q] === 0) {
      tree.body[q] = bodyIdx;
      tree.mass[q] = 1;
      tree.comX[q] = bx;
      tree.comY[q] = by;
      return;
    }
    if (tree.body[q] >= 0) {
      const half = tree.size[q] * 0.5;
      if (depth >= MAX_QUADTREE_DEPTH || half < 1e-4) {
        tree.nextBody[bodyIdx] = tree.body[q];
        tree.body[q] = bodyIdx;
        tree.mass[q] += 1;
        tree.comX[q] += bx;
        tree.comY[q] += by;
        return;
      }
      const existing = tree.body[q];
      tree.body[q] = -1;
      const ex = nodes[existing].x;
      const ey = nodes[existing].y;
      const eQuad = (ex >= tree.cx[q] ? 1 : 0) | (ey >= tree.cy[q] ? 2 : 0);
      const eChild = ensureQuadChild(tree, q, eQuad);
      tree.body[eChild] = existing;
      tree.mass[eChild] = 1;
      tree.comX[eChild] = ex;
      tree.comY[eChild] = ey;
    }
    tree.mass[q] += 1;
    tree.comX[q] += bx;
    tree.comY[q] += by;
    const quad = (bx >= tree.cx[q] ? 1 : 0) | (by >= tree.cy[q] ? 2 : 0);
    q = ensureQuadChild(tree, q, quad);
    depth += 1;
  }
}

function applyBarnesHutRepulsion(nodes, tree, repulsion, alpha, minX, maxX, minY, maxY) {
  const n = nodes.length;
  const span = Math.max(maxX - minX, maxY - minY, 1);
  tree.count = 0;
  allocQuadCell(tree, (minX + maxX) * 0.5, (minY + maxY) * 0.5, span + 1);
  for (let i = 0; i < n; i++) insertQuadBody(tree, nodes, i);

  const { mass, comX, comY, size, body, child, nextBody, stack } = tree;
  for (let c = 0; c < tree.count; c++) {
    const m = mass[c];
    if (m > 1) {
      comX[c] /= m;
      comY[c] /= m;
    }
  }

  for (let i = 0; i < n; i++) {
    const p = nodes[i];
    const px = p.x;
    const py = p.y;
    let vx = 0;
    let vy = 0;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const q = stack[--top];
      const m = mass[q];
      if (m === 0) continue;
      const b = body[q];
      if (b >= 0) {
        for (let j = b; j !== -1; j = nextBody[j]) {
          if (j === i) continue;
          let dx = nodes[j].x - px;
          let dy = nodes[j].y - py;
          let d2 = dx * dx + dy * dy;
          if (d2 < 1) {
            // Preserve deterministic index-parity separation for coincident nodes.
            const lo = i < j ? i : j;
            const hi = i < j ? j : i;
            const sign = i < j ? 1 : -1;
            dx = (lo % 2 ? 0.7 : -0.7) * sign;
            dy = (hi % 2 ? 0.7 : -0.7) * sign;
            d2 = 1;
          }
          const d = Math.sqrt(d2);
          const f = (repulsion / d2) * alpha;
          vx -= (dx / d) * f;
          vy -= (dy / d) * f;
        }
      } else {
        const dx = comX[q] - px;
        const dy = comY[q] - py;
        const d2 = dx * dx + dy * dy;
        const s = size[q];
        if (s * s < BARNES_HUT_THETA2 * d2) {
          const d = Math.sqrt(d2);
          const f = ((repulsion * m) / d2) * alpha;
          vx -= (dx / d) * f;
          vy -= (dy / d) * f;
        } else {
          const base = q * 4;
          for (let k = 3; k >= 0; k--) {
            const c = child[base + k];
            if (c !== -1) stack[top++] = c;
          }
        }
      }
    }
    p.vx += vx;
    p.vy += vy;
  }
}

function applySpatialGridCollision(nodes, radii, isCharacter, maxRadius, cellHead, cellNext, minX, maxX, minY, maxY) {
  const n = nodes.length;
  const cellSize = Math.max(1, maxRadius * 2 + COLLIDE_PAD_LABELLED);
  const cols = Math.floor((maxX - minX) / cellSize) + 1;
  const rows = Math.floor((maxY - minY) / cellSize) + 1;
  const useIntKey = cols < 1e7 && rows < 1e7;

  cellHead.clear();
  for (let i = 0; i < n; i++) {
    const gx = Math.min(cols - 1, Math.floor((nodes[i].x - minX) / cellSize));
    const gy = Math.min(rows - 1, Math.floor((nodes[i].y - minY) / cellSize));
    const key = useIntKey ? gy * cols + gx : `${gx},${gy}`;
    const prev = cellHead.get(key);
    cellNext[i] = prev === undefined ? -1 : prev;
    cellHead.set(key, i);
  }

  for (let i = 0; i < n; i++) {
    const p = nodes[i];
    const gx = Math.min(cols - 1, Math.floor((p.x - minX) / cellSize));
    const gy = Math.min(rows - 1, Math.floor((p.y - minY) / cellSize));
    const ri = radii[i];
    const pChar = isCharacter[i];
    for (let oy = -1; oy <= 1; oy++) {
      const ny = gy + oy;
      if (ny < 0 || ny >= rows) continue;
      for (let ox = -1; ox <= 1; ox++) {
        const nx = gx + ox;
        if (nx < 0 || nx >= cols) continue;
        const key = useIntKey ? ny * cols + nx : `${nx},${ny}`;
        let j = cellHead.get(key);
        while (j !== undefined && j !== -1) {
          if (j > i) {
            const q = nodes[j];
            let dx = q.x - p.x;
            let dy = q.y - p.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) {
              dx = i % 2 ? 0.7 : -0.7;
              dy = j % 2 ? 0.7 : -0.7;
              d2 = 1;
            }
            const pad = pChar && isCharacter[j] ? COLLIDE_PAD_LABELLED : COLLIDE_PAD;
            const minD = ri + radii[j] + pad;
            if (d2 < minD * minD) {
              const d = Math.sqrt(d2);
              const push = (minD - d) * 0.5;
              p.x -= (dx / d) * push; p.y -= (dy / d) * push;
              q.x += (dx / d) * push; q.y += (dy / d) * push;
            }
          }
          j = cellNext[j];
        }
      }
    }
  }
}

function prepareLayoutData(nodes, edges, { degree, anchored, trackDisplacement = false }) {
  const n = nodes.length;
  const radii = new Float64Array(n);
  const isCharacter = new Uint8Array(n);
  let maxRadius = 0;
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    const r = radiusFor(node, degree?.get(node.id) || 0);
    radii[i] = r;
    if (r > maxRadius) maxRadius = r;
    isCharacter[i] = node.kind === 'character' ? 1 : 0;
  }

  const m = edges.length;
  const edgeRest = new Float64Array(m);
  const edgeK = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const edge = edges[i];
    const group = edgeDef(edge.type).group;
    const ds = Math.max(1, degree?.get(edge.source) || 0);
    const dt = Math.max(1, degree?.get(edge.target) || 0);
    edgeRest[i] = (group === 'relationship' ? 90 : group === 'imageref' ? 30 : 70)
      * (1 + 0.18 * Math.sqrt(ds + dt));
    const base = group === 'relationship' ? 0.02
      : group === 'imageref' ? 0.05
        : group === 'attachment' ? 0.012 : 0.004;
    edgeK[i] = (anchored ? 0.003 : base) / Math.sqrt(Math.min(ds, dt));
  }

  const useBarnesHut = n > BARNES_HUT_THRESHOLD;
  return {
    radii,
    isCharacter,
    maxRadius,
    edgeRest,
    edgeK,
    tree: useBarnesHut ? createQuadtreeScratch(n) : null,
    cellHead: useBarnesHut ? new Map() : null,
    cellNext: useBarnesHut ? new Int32Array(n) : null,
    prevX: trackDisplacement ? new Float64Array(n) : null,
    prevY: trackDisplacement ? new Float64Array(n) : null,
  };
}

function runStep(nodes, edges, data, { alpha, anchored, dragId, aspect }) {
  const n = nodes.length;
  if (n === 0) return { alpha: alpha * ALPHA_DECAY, maxDisp2: 0 };

  const repulsion = anchored ? REPULSION_ANCHORED : REPULSION_FORCE;
  const { radii, isCharacter, maxRadius, edgeRest, edgeK, tree, cellHead, cellNext, prevX, prevY } = data;

  if (prevX) {
    for (let i = 0; i < n; i++) {
      prevX[i] = nodes[i].x;
      prevY[i] = nodes[i].y;
    }
  }

  if (n <= BARNES_HUT_THRESHOLD) {
    for (let i = 0; i < n; i++) {
      const p = nodes[i];
      const ri = radii[i];
      const pChar = isCharacter[i];
      for (let j = i + 1; j < n; j++) {
        const q = nodes[j];
        let dx = q.x - p.x;
        let dy = q.y - p.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          // Perfectly coincident nodes have no direction to push along; nudge
          // them apart deterministically by index parity rather than randomly.
          dx = i % 2 ? 0.7 : -0.7;
          dy = j % 2 ? 0.7 : -0.7;
          d2 = 1;
        }
        const d = Math.sqrt(d2);
        const f = (repulsion / d2) * alpha;
        p.vx -= (dx / d) * f; p.vy -= (dy / d) * f;
        q.vx += (dx / d) * f; q.vy += (dy / d) * f;
        const pad = pChar && isCharacter[j] ? COLLIDE_PAD_LABELLED : COLLIDE_PAD;
        const minD = ri + radii[j] + pad;
        if (d < minD) {
          const push = (minD - d) * 0.5;
          p.x -= (dx / d) * push; p.y -= (dy / d) * push;
          q.x += (dx / d) * push; q.y += (dy / d) * push;
        }
      }
    }
  } else {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const { x, y } = nodes[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    applyBarnesHutRepulsion(nodes, tree, repulsion, alpha, minX, maxX, minY, maxY);
    applySpatialGridCollision(nodes, radii, isCharacter, maxRadius, cellHead, cellNext, minX, maxX, minY, maxY);
  }

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const dx = edge.targetNode.x - edge.sourceNode.x;
    const dy = edge.targetNode.y - edge.sourceNode.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const f = (d - edgeRest[i]) * edgeK[i] * alpha;
    edge.sourceNode.vx += (dx / d) * f; edge.sourceNode.vy += (dy / d) * f;
    edge.targetNode.vx -= (dx / d) * f; edge.targetNode.vy -= (dy / d) * f;
  }

  let maxDisp2 = 0;
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    if (dragId && node.id === dragId) { node.vx = 0; node.vy = 0; continue; }
    if (anchored && node.tx != null) {
      node.vx += (node.tx - node.x) * 0.06 * alpha;
      node.vy += (node.ty - node.y) * 0.06 * alpha;
    } else {
      node.vx -= node.x * 0.004 * alpha;
      node.vy -= node.y * 0.004 * aspect * alpha;
    }
    node.vx *= DAMPING; node.vy *= DAMPING;
    node.x += node.vx; node.y += node.vy;
    if (prevX) {
      const dx = node.x - prevX[i];
      const dy = node.y - prevY[i];
      const disp2 = dx * dx + dy * dy;
      if (disp2 > maxDisp2) maxDisp2 = disp2;
    }
  }
  return { alpha: alpha * ALPHA_DECAY, maxDisp2 };
}

/**
 * One simulation step. Returns the decayed alpha so the caller can drive the
 * loop (and stop it) without owning the constants.
 */
export function stepLayout(nodes, edges, {
  alpha = 1, layout = 'force', degree, dragId = null, aspect = 1,
} = {}) {
  if (!nodes.length) return alpha * ALPHA_DECAY;
  const anchored = layout !== 'force';
  const data = prepareLayoutData(nodes, edges, { degree, anchored });
  return runStep(nodes, edges, data, { alpha, anchored, dragId, aspect }).alpha;
}

/**
 * Run the simulation to rest synchronously so the first paint shows a settled
 * graph rather than an expanding blob. Precomputes node/edge invariants once
 * and exits early when displacement converges or the iteration cap is reached.
 */
export function settleLayout(nodes, edges, options = {}) {
  const {
    layout = 'force',
    degree,
    dragId = null,
    aspect = 1,
    maxIterations = SETTLE_ITERATIONS,
    onComplete,
  } = options;
  if (!nodes.length || maxIterations <= 0) {
    onComplete?.({ alpha: 0, iterations: 0, converged: true });
    return nodes;
  }
  const anchored = layout !== 'force';
  const data = prepareLayoutData(nodes, edges, { degree, anchored, trackDisplacement: true });
  let alpha = 1;
  let iterations = 0;
  let stableSteps = 0;
  let converged = false;
  for (let i = 0; i < maxIterations && alpha > SETTLE_ALPHA_MIN; i++) {
    const res = runStep(nodes, edges, data, { alpha, anchored, dragId, aspect });
    alpha = res.alpha;
    iterations = i + 1;
    if (iterations >= MIN_SETTLE_ITERATIONS) {
      if (res.maxDisp2 < SETTLE_EPSILON_SQ) {
        stableSteps += 1;
        if (stableSteps >= SETTLE_STABLE_STEPS) {
          converged = true;
          break;
        }
      } else {
        stableSteps = 0;
      }
    }
  }
  if (alpha <= SETTLE_ALPHA_MIN) converged = true;
  onComplete?.({ alpha: converged ? 0 : alpha, iterations, converged });
  return nodes;
}

/**
 * Viewport transform that fits every node with padding. Returns the identity-ish
 * fallback when there is nothing to fit, so a caller can apply it unconditionally.
 */
export function computeFit(nodes, { width, height, layout = 'force', pad = 56 } = {}) {
  if (!nodes.length || !width || !height) return { k: 1, x: width / 2 || 0, y: height / 2 || 0 };
  const anchored = layout !== 'force';
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const node of nodes) {
    const px = anchored && node.tx != null ? node.tx : node.x;
    const py = anchored && node.ty != null ? node.ty : node.y;
    x0 = Math.min(x0, px); y0 = Math.min(y0, py);
    x1 = Math.max(x1, px); y1 = Math.max(y1, py);
  }
  if (layout === 'timeline') {
    // Leave room for the lane labels drawn to the left of the first column.
    x0 = Math.min(x0, -TIMELINE_WIDTH / 2 - 160);
    y0 = Math.min(y0, TIMELINE_TOP - 40);
  }
  const k = Math.min(
    6,
    (width - pad * 2) / Math.max(60, x1 - x0),
    (height - pad * 2) / Math.max(60, y1 - y0),
  );
  return { k, x: width / 2 - ((x0 + x1) / 2) * k, y: height / 2 - ((y0 + y1) / 2) * k };
}

export const toScreen = (view, x, y) => [x * view.k + view.x, y * view.k + view.y];
export const toWorld = (view, sx, sy) => [(sx - view.x) / view.k, (sy - view.y) / view.k];

/** Nearest node under a screen point, or null. */
export function hitTest(nodes, view, sx, sy, degree) {
  const [wx, wy] = toWorld(view, sx, sy);
  let best = null;
  let bestD2 = Infinity;
  for (const node of nodes) {
    const r = radiusFor(node, degree?.get(node.id) || 0) + 4 / view.k;
    const dx = node.x - wx;
    const dy = node.y - wy;
    const d2 = dx * dx + dy * dy;
    if (d2 < r * r && d2 < bestD2) { bestD2 = d2; best = node; }
  }
  return best;
}
