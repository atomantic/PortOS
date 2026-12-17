// Default dock layout and presets for the Music DAW workstation.

import { createDockPane, createDockSplit } from '../../../lib/dockLayout.js';

export const DAW_PANEL_IDS = ['transport', 'intel', 'arrangement', 'mixer', 'inspector'];

/** 3-column DAW studio: Transport + Audio Intel left, Arrangement + Mixer center, Inspector right. */
export const DAW_ARRANGE_LAYOUT = createDockSplit('root', 'row', [
  createDockSplit('left-col', 'col', [
    createDockPane('left-transport', ['transport'], 'transport'),
    createDockPane('left-intel', ['intel'], 'intel'),
  ], [0.56, 0.44]),
  createDockSplit('center-col', 'col', [
    createDockPane('center-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('center-mixer', ['mixer'], 'mixer'),
  ], [0.58, 0.42]),
  createDockPane('right-inspector', ['inspector'], 'inspector'),
], [0.22, 0.53, 0.25]);

/** Mix-focused layout: wide Arrangement over tall Mixer + Inspector, compact Transport/Intel rail. */
export const DAW_MIX_LAYOUT = createDockSplit('root', 'row', [
  createDockSplit('mix-left', 'col', [
    createDockPane('mix-transport', ['transport'], 'transport'),
    createDockPane('mix-intel', ['intel'], 'intel'),
  ], [0.55, 0.45]),
  createDockSplit('mix-main', 'col', [
    createDockPane('mix-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('mix-console', ['mixer', 'inspector'], 'mixer'),
  ], [0.42, 0.58]),
], [0.22, 0.78]);

/** Synth & Code layout: wide Inspector on the left for live coding beside Arrangement & Transport. */
export const DAW_SYNTH_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('synth-inspector', ['inspector'], 'inspector'),
  createDockSplit('synth-right', 'col', [
    createDockPane('synth-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('synth-tools', ['transport', 'mixer', 'intel'], 'transport'),
  ], [0.55, 0.45]),
], [0.46, 0.54]);

export const DAW_LAYOUT_PRESETS = [
  { id: 'arrange', label: 'Arrange (3-column)', layout: DAW_ARRANGE_LAYOUT },
  { id: 'mix', label: 'Mix console', layout: DAW_MIX_LAYOUT },
  { id: 'synth', label: 'Synth & code', layout: DAW_SYNTH_LAYOUT },
];
