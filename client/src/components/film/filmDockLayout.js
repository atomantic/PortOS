// Default dock layout and presets for the Film Editor studio workspace.

import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

// Saved layouts without a newer panel (e.g. 'development') get it appended to
// its default pane by reconcileDockTree, so older layouts still show it.
export const FILM_PANEL_IDS = ['shots', 'stage', 'script', 'timeline', 'inspector', 'cast', 'guide', 'soundtrack', 'development'];

// Shot-direction sub-sections hosted inside the unified Shot Inspector panel.
export const FILM_INSPECTOR_SECTION_IDS = ['takes', 'camera', 'blocking', 'effects', 'text', 'look', 'coverage'];
const FILM_INSPECTOR_SECTION_SET = new Set(FILM_INSPECTOR_SECTION_IDS);
export const isFilmInspectorSection = (panelId) => FILM_INSPECTOR_SECTION_SET.has(panelId);

/** Balanced 3-column production studio: Shots left, Stage + Timeline center, Shot Inspector + Cast/Guide/Development right. */
export const FILM_STUDIO_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
  createDockSplit('center-col', 'col', [
    createDockPane('center-stage', ['stage', 'script'], 'stage'),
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
    createDockPane('script-stage', ['stage', 'inspector', 'cast'], 'stage'),
    createDockPane('script-timeline', ['timeline', 'shots', 'soundtrack'], 'timeline'),
  ], [0.58, 0.42]),
], [0.56, 0.44]);

/** Cinema review layout: maximized Stage + Timeline with side rails collapsed for inspection. */
export const FILM_REVIEW_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('review-shots', ['shots', 'soundtrack'], 'shots', { collapsed: 'left' }),
  createDockSplit('review-center', 'col', [
    createDockPane('review-stage', ['stage', 'script'], 'stage'),
    createDockPane('review-timeline', ['timeline'], 'timeline'),
  ], [0.68, 0.32]),
  createDockPane('review-right', ['inspector', 'cast', 'guide', 'development'], 'inspector', { collapsed: 'right' }),
], [0.22, 0.56, 0.22]);

export const FILM_LAYOUT_PRESETS = [
  { id: 'studio', label: 'Studio (3-column)', layout: FILM_STUDIO_LAYOUT },
  { id: 'script', label: 'Split script', layout: FILM_SCRIPT_LAYOUT },
  { id: 'review', label: 'Cinema focus', layout: FILM_REVIEW_LAYOUT },
];
