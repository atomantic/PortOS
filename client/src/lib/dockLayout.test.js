// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  activateDockTab,
  buildGridDockTree,
  computeDockRects,
  createDockPane,
  createDockSplit,
  equalizeDockSplit,
  findPaneForPanel,
  focusDockPanel,
  listDockPanes,
  moveDockTab,
  normalizeDockTree,
  reconcileDockTree,
  resizeDockSplit,
  resolveDockDropTarget,
  toggleDockCollapse,
  toggleDockFold,
} from './dockLayout.js';

const sampleLayout = () => createDockSplit('root', 'row', [
  createDockSplit('left', 'col', [
    createDockPane('shots', ['shots']),
    createDockPane('prompt', ['prompt', 'takes'], 'prompt'),
  ], [0.55, 0.45]),
  createDockSplit('center', 'col', [
    createDockPane('stage', ['stage']),
    createDockPane('timeline', ['timeline']),
  ], [0.62, 0.38]),
  createDockPane('right', ['script', 'cast'], 'script'),
], [0.22, 0.54, 0.24]);

describe('dockLayout', () => {
  it('computes non-overlapping pane rects, body rects, and splitters', () => {
    const tree = sampleLayout();
    const { panes, rails, splitters } = computeDockRects(tree, { width: 1200, height: 800 });
    expect(rails).toHaveLength(0);
    expect(panes.size).toBe(5);
    expect(splitters).toHaveLength(4); // 2 vertical column splitters + 2 horizontal row splitters

    const stage = panes.get('stage');
    const timeline = panes.get('timeline');
    expect(stage.width).toBeCloseTo(timeline.width, 1);
    expect(stage.y + stage.height + 6).toBeCloseTo(timeline.y, 1);
    expect(stage.bodyH).toBeCloseTo(stage.height - 34 - 2, 1);
    expect(panes.get('right').collapseSide).toBe('right');
    expect(panes.get('shots').collapseSide).toBe('left');
    expect(panes.get('shots').canFold).toBe(true);
    expect(panes.get('stage').collapseSide).toBeNull();
  });

  it('moves tabs between panes, reorders within a pane, and prunes empty panes', () => {
    const tree = sampleLayout();
    // Reorder within prompt pane
    const reordered = moveDockTab(tree, 'takes', { kind: 'tab', paneId: 'prompt', index: 0 });
    expect(findPaneForPanel(reordered, 'takes').tabs).toEqual(['takes', 'prompt']);
    expect(findPaneForPanel(reordered, 'takes').activeTab).toBe('takes');

    // Move sole tab 'timeline' into 'stage' as a tab -> center col unwraps cleanly
    const merged = moveDockTab(tree, 'timeline', { kind: 'center', paneId: 'stage' });
    const stage = findPaneForPanel(merged, 'timeline');
    expect(stage.id).toBe('stage');
    expect(stage.tabs).toEqual(['stage', 'timeline']);
    expect(stage.activeTab).toBe('timeline');
    expect(listDockPanes(merged)).toHaveLength(4);
  });

  it('splits a pane on drop and flattens nested same-direction splits', () => {
    const tree = sampleLayout();
    const split = moveDockTab(tree, 'cast', { kind: 'split', paneId: 'right', edge: 'bottom' });
    const castPane = findPaneForPanel(split, 'cast');
    const scriptPane = findPaneForPanel(split, 'script');
    expect(castPane.id).not.toBe(scriptPane.id);
    expect(castPane.tabs).toEqual(['cast']);
    expect(scriptPane.tabs).toEqual(['script']);

    // Dropping onto outer left edge creates a new left-most column without nested row splits
    const edged = moveDockTab(tree, 'cast', { kind: 'edge', edge: 'left' });
    expect(edged.type).toBe('split');
    expect(edged.direction).toBe('row');
    expect(edged.children[0].type).toBe('pane');
    expect(edged.children[0].tabs).toEqual(['cast']);
  });

  it('collapses side rails and folds stacked panes while keeping at least one open', () => {
    const tree = sampleLayout();
    const collapsed = toggleDockCollapse(tree, 'right', 'right');
    const { panes, rails } = computeDockRects(collapsed, { width: 1200, height: 800 });
    expect(rails).toHaveLength(1);
    expect(rails[0].side).toBe('right');
    expect(rails[0].width).toBe(32);
    expect(panes.has('right')).toBe(false);

    // Focusing a panel inside a collapsed rail expands it automatically
    const focused = focusDockPanel(collapsed, 'cast');
    expect(computeDockRects(focused, { width: 1200, height: 800 }).rails).toHaveLength(0);
    expect(findPaneForPanel(focused, 'cast').activeTab).toBe('cast');

    // Folding one stacked pane works; folding the last open sibling is refused
    const foldedOne = toggleDockFold(tree, 'timeline');
    const rectOne = computeDockRects(foldedOne, { width: 1200, height: 800 });
    expect(rectOne.panes.get('timeline').folded).toBe(true);
    expect(rectOne.panes.get('timeline').height).toBe(34);
    const tryFoldBoth = toggleDockFold(foldedOne, 'stage');
    expect(computeDockRects(tryFoldBoth, { width: 1200, height: 800 }).panes.get('stage').folded).toBe(false);
  });

  it('resizes and equalizes splits while preserving total weight', () => {
    const tree = sampleLayout();
    const resized = resizeDockSplit(tree, 'root', 0, 0.1);
    expect(resized.sizes[0]).toBeCloseTo(0.32, 4);
    expect(resized.sizes[1]).toBeCloseTo(0.44, 4);
    expect(resized.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);

    const equalized = equalizeDockSplit(resized, 'root');
    expect(equalized.sizes.every((s) => Math.abs(s - 1 / 3) < 1e-6)).toBe(true);
  });

  it('reconciles persisted layouts when panels are added, removed, or duplicated', () => {
    const def = sampleLayout();
    const stale = createDockSplit('root', 'row', [
      createDockPane('stage', ['stage', 'removed-panel']),
      createDockPane('right', ['script', 'script']),
    ]);
    const validIds = ['shots', 'prompt', 'takes', 'stage', 'timeline', 'script', 'cast'];
    const reconciled = reconcileDockTree(stale, def, validIds);
    const present = listDockPanes(reconciled).flatMap((p) => p.tabs);
    expect(new Set(present)).toEqual(new Set(validIds));
    expect(present).toHaveLength(validIds.length);
  });

  it('resolves outer-edge, tab-strip, split, and center drop targets from pointer coordinates', () => {
    const tree = sampleLayout();
    const size = { width: 1200, height: 800 };
    const rects = computeDockRects(tree, size);
    const stageRect = rects.panes.get('stage');

    expect(resolveDockDropTarget({ x: 8, y: 400 }, size, rects, tree, 'cast')?.kind).toBe('edge');
    expect(resolveDockDropTarget({ x: stageRect.x + 40, y: stageRect.y + 12 }, size, rects, tree, 'cast')?.kind).toBe('tab');
    expect(resolveDockDropTarget({ x: stageRect.x + stageRect.width / 2, y: stageRect.y + stageRect.height / 2 }, size, rects, tree, 'cast')?.kind).toBe('center');
    const rightSplit = resolveDockDropTarget({ x: stageRect.x + stageRect.width - 10, y: stageRect.y + stageRect.height / 2 }, size, rects, tree, 'cast');
    expect(rightSplit).toMatchObject({ kind: 'split', paneId: 'stage', edge: 'right' });

    // Sole tab in 'stage' cannot split onto itself
    expect(resolveDockDropTarget({ x: stageRect.x + stageRect.width / 2, y: stageRect.y + stageRect.height / 2 }, size, rects, tree, 'stage')).toBeNull();
  });

  it('activates tabs and builds balanced multi-column trees for arbitrary panels', () => {
    const tree = sampleLayout();
    const activated = activateDockTab(tree, 'right', 'cast');
    expect(findPaneForPanel(activated, 'cast').activeTab).toBe('cast');

    const grid = buildGridDockTree(['a', 'b', 'c', 'd', 'e'], 3);
    expect(grid.type).toBe('split');
    expect(grid.children).toHaveLength(3);
    expect(listDockPanes(grid).flatMap((p) => p.tabs).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(normalizeDockTree(grid)).toBeTruthy();
  });
});
