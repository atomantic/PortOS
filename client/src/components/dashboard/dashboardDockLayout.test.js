// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { computeDockRects, listDockPanes } from '../../lib/dockLayout.js';
import { buildDashboardDockLayout } from './dashboardDockLayout.js';

const grid = (rects) => rects.map(([id, x, w, h], order) => ({ id, x, w, h, order }));

describe('dashboard Dock defaults', () => {
  it('keeps a tall right-hand pane beside the left stack and honors relative widths', () => {
    const focus = grid([['capture', 0, 5, 5], ['tasks', 5, 7, 10], ['status', 0, 5, 5]]);
    const dock = buildDashboardDockLayout(focus, 700);
    const { panes } = computeDockRects(dock, { width: 1200, height: 700 });
    const capture = panes.get('widget-capture');
    const tasks = panes.get('widget-tasks');
    const status = panes.get('widget-status');
    expect(dock.direction).toBe('row');
    expect(tasks.width / capture.width).toBeCloseTo(7 / 5);
    expect(tasks.y).toBe(capture.y);
    expect(status.x).toBe(capture.x);
    expect(status.y).toBeGreaterThan(capture.y);
    expect(tasks.height).toBeGreaterThan(status.height * 1.9);
  });

  it('keeps the full-width lead widget and tabs the overflow in reading order', () => {
    const everything = grid([
      ['actions', 0, 12, 4], ['capture', 0, 4, 4], ['health', 4, 4, 4], ['activity', 8, 4, 4],
      ['apps', 0, 12, 10], ['backup', 0, 4, 4], ['notes', 4, 4, 4],
    ]);
    const dock = buildDashboardDockLayout(everything, 660);
    const panes = listDockPanes(dock);
    expect(panes.at(-1).tabs).toEqual(['apps', 'backup', 'notes']);
    const { panes: bounds } = computeDockRects(dock, { width: 1440, height: 660 });
    expect(bounds.get('widget-actions').width).toBe(1440);
    expect(bounds.get('more-widgets').height).toBeGreaterThan(200);
    expect(panes.flatMap(({ tabs }) => tabs)).toEqual(everything.map(({ id }) => id));
  });

  it('preserves Grid height proportions without treating a fixed Grid card as a fixed Dock pane', () => {
    const items = grid([['top', 0, 12, 4], ['bottom', 0, 12, 4]]);
    const pinned = [{ ...items[0], fixedH: true }, items[1]];
    const { panes } = computeDockRects(buildDashboardDockLayout(pinned, 620), { width: 1200, height: 620 });
    expect(panes.get('widget-top').height).toBe(panes.get('widget-bottom').height);
  });

  it('keeps every widget as a tab on short windows or returns no pane for an empty layout', () => {
    expect(buildDashboardDockLayout([], 200)).toBeNull();
    const short = grid([['a', 0, 12, 4], ['b', 0, 12, 4]]);
    expect(buildDashboardDockLayout(short, 200).tabs).toEqual(['a', 'b']);
  });
});
