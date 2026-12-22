// 3D force simulation parameters
const REPULSION = 500;
const SPRING_K = 0.008;
const SPRING_REST = 12;
const CENTER_GRAVITY = 0.02;
const DAMPING = 0.9;
const ALPHA_DECAY = 0.995;
const ALPHA_MIN = 0.001;

const MAX_ITERATIONS = 300;
const LARGE_GRAPH_THRESHOLD = 200;

// 3D Barnes-Hut dual-tree octree parameters
const THETA = 0.8;
const INV_THETA = 1 / THETA;
const LEAF_CAPACITY = 8;
const MAX_TREE_DEPTH = 20;

function createSimBuffers(n, edges) {
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pz = new Float64Array(n);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const vz = new Float64Array(n);

  const perm = new Int32Array(n);
  for (let i = 0; i < n; i++) perm[i] = i;

  const eSrc = new Int32Array(edges.length);
  const eDst = new Int32Array(edges.length);
  for (let i = 0; i < edges.length; i++) {
    eSrc[i] = edges[i].sourceNode.index;
    eDst[i] = edges[i].targetNode.index;
  }

  const cellCap = Math.max(64, n * 4);
  const pairCap = Math.max(4096, n * 16);

  return {
    n,
    px, py, pz,
    vx, vy, vz,
    eSrc, eDst,
    perm,
    scratch: new Int32Array(n),
    bx: new Float64Array(n),
    by: new Float64Array(n),
    bz: new Float64Array(n),
    dvx: new Float64Array(n),
    dvy: new Float64Array(n),
    dvz: new Float64Array(n),
    cellCap,
    fX: new Float64Array(cellCap),
    fY: new Float64Array(cellCap),
    fZ: new Float64Array(cellCap),
    fRadius: new Float64Array(cellCap),
    fMass: new Float64Array(cellCap),
    fStart: new Int32Array(cellCap),
    fEnd: new Int32Array(cellCap),
    fChildStart: new Int32Array(cellCap),
    fChildEnd: new Int32Array(cellCap),
    cellFx: new Float64Array(cellCap),
    cellFy: new Float64Array(cellCap),
    cellFz: new Float64Array(cellCap),
    qStart: new Int32Array(cellCap),
    qEnd: new Int32Array(cellCap),
    qDepth: new Int32Array(cellCap),
    counts: new Int32Array(8),
    offsets: new Int32Array(8),
    pairCap,
    pairA: new Int32Array(pairCap),
    pairB: new Int32Array(pairCap)
  };
}

function ensureCellCapacity(buf, needed) {
  if (needed <= buf.cellCap) return;
  let nextCap = buf.cellCap;
  while (nextCap < needed) nextCap *= 2;
  const growF64 = (arr) => { const next = new Float64Array(nextCap); next.set(arr); return next; };
  const growI32 = (arr) => { const next = new Int32Array(nextCap); next.set(arr); return next; };
  buf.fX = growF64(buf.fX);
  buf.fY = growF64(buf.fY);
  buf.fZ = growF64(buf.fZ);
  buf.fRadius = growF64(buf.fRadius);
  buf.fMass = growF64(buf.fMass);
  buf.fStart = growI32(buf.fStart);
  buf.fEnd = growI32(buf.fEnd);
  buf.fChildStart = growI32(buf.fChildStart);
  buf.fChildEnd = growI32(buf.fChildEnd);
  buf.cellFx = growF64(buf.cellFx);
  buf.cellFy = growF64(buf.cellFy);
  buf.cellFz = growF64(buf.cellFz);
  buf.qStart = growI32(buf.qStart);
  buf.qEnd = growI32(buf.qEnd);
  buf.qDepth = growI32(buf.qDepth);
  buf.cellCap = nextCap;
}

function ensurePairCapacity(buf, needed) {
  if (needed <= buf.pairCap) return;
  let nextCap = buf.pairCap;
  while (nextCap < needed) nextCap *= 2;
  const nextA = new Int32Array(nextCap);
  const nextB = new Int32Array(nextCap);
  nextA.set(buf.pairA);
  nextB.set(buf.pairB);
  buf.pairA = nextA;
  buf.pairB = nextB;
  buf.pairCap = nextCap;
}

// Deterministic unit impulse to separate coincident bodies without NaN/Inf.
function applyCoincidentImpulse(dvx, dvy, dvz, i, j, repAlpha) {
  const seed = i * 31 + j + 1;
  const angle = seed * 2.399963229728653;
  const jz = ((seed % 7) - 3) / 4;
  const jr = Math.sqrt(Math.max(0.01, 1 - jz * jz));
  const fx = Math.cos(angle) * jr * repAlpha;
  const fy = Math.sin(angle) * jr * repAlpha;
  const fz = jz * repAlpha;
  dvx[i] -= fx; dvy[i] -= fy; dvz[i] -= fz;
  dvx[j] += fx; dvy[j] += fy; dvz[j] += fz;
}

// Top-down BFS octree build: children of cell `ci` occupy contiguous indices
// `[fChildStart[ci], fChildEnd[ci])` and every parent precedes its children.
function buildOctree(buf) {
  const { n, px, py, pz, perm, scratch, counts, offsets } = buf;
  let cellCount = 1;
  buf.qStart[0] = 0;
  buf.qEnd[0] = n;
  buf.qDepth[0] = 0;

  for (let ci = 0; ci < cellCount; ci++) {
    const start = buf.qStart[ci];
    const end = buf.qEnd[ci];
    const depth = buf.qDepth[ci];
    const cnt = end - start;

    const b0 = perm[start];
    let cMinX = px[b0], cMaxX = cMinX;
    let cMinY = py[b0], cMaxY = cMinY;
    let cMinZ = pz[b0], cMaxZ = cMinZ;
    let sx = cMinX, sy = cMinY, szSum = cMinZ;
    for (let k = start + 1; k < end; k++) {
      const b = perm[k];
      const x = px[b], y = py[b], z = pz[b];
      sx += x; sy += y; szSum += z;
      if (x < cMinX) cMinX = x; else if (x > cMaxX) cMaxX = x;
      if (y < cMinY) cMinY = y; else if (y > cMaxY) cMaxY = y;
      if (z < cMinZ) cMinZ = z; else if (z > cMaxZ) cMaxZ = z;
    }

    const invCnt = 1 / cnt;
    buf.fX[ci] = sx * invCnt;
    buf.fY[ci] = sy * invCnt;
    buf.fZ[ci] = szSum * invCnt;
    const tightSpan = Math.max(cMaxX - cMinX, cMaxY - cMinY, cMaxZ - cMinZ);
    buf.fRadius[ci] = tightSpan * 0.5;
    buf.fMass[ci] = cnt;
    buf.fStart[ci] = start;
    buf.fEnd[ci] = end;
    buf.cellFx[ci] = 0;
    buf.cellFy[ci] = 0;
    buf.cellFz[ci] = 0;

    if (cnt <= LEAF_CAPACITY || depth >= MAX_TREE_DEPTH || tightSpan < 1e-6) {
      buf.fChildStart[ci] = -1;
      buf.fChildEnd[ci] = -1;
      continue;
    }

    const mx = (cMinX + cMaxX) * 0.5;
    const my = (cMinY + cMaxY) * 0.5;
    const mz = (cMinZ + cMaxZ) * 0.5;
    counts.fill(0);
    for (let k = start; k < end; k++) {
      const b = perm[k];
      counts[(px[b] >= mx ? 1 : 0) | (py[b] >= my ? 2 : 0) | (pz[b] >= mz ? 4 : 0)]++;
    }

    let acc = start;
    for (let oct = 0; oct < 8; oct++) {
      offsets[oct] = acc;
      acc += counts[oct];
    }
    for (let k = start; k < end; k++) {
      const b = perm[k];
      const oct = (px[b] >= mx ? 1 : 0) | (py[b] >= my ? 2 : 0) | (pz[b] >= mz ? 4 : 0);
      scratch[offsets[oct]++] = b;
    }
    for (let k = start; k < end; k++) perm[k] = scratch[k];

    ensureCellCapacity(buf, cellCount + 8);
    const cs = cellCount;
    let cur = start;
    for (let oct = 0; oct < 8; oct++) {
      const cOct = counts[oct];
      if (cOct > 0) {
        buf.qStart[cellCount] = cur;
        buf.qEnd[cellCount] = cur + cOct;
        buf.qDepth[cellCount] = depth + 1;
        cellCount++;
        cur += cOct;
      }
    }
    buf.fChildStart[ci] = cs;
    buf.fChildEnd[ci] = cellCount;
  }

  return cellCount;
}

// Symmetric dual-tree Barnes-Hut repulsion: visits every cell pair once and
// propagates accumulated far-field cell impulses top-down in one linear pass.
function applyOctreeRepulsion(buf, cellCount, alpha) {
  const {
    n, px, py, pz, vx, vy, vz, perm, bx, by, bz, dvx, dvy, dvz,
    fX, fY, fZ, fRadius, fMass, fStart, fEnd, fChildStart, fChildEnd,
    cellFx, cellFy, cellFz
  } = buf;
  const repAlpha = REPULSION * alpha;

  for (let k = 0; k < n; k++) {
    const b = perm[k];
    bx[k] = px[b];
    by[k] = py[b];
    bz[k] = pz[b];
    dvx[k] = 0;
    dvy[k] = 0;
    dvz[k] = 0;
  }

  let sp = 1;
  buf.pairA[0] = 0;
  buf.pairB[0] = 0;

  while (sp > 0) {
    const a = buf.pairA[--sp];
    const b = buf.pairB[sp];

    if (a === b) {
      const cs = fChildStart[a];
      if (cs === -1) {
        const st = fStart[a];
        const en = fEnd[a];
        for (let i = st; i < en; i++) {
          const ax = bx[i], ay = by[i], az = bz[i];
          for (let j = i + 1; j < en; j++) {
            const dx = bx[j] - ax, dy = by[j] - ay, dz = bz[j] - az;
            const dSq = dx * dx + dy * dy + dz * dz;
            if (dSq < 1e-12) {
              applyCoincidentImpulse(dvx, dvy, dvz, i, j, repAlpha);
            } else {
              const eff = dSq < 1 ? 1 : dSq;
              const inv = repAlpha / (eff * Math.sqrt(eff));
              const fx = dx * inv, fy = dy * inv, fz = dz * inv;
              dvx[i] -= fx; dvy[i] -= fy; dvz[i] -= fz;
              dvx[j] += fx; dvy[j] += fy; dvz[j] += fz;
            }
          }
        }
      } else {
        const ce = fChildEnd[a];
        ensurePairCapacity(buf, sp + 36);
        for (let i = cs; i < ce; i++) {
          for (let j = i; j < ce; j++) {
            buf.pairA[sp] = i;
            buf.pairB[sp] = j;
            sp++;
          }
        }
      }
      continue;
    }

    const dx = fX[b] - fX[a];
    const dy = fY[b] - fY[a];
    const dz = fZ[b] - fZ[a];
    const distSq = dx * dx + dy * dy + dz * dz;
    const combined = (fRadius[a] + fRadius[b]) * INV_THETA;

    if (combined * combined < distSq) {
      const eff = distSq < 1 ? 1 : distSq;
      const base = repAlpha / (eff * Math.sqrt(eff));
      const ma = fMass[a] * base;
      const mb = fMass[b] * base;
      cellFx[a] -= dx * mb; cellFy[a] -= dy * mb; cellFz[a] -= dz * mb;
      cellFx[b] += dx * ma; cellFy[b] += dy * ma; cellFz[b] += dz * ma;
      continue;
    }

    const aLeaf = fChildStart[a] === -1;
    const bLeaf = fChildStart[b] === -1;
    if (aLeaf && bLeaf) {
      const aSt = fStart[a], aEn = fEnd[a];
      const bSt = fStart[b], bEn = fEnd[b];
      for (let i = aSt; i < aEn; i++) {
        const ax = bx[i], ay = by[i], az = bz[i];
        let fx = 0, fy = 0, fz = 0;
        for (let j = bSt; j < bEn; j++) {
          const ldx = bx[j] - ax, ldy = by[j] - ay, ldz = bz[j] - az;
          const ldSq = ldx * ldx + ldy * ldy + ldz * ldz;
          if (ldSq < 1e-12) {
            applyCoincidentImpulse(dvx, dvy, dvz, i, j, repAlpha);
          } else {
            const eff = ldSq < 1 ? 1 : ldSq;
            const inv = repAlpha / (eff * Math.sqrt(eff));
            const pfx = ldx * inv, pfy = ldy * inv, pfz = ldz * inv;
            fx -= pfx; fy -= pfy; fz -= pfz;
            dvx[j] += pfx; dvy[j] += pfy; dvz[j] += pfz;
          }
        }
        dvx[i] += fx; dvy[i] += fy; dvz[i] += fz;
      }
    } else if (!aLeaf && (bLeaf || fRadius[a] >= fRadius[b])) {
      const cs = fChildStart[a], ce = fChildEnd[a];
      ensurePairCapacity(buf, sp + (ce - cs));
      for (let ch = cs; ch < ce; ch++) {
        buf.pairA[sp] = ch;
        buf.pairB[sp] = b;
        sp++;
      }
    } else {
      const cs = fChildStart[b], ce = fChildEnd[b];
      ensurePairCapacity(buf, sp + (ce - cs));
      for (let ch = cs; ch < ce; ch++) {
        buf.pairA[sp] = a;
        buf.pairB[sp] = ch;
        sp++;
      }
    }
  }

  for (let ci = 0; ci < cellCount; ci++) {
    const fx = cellFx[ci], fy = cellFy[ci], fz = cellFz[ci];
    const cs = fChildStart[ci];
    if (cs === -1) {
      const st = fStart[ci], en = fEnd[ci];
      for (let k = st; k < en; k++) {
        const i = perm[k];
        vx[i] += dvx[k] + fx;
        vy[i] += dvy[k] + fy;
        vz[i] += dvz[k] + fz;
      }
    } else if (fx !== 0 || fy !== 0 || fz !== 0) {
      const ce = fChildEnd[ci];
      for (let ch = cs; ch < ce; ch++) {
        cellFx[ch] += fx;
        cellFy[ch] += fy;
        cellFz[ch] += fz;
      }
    }
  }
}

function tickSim(buf, alpha) {
  const { n, px, py, pz, vx, vy, vz, eSrc, eDst } = buf;

  if (n > 1) {
    const cellCount = buildOctree(buf);
    applyOctreeRepulsion(buf, cellCount, alpha);
  }

  for (let e = 0; e < eSrc.length; e++) {
    const a = eSrc[e], b = eDst[e];
    const dx = px[b] - px[a], dy = py[b] - py[a], dz = pz[b] - pz[a];
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const force = (SPRING_K * (dist - SPRING_REST) * alpha) / dist;
    const fx = dx * force, fy = dy * force, fz = dz * force;
    vx[a] += fx; vy[a] += fy; vz[a] += fz;
    vx[b] -= fx; vy[b] -= fy; vz[b] -= fz;
  }

  const cg = CENTER_GRAVITY * alpha;
  for (let i = 0; i < n; i++) {
    vx[i] = (vx[i] - px[i] * cg) * DAMPING;
    vy[i] = (vy[i] - py[i] * cg) * DAMPING;
    vz[i] = (vz[i] - pz[i] * cg) * DAMPING;
    px[i] += vx[i];
    py[i] += vy[i];
    pz[i] += vz[i];
  }
}

function settleSimulation(nodes, edges) {
  const n = nodes.length;
  if (n === 0) return;

  const buf = createSimBuffers(n, edges);
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    buf.px[i] = node.x;
    buf.py[i] = node.y;
    buf.pz[i] = node.z;
    buf.vx[i] = node.vx;
    buf.vy[i] = node.vy;
    buf.vz[i] = node.vz;
  }

  // Scale iterations down for large graphs to keep the main thread responsive
  const cap = n > LARGE_GRAPH_THRESHOLD
    ? Math.max(50, Math.round(MAX_ITERATIONS * (LARGE_GRAPH_THRESHOLD / n)))
    : MAX_ITERATIONS;
  let alpha = 1;
  let iter = 0;
  while (alpha > ALPHA_MIN && iter < cap) {
    tickSim(buf, alpha);
    alpha *= ALPHA_DECAY;
    iter++;
  }

  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    node.x = buf.px[i];
    node.y = buf.py[i];
    node.z = buf.pz[i];
    node.vx = buf.vx[i];
    node.vy = buf.vy[i];
    node.vz = buf.vz[i];
  }
}

export function buildGraph(rawNodes, rawEdges) {
  const simNodes = rawNodes.map((n, i) => ({
    ...n,
    x: (Math.random() - 0.5) * 60,
    y: (Math.random() - 0.5) * 60,
    z: (Math.random() - 0.5) * 60,
    vx: 0, vy: 0, vz: 0,
    index: i
  }));
  const idMap = new Map(simNodes.map(n => [n.id, n]));
  const simEdges = rawEdges
    .map(e => ({ ...e, sourceNode: idMap.get(e.source), targetNode: idMap.get(e.target) }))
    .filter(e => e.sourceNode && e.targetNode);
  settleSimulation(simNodes, simEdges);
  return { simNodes, simEdges, idMap };
}
