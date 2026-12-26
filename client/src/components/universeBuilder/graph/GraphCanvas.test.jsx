import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GraphCanvas, { buildTimelineBands, createLabelGrid, drawGraph } from './GraphCanvas';

const nodes = Array.from({ length: 12 }, (_, i) => ({
  id: `character:c${i}`, kind: 'character', name: `Person ${i}`, role: 'Role', hasImage: false, firstIssue: 0,
}));
const index = {
  nodes, edges: [], adjacency: new Map(), byId: new Map(nodes.map((n) => [n.id, n])),
  series: [], issues: [], totalIssues: 0,
};
const visible = { nodes, edges: [], degree: new Map(), match: null };

let translates;
let measureTextMock;
let fillRectCalls;
let fillTextCalls;
let measuredFonts;
const ctxStub = new Proxy({}, {
  get: (target, prop) => {
    if (prop === 'measureText') {
      return (text) => {
        measuredFonts.push(target.font);
        return measureTextMock(text);
      };
    }
    if (prop === 'translate') return (x, y) => translates.push([x, y]);
    if (prop === 'fillRect') return (...args) => fillRectCalls.push({ args, fillStyle: target.fillStyle });
    if (prop === 'fillText') return (...args) => fillTextCalls.push({ args, fillStyle: target.fillStyle, font: target.font });
    if (prop === 'createRadialGradient') return () => ({ addColorStop() {} });
    return typeof target[prop] === 'undefined' ? () => {} : target[prop];
  },
  set: (target, prop, value) => { target[prop] = value; return true; },
});

beforeEach(() => {
  translates = [];
  fillRectCalls = [];
  fillTextCalls = [];
  measuredFonts = [];
  measureTextMock = vi.fn((text) => ({ width: Math.max(10, String(text || '').length * 6) }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxStub);
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
});
afterEach(() => vi.restoreAllMocks());

const setup = (overrides = {}) => {
  const onSelect = vi.fn();
  const onFocus = vi.fn();
  const utils = render(
    <GraphCanvas
      index={index} visible={visible} layout="force" kinds={new Set(['character'])}
      selectedId={null} hoveredId={null} focusId={null} timeIndex={null}
      loading={false} statsLabel="12 nodes" resetToken={0}
      onSelect={onSelect} onHover={vi.fn()} onFocus={onFocus}
      {...overrides}
    />,
  );
  return { ...utils, canvas: screen.getByRole('application'), onSelect, onFocus };
};

describe('GraphCanvas keyboard navigation', () => {
  it('is focusable with an accessible name', () => {
    const { canvas } = setup();
    expect(canvas.getAttribute('tabindex')).toBe('0');
    expect(canvas.getAttribute('aria-label')).toMatch(/arrow keys to pan/);
  });

  it('cycles through every visible node, announces it, then selects and focuses it', () => {
    const { canvas, onSelect, onFocus } = setup();
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(canvas, { key: ']' });
    // Index 9 is past any "top 8" shortlist.
    expect(screen.getByRole('status').textContent).toContain('Person 9');
    fireEvent.keyDown(canvas, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('character:c9');
    fireEvent.keyDown(canvas, { key: 'f' });
    expect(onFocus).toHaveBeenCalledWith('character:c9');
    fireEvent.keyDown(canvas, { key: '[' });
    expect(screen.getByRole('status').textContent).toContain('Person 8');
  });

  it('does nothing on Enter with no active node and clears on Escape', () => {
    const { canvas, onSelect, onFocus } = setup();
    fireEvent.keyDown(canvas, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas, { key: ']' });
    fireEvent.keyDown(canvas, { key: 'Escape' });
    expect(onSelect).toHaveBeenCalledWith(null);
    expect(onFocus).toHaveBeenCalledWith(null);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('pans the view with the arrow keys', async () => {
    const { canvas } = setup();
    await new Promise((r) => requestAnimationFrame(() => r()));
    const lastX = () => translates[translates.length - 1][0];
    const before = lastX();
    translates.length = 0;
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    await new Promise((r) => requestAnimationFrame(() => r()));
    expect(lastX()).toBe(before - 60);
  });
});

describe('createLabelGrid spatial hash parity', () => {
  it('accepts the exact same label set as brute-force AABB checks across overlapping, wide, negative, and pinned rects', () => {
    // Deterministic PRNG for repeatable coverage across negative coords,
    // cell boundaries, wide multi-cell labels, and dense overlaps.
    let seed = 42;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const items = [
      // Pinned overlapping pair (both accepted, and both block later labels).
      { id: 'pin-a', pinned: true, rect: { x0: 100, y0: 50, x1: 260, y1: 64 } },
      { id: 'pin-b', pinned: true, rect: { x0: 120, y0: 52, x1: 200, y1: 66 } },
      // Blocked by pin-a across a cell boundary (x=128).
      { id: 'blocked-by-pin', pinned: false, rect: { x0: 250, y0: 55, x1: 310, y1: 69 } },
      // Wide label spanning 4 horizontal cells, starting in negative coordinates.
      { id: 'wide-neg', pinned: false, rect: { x0: -210, y0: -40, x1: 290, y1: -26 } },
      // Overlaps only the right tail of wide-neg in cell x=2.
      { id: 'hit-wide-tail', pinned: false, rect: { x0: 280, y0: -35, x1: 360, y1: -21 } },
      // Touching edge-to-edge (not strictly overlapping) — must be accepted.
      { id: 'touching-edge', pinned: false, rect: { x0: 290, y0: -40, x1: 370, y1: -26 } },
    ];

    for (let i = 0; i < 400; i += 1) {
      const x0 = (nextRand() - 0.5) * 1200;
      const y0 = (nextRand() - 0.5) * 900;
      const w = 24 + nextRand() * 320;
      items.push({
        id: `n${i}`,
        pinned: i === 50 || i === 150,
        rect: { x0, y0, x1: x0 + w, y1: y0 + 14 },
      });
    }

    const brutePlaced = [];
    const bruteAccepted = [];
    for (const item of items) {
      const { rect, pinned } = item;
      const hit = !pinned && brutePlaced.some(
        (p) => rect.x0 < p.x1 && rect.x1 > p.x0 && rect.y0 < p.y1 && rect.y1 > p.y0,
      );
      if (!hit) {
        brutePlaced.push(rect);
        bruteAccepted.push(item.id);
      }
    }

    const grid = createLabelGrid();
    const gridAccepted = [];
    for (const item of items) {
      if (grid.tryPlace(item.rect, item.pinned)) gridAccepted.push(item.id);
    }

    expect(gridAccepted).toEqual(bruteAccepted);
    expect(gridAccepted).toContain('pin-a');
    expect(gridAccepted).toContain('pin-b');
    expect(gridAccepted).not.toContain('blocked-by-pin');
    expect(gridAccepted).toContain('wide-neg');
    expect(gridAccepted).not.toContain('hit-wide-tail');
    expect(gridAccepted).toContain('touching-edge');
  });
});

describe('GraphCanvas label width caching and timeline bands', () => {
  it('caches 11px measureText widths across pan frames and resets when index changes', async () => {
    const { canvas, rerender } = setup();
    await new Promise((r) => requestAnimationFrame(() => r()));

    expect(measureTextMock).toHaveBeenCalledTimes(nodes.length);
    // Every cache miss must measure with the fixed 11px label font even though
    // character initials overwrite ctx.font during the node loop.
    expect(measuredFonts.every((font) => font.startsWith('11px '))).toBe(true);

    measureTextMock.mockClear();
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    await new Promise((r) => requestAnimationFrame(() => r()));
    fireEvent.keyDown(canvas, { key: 'ArrowDown' });
    await new Promise((r) => requestAnimationFrame(() => r()));

    expect(measureTextMock).not.toHaveBeenCalled();

    // Changing index clears the cached widths so removed universe entries are not retained.
    const nextNodes = Array.from({ length: 4 }, (_, i) => ({
      id: `character:next${i}`, kind: 'character', name: `Next ${i}`, role: 'Role', hasImage: false, firstIssue: 0,
    }));
    const nextIndex = {
      nodes: nextNodes, edges: [], adjacency: new Map(), byId: new Map(nextNodes.map((n) => [n.id, n])),
      series: [], issues: [], totalIssues: 0,
    };
    const nextVisible = { nodes: nextNodes, edges: [], degree: new Map(), match: null };

    rerender(
      <GraphCanvas
        index={nextIndex} visible={nextVisible} layout="force" kinds={new Set(['character'])}
        selectedId={null} hoveredId={null} focusId={null} timeIndex={null}
        loading={false} statsLabel="4 nodes" resetToken={0}
        onSelect={vi.fn()} onHover={vi.fn()} onFocus={vi.fn()}
      />,
    );
    await new Promise((r) => requestAnimationFrame(() => r()));

    expect(measureTextMock).toHaveBeenCalledTimes(nextNodes.length);
  });

  it('derives and renders identical timeline bands while skipping empty series', async () => {
    const series = [
      { id: 'series:a', name: 'Arc One' },
      { id: 'series:empty', name: 'Unused Arc' },
      { id: 'series:b', name: 'Arc Two' },
      { id: 'series:c', name: 'Arc Three' },
    ];
    const issues = [
      { id: 'issue:1', index: 0, seriesId: 'series:a' },
      { id: 'issue:2', index: 2, seriesId: 'series:a' },
      { id: 'issue:3', index: 3, seriesId: 'series:b' },
      { id: 'issue:4', index: 5, seriesId: 'series:c' },
      { id: 'issue:5', index: 7, seriesId: 'series:c' },
    ];

    const bands = buildTimelineBands(series, issues);
    expect(bands).toEqual([
      { name: 'Arc One', firstIndex: 0, lastIndex: 2, fillAlpha: 0.05 },
      // Index 2 in original `series` (even) keeps 0.05 even though index 1 was skipped.
      { name: 'Arc Two', firstIndex: 3, lastIndex: 3, fillAlpha: 0.05 },
      // Index 3 in original `series` (odd) keeps 0.08.
      { name: 'Arc Three', firstIndex: 5, lastIndex: 7, fillAlpha: 0.08 },
    ]);

    const timelineIndex = { ...index, series, issues, totalIssues: 8 };
    const { canvas } = setup({ index: timelineIndex, layout: 'timeline' });
    await new Promise((r) => requestAnimationFrame(() => r()));

    const bandTexts = fillTextCalls.map((c) => c.args[0]);
    expect(bandTexts).toContain('Arc One');
    expect(bandTexts).not.toContain('Unused Arc');
    expect(bandTexts).toContain('Arc Two');
    expect(bandTexts).toContain('Arc Three');

    // Capture the last rendered frame's 3 bands, then pan and verify the next
    // frame draws the exact same 3 bands in world coordinates.
    const initialFrameBands = fillRectCalls.slice(-3).map((c) => ({ args: c.args, fillStyle: c.fillStyle }));
    expect(initialFrameBands).toHaveLength(3);

    fillRectCalls.length = 0;
    fireEvent.keyDown(canvas, { key: 'ArrowLeft' });
    await new Promise((r) => requestAnimationFrame(() => r()));

    const pannedBands = fillRectCalls.map((c) => ({ args: c.args, fillStyle: c.fillStyle }));
    expect(pannedBands).toEqual(initialFrameBands);
  });

  it('draws 2,000 nodes with cached label widths and zero redundant measureText calls on subsequent frames', () => {
    const largeNodes = Array.from({ length: 2000 }, (_, i) => ({
      id: `character:c${i}`,
      kind: 'character',
      name: `Character Name ${i}`,
      x: (i % 50) * 60 - 1500,
      y: Math.floor(i / 50) * 40 - 800,
      hasImage: false,
      firstIssue: 0,
    }));
    const degree = new Map(largeNodes.map((n, i) => [n.id, i % 12]));
    const cache = new Map();
    const params = {
      view: { x: 400, y: 300, k: 1 },
      width: 800,
      height: 600,
      dpr: 1,
      orderedNodes: largeNodes,
      edges: [],
      degree,
      match: null,
      near: null,
      selectedId: largeNodes[0].id,
      hoveredId: largeNodes[1].id,
      activeId: null,
      timeIndex: null,
      layout: 'force',
      totalIssues: 0,
      timelineBands: [],
      kinds: new Set(['character']),
      labelWidthCache: cache,
    };

    // Warmup frame populates width cache.
    drawGraph(ctxStub, params);
    expect(measureTextMock).toHaveBeenCalledTimes(2000);
    measureTextMock.mockClear();

    // Panned frame reuses cached widths and spatial hash grid.
    drawGraph(ctxStub, { ...params, view: { x: 340, y: 300, k: 1 } });
    expect(measureTextMock).not.toHaveBeenCalled();
  });
});
