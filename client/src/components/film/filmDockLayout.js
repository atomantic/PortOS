// Default dock layout and presets for the Film Editor studio workspace.

import { createDockPane, createDockSplit, reconcileDockTree } from '../../lib/dockLayout.js';

// Saved layouts without a newer panel (e.g. 'development') get it appended to
// its default pane by reconcileDockTree, so older layouts still show it.
export const FILM_PANEL_IDS = ['shots', 'stage', 'script', 'timeline', 'inspector', 'cast', 'guide', 'soundtrack', 'development', 'ingredients'];

// Shot-direction sub-sections hosted inside the unified Shot Inspector panel.
export const FILM_INSPECTOR_SECTION_IDS = ['takes', 'camera', 'blocking', 'effects', 'text', 'look', 'coverage'];
const FILM_INSPECTOR_SECTION_SET = new Set(FILM_INSPECTOR_SECTION_IDS);
export const isFilmInspectorSection = (panelId) => FILM_INSPECTOR_SECTION_SET.has(panelId);

function collectInspectorPaneCandidates(node, ancestorCollapsed = false, out = []) {
  if (!node || typeof node !== 'object') return out;
  const collapsed = ancestorCollapsed || Boolean(node.collapsed);
  if (node.type === 'pane') {
    const rawTabs = Array.isArray(node.tabs) ? node.tabs.filter((t) => typeof t === 'string' && t) : [];
    const inspectorTabs = [...new Set(rawTabs.filter(isFilmInspectorSection))];
    if (inspectorTabs.length > 0) {
      const visible = !collapsed && !node.folded;
      const activeSection = isFilmInspectorSection(node.activeTab) && inspectorTabs.includes(node.activeTab)
        ? node.activeTab
        : null;
      out.push({
        pane: node,
        inspectorTabs,
        activeSection,
        visible,
        dedicated: inspectorTabs.length === new Set(rawTabs).size,
        hasTakes: inspectorTabs.includes('takes'),
        order: out.length,
      });
    }
    return out;
  }
  if (node.type === 'split' && Array.isArray(node.children)) {
    for (const child of node.children) collectInspectorPaneCandidates(child, collapsed, out);
  }
  return out;
}

function compareInspectorCandidates(a, b) {
  // Prefer a visible pane actively showing a shot-direction section, then any
  // pane actively showing one (e.g. collapsed right rail in Cinema focus),
  // then the pane hosting the most shot-direction tabs, then dedicated panes,
  // visible panes, panes containing 'takes', and finally reading order.
  const aOpenActive = a.visible && a.activeSection ? 1 : 0;
  const bOpenActive = b.visible && b.activeSection ? 1 : 0;
  if (aOpenActive !== bOpenActive) return bOpenActive - aOpenActive;

  const aActive = a.activeSection ? 1 : 0;
  const bActive = b.activeSection ? 1 : 0;
  if (aActive !== bActive) return bActive - aActive;

  if (a.inspectorTabs.length !== b.inspectorTabs.length) {
    return b.inspectorTabs.length - a.inspectorTabs.length;
  }
  if (a.dedicated !== b.dedicated) return (b.dedicated ? 1 : 0) - (a.dedicated ? 1 : 0);
  if (a.visible !== b.visible) return (b.visible ? 1 : 0) - (a.visible ? 1 : 0);
  if (a.hasTakes !== b.hasTakes) return (b.hasTakes ? 1 : 0) - (a.hasTakes ? 1 : 0);
  return a.order - b.order;
}

function replaceShotDirectionPanes(node, targetPane) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'pane') {
    const rawTabs = Array.isArray(node.tabs) ? node.tabs : [];
    const nextTabs = [];
    let insertedInspector = false;
    const isTarget = node === targetPane;

    for (const tab of rawTabs) {
      if (typeof tab !== 'string' || !tab) continue;
      if (isFilmInspectorSection(tab)) {
        if (isTarget && !insertedInspector) {
          nextTabs.push('inspector');
          insertedInspector = true;
        }
        continue;
      }
      if (tab === 'inspector') {
        if (!targetPane || (isTarget && !insertedInspector)) {
          if (!nextTabs.includes('inspector')) nextTabs.push('inspector');
          insertedInspector = true;
        }
        continue;
      }
      if (!nextTabs.includes(tab)) nextTabs.push(tab);
    }

    if (!nextTabs.length) return null;
    const activeWasInspector = isFilmInspectorSection(node.activeTab);
    const nextActive = isTarget && activeWasInspector
      ? 'inspector'
      : nextTabs.includes(node.activeTab)
        ? node.activeTab
        : nextTabs[0];
    return { ...node, tabs: nextTabs, activeTab: nextActive };
  }

  if (node.type === 'split' && Array.isArray(node.children)) {
    const nextChildren = [];
    const nextSizes = [];
    const hasSizes = Array.isArray(node.sizes) && node.sizes.length === node.children.length;
    for (let i = 0; i < node.children.length; i += 1) {
      const child = replaceShotDirectionPanes(node.children[i], targetPane);
      if (!child) continue;
      nextChildren.push(child);
      nextSizes.push(hasSizes ? node.sizes[i] : 1);
    }
    if (!nextChildren.length) return null;
    if (nextChildren.length === 1) {
      const sole = nextChildren[0];
      if (node.collapsed && !sole.collapsed) return { ...sole, collapsed: node.collapsed };
      return sole;
    }
    return { ...node, children: nextChildren, sizes: nextSizes };
  }
  return null;
}

/**
 * Migrate a saved Film Studio v1 dock layout to v2: replace legacy shot-direction
 * panes with a single `inspector` tab at the most relevant prior location, retain
 * unaffected pane positions/weights/collapse states and preset ID, pick the former
 * active inspector subsection when possible, and reconcile removed/duplicate panes.
 */
export function migrateFilmDockLayoutV1({ saved, defaultLayout = FILM_STUDIO_LAYOUT, panelIds = FILM_PANEL_IDS }) {
  if (!saved?.tree || typeof saved.tree !== 'object') return null;

  const candidates = collectInspectorPaneCandidates(saved.tree);
  candidates.sort(compareInspectorCandidates);
  const winner = candidates[0] ?? null;

  const activeSection = winner?.activeSection
    ?? candidates.find((candidate) => candidate.visible && candidate.activeSection)?.activeSection
    ?? candidates.find((candidate) => candidate.activeSection)?.activeSection
    ?? (winner ? (winner.hasTakes ? 'takes' : winner.inspectorTabs[0]) : null);

  const migrated = replaceShotDirectionPanes(saved.tree, winner?.pane ?? null);
  const tree = reconcileDockTree(migrated, defaultLayout, panelIds);

  return {
    tree,
    presetId: typeof saved.presetId === 'string' ? saved.presetId : null,
    meta: { activeSection },
  };
}

/** Balanced 3-column production studio: Shots left, Stage, Ingredients + Timeline center, Shot Inspector + Cast/Guide/Development right. */
export const FILM_STUDIO_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
  createDockSplit('center-col', 'col', [
    createDockPane('center-stage', ['stage', 'script', 'ingredients'], 'stage'),
    createDockPane('center-timeline', ['timeline'], 'timeline'),
  ], [0.62, 0.38]),
  createDockSplit('right-col', 'col', [
    createDockPane('right-takes', ['inspector'], 'inspector'),
    createDockPane('right-cast', ['cast', 'guide', 'development'], 'cast'),
  ], [0.6, 0.4]),
], [0.21, 0.54, 0.25]);

/** Side-by-side writing layout: Script editor wide on the left, Stage + Inspector + Timeline on the right. */
export const FILM_SCRIPT_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('script-main', ['script', 'guide', 'development'], 'script'),
  createDockSplit('script-side', 'col', [
    createDockPane('script-stage', ['stage', 'inspector', 'cast', 'ingredients'], 'stage'),
    createDockPane('script-timeline', ['timeline', 'shots', 'soundtrack'], 'timeline'),
  ], [0.58, 0.42]),
], [0.56, 0.44]);

/** Cinema review layout: maximized Stage + Timeline with side rails collapsed for inspection. */
export const FILM_REVIEW_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('review-shots', ['shots', 'soundtrack'], 'shots', { collapsed: 'left' }),
  createDockSplit('review-center', 'col', [
    createDockPane('review-stage', ['stage', 'script', 'ingredients'], 'stage'),
    createDockPane('review-timeline', ['timeline'], 'timeline'),
  ], [0.68, 0.32]),
  createDockPane('review-right', ['inspector', 'cast', 'guide', 'development'], 'inspector', { collapsed: 'right' }),
], [0.22, 0.56, 0.22]);

export const FILM_LAYOUT_PRESETS = [
  { id: 'studio', label: 'Studio (3-column)', layout: FILM_STUDIO_LAYOUT },
  { id: 'script', label: 'Split script', layout: FILM_SCRIPT_LAYOUT },
  { id: 'review', label: 'Cinema focus', layout: FILM_REVIEW_LAYOUT },
];
