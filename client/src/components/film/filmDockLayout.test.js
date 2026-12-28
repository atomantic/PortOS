import { describe, expect, it } from 'vitest';
import { createDockPane, createDockSplit, findDockNode, findPaneForPanel, listDockPanes } from '../../lib/dockLayout.js';
import {
  FILM_INSPECTOR_SECTION_IDS,
  FILM_LAYOUT_PRESETS,
  FILM_PANEL_IDS,
  FILM_REVIEW_LAYOUT,
  FILM_SCRIPT_LAYOUT,
  FILM_STUDIO_LAYOUT,
  isFilmInspectorSection,
  migrateFilmDockLayoutV1,
} from './filmDockLayout.js';
import { FILM_PANEL_META } from './shell/FilmDraftActions.jsx';

describe('filmDockLayout', () => {
  it('registers 10 consolidated dock panels', () => {
    expect(FILM_PANEL_IDS).toEqual([
      'shots', 'stage', 'script', 'timeline', 'inspector',
      'cast', 'guide', 'soundtrack', 'development', 'ingredients',
    ]);
    expect(FILM_PANEL_IDS).toHaveLength(10);
    expect(FILM_PANEL_META.map(panel => panel.id)).toEqual(expect.arrayContaining(FILM_PANEL_IDS));
  });

  it.each([
    ['FILM_STUDIO_LAYOUT', FILM_STUDIO_LAYOUT],
    ['FILM_SCRIPT_LAYOUT', FILM_SCRIPT_LAYOUT],
    ['FILM_REVIEW_LAYOUT', FILM_REVIEW_LAYOUT],
  ])('%s keeps every pane at 4 tabs or fewer and covers all 10 panels once', (_name, layout) => {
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

  describe('migrateFilmDockLayoutV1', () => {
    it('preserves unaffected panes, custom split weights, collapse/fold states, presetId, and active inspector subsection', () => {
      const customV1 = createDockSplit('root', 'row', [
        createDockPane('left-custom', ['script', 'guide'], 'script', { collapsed: 'left' }),
        createDockSplit('center-custom', 'col', [
          createDockPane('center-stage', ['stage', 'cast'], 'cast'),
          createDockPane('center-timeline', ['timeline', 'shots', 'soundtrack'], 'timeline', { folded: true }),
        ], [0.71, 0.29]),
        createDockSplit('right-custom', 'col', [
          createDockPane('right-dir', ['takes', 'camera', 'blocking', 'effects', 'text', 'look', 'coverage'], 'effects'),
          createDockPane('right-dev', ['development'], 'development'),
        ], [0.64, 0.36]),
      ], [0.19, 0.51, 0.3]);

      const result = migrateFilmDockLayoutV1({
        saved: { tree: customV1, presetId: null },
        defaultLayout: FILM_STUDIO_LAYOUT,
        panelIds: FILM_PANEL_IDS,
      });

      expect(result.presetId).toBeNull();
      expect(result.meta).toEqual({ activeSection: 'effects' });
      expect(result.tree.sizes).toEqual([0.19, 0.51, 0.3]);
      expect(findDockNode(result.tree, 'left-custom')).toMatchObject({
        tabs: ['script', 'guide'],
        activeTab: 'script',
        collapsed: 'left',
      });
      expect(findDockNode(result.tree, 'center-custom').sizes).toEqual([0.71, 0.29]);
      expect(findDockNode(result.tree, 'center-stage')).toMatchObject({ tabs: ['stage', 'cast', 'ingredients'], activeTab: 'cast' });
      expect(findDockNode(result.tree, 'center-timeline')).toMatchObject({
        tabs: ['timeline', 'shots', 'soundtrack'],
        activeTab: 'timeline',
        folded: true,
      });
      expect(findDockNode(result.tree, 'right-custom').sizes).toEqual([0.64, 0.36]);
      expect(findDockNode(result.tree, 'right-dir')).toMatchObject({ tabs: ['inspector'], activeTab: 'inspector' });
      expect(findDockNode(result.tree, 'right-dev')).toMatchObject({ tabs: ['development'], activeTab: 'development' });
    });

    it('migrates v1 Cinema review preset to the collapsed right rail and preserves presetId and active look section', () => {
      const reviewV1 = createDockSplit('root', 'row', [
        createDockPane('review-shots', ['shots', 'takes', 'soundtrack'], 'shots', { collapsed: 'left' }),
        createDockSplit('review-center', 'col', [
          createDockPane('review-stage', ['stage', 'script'], 'stage'),
          createDockPane('review-timeline', ['timeline'], 'timeline'),
        ], [0.68, 0.32]),
        createDockPane('review-right', ['look', 'camera', 'blocking', 'effects', 'text', 'cast', 'guide', 'development', 'coverage'], 'look', { collapsed: 'right' }),
      ], [0.22, 0.56, 0.22]);

      const result = migrateFilmDockLayoutV1({
        saved: { tree: reviewV1, presetId: 'review' },
        defaultLayout: FILM_STUDIO_LAYOUT,
        panelIds: FILM_PANEL_IDS,
      });

      expect(result.presetId).toBe('review');
      expect(result.meta).toEqual({ activeSection: 'look' });
      expect(findDockNode(result.tree, 'review-shots')).toMatchObject({
        tabs: ['shots', 'soundtrack', 'ingredients'],
        activeTab: 'shots',
        collapsed: 'left',
      });
      expect(findDockNode(result.tree, 'review-right')).toMatchObject({
        tabs: ['inspector', 'cast', 'guide', 'development'],
        activeTab: 'inspector',
        collapsed: 'right',
      });
    });

    it('places inspector in the open active shot-direction pane, removes emptied legacy panes, and reconciles duplicates/removed/missing panels', () => {
      const splitLegacyV1 = createDockSplit('root', 'row', [
        createDockPane('left-shots', ['shots', 'soundtrack', 'retired-panel'], 'shots'),
        createDockSplit('center-col', 'col', [
          createDockPane('center-stage', ['stage', 'script', 'stage'], 'stage'),
          createDockPane('center-timeline', ['timeline'], 'timeline'),
        ], [0.6, 0.4]),
        createDockSplit('right-col', 'col', [
          createDockPane('right-folded', ['takes', 'camera', 'blocking'], 'takes', { folded: true }),
          createDockPane('right-active-effects', ['effects', 'coverage'], 'coverage'),
          createDockPane('right-cast', ['cast', 'guide'], 'cast'),
        ], [0.3, 0.35, 0.35]),
      ], [0.2, 0.55, 0.25]);

      const result = migrateFilmDockLayoutV1({
        saved: { tree: splitLegacyV1, presetId: null },
        defaultLayout: FILM_STUDIO_LAYOUT,
        panelIds: FILM_PANEL_IDS,
      });

      expect(result.meta).toEqual({ activeSection: 'coverage' });
      expect(findDockNode(result.tree, 'right-folded')).toBeNull();
      expect(findPaneForPanel(result.tree, 'inspector')?.id).toBe('right-active-effects');
      expect(findDockNode(result.tree, 'right-active-effects')).toMatchObject({
        tabs: ['inspector'],
        activeTab: 'inspector',
      });

      const allTabs = listDockPanes(result.tree).flatMap((pane) => pane.tabs);
      expect(new Set(allTabs).size).toBe(FILM_PANEL_IDS.length);
      expect([...allTabs].sort()).toEqual([...FILM_PANEL_IDS].sort());
      expect(allTabs).not.toContain('retired-panel');
      expect(findPaneForPanel(result.tree, 'development')?.id).toBe('right-cast');
    });

    it('keeps a collapsed split edge state when pruning an emptied sibling shot-direction pane', () => {
      const collapsedRightSplitV1 = createDockSplit('root', 'row', [
        createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
        createDockSplit('center-col', 'col', [
          createDockPane('center-stage', ['stage', 'script'], 'stage'),
          createDockPane('center-timeline', ['timeline'], 'timeline'),
        ], [0.6, 0.4]),
        createDockSplit('right-rail', 'col', [
          createDockPane('right-only-effects', ['effects'], 'effects'),
          createDockPane('right-main', ['takes', 'camera', 'cast', 'guide', 'development'], 'takes'),
        ], [0.4, 0.6], { collapsed: 'right' }),
      ], [0.2, 0.55, 0.25]);

      const result = migrateFilmDockLayoutV1({
        saved: { tree: collapsedRightSplitV1, presetId: null },
        defaultLayout: FILM_STUDIO_LAYOUT,
        panelIds: FILM_PANEL_IDS,
      });

      expect(result.meta).toEqual({ activeSection: 'takes' });
      expect(findDockNode(result.tree, 'right-main')).toMatchObject({
        tabs: ['inspector', 'cast', 'guide', 'development'],
        activeTab: 'inspector',
        collapsed: 'right',
      });
    });
  });
});
