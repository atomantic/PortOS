// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { computeDockRects, findPaneForPanel, listDockPanes } from '../../lib/dockLayout.js';
import { buildDashboardDockPreset } from './dashboardDockPresets.js';

const everything = [
  'quick-task', 'quick-brain', 'quick-image', 'open-threads', 'daily-actions', 'review-hub',
  'upcoming-tasks', 'today-agenda', 'active-processing', 'cos', 'system-health', 'network-exposure', 'custom-widget',
];

describe('purpose-built dashboard Dock presets', () => {
  it('keeps short capture separate from the taller task form, and related widgets together', () => {
    const tree = buildDashboardDockPreset('default', everything, 720);
    const pane = (id) => findPaneForPanel(tree, id);
    const bounds = computeDockRects(tree, { width: 1220, height: 720 }).panes;
    expect(pane('quick-image').id).toBe(pane('quick-task').id);
    expect(pane('review-hub').id).toBe(pane('daily-actions').id);
    expect(pane('cos').id).toBe(pane('active-processing').id);
    expect(pane('network-exposure').id).toBe(pane('system-health').id);
    expect(bounds.get(pane('quick-task').id).height).toBeGreaterThan(bounds.get(pane('quick-brain').id).height);
    expect(listDockPanes(tree).flatMap(({ tabs }) => tabs).sort()).toEqual([...everything].sort());
  });

  it('removes empty groups and uses tabbed columns on short desktops without dropping widgets', () => {
    const tree = buildDashboardDockPreset('default', everything, 440);
    expect(listDockPanes(tree)).toHaveLength(3);
    expect(listDockPanes(tree).flatMap(({ tabs }) => tabs).sort()).toEqual([...everything].sort());
    expect(listDockPanes(buildDashboardDockPreset('default', ['quick-task'], 720))).toHaveLength(1);
    expect(buildDashboardDockPreset('custom', everything, 720)).toBeNull();
  });

  it('retains daily-post in its preset dock slots for default and morning-review', () => {
    const defaultTree = buildDashboardDockPreset('default', [...everything, 'daily-post'], 720);
    expect(findPaneForPanel(defaultTree, 'daily-post')?.id).toBe('deck-today-1');

    const morningWidgets = ['actions', 'daily-post', 'upcoming-tasks', 'goal-progress', 'death-clock'];
    const morningTree = buildDashboardDockPreset('morning-review', morningWidgets, 720);
    expect(findPaneForPanel(morningTree, 'daily-post')?.id).toBe('deck-today-1');
    expect(findPaneForPanel(morningTree, 'daily-post')?.tabs[0]).toBe('daily-post');
  });
});
