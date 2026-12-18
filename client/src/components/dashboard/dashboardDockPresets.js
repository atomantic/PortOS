// Built-in Dock arrangements group work by purpose, not by the Grid's list order.
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

const PROFILES = {
  default: [
    { id: 'capture', width: 37, decks: [
      [62, ['quick-task', 'quick-idea', 'quick-image']],
      [38, ['quick-brain', 'open-threads', 'on-this-day']],
    ] },
    { id: 'today', width: 34, decks: [
      [36, ['actions', 'daily-actions', 'review-hub', 'proactive-alerts']],
      [64, ['upcoming-tasks', 'today-agenda', 'daily-driver', 'daily-post', 'goal-progress', 'tribe-care', 'feeds', 'death-clock', 'meatspace-streak']],
    ] },
    { id: 'status', width: 29, decks: [
      [35, ['active-processing', 'cos', 'while-away', 'decision-log']],
      [65, ['system-health', 'apps', 'backup', 'quick-stats', 'network-exposure', 'autofix-metrics']],
    ] },
  ],
  'morning-review': [
    { id: 'today', width: 46, decks: [
      [43, ['actions', 'daily-actions', 'review-hub', 'proactive-alerts']],
      [57, ['daily-driver', 'daily-post', 'goal-progress', 'death-clock']],
    ] },
    { id: 'agenda', width: 54, decks: [
      [100, ['upcoming-tasks', 'today-agenda', 'on-this-day']],
    ] },
  ],
  ops: [
    { id: 'health', width: 54, decks: [
      [67, ['system-health', 'network-exposure', 'backup']],
      [33, ['active-processing', 'cos', 'autofix-metrics']],
    ] },
    { id: 'apps', width: 46, decks: [
      [100, ['apps', 'quick-stats']],
    ] },
  ],
};

export function buildDashboardDockPreset(layoutId, widgetIds, height) {
  if (!Object.hasOwn(PROFILES, layoutId) || !widgetIds.length) return null;
  const remaining = new Set(widgetIds);
  const columns = PROFILES[layoutId].map(({ id, width, decks }) => ({
    id,
    width,
    decks: decks.map(([weight, tabs], index) => ({ index, weight, tabs: tabs.filter((tab) => remaining.delete(tab)) })),
  }));
  // Keep new or user-added widgets available without disturbing the lead tabs.
  columns.at(-1).decks.at(-1).tabs.push(...remaining);

  const open = columns.filter(({ decks }) => decks.some(({ tabs }) => tabs.length));
  const children = open.map(({ id, decks }) => {
    const activeDecks = decks.filter(({ tabs }) => tabs.length);
    if (height < 510) return createDockPane(`short-${id}`, activeDecks.flatMap(({ tabs }) => tabs));
    const panes = activeDecks.map(({ index, tabs }) => createDockPane(`deck-${id}-${index}`, tabs));
    return panes.length === 1 ? panes[0] : createDockSplit(`stack-${id}`, 'col', panes, activeDecks.map(({ weight }) => weight));
  });
  return children.length === 1 ? children[0] : createDockSplit('dashboard-areas', 'row', children, open.map(({ width }) => width));
}
