import { describe, expect, it } from 'vitest';
import { listDockPanes } from '../../lib/dockLayout.js';
import {
  FILM_INSPECTOR_SECTION_IDS,
  FILM_LAYOUT_PRESETS,
  FILM_PANEL_IDS,
  FILM_REVIEW_LAYOUT,
  FILM_SCRIPT_LAYOUT,
  FILM_STUDIO_LAYOUT,
  isFilmInspectorSection,
} from './filmDockLayout.js';
import { FILM_PANEL_META } from './shell/FilmDraftActions.jsx';

describe('filmDockLayout', () => {
  it('registers 9 consolidated dock panels', () => {
    expect(FILM_PANEL_IDS).toEqual([
      'shots', 'stage', 'script', 'timeline', 'inspector',
      'cast', 'guide', 'soundtrack', 'development',
    ]);
    expect(FILM_PANEL_IDS).toHaveLength(9);
  });

  it.each([
    ['FILM_STUDIO_LAYOUT', FILM_STUDIO_LAYOUT],
    ['FILM_SCRIPT_LAYOUT', FILM_SCRIPT_LAYOUT],
    ['FILM_REVIEW_LAYOUT', FILM_REVIEW_LAYOUT],
  ])('%s keeps every pane at 4 tabs or fewer and covers all 9 panels once', (_name, layout) => {
    const panes = listDockPanes(layout);
    for (const pane of panes) {
      expect(pane.tabs.length, `pane ${pane.id} exceeded 4 tabs`).toBeLessThanOrEqual(4);
    }
    const allTabs = panes.flatMap((pane) => pane.tabs);
    expect(new Set(allTabs).size).toBe(FILM_PANEL_IDS.length);
    expect([...allTabs].sort()).toEqual([...FILM_PANEL_IDS].sort());
  });

  it('registers all 3 presets and recognizes every inspector sub-section ID', () => {
    expect(FILM_LAYOUT_PRESETS.map((preset) => preset.id)).toEqual(['studio', 'script', 'review']);
    for (const sectionId of FILM_INSPECTOR_SECTION_IDS) {
      expect(isFilmInspectorSection(sectionId)).toBe(true);
    }
    for (const panelId of FILM_PANEL_IDS) {
      expect(isFilmInspectorSection(panelId)).toBe(false);
    }
  });

  it('assigns a unique icon to every dock panel and inspector section in FILM_PANEL_META', () => {
    const icons = FILM_PANEL_META.map((entry) => entry.icon);
    expect(new Set(icons).size).toBe(FILM_PANEL_META.length);
    const camera = FILM_PANEL_META.find((entry) => entry.id === 'camera');
    const coverage = FILM_PANEL_META.find((entry) => entry.id === 'coverage');
    const inspector = FILM_PANEL_META.find((entry) => entry.id === 'inspector');
    expect(camera?.icon).toBeDefined();
    expect(coverage?.icon).toBeDefined();
    expect(inspector?.icon).toBeDefined();
    expect(camera.icon).not.toBe(coverage.icon);
    expect(inspector.icon).not.toBe(camera.icon);
    expect(inspector.icon).not.toBe(coverage.icon);
  });
});
