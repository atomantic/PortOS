// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { indexGraph } from './universeGraphModel';
import {
  applyAnchors, computeFit, hitTest, radiusFor, seedPositions, settleLayout,
  stepLayout, syncSettleBudget, toWorld,
} from './universeGraphLayout';

const nodes = (n, kind = 'character') => Array.from({ length: n }, (_, i) => ({
  id: `${kind}:${i}`, kind, name: `N${i}`, firstIssue: i % 3, degree: n - i,
}));

describe('seedPositions', () => {
  it('is deterministic, so the same universe opens in the same shape twice', () => {
    const a = seedPositions(nodes(6)).map((n) => [n.x, n.y]);
    const b = seedPositions(nodes(6)).map((n) => [n.x, n.y]);
    expect(a).toEqual(b);
  });

  it('gives every node a distinct starting point', () => {
    const seeded = seedPositions(nodes(20));
    expect(new Set(seeded.map((n) => `${n.x},${n.y}`)).size).toBe(20);
  });
});

describe('settleLayout', () => {
  it('separates two coincident nodes instead of leaving them stacked', () => {
    const a = { id: 'a', kind: 'character', name: 'A', x: 0, y: 0, vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0 };
    const b = { id: 'b', kind: 'character', name: 'B', x: 0, y: 0, vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0 };
    settleLayout([a, b], [], { degree: new Map([['a', 0], ['b', 0]]) });
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(radiusFor(a) + radiusFor(b));
    expect(Number.isFinite(a.x) && Number.isFinite(b.y)).toBe(true);
  });

  it('pulls a spring-linked pair in from a long start; an unlinked pair only drifts', () => {
    const pair = () => [
      { id: 'character:0', kind: 'character', name: 'A', x: -400, y: 0, vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0 },
      { id: 'character:1', kind: 'character', name: 'B', x: 400, y: 0, vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0 },
    ];
    const spread = (list) => Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y);

    const linked = pair();
    const index = indexGraph({
      nodes: linked,
      edges: [{ source: 'character:0', target: 'character:1', type: 'ally', directed: true }],
    });
    settleLayout(index.nodes, index.edges, { degree: index.degree });

    const loose = pair();
    settleLayout(loose, [], { degree: new Map(loose.map((n) => [n.id, 0])) });

    expect(spread(linked)).toBeLessThan(800);
    expect(spread(linked)).toBeLessThan(spread(loose));
  });

  it('is deterministic across runs for large graphs (> 64 nodes) in force, radial, and timeline layouts', () => {
    const build = (layout) => {
      const kinds = ['character', 'place', 'object', 'series', 'issue'];
      const list = Array.from({ length: 90 }, (_, i) => ({
        id: `n:${i}`, kind: kinds[i % kinds.length], name: `Node ${i}`, firstIssue: i % 12, degree: 0,
      }));
      const edges = Array.from({ length: 90 }, (_, i) => ({
        source: `n:${i}`, target: `n:${(i + 1) % 90}`, type: i % 2 === 0 ? 'ally' : 'appearance',
      }));
      const index = indexGraph({ nodes: list, edges, totalIssues: 12 });
      seedPositions(index.nodes);
      applyAnchors(index.nodes, layout, { totalIssues: index.totalIssues });
      settleLayout(index.nodes, index.edges, { layout, degree: index.degree });
      return index.nodes.map((n) => [n.x, n.y]);
    };

    for (const layout of ['force', 'radial', 'timeline']) {
      const first = build(layout);
      const second = build(layout);
      expect(first).toEqual(second);
      expect(first.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
    }
  });

  it('separates coincident nodes deterministically in the Barnes-Hut / spatial-grid path (> 64 nodes)', () => {
    const makeCoincident = () => Array.from({ length: 72 }, (_, i) => ({
      id: `c:${i}`, kind: 'character', name: `C${i}`, x: 0, y: 0, vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0,
    }));
    const a = makeCoincident();
    const b = makeCoincident();
    const degree = new Map(a.map((n) => [n.id, 0]));
    settleLayout(a, [], { degree, maxIterations: 30 });
    settleLayout(b, [], { degree, maxIterations: 30 });

    expect(a.map((n) => [n.x, n.y])).toEqual(b.map((n) => [n.x, n.y]));
    expect(a.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    expect(new Set(a.map((n) => `${n.x.toFixed(3)},${n.y.toFixed(3)}`)).size).toBeGreaterThan(1);
  });

  it('pulls a spring-linked pair closer than an unlinked pair in the Barnes-Hut path (> 64 nodes)', () => {
    const makeScene = (withEdge) => {
      const list = Array.from({ length: 70 }, (_, i) => ({
        id: `n:${i}`, kind: 'place', name: `P${i}`, x: (i % 10) * 60 - 270, y: Math.floor(i / 10) * 60 - 180,
        vx: 0, vy: 0, tx: null, ty: null, firstIssue: 0,
      }));
      list[0].x = -450; list[0].y = 0;
      list[1].x = 450; list[1].y = 0;
      const edges = withEdge ? [{ source: 'n:0', target: 'n:1', type: 'ally', directed: true }] : [];
      const index = indexGraph({ nodes: list, edges });
      settleLayout(index.nodes, index.edges, { degree: index.degree });
      return Math.hypot(index.nodes[0].x - index.nodes[1].x, index.nodes[0].y - index.nodes[1].y);
    };

    const linkedDist = makeScene(true);
    const unlinkedDist = makeScene(false);
    expect(linkedDist).toBeLessThan(unlinkedDist);
  });

  it('settles anchored radial and timeline layouts near their anchor targets for > 64 nodes', () => {
    for (const layout of ['radial', 'timeline']) {
      const kinds = ['character', 'place', 'object', 'issue'];
      const list = Array.from({ length: 80 }, (_, i) => ({
        id: `n:${i}`, kind: kinds[i % kinds.length], name: `N${i}`, firstIssue: i % 10, degree: 0,
      }));
      const index = indexGraph({ nodes: list, edges: [], totalIssues: 10 });
      seedPositions(index.nodes);
      applyAnchors(index.nodes, layout, { totalIssues: 10 });
      const initialDrift = index.nodes.reduce((sum, n) => sum + Math.hypot(n.x - n.tx, n.y - n.ty), 0) / index.nodes.length;
      settleLayout(index.nodes, index.edges, { layout, degree: index.degree });
      const finalDrift = index.nodes.reduce((sum, n) => sum + Math.hypot(n.x - n.tx, n.y - n.ty), 0) / index.nodes.length;
      expect(finalDrift).toBeLessThan(initialDrift);
    }
  });

  it('stops early on convergence and respects maxIterations with remaining alpha handoff', () => {
    const list = seedPositions(nodes(8));
    const degree = new Map(list.map((n) => [n.id, 0]));
    let fullMeta;
    settleLayout(list, [], { degree, onComplete: (meta) => { fullMeta = meta; } });
    expect(fullMeta.converged).toBe(true);
    expect(fullMeta.iterations).toBeLessThan(320);
    expect(fullMeta.alpha).toBe(0);

    const capped = seedPositions(nodes(80));
    const cappedDegree = new Map(capped.map((n) => [n.id, 0]));
    let cappedMeta;
    settleLayout(capped, [], { degree: cappedDegree, maxIterations: 15, onComplete: (meta) => { cappedMeta = meta; } });
    expect(cappedMeta.iterations).toBe(15);
    expect(cappedMeta.converged).toBe(false);
    expect(cappedMeta.alpha).toBeGreaterThan(0);
  });

  it('handles empty, single-node, collinear, and dragId-pinned graphs with finite coordinates', () => {
    expect(settleLayout([], [], {})).toEqual([]);
    expect(Number.isFinite(stepLayout([], [], { alpha: 1 }))).toBe(true);

    const single = [{ id: 'only', kind: 'character', name: 'Only', x: 10, y: 20, vx: 0, vy: 0, tx: null, ty: null }];
    settleLayout(single, [], { degree: new Map([['only', 0]]) });
    expect(Number.isFinite(single[0].x) && Number.isFinite(single[0].y)).toBe(true);

    const collinear = Array.from({ length: 70 }, (_, i) => ({
      id: `col:${i}`, kind: 'place', name: `C${i}`, x: i * 10, y: 0, vx: 0, vy: 0, tx: null, ty: null,
    }));
    const colDeg = new Map(collinear.map((n) => [n.id, 0]));
    const pinnedX = collinear[5].x;
    const pinnedY = collinear[5].y;
    stepLayout(collinear, [], { alpha: 1, degree: colDeg, dragId: 'col:5' });
    expect(collinear[5].vx).toBe(0);
    expect(collinear[5].vy).toBe(0);
    expect(collinear.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    // Pinned node stays put during integration (no velocity applied).
    expect(Math.hypot(collinear[5].x - pinnedX, collinear[5].y - pinnedY)).toBeLessThan(100);
  });

  it('reduces synchronous settle budget for anchored layouts and large graphs', () => {
    expect(syncSettleBudget(0, 'force')).toBe(0);
    expect(syncSettleBudget(50, 'force')).toBe(320);
    expect(syncSettleBudget(300, 'force')).toBeLessThan(320);
    expect(syncSettleBudget(600, 'force')).toBeLessThan(syncSettleBudget(300, 'force'));
    expect(syncSettleBudget(100, 'radial')).toBeLessThan(320);
    expect(syncSettleBudget(400, 'timeline')).toBeLessThan(syncSettleBudget(100, 'timeline'));
  });
});

describe('applyAnchors', () => {
  it('clears anchors for the force layout so springs take over again', () => {
    const list = nodes(3);
    applyAnchors(list, 'radial');
    expect(list.every((n) => n.tx != null)).toBe(true);
    applyAnchors(list, 'force');
    expect(list.every((n) => n.tx === null && n.ty === null)).toBe(true);
  });

  it('lays timeline anchors out left to right by first appearance', () => {
    const list = [
      { id: 'a', kind: 'character', name: 'A', firstIssue: 0 },
      { id: 'b', kind: 'character', name: 'B', firstIssue: 5 },
      { id: 'c', kind: 'character', name: 'C', firstIssue: 10 },
    ];
    applyAnchors(list, 'timeline', { totalIssues: 10 });
    expect(list[0].tx).toBeLessThan(list[1].tx);
    expect(list[1].tx).toBeLessThan(list[2].tx);
  });

  it('separates kinds into their own timeline lanes', () => {
    const list = [
      { id: 'a', kind: 'character', name: 'A', firstIssue: 0 },
      { id: 'b', kind: 'place', name: 'B', firstIssue: 0 },
    ];
    applyAnchors(list, 'timeline', { totalIssues: 4 });
    expect(list[0].ty).not.toBe(list[1].ty);
  });

  it('survives totalIssues of 0 rather than dividing by zero', () => {
    const list = nodes(3);
    applyAnchors(list, 'timeline', { totalIssues: 0 });
    expect(list.every((n) => Number.isFinite(n.tx) && Number.isFinite(n.ty))).toBe(true);
  });
});

describe('computeFit', () => {
  it('centres the bounding box in the viewport', () => {
    const list = [
      { id: 'a', kind: 'character', name: 'A', x: -100, y: -100 },
      { id: 'b', kind: 'character', name: 'B', x: 100, y: 100 },
    ];
    const view = computeFit(list, { width: 800, height: 600 });
    expect(view.x).toBeCloseTo(400, 5);
    expect(view.y).toBeCloseTo(300, 5);
    expect(view.k).toBeGreaterThan(0);
  });

  it('returns a usable transform for an empty graph instead of Infinity', () => {
    const view = computeFit([], { width: 800, height: 600 });
    expect(Number.isFinite(view.k) && Number.isFinite(view.x)).toBe(true);
  });
});

describe('hitTest', () => {
  const view = { x: 100, y: 100, k: 2 };
  const list = [{ id: 'a', kind: 'character', name: 'A', x: 0, y: 0 }];
  const degree = new Map([['a', 0]]);

  it('picks the node under the cursor in screen space', () => {
    expect(hitTest(list, view, 100, 100, degree)).toBe(list[0]);
    expect(toWorld(view, 100, 100)).toEqual([0, 0]);
  });

  it('returns null on empty canvas', () => {
    expect(hitTest(list, view, 400, 400, degree)).toBeNull();
  });
});
