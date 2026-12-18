// Default dock layout and presets for the Music DAW workstation.

import { createDockPane, createDockSplit } from '../../../lib/dockLayout.js';

export const DAW_PANEL_IDS = ['transport', 'intel', 'arrangement', 'mixer', 'inspector', 'code', 'track'];

/** 3-column DAW studio: Transport + Audio Intel left, Arrangement + Mixer center, Inspector + Code + Track right. */
export const DAW_ARRANGE_LAYOUT = createDockSplit('root', 'row', [
  createDockSplit('left-col', 'col', [
    createDockPane('left-transport', ['transport'], 'transport'),
    createDockPane('left-intel', ['intel'], 'intel'),
  ], [0.52, 0.48]),
  createDockSplit('center-col', 'col', [
    createDockPane('center-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('center-mixer', ['mixer'], 'mixer'),
  ], [0.6, 0.4]),
  createDockPane('right-inspector', ['inspector', 'code', 'track'], 'inspector'),
], [0.21, 0.51, 0.28]);

/** Mix-focused layout: wide Arrangement over tall Mixer + Inspector/Code/Track, compact Transport/Intel rail. */
export const DAW_MIX_LAYOUT = createDockSplit('root', 'row', [
  createDockSplit('mix-left', 'col', [
    createDockPane('mix-transport', ['transport'], 'transport'),
    createDockPane('mix-intel', ['intel'], 'intel'),
  ], [0.52, 0.48]),
  createDockSplit('mix-main', 'col', [
    createDockPane('mix-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('mix-console', ['mixer', 'inspector', 'code', 'track'], 'mixer'),
  ], [0.42, 0.58]),
], [0.21, 0.79]);

/** Synth & Code layout: wide Code editor on the left beside Arrangement & Inspector/Transport/Mixer/Track. */
export const DAW_SYNTH_LAYOUT = createDockSplit('root', 'row', [
  createDockPane('synth-code', ['code'], 'code'),
  createDockSplit('synth-right', 'col', [
    createDockPane('synth-arrangement', ['arrangement'], 'arrangement'),
    createDockPane('synth-tools', ['inspector', 'transport', 'mixer', 'intel', 'track'], 'inspector'),
  ], [0.56, 0.44]),
], [0.45, 0.55]);

export const DAW_LAYOUT_PRESETS = [
  { id: 'arrange', label: 'Arrange (3-column)', layout: DAW_ARRANGE_LAYOUT },
  { id: 'mix', label: 'Mix console', layout: DAW_MIX_LAYOUT },
  { id: 'synth', label: 'Synth & code', layout: DAW_SYNTH_LAYOUT },
];
