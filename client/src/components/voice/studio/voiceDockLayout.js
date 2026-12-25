// Voice Studio arrangements share the Film Editor and DAW dock engine.

import { createDockPane as pane, createDockSplit as split } from '../../../lib/dockLayout.js';
import { AudioWaveform, Clapperboard, Layers, Library, SlidersHorizontal } from '../../icons';

export const VOICE_PANELS = [
  { id: 'editor', title: 'Editor', icon: AudioWaveform },
  { id: 'controls', title: 'Voice controls', icon: SlidersHorizontal },
  { id: 'outputs', title: 'Outputs', icon: Layers },
  { id: 'library', title: 'Library', icon: Library },
  { id: 'cast', title: 'Casting', icon: Clapperboard },
];
const panelIds = VOICE_PANELS.map(panel => panel.id);
const library = split('left', 'col', [pane('voices', ['library']), pane('target', ['cast'])], [0.5, 0.5]);
const center = split('center', 'col', [pane('timeline', ['editor']), pane('takes', ['outputs'])], [0.6, 0.4]);
const controls = pane('right', ['controls']);
const presets = [
  { id: 'studio', label: 'Studio', main: 'editor', layout: split('studio', 'row', [library, center, controls], [0.26, 0.47, 0.27]) },
  { id: 'shape', label: 'Shape the voice', main: 'controls', layout: split('shape', 'row', [
    split('monitor', 'col', [pane('wave', ['editor']), pane('versions', ['outputs', 'library', 'cast'])], [0.6, 0.4]), controls,
  ], [0.56, 0.44]) },
  { id: 'compare', label: 'Compare outputs', main: 'outputs', layout: split('compare', 'row', [
    pane('compare-main', ['outputs']), pane('compare-right', ['editor', 'controls', 'library', 'cast']),
  ], [0.55, 0.45]) },
];
export const VOICE_DOCK = { workspaceId: 'voice-studio', version: 2, presets, panelIds, defaultLayout: presets[0].layout };
