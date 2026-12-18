// Default dock layout and presets for the Film Editor studio workspace.

import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

export const FILM_PANEL_IDS = ['shots', 'stage', 'script', 'timeline', 'takes', 'blocking', 'effects', 'look', 'cast', 'guide', 'soundtrack'];

/** Balanced 3-column production studio: Shots left, Stage + Timeline center, Takes/Blocking/Effects/Film Look + Cast right. */
export const FILM_STUDIO_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
  createDockSplit('center-col', 'col', [
    createDockPane('center-stage', ['stage', 'script'], 'stage'),
    createDockPane('center-timeline', ['timeline'], 'timeline'),
  ], [0.62, 0.38]),
  createDockSplit('right-col', 'col', [
    createDockPane('right-takes', ['takes', 'blocking', 'effects', 'look'], 'takes'),
    createDockPane('right-cast', ['cast', 'guide'], 'cast'),
  ], [0.6, 0.4]),
], [0.21, 0.54, 0.25]);

/** Side-by-side writing layout: Script editor wide on the left, Stage + Timeline + Takes on the right. */
export const FILM_SCRIPT_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('script-main', ['script', 'guide'], 'script'),
  createDockSplit('script-side', 'col', [
    createDockPane('script-stage', ['stage', 'takes', 'blocking', 'effects', 'look', 'cast'], 'stage'),
    createDockPane('script-timeline', ['timeline', 'shots', 'soundtrack'], 'timeline'),
  ], [0.58, 0.42]),
], [0.56, 0.44]);

/** Cinema review layout: maximized Stage + Timeline with side rails collapsed for inspection. */
export const FILM_REVIEW_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('review-shots', ['shots', 'takes', 'soundtrack'], 'shots', { collapsed: 'left' }),
  createDockSplit('review-center', 'col', [
    createDockPane('review-stage', ['stage', 'script'], 'stage'),
    createDockPane('review-timeline', ['timeline'], 'timeline'),
  ], [0.68, 0.32]),
  createDockPane('review-right', ['look', 'blocking', 'effects', 'cast', 'guide'], 'look', { collapsed: 'right' }),
], [0.22, 0.56, 0.22]);

export const FILM_LAYOUT_PRESETS = [
  { id: 'studio', label: 'Studio (3-column)', layout: FILM_STUDIO_LAYOUT },
  { id: 'script', label: 'Split script', layout: FILM_SCRIPT_LAYOUT },
  { id: 'review', label: 'Cinema focus', layout: FILM_REVIEW_LAYOUT },
];
